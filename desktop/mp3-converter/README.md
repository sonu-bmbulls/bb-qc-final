# BB MP3 Converter

Desktop tool for BB Studio: turns any number of video / audio files into MP3 on the
editor's own computer (several files at a time, nothing is uploaded).

- `app.py` — the whole program (local web server + ffmpeg). `ui.html` — its window.
- Built for Windows, Mac (Apple chip) and Mac (Intel) by `.github/workflows/mp3-converter.yml`,
  which publishes to the GitHub release `mp3-converter`. The website's download buttons point there.
- Tests: `python -m unittest discover -s tests` (needs ffmpeg + ffprobe). The build also runs
  `tests/e2e_convert.py` against the finished app before publishing.

Run from source: `python app.py` (ffmpeg is looked up in `./bin`, then on PATH).
