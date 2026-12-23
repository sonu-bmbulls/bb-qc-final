"""Run:  python -m unittest discover -s tests   (from desktop/mp3-converter; needs ffmpeg + ffprobe)"""
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest

os.environ["HOME"] = os.environ["APPDATA"] = tempfile.mkdtemp()
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app  # noqa: E402

FF = app.tool("ffmpeg")
FP = app.tool("ffprobe")


def make(path, seconds=3, video=False, audio=True):
    args = [FF, "-hide_banner", "-loglevel", "error", "-y"]
    if video:
        args += ["-f", "lavfi", "-i", f"testsrc2=s=320x180:r=15:d={seconds}"]
    if audio:
        args += ["-f", "lavfi", "-i", f"sine=f=440:d={seconds}"]
    if video:
        args += ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"]
    subprocess.run(args + [path], check=True, timeout=120)


def info(path):
    p = subprocess.run([FP, "-v", "error", "-show_entries", "stream=codec_name,bit_rate:format=duration",
                        "-of", "json", path], capture_output=True, timeout=60)
    j = json.loads(p.stdout.decode())
    return j["streams"][0]["codec_name"], float(j["format"]["duration"]), int(j["streams"][0].get("bit_rate") or 0)


def run_batch(req):
    app.start_batch(req)
    t0 = time.time()
    while app.BATCH.running:
        if time.time() - t0 > 180:
            raise AssertionError("batch did not finish")
        time.sleep(0.1)


class Core(unittest.TestCase):
    def setUp(self):
        app.BATCH = app.Batch()
        app.STATE["tools"] = {}
        self.src = tempfile.mkdtemp()
        self.out = tempfile.mkdtemp()
        app.SETTINGS.update(folder=self.out, quality=320, beside=False)

    def test_many_files_convert_and_nothing_is_overwritten(self):
        os.makedirs(os.path.join(self.src, "a")), os.makedirs(os.path.join(self.src, "b"))
        files = []
        for i in range(30):                         # more than the old "20–25 files" idea
            p = os.path.join(self.src, f"clip {i:02d}.wav")
            make(p, 1)
            files.append(p)
        # same file name in two folders → both must survive
        make(os.path.join(self.src, "a", "intro.mp4"), 2, video=True)
        make(os.path.join(self.src, "b", "intro.mp4"), 3, video=True)
        make(os.path.join(self.src, "ünïcode näme – टेस्ट.m4a"), 2)
        with open(os.path.join(self.out, "clip 00.mp3"), "w") as f:         # already there → must not be replaced
            f.write("keep me")
        added, skipped = app.BATCH.add(app.media_in_folder(self.src))
        self.assertEqual((added, skipped), (33, 0))
        run_batch({"quality": 320, "beside": False})
        c = app.BATCH.counts()
        self.assertEqual((c["done"], c["error"], c["waiting"]), (33, 0, 0))
        names = sorted(os.listdir(self.out))
        self.assertEqual(len(names), 34)             # 33 new + the one that was already there
        with open(os.path.join(self.out, "clip 00.mp3")) as f:
            self.assertEqual(f.read(), "keep me")
        self.assertIn("clip 00 (2).mp3", names)
        self.assertIn("intro.mp3", names)
        self.assertIn("intro (2).mp3", names)
        self.assertFalse([n for n in names if "converting" in n])
        durs = sorted(round(info(os.path.join(self.out, n))[1]) for n in ("intro.mp3", "intro (2).mp3"))
        self.assertEqual(durs, [2, 3])
        codec, dur, rate = info(os.path.join(self.out, "ünïcode näme – टेस्ट.mp3"))
        self.assertEqual(codec, "mp3")
        self.assertAlmostEqual(dur, 2, delta=0.3)
        self.assertAlmostEqual(rate, 320000, delta=4000)

    def test_quality_and_save_beside_the_original(self):
        p = os.path.join(self.src, "talk.mov")
        make(p, 2, video=True)
        app.BATCH.add([p])
        run_batch({"quality": 128, "beside": True})
        out = os.path.join(self.src, "talk.mp3")
        self.assertTrue(os.path.exists(out))
        self.assertAlmostEqual(info(out)[2], 128000, delta=4000)
        self.assertEqual(os.listdir(self.out), [])

    def test_bad_files_are_reported_and_the_rest_still_convert(self):
        silent = os.path.join(self.src, "no sound.mp4")
        make(silent, 1, video=True, audio=False)
        broken = os.path.join(self.src, "broken.mp4")
        with open(broken, "w") as f:
            f.write("this is not a video")
        good = os.path.join(self.src, "good.wav")
        make(good, 1)
        app.BATCH.add([silent, broken, good])
        run_batch({})
        by = {i["name"]: i for i in app.BATCH.items}
        self.assertEqual(by["good.wav"]["state"], "done")
        self.assertEqual(by["no sound.mp4"]["state"], "error")
        self.assertIn("no sound", by["no sound.mp4"]["error"])
        self.assertEqual(by["broken.mp4"]["state"], "error")
        self.assertIn("damaged", by["broken.mp4"]["error"])
        self.assertEqual(os.listdir(self.out), ["good.mp3"])

    def test_add_skips_duplicates_and_non_media(self):
        p = os.path.join(self.src, "a.wav")
        make(p, 1)
        with open(os.path.join(self.src, "notes.txt"), "w") as f:
            f.write("x")
        self.assertEqual(app.BATCH.add([p, p, os.path.join(self.src, "notes.txt"), os.path.join(self.src, "gone.wav")]), (1, 3))
        self.assertEqual(app.BATCH.add([p]), (0, 1))

    def test_cancel_leaves_no_half_files(self):
        p = os.path.join(self.src, "long.wav")
        make(p, 900)
        app.BATCH.add([p])
        app.start_batch({})
        time.sleep(0.4)
        app.cancel_batch()
        t0 = time.time()
        while app.BATCH.running and time.time() - t0 < 20:
            time.sleep(0.1)
        self.assertFalse(app.BATCH.running)
        self.assertEqual(os.listdir(self.out), [])
        self.assertEqual(app.BATCH.items[0]["state"], "waiting")

    def test_blocked_tool_is_refused_with_a_clear_reason(self):
        check = app.check_tool
        app.check_tool = lambda name: "blocked"
        try:
            p = os.path.join(self.src, "a.wav")
            make(p, 1)
            app.BATCH.add([p])
            with self.assertRaises(RuntimeError) as cm:
                app.start_batch({})
            self.assertIn("blocking", str(cm.exception))
            self.assertFalse(app.BATCH.running)
        finally:
            app.check_tool = check

    def test_nothing_to_do(self):
        with self.assertRaises(RuntimeError):
            app.start_batch({})


if __name__ == "__main__":
    unittest.main()
