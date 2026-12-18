# TechEmpower-style tests on the standard library: /plaintext, /json, /db (SQLite world.db, one connection
# per server thread). python3 server.py [port]
import json
import random
import sqlite3
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

local = threading.local()

def conn():
    if not hasattr(local, 'db'):
        local.db = sqlite3.connect('file:world.db?mode=ro', uri=True)
    return local.db

class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def send(self, body, ctype):
        self.send_response(200)
        self.send_header('content-type', ctype)
        self.send_header('content-length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == '/plaintext':
            self.send(b'Hello, World!', 'text/plain')
        elif self.path == '/json':
            self.send(json.dumps({'message': 'Hello, World!'}, separators=(',', ':')).encode(), 'application/json')
        elif self.path == '/db':
            i, n = conn().execute('SELECT id, randomNumber FROM World WHERE id = ?', (random.randint(1, 10000),)).fetchone()
            self.send(json.dumps({'id': i, 'randomNumber': n}, separators=(',', ':')).encode(), 'application/json')
        else:
            self.send_error(404)

    def log_message(self, *a):
        pass

port = int(sys.argv[1]) if len(sys.argv) > 1 else 8080
print(f'listening on http://localhost:{port}', flush=True)
ThreadingHTTPServer(('127.0.0.1', port), Handler).serve_forever()
