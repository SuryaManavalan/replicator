"""MCP server: what an agent sees across a call's lifecycle (resume after a
drop, messages from the user, end of call, the next call).

Run:  cd pipeline && uv run python -m unittest discover tests
"""

import json
import os
import tempfile
import time
import unittest
from pathlib import Path

from replicator import mcp_server as m


def stream(**a):
    out = m.t_live_stream({"wait": 0, **a})
    head, _, body = out.partition("\n\n")
    return json.loads(head), body


class Lifecycle(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        m.LIVE = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def session(self, name, start, ended=None, pid=os.getpid(), events=""):
        d = m.LIVE / name
        d.mkdir()
        (d / "session.json").write_text(json.dumps({"start_epoch": start, "ended": ended, "pid": pid}))
        (d / "events.log").write_text(events)
        return d

    def test_resumes_where_it_left_off_after_a_restart(self):
        d = self.session("a", time.time() - 60, events='@00:05 SAY them "one"\n\n@00:20 SAY them "two"\n')
        h, body = stream()
        self.assertEqual((h["events"], h["next_since"]), (2, 20.0))
        with (d / "events.log").open("a") as f:
            f.write('\n@00:40 SAY them "three"\n')
        h, body = stream()  # a new agent process: the cursor lives in the session dir
        self.assertEqual(h["events"], 1)
        self.assertIn('"three"', body)
        self.assertNotIn('"one"', body)

    def test_user_messages_come_first_and_only_once(self):
        d = self.session("a", time.time() - 60)
        (d / "control.json").write_text(json.dumps({"inbox": [{"id": "m1", "t": 3, "text": "focus on the DB"}]}))
        h, body = stream()
        self.assertIn("USER (to you)", body)
        self.assertIn("do what they ask first", h["instructions"])
        self.assertNotIn("focus on the DB", stream()[1])

    def test_ended_call_asks_for_a_summary(self):
        self.session("a", time.time() - 60, ended=55.0)
        self.assertIn("summary", stream()[0]["instructions"])

    def test_dead_capture_is_interrupted_not_recording(self):
        self.session("a", time.time() - 60, pid=999_999)
        self.assertEqual(stream()[0]["status"], "interrupted")

    def test_the_next_call_is_picked_up_and_an_old_one_points_to_it(self):
        self.session("old", time.time() - 3600, ended=600.0)
        self.session("new", time.time() - 30)
        self.assertEqual(stream()[0]["session"], "new")
        h, _ = stream(session="old")
        self.assertEqual(h["newer_session"], "new")

    def test_too_much_to_replay_becomes_a_digest(self):
        board = "".join(f'@00:{i:02d} Δ\n~ "{i}" -> "{i + 1}"\n\n' for i in range(50))
        self.session("a", time.time() - 60, events=board + '@00:55 SAY them "keep this"\n')
        _, body = stream(max_chars=600)
        self.assertIn("catch-up digest", body)
        self.assertIn("keep this", body)

    def test_paused_agent_cannot_edit(self):
        d = self.session("a", time.time() - 60)
        (d / "control.json").write_text(json.dumps({"paused": True}))
        with self.assertRaisesRegex(ValueError, "paused"):
            m.t_whiteboard_edit({"ops": [{"op": "delete", "id": "x"}]})

    def test_whiteboard_view_returns_the_picture_and_says_when_it_is_stale(self):
        d = self.session("a", time.time() - 60)
        (d / "whiteboard.png").write_bytes(b"\x89PNG fake")
        (d / "whiteboard.png.json").write_text(json.dumps({"version": 3}))
        issues = [{"id": "n1", "problem": "squeezed", "message": "#n1: text is squeezed to 8px"}]
        old = m.http
        m.http = lambda method, path, body=None: {"version": 5, "items": [], "issues": issues}
        try:
            out = m.t_whiteboard_view({})
        finally:
            m.http = old
        self.assertEqual(out[0]["type"], "image")
        self.assertIn("version 3", out[1]["text"])
        self.assertIn("squeezed", out[1]["text"])


if __name__ == "__main__":
    unittest.main()
