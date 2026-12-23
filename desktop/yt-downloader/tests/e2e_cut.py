"""Real cut test, used by the build workflow on the finished Windows / Mac app.

Start the app with  BB_ALLOW_ANY_URL=1  and  --no-window , then run:
    python tests/e2e_cut.py <folder with ffmpeg + ffprobe>

It makes a 40-second test video with the app's own ffmpeg, serves it on this
computer, and asks the app (through the same calls its window makes) for:
  1. a 10-second part as video      2. a 10-second part as MP3      3. the full video
Fails (exit 1) unless every file comes out with the right length. No YouTube needed.
"""
import functools
import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

BASE = "http://127.0.0.1:47821"
BIN = os.path.abspath(sys.argv[1])
EXE = ".exe" if os.name == "nt" else ""
WORK = tempfile.mkdtemp(prefix="bbcut-")
SRC, OUT = os.path.join(WORK, "src"), os.path.join(WORK, "out")
os.makedirs(SRC), os.makedirs(OUT)


def api(path, body=None, timeout=120):
    req = urllib.request.Request(BASE + path, data=None if body is None else json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        return {"HTTPERR": e.code, "body": e.read().decode("utf-8", "replace")}


def duration(path):
    p = subprocess.run([os.path.join(BIN, "ffprobe" + EXE), "-v", "error", "-show_entries", "format=duration",
                        "-of", "json", path], capture_output=True, timeout=60)
    return float(json.loads(p.stdout.decode() or "{}").get("format", {}).get("duration") or 0)


def job(name, body, want):
    r = api("/api/download", body)
    if "HTTPERR" in r:
        return fail(name, f"app refused: {r}")
    t0 = time.time()
    while True:
        j = api("/api/job", timeout=20)
        if j.get("state") in ("done", "error", "cancelled", "idle"):
            break
        if time.time() - t0 > 300:
            api("/api/cancel", {})
            return fail(name, f"stuck at {j.get('percent')}% ({j.get('message')})")
        time.sleep(0.5)
    api("/api/reset", {})
    f = j.get("file") or ""
    if j.get("state") != "done" or not os.path.exists(f):
        return fail(name, f"state={j.get('state')} error={j.get('error')}")
    d = duration(f)
    if abs(d - want) > 1.0:
        return fail(name, f"length {d:.1f}s, wanted {want}s ({os.path.basename(f)})")
    print(f"PASS {name}: {os.path.basename(f)}  {d:.1f}s  in {time.time() - t0:.0f}s", flush=True)
    return True


def fail(name, why):
    print(f"FAIL {name}: {why}", flush=True)
    return False


subprocess.run([os.path.join(BIN, "ffmpeg" + EXE), "-hide_banner", "-loglevel", "error", "-y",
                "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=40", "-f", "lavfi", "-i", "sine=f=440:d=40",
                "-c:v", "libx264", "-preset", "ultrafast", "-g", "150", "-pix_fmt", "yuv420p", "-c:a", "aac",
                "-movflags", "+faststart", os.path.join(SRC, "cuttest.mp4")], check=True, timeout=300)
handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=SRC)
handler.log_message = lambda *a: None
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 8765), handler)
srv.handle_error = lambda *a: None      # ffmpeg closes connections early when it has its part; not an error
threading.Thread(target=srv.serve_forever, daemon=True).start()

for _ in range(90):
    try:
        s = api("/api/state", timeout=5)
        if s.get("app") and s.get("update") != "checking":
            break
    except Exception:
        pass
    time.sleep(1)
print("app state:", {k: s.get(k) for k in ("version", "ytdlp", "encoder", "update", "problem")}, flush=True)

common = {"url": "http://127.0.0.1:8765/cuttest.mp4", "heights": [720], "height": 1080, "duration": 40, "folder": OUT}
results = [
    job("part as video (0:10-0:20)", dict(common, mode="video", premiere=True, clip=True, start="0:10", end="0:20"), 10),
    job("part as MP3 (0:05-0:15)", dict(common, mode="audio", premiere=True, clip=True, start="0:05", end="0:15"), 10),
    job("full video", dict(common, mode="video", premiere=True, clip=False), 40),
]
sys.exit(0 if all(results) and not s.get("problem") else 1)
