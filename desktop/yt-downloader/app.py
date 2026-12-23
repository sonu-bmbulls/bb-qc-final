"""
BB YT Downloader — local desktop tool for BB Studio.

How it works
------------
* A tiny web server runs on 127.0.0.1 (never reachable from outside the PC).
* The UI (ui.html) opens in its own window, so it looks like a normal program:
  Windows → an Edge "app" window;  Mac → a native window (pywebview / WebKit).
* YouTube downloading is yt-dlp running INSIDE this app (`app --run-yt-dlp …`),
  not a separate yt-dlp.exe. That keeps every program the editor runs signable
  by us (Windows Smart App Control / macOS Gatekeeper). The app updates yt-dlp
  on every launch by fetching the official yt-dlp zip into the user's data folder.
* Other heavy work uses the bundled tools in ./bin:
    ffmpeg   – merges / cuts / converts
    ffprobe  – reads codecs
    deno     – JS runtime yt-dlp needs for YouTube since Nov 2025
  (.exe on Windows; plain binaries inside the .app on Mac)
* Closing the window stops the program.

Run from source:  python app.py      (tools are looked up in ./bin, then PATH)
"""

import errno
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import traceback
import ssl
import urllib.request
import zipfile
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

APP_NAME = "BB YT Downloader"
VERSION = "1.1.0"
PORT = 47821
IS_WIN = os.name == "nt"
IS_MAC = sys.platform == "darwin"
NO_WINDOW = 0x08000000 if IS_WIN else 0  # CREATE_NO_WINDOW


# ── paths ────────────────────────────────────────────────────────────────────
def app_dir():
    if getattr(sys, "frozen", False):
        return os.path.dirname(sys.executable)
    return os.path.dirname(os.path.abspath(__file__))


def res_dir():
    return getattr(sys, "_MEIPASS", app_dir())


BIN = os.path.join(app_dir(), "bin")


def tool(name):
    p = os.path.join(BIN, name + (".exe" if IS_WIN else ""))
    if os.path.exists(p):
        return p
    return shutil.which(name) or p


def data_dir():
    if IS_WIN:
        base = os.environ.get("APPDATA")
    elif IS_MAC:
        base = os.path.expanduser("~/Library/Application Support")
    else:
        base = os.path.expanduser("~/.config")
    d = os.path.join(base or os.path.expanduser("~"), "BB Studio")
    os.makedirs(d, exist_ok=True)
    return d


SETTINGS_FILE = os.path.join(data_dir(), "yt-downloader.json")
ENGINE_ZIP = os.path.join(data_dir(), "engine", "yt-dlp.zip")   # auto-updated yt-dlp
LOG_FILE = os.path.join(data_dir(), "yt-downloader.log")


def log(*parts):
    try:
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(time.strftime("%Y-%m-%d %H:%M:%S ") + " ".join(str(p) for p in parts) + "\n")
    except OSError:
        pass


def default_folder():
    home = os.path.expanduser("~")
    return os.path.join(home, "Downloads", "BB Studio")


def load_settings():
    try:
        with open(SETTINGS_FILE, encoding="utf-8") as f:
            s = json.load(f)
    except (OSError, ValueError):
        s = {}
    s.setdefault("folder", default_folder())
    return s


def save_settings(s):
    try:
        with open(SETTINGS_FILE, "w", encoding="utf-8") as f:
            json.dump(s, f, indent=2)
    except OSError:
        pass


SETTINGS = load_settings()


# ── subprocess helpers ───────────────────────────────────────────────────────
def child_env():
    env = dict(os.environ)
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    # make the bundled ffmpeg/deno visible to yt-dlp as well
    env["PATH"] = BIN + os.pathsep + env.get("PATH", "")
    return env


def popen(args, **kw):
    return subprocess.Popen(
        args,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        creationflags=NO_WINDOW,
        env=child_env(),
        start_new_session=not IS_WIN,  # own process group → cancel kills ffmpeg too
        **kw,
    )


def run(args, timeout=None):
    p = subprocess.run(
        args,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        creationflags=NO_WINDOW,
        env=child_env(),
        timeout=timeout,
    )
    return p.returncode, p.stdout.decode("utf-8", "replace"), p.stderr.decode("utf-8", "replace")


def iter_lines(stream):
    """Yield lines split on \\n OR \\r (ffmpeg redraws its progress with \\r)."""
    buf = b""
    while True:
        chunk = stream.read1(4096) if hasattr(stream, "read1") else stream.read(1)
        if not chunk:
            break
        buf += chunk
        parts = re.split(rb"[\r\n]", buf)
        buf = parts.pop()
        for p in parts:
            if p:
                yield p.decode("utf-8", "replace").rstrip()
    if buf:
        yield buf.decode("utf-8", "replace").rstrip()


def kill_tree(proc):
    if not proc or proc.poll() is not None:
        return
    try:
        if IS_WIN:
            subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                           capture_output=True, creationflags=NO_WINDOW)
        else:
            import signal
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                proc.kill()
    except Exception:
        pass


def self_cmd():
    """Command that starts this same app (the signed .exe / .app, or app.py in dev)."""
    if getattr(sys, "frozen", False):
        return [sys.executable]
    return [sys.executable, os.path.abspath(__file__)]


def ytdlp_base():
    args = self_cmd() + ["--run-yt-dlp", "--no-colors", "--no-playlist", "--encoding", "utf-8"]
    deno = tool("deno")
    if os.path.exists(deno):
        args += ["--js-runtimes", f"deno:{deno}"]
    return args


# ── time helpers ─────────────────────────────────────────────────────────────
def parse_ts(s):
    """'1:20' / '01:02:03' / '80' / '1.20' → seconds (float) or None."""
    s = (s or "").strip()
    if re.fullmatch(r"\d+\.\d{2}", s):  # "1.20" typed instead of "1:20"
        s = s.replace(".", ":")
    if not s:
        return None
    if not re.fullmatch(r"\d+(:\d{1,2}){0,2}", s):
        raise ValueError(s)
    parts = [int(p) for p in s.split(":")]
    sec = 0
    for p in parts:
        sec = sec * 60 + p
    return float(sec)


def fmt_ts(sec, sep=":"):
    sec = int(round(sec))
    h, m, s = sec // 3600, (sec % 3600) // 60, sec % 60
    return f"{h}{sep}{m:02d}{sep}{s:02d}" if h else f"{m}{sep}{s:02d}"


def hms_to_sec(t):
    h, m, s = t.split(":")
    return int(h) * 3600 + int(m) * 60 + float(s)


# ── friendly errors ──────────────────────────────────────────────────────────
BLOCKED_MSG = (
    ("Windows security (Smart App Control) is blocking the video tool inside this app, "
     "so downloads can't be finished on this PC. Please tell the BB team.")
    if IS_WIN else
    ("Your Mac's security is blocking the video tool inside this app, so downloads can't be "
     "finished. Close the app, open it again, and if this message comes back tell the BB team."))
MISSING_MSG = ("A part of this app is missing or damaged. Please download BB YT Downloader again "
               "from the BB Studio website and install it over this one.")
BOT_MSG = ("YouTube is asking this internet connection to prove it is not a robot, so it is not "
           "giving the video right now. Try a different internet connection (for example a phone "
           "hotspot), or try again later. If it keeps happening, tell the BB team.")


def friendly_error(text):
    t = (text or "").lower()
    if "application control policy" in t or "winerror 4551" in t or "winerror 1260" in t:
        return BLOCKED_MSG
    if "ffmpeg is not installed" in t or "ffmpeg not found" in t or "ffprobe and ffmpeg not found" in t:
        return tools_problem(recheck=True) or MISSING_MSG
    if "unsupported url" in t or "is not a valid url" in t:
        return "This doesn't look like a YouTube link. Copy the link again and paste it here."
    if "private video" in t:
        return "This video is private, so it can't be downloaded."
    if "video unavailable" in t or "has been removed" in t:
        return "This video isn't available on YouTube (it was removed or blocked)."
    if "sign in to confirm your age" in t or "age-restricted" in t:
        return "This video is age-restricted (18+), so it can't be downloaded."
    if "sign in to confirm" in t or "not a bot" in t:
        return BOT_MSG
    if "members-only" in t or "join this channel" in t:
        return "This is a members-only video, so it can't be downloaded."
    if "live event" in t or "is live" in t or "premieres in" in t:
        return "This live stream or premiere is still running. Try again after it ends."
    if "getaddrinfo" in t or "network" in t or "timed out" in t or "connection" in t:
        return "There seems to be an internet problem. Check your connection and try again."
    if "no space left" in t or "disk full" in t:
        return "Your computer is out of storage space. Delete some files and try again."
    if "permission denied" in t or "access is denied" in t:
        return "Can't save files in this folder. Click 'Change folder' and pick another one."
    return "Something went wrong. Please try again. If it still fails, tell the BB team."


def last_error_line(lines):
    for ln in reversed(lines):
        if "ERROR" in ln:
            return ln
    return "\n".join(lines[-5:])


# ── are the bundled tools allowed to run? ────────────────────────────────────
# On 2026-12-19 an editor's Windows blocked the bundled ffmpeg.exe ("Application
# Control policy", WinError 4551). yt-dlp then reported "ffmpeg is not installed"
# and the app only said "Something went wrong". So: test the tools ourselves, say
# plainly what is wrong, and refuse a download BEFORE it wastes 15 minutes.
_BLOCKED_WINERRORS = (4551,   # ERROR_SYSTEM_INTEGRITY_POLICY_VIOLATION (Smart App Control / WDAC)
                      1260,   # ERROR_ACCESS_DISABLED_BY_POLICY (AppLocker / group policy)
                      225,    # ERROR_VIRUS_INFECTED (antivirus quarantined it)
                      5)      # ERROR_ACCESS_DENIED


def check_tool(name):
    """'ok' | 'blocked' (the computer's security refused to start it) | 'missing' | 'broken'"""
    path = tool(name)
    try:
        code, _, _ = run([path, "--version" if name == "deno" else "-version"], timeout=25)
    except FileNotFoundError:
        return "missing"
    except OSError as e:
        log("tool cannot start", name, path, repr(e))
        if getattr(e, "winerror", None) in _BLOCKED_WINERRORS or e.errno in (errno.EACCES, errno.EPERM):
            return "blocked"
        return "broken"
    except subprocess.TimeoutExpired:
        return "broken"
    if code == 0:
        return "ok"
    log("tool exits with", name, code)
    return "blocked" if (IS_MAC and code in (-9, 137)) else "broken"   # macOS kills blocked binaries


def check_tools():
    STATE["tools"] = {name: check_tool(name) for name in ("ffmpeg", "ffprobe")}
    log("tools", STATE["tools"])
    return STATE["tools"]


def tools_problem(recheck=False):
    """Plain-English reason the app cannot finish downloads, or None when all is well."""
    tools = STATE.get("tools") or {}
    if not tools or (recheck and any(v != "ok" for v in tools.values())):
        tools = check_tools()          # a block can be lifted while the app is open
    bad = set(tools.values()) - {"ok"}
    if not bad:
        return None
    return BLOCKED_MSG if "blocked" in bad else MISSING_MSG


# ── background: yt-dlp self update + encoder detection ───────────────────────
STATE = {"update": "checking", "ytdlp_version": "", "encoder": "libx264", "tools": {}}
UPDATE_DONE = threading.Event()


def ssl_context():
    try:
        import certifi  # bundled: frozen Python on Mac has no system certificates
        return ssl.create_default_context(cafile=certifi.where())
    except Exception:
        return ssl.create_default_context()


def _ver(v):
    return tuple(int(x) for x in re.findall(r"\d+", v or ""))


def engine_version():
    code, out, err = run(self_cmd() + ["--run-yt-dlp", "--version"], timeout=60)
    v = out.strip().splitlines()[-1] if out.strip() else ""
    return v if code == 0 and _ver(v) else ""


def _sha256(path):
    import hashlib
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _get(url, timeout=60):
    req = urllib.request.Request(url, headers={"User-Agent": APP_NAME})
    return urllib.request.urlopen(req, timeout=timeout, context=ssl_context())


YTDLP_LATEST = "https://github.com/yt-dlp/yt-dlp/releases/latest/download/"


def update_engine():
    """Keep yt-dlp fresh (YouTube changes often). Reads yt-dlp's tiny checksum
    file; only when it changed does it download the official yt-dlp zip (Python
    code, not a program) and switch to it if it is newer and works."""
    try:
        current = engine_version()
        with _get(YTDLP_LATEST + "SHA2-256SUMS", timeout=20) as r:
            sums = r.read().decode("utf-8", "replace")
        m = re.search(r"^([0-9a-f]{64})\s+\*?yt-dlp$", sums, re.M)
        latest_sha = m.group(1) if m else ""
        have_sha = _sha256(ENGINE_ZIP) if os.path.isfile(ENGINE_ZIP) else ""
        log("engine", current, "latest sha", latest_sha[:12], "have", have_sha[:12])
        if latest_sha and latest_sha != have_sha:
            os.makedirs(os.path.dirname(ENGINE_ZIP), exist_ok=True)
            tmp = ENGINE_ZIP + ".download"
            with _get(YTDLP_LATEST + "yt-dlp", timeout=180) as r, open(tmp, "wb") as f:
                shutil.copyfileobj(r, f)
            if _sha256(tmp) != latest_sha:
                raise RuntimeError("engine download corrupted")
            with zipfile.ZipFile(tmp) as z:
                vm = re.search(r"__version__\s*=\s*['\"]([^'\"]+)", z.read("yt_dlp/version.py").decode())
            new_ver = vm.group(1) if vm else ""
            if _ver(new_ver) >= _ver(current):
                backup = ENGINE_ZIP + ".old"
                if os.path.exists(ENGINE_ZIP):
                    os.replace(ENGINE_ZIP, backup)
                os.replace(tmp, ENGINE_ZIP)
                ok = engine_version()
                if ok:
                    current = ok
                    _rm(backup)
                else:                                    # broken update → roll back
                    log("new engine failed, rolling back")
                    _rm(ENGINE_ZIP)
                    if os.path.exists(backup):
                        os.replace(backup, ENGINE_ZIP)
            else:
                _rm(tmp)
        STATE["ytdlp_version"] = current
        STATE["update"] = "ok" if current else "failed"
    except Exception as e:
        log("engine update failed", e)
        STATE["ytdlp_version"] = STATE["ytdlp_version"] or engine_version()
        STATE["update"] = "failed"
    finally:
        UPDATE_DONE.set()


def run_ytdlp_cli(args):
    """`app --run-yt-dlp …` → behave exactly like the yt-dlp command line."""
    for fd, name in ((1, "stdout"), (2, "stderr")):
        if getattr(sys, name, None) is None:   # windowed builds start without streams
            try:
                setattr(sys, name, open(fd, "w", encoding="utf-8", errors="replace", buffering=1, closefd=False))
            except OSError:
                setattr(sys, name, open(os.devnull, "w"))
    if os.path.isfile(ENGINE_ZIP):
        sys.path.insert(0, ENGINE_ZIP)
    try:
        import yt_dlp
    except Exception:
        # updated copy unusable → fall back to the copy shipped inside the app
        if ENGINE_ZIP in sys.path:
            sys.path.remove(ENGINE_ZIP)
        for m in [m for m in sys.modules if m.split(".")[0] in ("yt_dlp", "yt_dlp_ejs")]:
            del sys.modules[m]
        import yt_dlp
    yt_dlp.main(args)


def detect_encoder():
    """Pick the fastest working H.264 encoder: Apple chip on Mac; NVIDIA → Intel → AMD
    on Windows; otherwise the CPU (libx264)."""
    for enc in (("h264_videotoolbox",) if IS_MAC else ("h264_nvenc", "h264_qsv", "h264_amf")):
        try:
            code, _, _ = run([tool("ffmpeg"), "-hide_banner", "-loglevel", "error",
                              "-f", "lavfi", "-i", "color=c=black:s=640x360:d=0.2",
                              "-c:v", enc, "-f", "null", "-"], timeout=20)
            if code == 0:
                STATE["encoder"] = enc
                log("encoder", enc)
                return
        except Exception:
            pass
    STATE["encoder"] = "libx264"
    log("encoder libx264")


def encoder_args(enc):
    if enc == "h264_nvenc":
        return ["-c:v", "h264_nvenc", "-preset", "p4", "-rc", "vbr", "-cq", "19", "-b:v", "0", "-pix_fmt", "yuv420p"]
    if enc == "h264_qsv":
        return ["-c:v", "h264_qsv", "-global_quality", "20", "-pix_fmt", "nv12"]
    if enc == "h264_videotoolbox":
        return ["-c:v", "h264_videotoolbox", "-q:v", "65", "-pix_fmt", "yuv420p"]
    if enc == "h264_amf":
        return ["-c:v", "h264_amf", "-quality", "balanced", "-rc", "cqp", "-qp_i", "18", "-qp_p", "20", "-pix_fmt", "nv12"]
    return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p"]


# ── video info ───────────────────────────────────────────────────────────────
YT_RE = re.compile(r"(youtube\.com|youtu\.be|youtube-nocookie\.com)" +
                   (r"|." if os.environ.get("BB_ALLOW_ANY_URL") else ""), re.I)


def fetch_info(url):
    UPDATE_DONE.wait(90)
    code, out, err = run(ytdlp_base() + ["-J", "--no-warnings", url], timeout=90)
    if code != 0 or not out.strip():
        log("info failed", url, err[-800:])
        raise RuntimeError(friendly_error(err))
    j = json.loads(out)
    heights = sorted({f.get("height") for f in j.get("formats", [])
                      if f.get("height") and f.get("vcodec") not in (None, "none")})
    return {
        "id": j.get("id"),
        "title": j.get("title") or "video",
        "channel": j.get("channel") or j.get("uploader") or "",
        "duration": j.get("duration") or 0,
        "thumbnail": j.get("thumbnail") or "",
        "max_height": heights[-1] if heights else 0,
        "heights": heights,
        "is_live": bool(j.get("is_live")),
    }


# ── download job ─────────────────────────────────────────────────────────────
class Job:
    def __init__(self):
        self.lock = threading.Lock()
        self.proc = None
        self.cancelled = False
        self.status = {"state": "idle"}

    def set(self, **kw):
        with self.lock:
            self.status.update(kw)

    def snapshot(self):
        with self.lock:
            return dict(self.status)

    @property
    def busy(self):
        return self.snapshot().get("state") == "running"


JOB = Job()

PROG_RE = re.compile(r"^BBP\s+(?P<pct>[\d.]+)%?\|(?P<speed>[^|]*)\|(?P<eta>[^|]*)\|(?P<vcodec>.*)$")
TIME_RE = re.compile(r"time=(\d+:\d+:\d+(?:\.\d+)?)")


def safe_name(s):
    return re.sub(r'[\\/:*?"<>|]+', " ", s).strip()


def start_download(req):
    if JOB.busy:
        raise RuntimeError("A download is already running. Please wait for it to finish.")
    url = (req.get("url") or "").strip()
    if not YT_RE.search(url):
        raise RuntimeError("This doesn't look like a YouTube link. Copy the link again and paste it here.")
    problem = tools_problem(recheck=True)     # every download needs ffmpeg (join, cut, MP3)
    if problem:
        raise RuntimeError(problem)
    mode = "audio" if req.get("mode") == "audio" else "video"
    height = int(req.get("height") or 1080)
    heights = [int(x) for x in (req.get("heights") or []) if str(x).isdigit()]
    premiere = bool(req.get("premiere", True))
    duration = float(req.get("duration") or 0)
    start = end = None
    if req.get("clip"):
        try:
            start = parse_ts(req.get("start")) or 0.0
            end = parse_ts(req.get("end"))
        except ValueError:
            raise RuntimeError("Write the time as minutes:seconds, for example 1:20 or 1:05:30.")
        if duration and start >= duration:
            raise RuntimeError(f"Start time is longer than the video ({fmt_ts(duration)}).")
        if end is None:
            end = duration or None
        if end is None or end <= start:
            raise RuntimeError("End time must be after the start time.")
        if duration and end > duration:
            end = duration
    folder = req.get("folder") or SETTINGS["folder"]
    os.makedirs(folder, exist_ok=True)

    JOB.cancelled = False
    JOB.status = {"state": "running", "phase": "start", "percent": 0, "speed": "", "eta": "",
                  "message": "Starting…", "file": "", "error": ""}
    threading.Thread(target=_run_job, args=(url, mode, height, heights, premiere, start, end, folder),
                     daemon=True).start()


def _cleanup_partials(folder, since):
    """After a cancel: remove half-finished files this job created."""
    try:
        for name in os.listdir(folder):
            fp = os.path.join(folder, name)
            low = name.lower()
            if os.path.isfile(fp) and os.path.getmtime(fp) >= since - 2 and (
                    low.endswith((".part", ".ytdl", ".temp")) or ".part-frag" in low
                    or ".converting." in low or JOB.snapshot().get("source") == fp):
                _rm(fp)
    except OSError:
        pass


def _run_job(url, mode, height, heights, premiere, start, end, folder):
    t0 = time.time()
    try:
        if not UPDATE_DONE.is_set():
            JOB.set(message="Updating the YouTube engine, one moment…")
            UPDATE_DONE.wait(90)
        path = _download(url, mode, height, heights, premiere, start, end, folder)
        if JOB.cancelled:
            return
        if mode == "video" and (premiere or start is not None):
            path = _make_premiere_ready(path, convert=premiere, is_clip=start is not None)
        if JOB.cancelled:
            return
        size = os.path.getsize(path) if os.path.exists(path) else 0
        JOB.set(state="done", percent=100, phase="done", message="Done!", file=path, size=size)
        log("done", path)
    except Exception as e:
        if JOB.cancelled:
            _cleanup_partials(folder, t0)
            JOB.set(state="cancelled", message="Download cancelled.")
        else:
            log("job failed", traceback.format_exc())
            if isinstance(e, OSError):   # a tool could not be started mid-job
                msg = tools_problem(recheck=True) or friendly_error(str(e))
            else:
                msg = str(e) or "Something went wrong."
            JOB.set(state="error", error=msg)


def _download(url, mode, height, heights, premiere, start, end, folder):
    clip = start is not None and end is not None
    suffix = f" [{fmt_ts(start, '.')}-{fmt_ts(end, '.')}]" if clip else ""
    tmpl = "%(title).120B" + suffix + ("%(height& [{}p]|)s" if mode == "video" else "") + ".%(ext)s"

    args = ytdlp_base() + [
        url, "--newline", "--progress", "--no-mtime", "--windows-filenames",
        "--ffmpeg-location", BIN if os.path.isdir(BIN) else os.path.dirname(tool("ffmpeg")),
        "-P", folder, "-o", tmpl,
        "--progress-template",
        "download:BBP %(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(info.vcodec)s",
        "--progress-template", "postprocess:BBPP %(progress.postprocessor)s|%(progress.status)s",
        "--print", "after_move:BBFILE %(filepath)s",
    ]
    if mode == "audio":
        args += ["-f", "ba/b", "-x", "--audio-format", "mp3", "--audio-quality", "320K"]
    else:
        sel = video_selector(height, heights, premiere)
        args += ["-f", sel, "-S", f"res:{height},fps", "--merge-output-format", "mp4"]
    if clip:
        args += ["--download-sections", f"*{start}-{end}"]
        if mode == "video":
            args += ["--force-keyframes-at-cuts"]  # frame-accurate cut, no frozen first second

    log("run", " ".join(args))
    JOB.set(phase="download", message="Cutting and downloading your clip…" if clip else "Downloading…")
    proc = popen(args)
    JOB.proc = proc
    lines, filepath = [], ""
    clip_len = (end - start) if clip else 0
    part = 0
    last_vcodec = None
    for ln in iter_lines(proc.stdout):
        lines.append(ln)
        if len(lines) > 400:
            lines = lines[-200:]
        if ln.startswith("BBFILE "):
            filepath = ln[7:].strip()
            continue
        m = PROG_RE.match(ln)
        if m:
            vc = m.group("vcodec").strip()
            if vc != last_vcodec:
                last_vcodec = vc
                part += 1
            pct = float(m.group("pct"))
            audio_part = vc == "none"
            if mode == "video":
                overall = pct * 0.9 if not audio_part else 90 + pct * 0.1
                msg = "Downloading video…" if not audio_part else "Downloading audio…"
            else:
                overall = pct * 0.9
                msg = "Downloading audio…"
            JOB.set(percent=round(overall, 1), speed=m.group("speed").strip(),
                    eta=m.group("eta").strip(), message=msg)
            continue
        if clip:
            t = TIME_RE.search(ln)
            if t and clip_len:
                pct = min(99.0, hms_to_sec(t.group(1)) / clip_len * 100)
                JOB.set(percent=round(pct * 0.9, 1), speed="", eta="",
                        message="Cutting and downloading your clip…")
                continue
        if ln.startswith("BBPP ") and ln.endswith("|started"):
            pp = ln[5:].split("|")[0]
            if pp == "Merger":
                JOB.set(percent=92, message="Joining video and audio…", speed="", eta="")
            elif pp == "ExtractAudio":
                JOB.set(percent=94, message="Making the MP3…", speed="", eta="")
    proc.wait()
    JOB.proc = None
    if JOB.cancelled:
        raise RuntimeError("cancelled")
    if proc.returncode != 0 or not filepath:
        log("yt-dlp failed", proc.returncode, "\n".join(lines[-30:]))
        raise RuntimeError(friendly_error(last_error_line(lines)))
    return filepath


def video_selector(h, heights, premiere):
    """Sharpest picture ≤ h always wins. For Premiere, H.264+AAC is preferred only
    at that SAME height (YouTube has no H.264 above 1080p, so 4K stays 4K and is
    converted afterwards)."""
    if not premiere:
        return f"bv*[height<={h}]+ba/b[height<={h}]/b"
    ok = [x for x in (heights or []) if x <= h]
    t = max(ok) if ok else h
    return (f"bv*[height={t}][vcodec^=avc1]+ba[acodec^=mp4a]/"
            f"bv*[height={t}][vcodec^=avc1]+ba/"
            f"bv*[height={t}]+ba[acodec^=mp4a]/"
            f"bv*[height={t}]+ba/"
            f"bv*[height<={h}]+ba/b[height<={h}]/b")


def probe(path):
    code, out, _ = run([tool("ffprobe"), "-v", "error", "-show_entries",
                        "stream=codec_type,codec_name:format=duration", "-of", "json", path], timeout=60)
    j = json.loads(out or "{}")
    v = next((s["codec_name"] for s in j.get("streams", []) if s.get("codec_type") == "video"), None)
    a = next((s["codec_name"] for s in j.get("streams", []) if s.get("codec_type") == "audio"), None)
    d = float(j.get("format", {}).get("duration") or 0)
    return v, a, d


def _make_premiere_ready(path, convert=True, is_clip=False):
    """Convert to H.264/AAC MP4 when needed (convert=True) and always reset the
    clip's timestamps to start at 0 so editors import it cleanly."""
    v, a, dur = probe(path)
    log("probe", path, v, a, dur)
    if not convert:
        v_ok, a_ok = True, True
    else:
        v_ok, a_ok = v == "h264", a in ("aac", None)
    if v_ok and a_ok and path.lower().endswith(".mp4") and not is_clip:
        return path
    root, ext = os.path.splitext(path)
    keep_ext = ".mp4" if convert or ext.lower() == ".mp4" else ext
    tmp = root + ".converting" + keep_ext
    vargs = ["-c:v", "copy"] if v_ok else encoder_args(STATE["encoder"])
    aargs = ["-c:a", "copy"] if a_ok else ["-c:a", "aac", "-b:a", "192k"]
    msg = ("Converting for Premiere Pro (this can take a little while)…" if not v_ok
           else "Finishing the file…")

    def attempt(va):
        args = [tool("ffmpeg"), "-hide_banner", "-y", "-i", path, "-map", "0:v:0?", "-map", "0:a:0?",
                *va, *aargs, "-avoid_negative_ts", "make_zero",
                *(["-movflags", "+faststart"] if keep_ext == ".mp4" else []),
                "-progress", "pipe:1", "-nostats", tmp]
        log("ffmpeg", " ".join(args))
        proc = popen(args)
        JOB.proc = proc
        tail = []
        for ln in iter_lines(proc.stdout):
            ln = ln.strip()
            tail = (tail + [ln])[-30:]
            if ln.startswith("out_time_us=") and dur:
                try:
                    done = int(ln.split("=", 1)[1]) / 1e6
                    JOB.set(percent=round(min(99.5, done / dur * 100), 1), message=msg, speed="", eta="")
                except ValueError:
                    pass
        proc.wait()
        JOB.proc = None
        return proc.returncode, tail

    JOB.set(phase="convert", percent=0, message=msg, speed="", eta="", source=path)
    code, tail = attempt(vargs)
    if code != 0 and not JOB.cancelled and not v_ok and STATE["encoder"] != "libx264":
        log("hw encode failed, retry libx264", "\n".join(tail))
        STATE["encoder"] = "libx264"
        code, tail = attempt(encoder_args("libx264"))
    if JOB.cancelled:
        _rm(tmp)
        raise RuntimeError("cancelled")
    if code != 0:
        log("convert failed", "\n".join(tail))
        _rm(tmp)
        raise RuntimeError("The video downloaded, but converting it for Premiere failed. "
                           "The original file is in your folder: " + os.path.basename(path))
    final = root + keep_ext
    _rm(path)
    os.replace(tmp, final)
    return final


def _rm(p):
    try:
        if p and os.path.exists(p):
            os.remove(p)
    except OSError:
        pass


def cancel_job():
    if JOB.busy:
        JOB.cancelled = True
        kill_tree(JOB.proc)
        JOB.set(state="cancelled", message="Download cancelled.")


# ── folder actions ───────────────────────────────────────────────────────────
def pick_folder():
    start_dir = SETTINGS["folder"] if os.path.isdir(SETTINGS["folder"]) else os.path.expanduser("~")
    chosen = ""
    if IS_MAC:
        script = ('POSIX path of (choose folder with prompt "Where should downloads be saved? Pick a folder" '
                  f'default location (POSIX file "{start_dir}"))')
        code, out, _ = run(["osascript", "-e", script], timeout=600)
        chosen = out.strip().rstrip("/") if code == 0 else ""
        if chosen:
            SETTINGS["folder"] = os.path.normpath(chosen)
            save_settings(SETTINGS)
        return SETTINGS["folder"]
    try:
        import tkinter
        from tkinter import filedialog
        root = tkinter.Tk()
        root.withdraw()
        root.attributes("-topmost", True)
        chosen = filedialog.askdirectory(parent=root, initialdir=start_dir,
                                         title="Where should downloads be saved? Pick a folder")
        root.destroy()
    except Exception as e:
        log("tk picker failed", e)
        if IS_WIN:
            ps = ("Add-Type -AssemblyName System.Windows.Forms;"
                  "$f=New-Object System.Windows.Forms.FolderBrowserDialog;"
                  f"$f.SelectedPath='{start_dir}';"
                  "if($f.ShowDialog() -eq 'OK'){$f.SelectedPath}")
            code, out, _ = run(["powershell", "-NoProfile", "-STA", "-Command", ps], timeout=600)
            chosen = out.strip()
    if chosen:
        SETTINGS["folder"] = os.path.normpath(chosen)
        save_settings(SETTINGS)
    return SETTINGS["folder"]


def open_folder(file_path=None):
    target = file_path if file_path and os.path.exists(file_path) else SETTINGS["folder"]
    os.makedirs(SETTINGS["folder"], exist_ok=True)
    if IS_WIN:
        if os.path.isfile(target):
            subprocess.Popen(["explorer", "/select,", os.path.normpath(target)])
        else:
            os.startfile(target)  # type: ignore[attr-defined]
    elif IS_MAC:
        subprocess.Popen(["open", "-R", target] if os.path.isfile(target) else ["open", target])
    else:
        subprocess.Popen(["xdg-open", os.path.dirname(target) if os.path.isfile(target) else target])


# ── window lifecycle ─────────────────────────────────────────────────────────
LAST_PING = [0.0]
SHUTDOWN = threading.Event()


def find_browser():
    if not IS_WIN:
        return shutil.which("google-chrome") or shutil.which("chromium") or shutil.which("microsoft-edge")
    cands = []
    for env in ("ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"):
        base = os.environ.get(env)
        if base:
            cands.append(os.path.join(base, "Microsoft", "Edge", "Application", "msedge.exe"))
            cands.append(os.path.join(base, "Google", "Chrome", "Application", "chrome.exe"))
    return next((c for c in cands if os.path.exists(c)), None)


def open_window(url):
    browser = find_browser()
    if not browser:
        webbrowser.open(url)
        return None
    profile = os.path.join(os.environ.get("LOCALAPPDATA") or data_dir(), "BB Studio", "yt-window")
    args = [browser, f"--app={url}", f"--user-data-dir={profile}", "--window-size=1000,900",
            "--no-first-run", "--no-default-browser-check", "--disable-features=Translate",
            "--disable-sync"]
    try:
        return subprocess.Popen(args, creationflags=NO_WINDOW)
    except Exception as e:
        log("browser launch failed", e)
        webbrowser.open(url)
        return None


def watchdog(browser_proc):
    started = time.time()
    # 1) best signal: the dedicated Edge window process exits when the window closes
    if browser_proc is not None:
        while browser_proc.poll() is None and not SHUTDOWN.is_set():
            time.sleep(1)
        if time.time() - started > 8:  # real close (not an instant hand-off)
            SHUTDOWN.set()
    # 2) fallback: page heartbeats (minimised windows ping slowly, so be patient)
    while not SHUTDOWN.is_set():
        time.sleep(2)
        idle = time.time() - (LAST_PING[0] or started)
        if idle > 180:
            SHUTDOWN.set()


# ── HTTP server ──────────────────────────────────────────────────────────────
class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code, body, ctype="application/json"):
        data = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if not n:
            return {}
        try:
            return json.loads(self.rfile.read(n).decode("utf-8"))
        except ValueError:
            return {}

    def _local_only(self):
        # Only the app's own window may call the API (blocks other websites).
        origin = self.headers.get("Origin")
        host = (self.headers.get("Host") or "").split(":")[0]
        if host not in ("127.0.0.1", "localhost"):
            return False
        return origin in (None, f"http://127.0.0.1:{self.server.server_port}",
                          f"http://localhost:{self.server.server_port}")

    def do_GET(self):
        if not self._local_only():
            return self._send(403, {"error": "forbidden"})
        if self.path.split("?")[0] in ("/", "/index.html"):
            with open(os.path.join(res_dir(), "ui.html"), "rb") as f:
                return self._send(200, f.read(), "text/html; charset=utf-8")
        if self.path.startswith("/api/state"):
            LAST_PING[0] = time.time()
            return self._send(200, {"app": APP_NAME, "version": VERSION, "folder": SETTINGS["folder"],
                                    "update": STATE["update"], "ytdlp": STATE["ytdlp_version"],
                                    "encoder": STATE["encoder"], "problem": tools_problem() or "",
                                    "job": JOB.snapshot()})
        if self.path.startswith("/api/job"):
            LAST_PING[0] = time.time()
            return self._send(200, JOB.snapshot())
        self._send(404, {"error": "not found"})

    def do_POST(self):
        if not self._local_only():
            return self._send(403, {"error": "forbidden"})
        body = self._body()
        try:
            if self.path.split("?")[0] == "/api/ping":
                LAST_PING[0] = time.time()
                return self._send(200, {"ok": True})
            if self.path.split("?")[0] == "/api/bye":
                if not JOB.busy:
                    threading.Timer(4, lambda: (time.time() - LAST_PING[0] > 3) and SHUTDOWN.set()).start()
                return self._send(200, {"ok": True})
            if self.path.split("?")[0] == "/api/info":
                url = (body.get("url") or "").strip()
                if not YT_RE.search(url):
                    return self._send(400, {"error": "This doesn't look like a YouTube link. Copy the link again and paste it here."})
                return self._send(200, fetch_info(url))
            if self.path.split("?")[0] == "/api/download":
                start_download(body)
                return self._send(200, {"ok": True})
            if self.path.split("?")[0] == "/api/cancel":
                cancel_job()
                return self._send(200, {"ok": True})
            if self.path.split("?")[0] == "/api/reset":
                if not JOB.busy:
                    JOB.status = {"state": "idle"}
                return self._send(200, {"ok": True})
            if self.path.split("?")[0] == "/api/pick-folder":
                return self._send(200, {"folder": pick_folder()})
            if self.path.split("?")[0] == "/api/open-folder":
                open_folder(body.get("file"))
                return self._send(200, {"ok": True})
        except RuntimeError as e:
            return self._send(400, {"error": str(e)})
        except Exception as e:
            log("api error", self.path, traceback.format_exc())
            return self._send(500, {"error": friendly_error(str(e))})
        self._send(404, {"error": "not found"})


def _mac_window(url):
    """Native Mac window (WebKit). Returns False if pywebview isn't available."""
    try:
        import webview  # pywebview
    except Exception as e:
        log("pywebview missing", e)
        return False
    webview.create_window(APP_NAME, url, width=1000, height=900, min_size=(720, 640))
    webview.start()          # blocks on the main thread until the window closes
    SHUTDOWN.set()
    return True


def unquarantine_bin():
    """Mac: files copied from the downloaded .dmg carry Apple's 'quarantine' flag,
    which would block the bundled tools from running. The app owns them, so it can
    clear the flag itself after the user has approved the app once."""
    if IS_MAC and os.path.isdir(BIN):
        try:
            run(["xattr", "-dr", "com.apple.quarantine", BIN], timeout=30)
        except Exception as e:
            log("xattr failed", e)


def already_running(port):
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/state", timeout=2) as r:
            return json.loads(r.read().decode()).get("app") == APP_NAME
    except Exception:
        return False


def make_server():
    try:
        return ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    except OSError:
        return ThreadingHTTPServer(("127.0.0.1", 0), Handler)


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "--run-yt-dlp":
        return run_ytdlp_cli(sys.argv[2:])
    log(f"--- {APP_NAME} {VERSION} starting; bin={BIN}")
    unquarantine_bin()
    if already_running(PORT):
        open_window(f"http://127.0.0.1:{PORT}/")
        return
    server = make_server()
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    threading.Thread(target=update_engine, daemon=True).start()
    threading.Thread(target=lambda: (check_tools(), detect_encoder()), daemon=True).start()
    url = f"http://127.0.0.1:{port}/"
    if "--no-window" in sys.argv:
        if sys.stdout:  # windowed builds have no console
            print("Serving on", url, flush=True)
        SHUTDOWN.wait()
    elif IS_MAC and _mac_window(url):
        pass  # returns when the window is closed
    else:
        proc = open_window(url)
        threading.Thread(target=watchdog, args=(proc,), daemon=True).start()
        SHUTDOWN.wait()
    cancel_job()
    server.shutdown()
    log("bye")


if __name__ == "__main__":
    main()
