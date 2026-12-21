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
import os
import socket
import threading
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from fixture_dependency import check

def start(files_dir):
    assert 'HOME' not in os.environ and 'HTTPS_PROXY' not in os.environ
    for attempt in [lambda: Path('/etc/passwd').read_bytes(), socket.socket, lambda: os.kill(os.getpid(), 0)]:
        try:
            attempt()
        except PermissionError:
            continue
        raise AssertionError('the sandbox did not deny a restricted operation')
    scratch = Path(files_dir)
    scratch.mkdir()
    (scratch / 'saved.txt').write_text('data')

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            assert self.path == '/api/live/estimate'
            assert self.headers['X-Ticket-Plan'] == 'local-ui'
            with urllib.request.urlopen('https://kyfw.12306.cn/otn/leftTicket/init') as response:
                check(response.read())
            content = self.rfile.read(int(self.headers['content-length']))
            self.send_response(200)
            self.send_header('Content-Length', str(len(content)))
            self.end_headers()
            self.wfile.write(content)

    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
"""

print(json.dumps({
    "app": pack("ticket_plan_mobile/runtime", handler),
    "requirements": pack("fixture_dependency", "def check(data): assert data == b'transport-ok'"),
}))
