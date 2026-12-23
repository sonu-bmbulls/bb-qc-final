"""Run:  python -m unittest discover -s tests   (from desktop/yt-downloader)

Covers the failure seen on an editor's PC on 2026-12-19: Windows "Application
Control" (Smart App Control) refused to start the bundled ffmpeg.exe
(WinError 4551). The app then told the editor only "Something went wrong" —
for a part (timestamp) download straight away, and for a full download after
15 minutes of downloading."""
import os
import sys
import tempfile
import unittest

os.environ["HOME"] = os.environ["APPDATA"] = tempfile.mkdtemp()
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app  # noqa: E402

GENERIC = "Something went wrong. Please try again. If it still fails, tell the BB team."


def blocked_error():
    e = OSError(22, "An Application Control policy has blocked this file")
    e.winerror = 4551
    return e


class BlockedTool(unittest.TestCase):
    def setUp(self):
        self._run, self._check = app.run, app.check_tool
        app.JOB.status = {"state": "idle"}
        app.STATE["tools"] = {}

    def tearDown(self):
        app.run, app.check_tool = self._run, self._check

    def test_blocked_tool_is_detected(self):
        def boom(*a, **k):
            raise blocked_error()
        app.run = boom
        self.assertEqual(app.check_tool("ffmpeg"), "blocked")

    def test_missing_tool_is_detected(self):
        def boom(*a, **k):
            raise FileNotFoundError(2, "No such file")
        app.run = boom
        self.assertEqual(app.check_tool("ffmpeg"), "missing")

    def test_working_tool_is_ok(self):
        app.run = lambda *a, **k: (0, "ffmpeg version 9", "")
        self.assertEqual(app.check_tool("ffmpeg"), "ok")

    def test_download_is_refused_up_front_with_a_clear_reason(self):
        app.check_tool = lambda name: "blocked" if name == "ffmpeg" else "ok"
        with self.assertRaises(RuntimeError) as cm:
            app.start_download({"url": "https://youtu.be/zWC7vVzr8T8", "mode": "video", "clip": True,
                                "start": "0:00", "end": "0:30", "duration": 3000,
                                "folder": tempfile.mkdtemp()})
        msg = str(cm.exception)
        self.assertNotEqual(msg, GENERIC)
        self.assertIn("blocking", msg)
        self.assertNotEqual(app.JOB.snapshot().get("state"), "running")   # nothing was started

    def test_state_reports_the_problem_for_the_window(self):
        app.check_tool = lambda name: "blocked" if name == "ffmpeg" else "ok"
        app.check_tools()
        self.assertIn("blocking", app.tools_problem() or "")
        app.check_tool = lambda name: "ok"
        app.check_tools()
        self.assertIsNone(app.tools_problem())

    def test_block_during_the_job_is_explained(self):
        app.check_tool = lambda name: "ok"
        app.UPDATE_DONE.set()
        orig = app._download

        def dl(*a, **k):
            app.check_tool = lambda name: "blocked"
            raise blocked_error()
        app._download = dl
        try:
            app._run_job("https://youtu.be/x", "video", 1080, [1080], True, None, None, tempfile.mkdtemp())
        finally:
            app._download = orig
        st = app.JOB.snapshot()
        self.assertEqual(st.get("state"), "error")
        self.assertIn("blocking", st.get("error"))
        self.assertNotIn("WinError", st.get("error"))


class FriendlyErrors(unittest.TestCase):
    def test_ffmpeg_not_installed_is_not_generic(self):
        msg = app.friendly_error("ERROR: You have requested downloading the video partially, but ffmpeg is not installed. Aborting")
        self.assertNotEqual(msg, GENERIC)

    def test_application_control_is_not_generic(self):
        msg = app.friendly_error("[WinError 4551] An Application Control policy has blocked this file")
        self.assertIn("blocking", msg)

    def test_bot_check_says_what_actually_helps(self):
        msg = app.friendly_error("ERROR: [youtube] tC70BcOEUsc: Sign in to confirm you’re not a bot. This helps protect our community.")
        self.assertNotIn("10-15 minutes", msg)
        self.assertIn("internet", msg.lower())


class TimeParsing(unittest.TestCase):
    def test_times(self):
        self.assertEqual(app.parse_ts("1:20"), 80.0)
        self.assertEqual(app.parse_ts("1.20"), 80.0)
        self.assertEqual(app.parse_ts("90"), 90.0)
        self.assertEqual(app.parse_ts("1:05:30"), 3930.0)


if __name__ == "__main__":
    unittest.main()
