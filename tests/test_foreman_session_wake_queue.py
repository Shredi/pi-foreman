"""The brief wake queue (scripts/foreman_session.py): an entry in <handoff>/wake-queue written before the wake, removed on a sent
wake, kept on a failed one; `queued`/`wakeDetail` in the remote reply; the parent print; local failure exits 0 with a queued line."""
from __future__ import annotations

import contextlib
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPTS = Path(__file__).resolve().parent.parent / "scripts"
sys.path.insert(0, str(SCRIPTS))
import _isolation  # noqa: E402,F401  (agent dir -> temp)
import foreman_session as fsn  # noqa: E402

ADDRESS = "opener@parentbox"


def entries(d):
    q = Path(d) / "wake-queue"
    return sorted(n for n in os.listdir(str(q))) if q.is_dir() else []


class WakeQueueTest(unittest.TestCase):
    NAME = "20261113-100000-demo"

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="wake_queue_")).resolve()
        self.addCleanup(shutil.rmtree, str(self.tmp), True)
        self.handoff = self.tmp / "handoff"
        self.handoff.mkdir()
        (self.handoff / "child").write_text("kid-1\n", "utf-8")
        self.agent = self.tmp / "agent"
        self.rdir = self.tmp / "pi-foreman" / "handoffs" / self.NAME
        self.rdir.mkdir(parents=True)
        (self.rdir / "parent").write_text(ADDRESS + "\n", "utf-8")
        (self.rdir / "child").write_text("kid-2\n", "utf-8")

    def brief(self, result):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(fsn, "send_intercom", return_value=result), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = fsn.main(["--agent-dir", str(self.agent), "brief", str(self.handoff), "hello", "--parent-id", "parent-1"])
        return code, out.getvalue(), err.getvalue()

    def deliver(self, send):
        p = {"handoffName": self.NAME, "parentAddress": ADDRESS, "kind": "brief", "name": "brief-1.md", "content": "x"}
        with mock.patch.object(fsn, "send_intercom", side_effect=send):
            return fsn.remote_deliver(self.tmp, p)

    def test_entry_is_written_before_the_send_with_the_format(self):
        seen = []

        def send(to, text):
            seen.append(entries(self.rdir))
            return True, ""
        self.deliver(send)
        self.assertEqual(len(seen[0]), 1)
        self.assertRegex(seen[0][0], r"^\d+-[0-9a-f]+\.json$")

    def test_entry_content_and_atomic_name(self):
        path = fsn.write_wake_entry(self.handoff, ADDRESS, self.handoff / "brief-1.md")
        data = json.loads(path.read_text("utf-8"))
        self.assertEqual((data["v"], data["sender"], data["path"]), (1, ADDRESS, (self.handoff / "brief-1.md").as_posix()))
        self.assertTrue(data["at"])
        self.assertFalse([n for n in entries(self.handoff) if n.startswith(".tmp-")])

    def test_entry_is_removed_on_a_sent_wake(self):
        reply = self.deliver(lambda to, text: (True, ""))
        self.assertEqual(entries(self.rdir), [])
        self.assertTrue(reply["woke"])
        self.assertNotIn("queued", reply)

    def test_entry_is_kept_with_detail_on_a_failed_wake(self):
        reply = self.deliver(lambda to, text: (False, "x" * 500))
        self.assertEqual(len(entries(self.rdir)), 1)
        self.assertEqual((reply["woke"], reply["queued"], len(reply["wakeDetail"])), (False, True, 200))

    def test_a_missing_entry_on_success_is_fine(self):
        def send(to, text):
            for n in entries(self.rdir):
                os.unlink(str(self.rdir / "wake-queue" / n))
            return True, ""
        self.assertTrue(self.deliver(send)["woke"])

    def test_parent_print_with_and_without_queued(self):
        self.assertEqual(fsn.wake_note({"woke": True}), "")
        self.assertEqual(fsn.wake_note({"woke": False}), "; the child was not woken")
        self.assertEqual(fsn.wake_note({"woke": False, "queued": True, "wakeDetail": "broker down"}),
                         "; the child was not woken (broker down); the brief is queued for the child's next turn end")

    def test_local_failure_exits_0_with_a_queued_line_and_keeps_the_entry(self):
        code, out, err = self.brief((False, "broker down"))
        self.assertEqual(code, 0)
        self.assertIn("not sent (broker down)", err)
        self.assertIn("Queued:", out)
        self.assertNotIn("Send it yourself", out)
        self.assertEqual(len(entries(self.handoff)), 1)
        data = json.loads((self.handoff / "wake-queue" / entries(self.handoff)[0]).read_text("utf-8"))
        self.assertEqual(data["sender"], "parent-1")
        self.assertEqual(Path(data["path"]), (self.handoff / "brief-1.md").resolve())

    def test_local_success_removes_the_entry(self):
        code, out, _ = self.brief((True, ""))
        self.assertEqual(code, 0)
        self.assertEqual(entries(self.handoff), [])


class WakeNoteCleanTest(unittest.TestCase):
    def test_remote_detail_is_one_clean_clipped_line(self):
        raw = "line1\nline2 \x1b[31mred\x1b[0m " + "x" * 600
        note = fsn.wake_note({"queued": True, "wakeDetail": raw})
        self.assertNotIn("\n", note)
        self.assertNotIn("\x1b", note)
        self.assertFalse(any(ord(c) < 32 for c in note))
        start = note.index("(") + 1
        end = note.index(")", start)
        self.assertLessEqual(len(note[start:end]), 200)


if __name__ == "__main__":
    unittest.main()
