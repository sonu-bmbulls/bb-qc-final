"""
BB MP3 Converter — local desktop tool for BB Studio.

Turns any number of video / audio files into MP3, several at a time, on the
editor's own computer (nothing is uploaded anywhere).

How it works (same design as BB YT Downloader)
----------------------------------------------
* A tiny web server runs on 127.0.0.1 (never reachable from outside the PC).
* The UI (ui.html) opens in its own window:
  Windows → an Edge "app" window;  Mac → a native window (pywebview / WebKit).
* The converting is done by the bundled tools in ./bin:
    ffmpeg   – reads the file and writes the MP3
    ffprobe  – only used by the build tests
* Closing the window stops the program.

Run from source:  python app.py      (tools are looked up in ./bin, then PATH)
"""

import errno
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import traceback
import urllib.request
import webbrowser
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

APP_NAME = "BB MP3 Converter"
VERSION = "1.0.0"
PORT = 47822
IS_WIN = os.name == "nt"
IS_MAC = sys.platform == "darwin"
NO_WINDOW = 0x08000000 if IS_WIN else 0  # CREATE_NO_WINDOW

QUALITIES = (320, 192, 128)
MEDIA_EXT = {
    # video
    ".mp4", ".mov", ".mkv", ".avi", ".webm", ".m4v", ".mxf", ".mts", ".m2ts", ".ts", ".flv", ".wmv",
    ".mpg", ".mpeg", ".3gp", ".ogv",
    # audio
    ".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg", ".oga", ".opus", ".wma", ".aif", ".aiff", ".amr",
}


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


SETTINGS_FILE = os.path.join(data_dir(), "mp3-converter.json")
LOG_FILE = os.path.join(data_dir(), "mp3-converter.log")


def log(*parts):
    try:
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(time.strftime("%Y-%m-%d %H:%M:%S ") + " ".join(str(p) for p in parts) + "\n")
    except OSError:
        pass


def default_folder():
    return os.path.join(os.path.expanduser("~"), "Downloads", "BB Studio", "MP3")


def load_settings():
    try:
        with open(SETTINGS_FILE, encoding="utf-8") as f:
            s = json.load(f)
    except (OSError, ValueError):
        s = {}
    s.setdefault("folder", default_folder())
    if s.get("quality") not in QUALITIES:
        s["quality"] = 320
    s["beside"] = bool(s.get("beside", False))
    return s


def save_settings(s):
    try:
        with open(SETTINGS_FILE, "w", encoding="utf-8") as f:
            json.dump(s, f, indent=2)
    except OSError:
        pass


SETTINGS = load_settings()
STATE = {"tools": {}}


# ── subprocess helpers ───────────────────────────────────────────────────────
def popen(args, **kw):
    return subprocess.Popen(
        args,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        creationflags=NO_WINDOW,
        start_new_session=not IS_WIN,
        **kw,
    )


def run(args, timeout=None):
    p = subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True, creationflags=NO_WINDOW, timeout=timeout)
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
            subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True, creationflags=NO_WINDOW)
        else:
            import signal
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                proc.kill()
    except Exception:
        pass


def _rm(p):
    try:
        if p and os.path.exists(p):
            os.remove(p)
    except OSError:
        pass


# ── are the bundled tools allowed to run? ────────────────────────────────────
# Windows Smart App Control / antivirus / macOS can refuse to start a bundled
# program. Test it ourselves and say so plainly instead of "Something went wrong".
BLOCKED_MSG = (
    ("Windows security (Smart App Control) is blocking the audio tool inside this app, "
     "so it can't make MP3 files on this PC. Please tell the BB team.")
    if IS_WIN else
    ("Your Mac's security is blocking the audio tool inside this app, so it can't make MP3 files. "
     "Close the app, open it again, and if this message comes back tell the BB team."))
MISSING_MSG = ("A part of this app is missing or damaged. Please download BB MP3 Converter again "
               "from the BB Studio website and install it over this one.")
_BLOCKED_WINERRORS = (4551, 1260, 225, 5)


def check_tool(name):
    """'ok' | 'blocked' (the computer's security refused to start it) | 'missing' | 'broken'"""
    path = tool(name)
    try:
        code, _, _ = run([path, "-version"], timeout=25)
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
    return "blocked" if (IS_MAC and code in (-9, 137)) else "broken"


def check_tools():
    STATE["tools"] = {"ffmpeg": check_tool("ffmpeg")}
    log("tools", STATE["tools"])
    return STATE["tools"]


def tools_problem(recheck=False):
    tools = STATE.get("tools") or {}
    if not tools or (recheck and any(v != "ok" for v in tools.values())):
        tools = check_tools()
    bad = set(tools.values()) - {"ok"}
    if not bad:
        return None
    return BLOCKED_MSG if "blocked" in bad else MISSING_MSG


# ── the list of files ────────────────────────────────────────────────────────
def is_media(path):
    return os.path.splitext(path)[1].lower() in MEDIA_EXT


def media_in_folder(folder):
    """Every video / audio file inside a folder (and its sub-folders), sorted."""
    found = []
    for root, dirs, files in os.walk(folder):
        dirs[:] = sorted(d for d in dirs if not d.startswith("."))
        for name in sorted(files):
            if not name.startswith(".") and is_media(name):
                found.append(os.path.join(root, name))
    return found


class Batch:
    """All files the editor added, and the run that converts them."""

    def __init__(self):
        self.lock = threading.Lock()
        self.items = []            # {id, src, name, state, percent, out, error}
        self.next_id = 1
        self.running = False
        self.cancelled = False
        self.procs = set()
        self.reserved = set()      # output paths taken by this run (two "intro.mov" in different folders)
        self.started = 0.0
        self.finished = 0.0

    def add(self, paths):
        """Add files (no limit). Skips ones already in the list and non-media files."""
        added = skipped = 0
        with self.lock:
            have = {os.path.normcase(i["src"]) for i in self.items}
            for p in paths:
                p = os.path.normpath(p)
                key = os.path.normcase(p)
                if key in have or not os.path.isfile(p) or not is_media(p):
                    skipped += 1
                    continue
                have.add(key)
                self.items.append({"id": self.next_id, "src": p, "name": os.path.basename(p),
                                   "state": "waiting", "percent": 0, "out": "", "error": ""})
                self.next_id += 1
                added += 1
        return added, skipped

    def remove(self, item_id):
        with self.lock:
            if not self.running:
                self.items = [i for i in self.items if i["id"] != item_id]

    def clear(self, only_finished=False):
        with self.lock:
            if self.running:
                return
            self.items = [i for i in self.items if only_finished and i["state"] in ("waiting", "error")]

    def counts(self):
        c = {"total": len(self.items), "waiting": 0, "working": 0, "done": 0, "error": 0}
        for i in self.items:
            c[i["state"]] += 1
        return c

    def snapshot(self, limit=300):
        """Counts + the rows worth showing (working first, then problems, waiting, done)."""
        order = {"working": 0, "error": 1, "waiting": 2, "done": 3}
        with self.lock:
            c = self.counts()
            rows = sorted(self.items, key=lambda i: (order[i["state"]], i["id"]))[:limit]
            rows = [{k: i[k] for k in ("id", "name", "state", "percent", "error")} for i in rows]
            pct = 0.0
            if c["total"]:
                pct = (sum(100 if i["state"] in ("done", "error") else i["percent"] for i in self.items)) / c["total"]
            return {"running": self.running, "cancelled": self.cancelled, "counts": c, "rows": rows,
                    "more": max(0, c["total"] - len(rows)), "percent": round(pct, 1),
                    "seconds": round((self.finished or time.time()) - self.started) if self.started else 0}


BATCH = Batch()


def unique_target(folder, src, reserved):
    """<folder>/<name>.mp3 — never overwrites: adds ' (2)', ' (3)' … when the name is taken."""
    base = os.path.splitext(os.path.basename(src))[0] or "audio"
    n = 1
    while True:
        cand = os.path.join(folder, base + ("" if n == 1 else f" ({n})") + ".mp3")
        key = os.path.normcase(cand)
        if key not in reserved and not os.path.exists(cand):
            reserved.add(key)
            return cand
        n += 1


DUR_RE = re.compile(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)")


def friendly_convert_error(tail):
    t = "\n".join(tail).lower()
    if "matches no streams" in t or "does not contain any stream" in t or "output file does not contain" in t:
        return "This file has no sound in it."
    if "invalid data found" in t or "moov atom not found" in t or "could not find codec parameters" in t:
        return "This file is damaged or is not a real video / audio file."
    if "no space left" in t:
        return "Your computer is out of storage space."
    if "permission denied" in t or "access is denied" in t:
        return "Can't save in this folder. Pick another folder."
    if "no such file" in t:
        return "The file was moved or deleted."
    return "This file could not be converted."


def convert_one(item, quality, folder, beside):
    """Convert one file. Updates the item in place. Never raises."""
    if BATCH.cancelled:
        return
    src = item["src"]
    tmp = ""
    try:
        out_dir = os.path.dirname(src) if beside else folder
        os.makedirs(out_dir, exist_ok=True)
        with BATCH.lock:
            target = unique_target(out_dir, src, BATCH.reserved)
            item.update(state="working", percent=0, error="")
        tmp = target[:-4] + ".converting.mp3"
        args = [tool("ffmpeg"), "-hide_banner", "-y", "-i", src, "-vn", "-map", "0:a:0",
                "-c:a", "libmp3lame", "-b:a", f"{quality}k", "-map_metadata", "0", "-id3v2_version", "3",
                "-progress", "pipe:1", "-nostats", tmp]
        proc = popen(args)
        with BATCH.lock:
            BATCH.procs.add(proc)
        dur, tail = 0.0, []
        try:
            for ln in iter_lines(proc.stdout):
                ln = ln.strip()
                tail = (tail + [ln])[-25:]
                if not dur:
                    m = DUR_RE.search(ln)
                    if m:
                        dur = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
                if ln.startswith("out_time_us=") and dur:
                    try:
                        item["percent"] = round(min(99.0, int(ln.split("=", 1)[1]) / 1e6 / dur * 100), 1)
                    except ValueError:
                        pass
            proc.wait()
        finally:
            try:
                proc.stdout.close()
            except OSError:
                pass
            with BATCH.lock:
                BATCH.procs.discard(proc)
        if BATCH.cancelled:
            _rm(tmp)
            item.update(state="waiting", percent=0)
            return
        if proc.returncode != 0 or not os.path.exists(tmp) or os.path.getsize(tmp) == 0:
            log("convert failed", src, proc.returncode, "\n".join(tail[-8:]))
            _rm(tmp)
            item.update(state="error", percent=0, error=friendly_convert_error(tail))
            return
        os.replace(tmp, target)
        item.update(state="done", percent=100, out=target)
    except OSError as e:
        log("convert crashed", src, traceback.format_exc())
        _rm(tmp)
        item.update(state="error", percent=0, error=tools_problem(recheck=True) or friendly_convert_error([str(e)]))
    except Exception:
        log("convert crashed", src, traceback.format_exc())
        _rm(tmp)
        item.update(state="error", percent=0, error="This file could not be converted.")


def worker_count():
    """libmp3lame uses one CPU core per file, so run several files side by side."""
    return max(1, min(6, (os.cpu_count() or 2) - 1))


def start_batch(req):
    if BATCH.running:
        raise RuntimeError("It is already converting. Please wait for it to finish.")
    problem = tools_problem(recheck=True)
    if problem:
        raise RuntimeError(problem)
    quality = int(req.get("quality") or SETTINGS["quality"])
    if quality not in QUALITIES:
        quality = 320
    beside = bool(req.get("beside", SETTINGS["beside"]))
    folder = SETTINGS["folder"]
    SETTINGS.update(quality=quality, beside=beside)
    save_settings(SETTINGS)
    with BATCH.lock:
        todo = [i for i in BATCH.items if i["state"] in ("waiting", "error")]
        if not todo:
            raise RuntimeError("Add some files first.")
        for i in todo:
            i.update(state="waiting", percent=0, error="")
        BATCH.running, BATCH.cancelled = True, False
        BATCH.reserved = set()
        BATCH.started, BATCH.finished = time.time(), 0.0
    if not beside:
        os.makedirs(folder, exist_ok=True)
    log("start", len(todo), "files", f"{quality}k", "beside" if beside else folder, "workers", worker_count())

    def go():
        try:
            with ThreadPoolExecutor(max_workers=worker_count()) as pool:
                list(pool.map(lambda it: convert_one(it, quality, folder, beside), todo))
        finally:
            BATCH.finished = time.time()
            BATCH.running = False
            log("finished", BATCH.counts())

    threading.Thread(target=go, daemon=True).start()
    return len(todo)


def cancel_batch():
    if BATCH.running:
        BATCH.cancelled = True
        with BATCH.lock:
            procs = list(BATCH.procs)
        for p in procs:
            kill_tree(p)


# ── native pickers ───────────────────────────────────────────────────────────
def _start_dir():
    last = SETTINGS.get("last_source") or ""
    return last if os.path.isdir(last) else os.path.expanduser("~")


def pick_files():
    """Native 'choose files' window (many files at once). Returns a list of paths."""
    start = _start_dir()
    paths = []
    if IS_MAC:
        script = ['set out to ""',
                  'repeat with f in (choose file with prompt "Pick the files you want as MP3 (hold Cmd to pick many)" '
                  f'default location (POSIX file "{start}") with multiple selections allowed)',
                  'set out to out & POSIX path of f & linefeed',
                  'end repeat',
                  'return out']
        args = ["osascript"]
        for line in script:
            args += ["-e", line]
        code, out, _ = run(args, timeout=1800)
        paths = [p for p in out.splitlines() if p.strip()] if code == 0 else []
    else:
        try:
            import tkinter
            from tkinter import filedialog
            root = tkinter.Tk()
            root.withdraw()
            root.attributes("-topmost", True)
            paths = list(filedialog.askopenfilenames(parent=root, initialdir=start,
                                                     title="Pick the files you want as MP3 (hold Ctrl to pick many)"))
            root.destroy()
        except Exception as e:
            log("tk picker failed", e)
            if IS_WIN:
                ps = ("Add-Type -AssemblyName System.Windows.Forms;"
                      "$f=New-Object System.Windows.Forms.OpenFileDialog;$f.Multiselect=$true;"
                      f"$f.InitialDirectory='{start}';"
                      "if($f.ShowDialog() -eq 'OK'){$f.FileNames}")
                code, out, _ = run(["powershell", "-NoProfile", "-STA", "-Command", ps], timeout=1800)
                paths = [p for p in out.splitlines() if p.strip()]
    if paths:
        SETTINGS["last_source"] = os.path.dirname(paths[0])
        save_settings(SETTINGS)
    return paths


def pick_folder(prompt, remember_as):
    start = _start_dir() if remember_as == "last_source" else (
        SETTINGS["folder"] if os.path.isdir(SETTINGS["folder"]) else os.path.expanduser("~"))
    chosen = ""
    if IS_MAC:
        script = f'POSIX path of (choose folder with prompt "{prompt}" default location (POSIX file "{start}"))'
        code, out, _ = run(["osascript", "-e", script], timeout=1800)
        chosen = out.strip().rstrip("/") if code == 0 else ""
    else:
        try:
            import tkinter
            from tkinter import filedialog
            root = tkinter.Tk()
            root.withdraw()
            root.attributes("-topmost", True)
            chosen = filedialog.askdirectory(parent=root, initialdir=start, title=prompt)
            root.destroy()
        except Exception as e:
            log("tk picker failed", e)
            if IS_WIN:
                ps = ("Add-Type -AssemblyName System.Windows.Forms;"
                      "$f=New-Object System.Windows.Forms.FolderBrowserDialog;"
                      f"$f.SelectedPath='{start}';"
                      "if($f.ShowDialog() -eq 'OK'){$f.SelectedPath}")
                code, out, _ = run(["powershell", "-NoProfile", "-STA", "-Command", ps], timeout=1800)
                chosen = out.strip()
    if chosen:
        SETTINGS[remember_as] = os.path.normpath(chosen)
        save_settings(SETTINGS)
    return os.path.normpath(chosen) if chosen else ""


def open_folder(file_path=None):
    target = file_path if file_path and os.path.exists(file_path) else SETTINGS["folder"]
    if not os.path.exists(target):
        os.makedirs(SETTINGS["folder"], exist_ok=True)
        target = SETTINGS["folder"]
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
    profile = os.path.join(os.environ.get("LOCALAPPDATA") or data_dir(), "BB Studio", "mp3-window")
    args = [browser, f"--app={url}", f"--user-data-dir={profile}", "--window-size=900,900",
            "--no-first-run", "--no-default-browser-check", "--disable-features=Translate", "--disable-sync"]
    try:
        return subprocess.Popen(args, creationflags=NO_WINDOW)
    except Exception as e:
        log("browser launch failed", e)
        webbrowser.open(url)
        return None


def watchdog(browser_proc):
    started = time.time()
    if browser_proc is not None:
        while browser_proc.poll() is None and not SHUTDOWN.is_set():
            time.sleep(1)
        if time.time() - started > 8:
            SHUTDOWN.set()
    while not SHUTDOWN.is_set():
        time.sleep(2)
        if time.time() - (LAST_PING[0] or started) > 180 and not BATCH.running:
            SHUTDOWN.set()


# ── HTTP server ──────────────────────────────────────────────────────────────
def full_state():
    s = BATCH.snapshot()
    s.update(app=APP_NAME, version=VERSION, folder=SETTINGS["folder"], quality=SETTINGS["quality"],
             beside=SETTINGS["beside"], problem=tools_problem() or "", workers=worker_count())
    return s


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
        path = self.path.split("?")[0]
        if path in ("/", "/index.html"):
            with open(os.path.join(res_dir(), "ui.html"), "rb") as f:
                return self._send(200, f.read(), "text/html; charset=utf-8")
        if path == "/api/state":
            LAST_PING[0] = time.time()
            return self._send(200, full_state())
        self._send(404, {"error": "not found"})

    def do_POST(self):
        if not self._local_only():
            return self._send(403, {"error": "forbidden"})
        body = self._body()
        path = self.path.split("?")[0]
        try:
            if path == "/api/ping":
                LAST_PING[0] = time.time()
                return self._send(200, {"ok": True})
            if path == "/api/bye":
                if not BATCH.running:
                    threading.Timer(4, lambda: (time.time() - LAST_PING[0] > 3) and SHUTDOWN.set()).start()
                return self._send(200, {"ok": True})
            if path == "/api/add-files":
                added, skipped = BATCH.add(pick_files())
                return self._send(200, dict(full_state(), added=added, skipped=skipped))
            if path == "/api/add-folder":
                folder = pick_folder("Pick a folder. Every video and audio file inside it will be added", "last_source")
                added, skipped = BATCH.add(media_in_folder(folder)) if folder else (0, 0)
                return self._send(200, dict(full_state(), added=added, skipped=skipped, picked=bool(folder)))
            if path == "/api/add":          # paths given directly (used by the build test)
                paths = [p for p in (body.get("paths") or []) if isinstance(p, str)]
                expanded = []
                for p in paths:
                    expanded += media_in_folder(p) if os.path.isdir(p) else [p]
                added, skipped = BATCH.add(expanded)
                return self._send(200, dict(full_state(), added=added, skipped=skipped))
            if path == "/api/remove":
                BATCH.remove(int(body.get("id") or 0))
                return self._send(200, full_state())
            if path == "/api/clear":
                BATCH.clear(only_finished=bool(body.get("finished")))
                return self._send(200, full_state())
            if path == "/api/settings":
                if body.get("quality") in QUALITIES:
                    SETTINGS["quality"] = body["quality"]
                if "beside" in body:
                    SETTINGS["beside"] = bool(body["beside"])
                if body.get("folder") and os.path.isabs(str(body["folder"])):   # build test
                    SETTINGS["folder"] = os.path.normpath(str(body["folder"]))
                save_settings(SETTINGS)
                return self._send(200, full_state())
            if path == "/api/start":
                n = start_batch(body)
                return self._send(200, dict(full_state(), started=n))
            if path == "/api/cancel":
                cancel_batch()
                return self._send(200, {"ok": True})
            if path == "/api/pick-folder":
                pick_folder("Where should the MP3 files be saved? Pick a folder", "folder")
                return self._send(200, full_state())
            if path == "/api/open-folder":
                open_folder(body.get("file"))
                return self._send(200, {"ok": True})
        except RuntimeError as e:
            return self._send(400, {"error": str(e)})
        except Exception:
            log("api error", self.path, traceback.format_exc())
            return self._send(500, {"error": "Something went wrong. Please try again. If it still fails, tell the BB team."})
        self._send(404, {"error": "not found"})


def _mac_window(url):
    try:
        import webview
    except Exception as e:
        log("pywebview missing", e)
        return False
    webview.create_window(APP_NAME, url, width=900, height=900, min_size=(640, 600))
    webview.start()          # blocks on the main thread until the window closes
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
    log(f"--- {APP_NAME} {VERSION} starting; bin={BIN}")
    unquarantine_bin()
    if already_running(PORT):
        open_window(f"http://127.0.0.1:{PORT}/")
        return
    server = make_server()
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    threading.Thread(target=check_tools, daemon=True).start()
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
    cancel_batch()
    server.shutdown()
    log("bye")


if __name__ == "__main__":
    main()
