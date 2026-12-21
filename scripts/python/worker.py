"""Run a Chaquopy HTTP application over pipes without opening a host port."""

import base64
import ctypes
import email.message
import gc
import http.client
import http.server
import importlib.util
import io
import itertools
import json
import os
from pathlib import Path, PurePosixPath
import queue
import resource
import socket
import socketserver
import sys
import threading
import time
import urllib.request
import urllib.response
import zipfile


MiB = 1024**2
out = sys.stdout.buffer
out_lock = threading.Lock()
incoming = queue.Queue(maxsize=8)
downloads = {}
sequence = itertools.count(1)


def send(**message):
    line = json.dumps(message, ensure_ascii=False, separators=(",", ":")).encode() + b"\n"
    with out_lock:
        out.write(line)
        out.flush()


def isolate():
    if sys.version_info[:2] != (3, 13) or not sys.flags.isolated or not sys.flags.no_site:
        raise RuntimeError("interpreter")
    for kind, limit in (
        (resource.RLIMIT_AS, 224 * MiB), (resource.RLIMIT_FSIZE, 24 * MiB),
        (resource.RLIMIT_NOFILE, 64), (resource.RLIMIT_CPU, 180), (resource.RLIMIT_CORE, 0),
    ):
        resource.setrlimit(kind, (limit, limit))
    os.umask(0o077)
    if os.environ.get("LD_PRELOAD") == "/proc/self/fd/3":
        os.close(3)
    os.nice(15)
    os.sched_setaffinity(0, {min(os.sched_getaffinity(0))})
    threading.stack_size(1024 * 1024)
    time.localtime()
    library = Path(__file__).resolve().parent / "lib"
    try:
        restrict = ctypes.CDLL(None).restrict_apk_service
    except AttributeError:
        raise RuntimeError("isolation unavailable") from None
    restrict.argtypes = [ctypes.c_char_p]
    result = restrict(os.fsencode(library))
    if result:
        raise RuntimeError(f"isolation {result}")
    for operation in (lambda: open("/etc/hosts", "rb"), socket.socket):
        try:
            operation().close()
        except PermissionError:
            continue
        raise RuntimeError("isolation check")


def unpack(encoded, folder):
    total = 0
    with zipfile.ZipFile(io.BytesIO(base64.b64decode(encoded, validate=True))) as bundle:
        if len(bundle.infolist()) > 2048:
            raise ValueError("package entry count")
        for info in bundle.infolist():
            name = PurePosixPath(info.filename)
            if info.is_dir() or name.suffix.lower() in {".so", ".pyd", ".dll", ".exe"}:
                continue
            total += info.file_size
            if (name.is_absolute() or ".." in name.parts or "\\" in info.filename or
                    len(name.parts) > 18 or len(info.filename) > 512 or
                    info.file_size > 4 * MiB or total > 16 * MiB):
                raise ValueError("package bounds")
            target = folder / name
            target.parent.mkdir(parents=True, exist_ok=True)
            data = bundle.read(info)
            if name.suffix == ".pyc" and data[:4] != importlib.util.MAGIC_NUMBER:
                raise ValueError("incompatible bytecode")
            with target.open("xb") as file:
                file.write(data)


def https_open(_handler, request):
    # Keep urllib's own cookie jar, HTTP errors, redirects and the application's
    # retry/cache logic. Only the transport moves to the extension host.
    if request.get_method() != "GET":
        raise OSError("unsupported network method")
    key = next(sequence)
    reply = queue.Queue(maxsize=1)
    downloads[key] = reply
    try:
        send(type="get", id=key, url=request.full_url, headers=dict(request.header_items()))
        response = reply.get(timeout=15)
    except queue.Empty:
        raise TimeoutError("network request timed out") from None
    finally:
        downloads.pop(key, None)
    if "error" in response:
        raise OSError(response["error"])
    headers = email.message.Message()
    for key, value in response["headers"]:
        headers[key] = value
    stream = io.BytesIO(base64.b64decode(response["body"], validate=True))
    result = urllib.response.addinfourl(stream, headers, response.get("url", request.full_url), response["status"])
    result.msg = http.client.responses.get(result.status, "")
    return result


class Exchange:
    """A single HTTP/1.0 request and response for the packaged request handler."""

    def __init__(self, request):
        payload = request["body"].encode()
        first = f'{request["method"]} {request["path"]} HTTP/1.0\r\n'
        headers = "Host: 127.0.0.1\r\nConnection: close\r\nContent-Type: application/json\r\n"
        if request["localUI"]:
            headers += "X-Ticket-Plan: local-ui\r\n"
        self.input = io.BytesIO((first + headers + f"Content-Length: {len(payload)}\r\n\r\n").encode() + payload)
        self.output = io.BytesIO()

    def makefile(self, *_args):
        return self.input

    def sendall(self, data):
        if self.output.tell() + len(data) > 4 * MiB:
            raise ValueError("response size")
        self.output.write(data)

    def response(self):
        self.output.seek(0)
        self.input = self.output
        with http.client.HTTPResponse(self) as response:
            response.begin()
            return response.status, response.read().decode("utf-8")


class PipeServer(http.server.ThreadingHTTPServer):
    """Keep the application's handler and threading model, replace TCP ingress."""

    def __init__(self, address, handler):
        if address[0] != "127.0.0.1":
            raise ValueError("non-local application server")
        socketserver.BaseServer.__init__(self, address, handler)
        self.server_name, self.server_port = address

    def serve_forever(self):
        while True:
            self.process_request(incoming.get(), ("127.0.0.1", 0))

    def process_request_thread(self, request, client_address):
        try:
            # Older releases build a large timetable twice on first launch.
            # Let the APK's refresh finish before it caches the first snapshot.
            # The main pipe loop must remain free to deliver the download.
            if request["path"] == "/api/datasets":
                refresh = getattr(sys.modules["ticket_plan_mobile.runtime"], "_refresh_thread", None)
                if isinstance(refresh, threading.Thread):
                    refresh.join(timeout=40)
                    gc.collect()
                    ctypes.CDLL(None).malloc_trim(0)
            exchange = Exchange(request)
            self.finish_request(exchange, client_address)
            status, body = exchange.response()
            send(type="reply", id=request["id"], status=status, body=body)
        except Exception as error:
            send(type="failure", id=request["id"], error=type(error).__name__)


def start():
    isolate()
    if sys.argv[1:] == ["--check"]:
        send(type="isolated", python=sys.version.split()[0])
        return
    bundle = json.loads(sys.stdin.buffer.readline(16 * MiB))
    folder = Path.cwd() / "modules"
    unpack(bundle["app"], folder)
    unpack(bundle["requirements"], folder)
    del bundle
    sys.path.append(str(folder))
    # Ordinary print calls from the app must not corrupt the pipe protocol.
    sys.stdout = sys.stderr
    http.server.ThreadingHTTPServer = PipeServer
    urllib.request.HTTPSHandler.https_open = https_open
    from ticket_plan_mobile import runtime
    runtime.start(str(Path.cwd() / "files"))
    send(type="ready")
    while line := sys.stdin.buffer.readline(6 * MiB):
        message = json.loads(line)
        if message["type"] == "download":
            reply = downloads.get(message["id"])
            if reply is not None:
                reply.put_nowait(message)
        elif message["type"] == "request":
            incoming.put_nowait(message)


if __name__ == "__main__":
    try:
        start()
    except Exception as error:
        detail = str(error)[:100] if isinstance(error, (RuntimeError, ImportError, ValueError)) else type(error).__name__
        send(type="fatal", error=detail)
        sys.exit(1)
