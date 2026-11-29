# BB YT Downloader (desktop tool)

Runs on the editor's own computer (Windows or Mac), so downloads are as fast as their internet allows.

- `app.py` – tiny local server (127.0.0.1 only) + all the download logic
- `ui.html` – the screen editors see (opens in its own Edge app window)
- `installer.iss` – Inno Setup script for `BB-YT-Downloader-Setup.exe`
- `icon.ico` – app icon

**Release:** push a change in this folder (or run the workflow by hand) and
`.github/workflows/yt-downloader.yml` builds the installer on Windows and uploads it to the
`yt-downloader` GitHub release. The website's download button always gets the newest one.

**New version:** bump `VERSION` in `app.py`.

yt-dlp runs inside the app (`app --run-yt-dlp ...`) and updates itself on launch by downloading the official
yt-dlp zip into the user data folder, so no separate unsigned yt-dlp program ever runs.
Bundled in `bin/` at build time: `ffmpeg.exe`,
`ffprobe.exe` (yt-dlp FFmpeg-Builds, GPL), `deno.exe` (JS runtime YouTube needs since Nov 2025).

Run from source on any OS: `python app.py` (needs yt-dlp, ffmpeg, ffprobe on PATH or in `bin/`).
Logs: `%APPDATA%\BB Studio\yt-downloader.log`.

**Mac build:** Apple Silicon (M1 or newer). The app opens in a native window (pywebview).
It is ad-hoc signed only (no paid Apple Developer ID), so the first open needs
System Settings → Privacy & Security → "Open Anyway" (the website shows these steps).
Mac ffmpeg/ffprobe come from ffmpeg.martin-riedl.de (static arm64 builds).
Logs on Mac: `~/Library/Application Support/BB Studio/yt-downloader.log`.
