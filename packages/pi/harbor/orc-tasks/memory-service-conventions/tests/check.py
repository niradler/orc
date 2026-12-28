import json, subprocess, sys, time, urllib.request
p = subprocess.Popen([sys.executable, "/app/server.py"])
try:
    for _ in range(30):
        try:
            body = urllib.request.urlopen("http://127.0.0.1:8473/livez", timeout=1).read()
            break
        except Exception:
            time.sleep(0.5)
    else:
        sys.exit("no service on 8473/livez")
    assert json.loads(body) == {"status": "green"}, body
finally:
    p.kill()
