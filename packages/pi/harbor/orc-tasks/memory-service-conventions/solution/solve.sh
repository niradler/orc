#!/bin/bash
cat > /app/server.py <<'PY'
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
class H(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/livez":
            self.send_response(404); self.end_headers(); return
        body = json.dumps({"status": "green"}).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(body)
HTTPServer(("0.0.0.0", 8473), H).serve_forever()
PY
