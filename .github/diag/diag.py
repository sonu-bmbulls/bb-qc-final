"""Diagnostic driver: talks to a running BB YT Downloader exactly like its window does."""
import json, os, subprocess, sys, time, urllib.request, urllib.error

BASE = "http://127.0.0.1:47821"
OUT = os.path.abspath(sys.argv[1])
LABEL = sys.argv[2]
BIN = os.path.abspath(sys.argv[3])
SHORT = "https://www.youtube.com/watch?v=jNQXAC9IVRw"      # 19 s
LONG = "https://www.youtube.com/watch?v=aqz-KE-bpKQ"       # ~10 min, up to 4K
os.makedirs(OUT, exist_ok=True)


def api(path, body=None, timeout=200):
    req = urllib.request.Request(BASE + path, data=None if body is None else json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        return {"HTTPERR": e.code, "body": e.read().decode("utf-8", "replace")}
    except Exception as e:
        return {"EXC": repr(e)}


def probe(path):
    exe = os.path.join(BIN, "ffprobe" + (".exe" if os.name == "nt" else ""))
    try:
        p = subprocess.run([exe, "-v", "error", "-show_entries",
                            "stream=codec_type,codec_name,width,height:format=duration,size", "-of", "json", path],
                           capture_output=True, timeout=60)
        j = json.loads(p.stdout.decode() or "{}")
        return {"duration": j.get("format", {}).get("duration"), "size": j.get("format", {}).get("size"),
                "streams": [(s.get("codec_type"), s.get("codec_name"), s.get("height")) for s in j.get("streams", [])]}
    except Exception as e:
        return {"probe_error": repr(e)}


def job(name, body, limit=480):
    print(f"\n##### [{LABEL}] TEST {name}", flush=True)
    t0 = time.time()
    r = api("/api/download", body)
    print("start ->", r, flush=True)
    if "HTTPERR" in r or "EXC" in r:
        return
    last = None
    while True:
        j = api("/api/job", timeout=20)
        key = (j.get("state"), j.get("message"))
        if key != last:
            print(f"  {time.time() - t0:6.1f}s  {j.get('state')}  {j.get('percent')}%  {j.get('message')}  {j.get('error') or ''}", flush=True)
            last = key
        if j.get("state") in ("done", "error", "cancelled", "idle"):
            break
        if time.time() - t0 > limit:
            print(f"  TIMEOUT after {limit}s at {j.get('percent')}% ({j.get('message')}) -> cancelling", flush=True)
            api("/api/cancel", {})
            time.sleep(3)
            break
        time.sleep(1)
    f = j.get("file")
    print(f"  RESULT {name}: state={j.get('state')} file={os.path.basename(f) if f else None} "
          f"probe={probe(f) if f and os.path.exists(f) else None} took={time.time() - t0:.0f}s", flush=True)
    api("/api/reset", {})


for _ in range(60):
    s = api("/api/state", timeout=5)
    if s.get("app"):
        break
    time.sleep(1)
for _ in range(120):
    s = api("/api/state", timeout=5)
    if s.get("update") != "checking":
        break
    time.sleep(1)
print(f"[{LABEL}] state:", s, flush=True)

info_s = api("/api/info", {"url": SHORT})
print("info short:", {k: info_s.get(k) for k in ("title", "duration", "heights", "HTTPERR", "body", "EXC")}, flush=True)
info_l = api("/api/info", {"url": LONG})
print("info long:", {k: info_l.get(k) for k in ("title", "duration", "heights", "HTTPERR", "body", "EXC")}, flush=True)

common_s = {"url": SHORT, "heights": info_s.get("heights") or [], "duration": info_s.get("duration") or 0, "folder": OUT}
common_l = {"url": LONG, "heights": info_l.get("heights") or [], "duration": info_l.get("duration") or 0, "folder": OUT}
only = os.environ.get("DIAG_ONLY", "").split(",") if os.environ.get("DIAG_ONLY") else None
tests = [
    ("A full video (no clip)", dict(common_s, mode="video", height=720, premiere=True, clip=False)),
    ("B clip video 1080 premiere", dict(common_l, mode="video", height=1080, premiere=True, clip=True, start="1:00", end="1:10")),
    ("C clip video 1080 no-premiere", dict(common_l, mode="video", height=1080, premiere=False, clip=True, start="1:00", end="1:10")),
    ("D clip audio mp3", dict(common_l, mode="audio", height=1080, premiere=True, clip=True, start="1:00", end="1:10")),
    ("E clip video 4K premiere", dict(common_l, mode="video", height=2160, premiere=True, clip=True, start="5:00", end="5:08")),
]
for name, body in tests:
    if only and name[0] not in only:
        continue
    job(name, body)
