"""Real conversion test, used by the build workflow on the finished Windows / Mac app.

Start the app with  --no-window , then run:
    python tests/e2e_convert.py <folder with ffmpeg + ffprobe>

Makes 40 small video / audio files (plus one with no sound) with the app's own
ffmpeg, asks the app to turn the whole folder into MP3 through the same calls its
window makes, and fails (exit 1) unless every MP3 comes out with the right length.
"""
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

BASE = "http://127.0.0.1:47822"
BIN = os.path.abspath(sys.argv[1])
EXE = ".exe" if os.name == "nt" else ""
FF, FP = os.path.join(BIN, "ffmpeg" + EXE), os.path.join(BIN, "ffprobe" + EXE)
WORK = tempfile.mkdtemp(prefix="bbmp3-")
SRC, OUT = os.path.join(WORK, "src"), os.path.join(WORK, "out")
os.makedirs(os.path.join(SRC, "sub folder"))


def api(path, body=None, timeout=60):
    req = urllib.request.Request(BASE + path, data=None if body is None else json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        return {"HTTPERR": e.code, "body": e.read().decode("utf-8", "replace")}


def make(path, seconds, video=False, audio=True):
    args = [FF, "-hide_banner", "-loglevel", "error", "-y"]
    if video:
        args += ["-f", "lavfi", "-i", f"testsrc2=s=320x180:r=15:d={seconds}"]
    if audio:
        args += ["-f", "lavfi", "-i", f"sine=f=440:d={seconds}"]
    if video:
        args += ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"]
    subprocess.run(args + [path], check=True, timeout=120)


def duration(path):
    p = subprocess.run([FP, "-v", "error", "-show_entries", "format=duration", "-of", "json", path],
                       capture_output=True, timeout=60)
    return float(json.loads(p.stdout.decode() or "{}").get("format", {}).get("duration") or 0)


want = {}
for i in range(36):
    make(os.path.join(SRC, f"clip {i:02d}.wav"), 2)
    want[f"clip {i:02d}.mp3"] = 2
make(os.path.join(SRC, "video one.mp4"), 4, video=True); want["video one.mp3"] = 4
make(os.path.join(SRC, "sub folder", "video two.mov"), 3, video=True); want["video two.mp3"] = 3
make(os.path.join(SRC, "music.m4a"), 5); want["music.mp3"] = 5
make(os.path.join(SRC, "ünïcode näme.mkv"), 3, video=True); want["ünïcode näme.mp3"] = 3
make(os.path.join(SRC, "no sound.mp4"), 2, video=True, audio=False)      # must be reported, not crash

for _ in range(60):
    try:
        s = api("/api/state", timeout=5)
        if s.get("app"):
            break
    except Exception:
        pass
    time.sleep(1)
print("app state:", {k: s.get(k) for k in ("version", "workers", "problem")}, flush=True)

ok = True
r = api("/api/settings", {"folder": OUT, "quality": 320, "beside": False})
r = api("/api/add", {"paths": [SRC]})
print("added:", r.get("added"), "skipped:", r.get("skipped"), flush=True)
ok &= r.get("added") == 41
r = api("/api/start", {"quality": 320, "beside": False})
if "HTTPERR" in r:
    print("FAIL app refused to start:", r); sys.exit(1)
t0 = time.time()
while True:
    s = api("/api/state", timeout=20)
    if not s.get("running"):
        break
    if time.time() - t0 > 600:
        print("FAIL stuck at", s.get("percent"), s.get("counts")); sys.exit(1)
    time.sleep(0.5)
c = s["counts"]
print(f"finished in {time.time() - t0:.0f}s:", c, flush=True)
ok &= c["done"] == 40 and c["error"] == 1 and c["waiting"] == 0
errs = [i for i in s["rows"] if i["state"] == "error"]
print("reported problem:", [(i["name"], i["error"]) for i in errs], flush=True)
ok &= len(errs) == 1 and errs[0]["name"] == "no sound.mp4" and "no sound" in errs[0]["error"]
got = sorted(os.listdir(OUT))
ok &= got == sorted(want)
for name, secs in want.items():
    p = os.path.join(OUT, name)
    d = duration(p) if os.path.exists(p) else -1
    if abs(d - secs) > 0.5:
        print(f"FAIL {name}: length {d:.1f}s, wanted {secs}s"); ok = False
print("PASS all 40 MP3 files have the right length" if ok else "FAIL", flush=True)
sys.exit(0 if ok and not s.get("problem") else 1)
