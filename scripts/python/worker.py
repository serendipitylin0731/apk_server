"""Run a Chaquopy HTTP application over pipes without opening a host port."""

import base64
import ctypes
import email.message
import gc
import http.client
import http.server
import importlib
import importlib.util
import io
import itertools
import json
import os
from pathlib import Path, PurePosixPath
import queue
import socket
import socketserver
import sys
import threading
import time
import urllib.request
import urllib.response
import zipfile

if os.name == "nt":
    import win_sandbox
else:
    import resource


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
    threading.stack_size(1024 * 1024)
    time.localtime()
    if os.name == "nt":
        try:
            win_sandbox.lockdown()
        except Exception:
            raise RuntimeError("isolation windows") from None
        return
    budget = int(os.environ.pop("APK_PREVIEW_MEMORY_BYTES"))
    if budget <= 0:
        raise RuntimeError("isolation memory budget")
    for kind, limit in (
        (resource.RLIMIT_AS, budget), (resource.RLIMIT_FSIZE, 24 * MiB),
        (resource.RLIMIT_NOFILE, 64), (resource.RLIMIT_CPU, 180), (resource.RLIMIT_CORE, 0),
    ):
        resource.setrlimit(kind, (limit, limit))
    os.umask(0o077)
    if os.environ.get("LD_PRELOAD") == "/proc/self/fd/3":
        os.close(3)
    os.nice(15)
    os.sched_setaffinity(0, {min(os.sched_getaffinity(0))})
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
            if (name.is_absolute() or ".." in name.parts or "\\" in info.filename or ":" in info.filename or
                    (os.name == "nt" and any(os.path.isreserved(part) for part in name.parts)) or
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


class HostHTTPSHandler(urllib.request.HTTPSHandler):
    # HTTPS and certificate validation are handled by the host. Initializing a
    # second SSL context here would require access to Windows certificate stores.
    def __init__(self, debuglevel=0):
        urllib.request.AbstractHTTPHandler.__init__(self, debuglevel)

    https_open = https_open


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

    rail_runtime = None
    ready = threading.Event()

    def __init__(self, address, handler):
        if address[0] not in ("127.0.0.1", "localhost", "::1"):
            raise ValueError("non-local application server")
        socketserver.BaseServer.__init__(self, address, handler)
        self.server_name, self.server_port = address
        self.timetable_lock = threading.Lock()

    def serve_forever(self, poll_interval=0.5):
        self.ready.set()
        while True:
            self.process_request(incoming.get(), ("127.0.0.1", 0))

    def prepare_timetable(self, runtime, manual):
        # The legacy APK refreshes at startup, then loads the same large JSON
        # to list its datasets. Keep the main pipe loop free for its download.
        refresh = getattr(runtime, "_refresh_thread", None)
        if isinstance(refresh, threading.Thread):
            refresh.join(timeout=40)
            if refresh.is_alive():
                raise TimeoutError("timetable refresh")
        if manual or refresh is not None:
            gc.collect()
            if os.name != "nt":
                ctypes.CDLL(None).malloc_trim(0)

    def process_request_thread(self, request, client_address):
        try:
            exchange = Exchange(request)
            route = request["path"].partition("?")[0]
            runtime = self.rail_runtime
            if (getattr(runtime, "_community_data", None) is not None and
                    route in {"/api/datasets", "/api/stations", "/api/community/refresh"}):
                with self.timetable_lock:
                    self.prepare_timetable(runtime, route == "/api/community/refresh")
                    self.finish_request(exchange, client_address)
            else:
                self.finish_request(exchange, client_address)
            status, body = exchange.response()
            send(type="reply", id=request["id"], status=status, body=body)
        except Exception as error:
            send(type="failure", id=request["id"], error=type(error).__name__)


def compact_timetable_json():
    # The older APK writes pretty-printed UTF-8. json.load then allocates
    # several full copies while decoding and normalizing newlines on Windows.
    # Compact, ASCII-escaped JSON retains every value and fits a one-byte str.
    original = json.dump

    def write(document, stream, *args, **options):
        metadata = document.get("metadata") if isinstance(document, dict) else None
        if isinstance(metadata, dict) and metadata.get("source") == "community static GTFS":
            options.update(ensure_ascii=True, indent=None, separators=(",", ":"))
        return original(document, stream, *args, **options)

    json.dump = write


def handle_wsgi(application, message):
    """Serve one bounded JSON or text request without binding a socket."""
    body = message["body"].encode("utf-8")
    path, _, query = message["path"].partition("?")
    environ = {
        "REQUEST_METHOD": message["method"], "SCRIPT_NAME": "", "PATH_INFO": path,
        "QUERY_STRING": query, "SERVER_NAME": "127.0.0.1", "SERVER_PORT": "80",
        "SERVER_PROTOCOL": "HTTP/1.0", "HTTP_HOST": "127.0.0.1",
        "CONTENT_TYPE": "application/json", "CONTENT_LENGTH": str(len(body)),
        "wsgi.version": (1, 0), "wsgi.url_scheme": "http", "wsgi.input": io.BytesIO(body),
        "wsgi.errors": sys.stderr, "wsgi.multithread": False,
        "wsgi.multiprocess": False, "wsgi.run_once": False,
    }
    output = io.BytesIO()
    status = None

    def write(chunk):
        if status is None or not isinstance(chunk, bytes) or output.tell() + len(chunk) > 4 * MiB:
            raise ValueError("response size or type")
        output.write(chunk)

    def start_response(line, _headers, exc_info=None):
        nonlocal status
        if exc_info and output.tell():
            raise exc_info[1].with_traceback(exc_info[2])
        if status is not None and not exc_info:
            raise ValueError("duplicate response")
        status = int(line.split(" ", 1)[0])
        return write

    try:
        response = application(environ, start_response)
        try:
            for chunk in response:
                write(chunk)
        finally:
            if hasattr(response, "close"):
                response.close()
        if not status or not 200 <= status <= 599:
            raise ValueError("response status")
        send(type="reply", id=message["id"], status=status, body=output.getvalue().decode("utf-8"))
    except Exception as error:
        send(type="failure", id=message["id"], error=type(error).__name__)


def start():
    isolate()
    if sys.argv[1:] == ["--check"]:
        send(type="isolated", python=sys.version.split()[0])
        return
    bundle = json.loads(sys.stdin.buffer.readline(16 * MiB))
    folder = Path.cwd() / "modules"
    module, mode = bundle["module"], bundle["mode"]
    rail = bundle.get("rail") is True
    parts = module.split(".")
    if (not 1 <= len(parts) <= 9 or not all(s.isascii() and s.isidentifier() and len(s) <= 63 for s in parts)
            or parts[-1] == "__init__" or (rail and (parts[-1] != "runtime" or mode != "http"))
            or mode not in {"http", "wsgi"}):
        raise ValueError("invalid application entry")
    unpack(bundle["app"], folder)
    target = folder.joinpath(*parts)
    if not any(target.with_suffix(ext).is_file() for ext in (".py", ".pyc")):
        raise ValueError("missing application entry")
    if bundle["requirements"]:
        unpack(bundle["requirements"], folder)
    del bundle
    sys.path.append(str(folder))
    # Ordinary print calls from the app must not corrupt the pipe protocol.
    sys.stdout = sys.stderr
    http.server.ThreadingHTTPServer = PipeServer
    http.server.HTTPServer = PipeServer
    if rail:
        urllib.request.HTTPSHandler = HostHTTPSHandler
    runtime = importlib.import_module(module)
    if not Path(runtime.__file__).is_relative_to(folder):
        raise ValueError("invalid module origin")
    application = None
    if mode == "wsgi":
        application = getattr(runtime, "application", None) or getattr(runtime, "app", None)
        if not callable(application):
            raise ValueError("missing WSGI application")
    elif rail:
        PipeServer.rail_runtime = runtime
        if hasattr(runtime, "_community_data"):
            compact_timetable_json()
        runtime.start(str(Path.cwd() / "files"))
    else:
        start_app = runtime.start
        args = (str(Path.cwd() / "files"),) if start_app.__code__.co_argcount else ()
        threading.Thread(target=start_app, args=args, daemon=True).start()
        if not PipeServer.ready.wait(timeout=8):
            raise RuntimeError("no local HTTP server")
    send(type="ready")
    while line := sys.stdin.buffer.readline(6 * MiB):
        message = json.loads(line)
        if message["type"] == "download":
            reply = downloads.get(message["id"])
            if reply is not None:
                reply.put_nowait(message)
        elif message["type"] == "request":
            if application is not None:
                handle_wsgi(application, message)
            else:
                incoming.put_nowait(message)


if __name__ == "__main__":
    try:
        start()
    except Exception as error:
        detail = str(error)[:100] if isinstance(error, (RuntimeError, ImportError, ValueError)) else type(error).__name__
        send(type="fatal", error=detail)
        sys.exit(1)
