"""Make a small offline Chaquopy-shaped fixture using the packaged interpreter."""

import base64
import importlib.util
import io
import json
import marshal
import zipfile


def pack(module, source):
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w") as bundle:
        # Timestamp-based sourceless bytecode, matching the mobile layout.
        code = compile(source, module, "exec")
        bundle.writestr(module + ".pyc", importlib.util.MAGIC_NUMBER + bytes(12) + marshal.dumps(code))
    return base64.b64encode(data.getvalue()).decode()


handler = """
import json
import os
import socket
import threading
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from fixture_dependency import check

_community_data = True

def start(files_dir):
    assert 'HTTPS_PROXY' not in os.environ and 'PATH' not in os.environ
    if os.name == 'nt':
        for name in ('TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA'):
            assert Path(os.environ[name]) == Path.cwd()
        attempts = [lambda: (Path.cwd().parent / 'parent-only').read_bytes()]
    else:
        assert 'HOME' not in os.environ
        attempts = [lambda: Path('/etc/passwd').read_bytes(), socket.socket, lambda: os.kill(os.getpid(), 0)]
    for attempt in attempts:
        try:
            attempt()
        except PermissionError:
            continue
        raise AssertionError('the sandbox did not deny a restricted operation')
    scratch = Path(files_dir)
    scratch.mkdir()
    (scratch / 'saved.txt').write_text('data')
    timetable = {'metadata': {'source': 'community static GTFS'}, 'rows': [
        {'name': '北京西', 'value': [1, None, False, '符号 🛤', 'line\\nend']}
    ]}
    table = scratch / 'community-gtfs-latest.json'
    with table.open('w', encoding='utf-8') as stream:
        json.dump(timetable, stream, ensure_ascii=False, indent=2)

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            assert self.path == '/api/stations?dataset=trip.json'
            self.reply((scratch / 'saved.txt').read_bytes())

        def do_POST(self):
            assert self.headers['X-Ticket-Plan'] == 'local-ui'
            if self.path == '/api/community/refresh':
                encoded = table.read_bytes()
                assert encoded.isascii() and b'\\n' not in encoded
                assert json.loads(encoded) == timetable
                self.reply(b'updated')
                return
            assert self.path == '/api/live/estimate'
            (scratch / 'saved.txt').write_text('saved')
            for _ in range(2):
                with urllib.request.urlopen('https://kyfw.12306.cn/otn/leftTicket/init') as response:
                    check(response.read())
            self.reply(self.rfile.read(int(self.headers['content-length'])))

        def reply(self, content):
            self.send_response(200)
            self.send_header('Content-Length', str(len(content)))
            self.end_headers()
            self.wfile.write(content)

    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
"""

wsgi = """
import socket

def application(environ, start_response):
    assert environ['PATH_INFO'] == '/api/echo'
    assert environ['QUERY_STRING'] == 'sample=1'
    assert environ['REQUEST_METHOD'] in {'POST', 'PATCH'}
    try:
        socket.socket()
    except OSError:
        pass
    else:
        raise RuntimeError('unexpected socket access')
    data = environ['wsgi.input'].read()
    start_response('201 Created', [('Content-Type', 'application/json')])
    return [data]
"""

print(json.dumps({
    "app": pack("sample/runtime", handler),
    "wsgi": pack("demo/catalog_backend", wsgi),
    "requirements": pack("fixture_dependency", "def check(data): assert data == b'transport-ok'"),
}))
