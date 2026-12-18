"""Replay: a reviewer PASS marks its `N. PASS` items in the bound ledger (retro-harvest item 1).

The reviewer's overall PASS carries `1. PASS`, `2. PASS` and `3. FAIL` lines: the harness ticks 1 and
2 with the note "verified by reviewer PASS", leaves 3 and V open, and traces
`ledger_mark_by_review` once although the result arrives both inline and as a completion notice.
A FAIL verdict marks nothing. Same prerequisites and skips as test_replay.py.
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from driver import load_fixture
from test_replay import REASON, ReplayCase
from test_replay_ceremony_gate import events


@unittest.skipIf(REASON is not None, "replay prerequisites missing: %s" % REASON)
class TestReviewMarks(ReplayCase):
    def run_flow(self, tag):
        rig = self.rig("rm-" + tag, load_fixture("review_marks"))
        pi = rig.start()
        sid = pi.session_id()
        pi.prompt("[[replay:%s1]] build it" % tag, timeout=60)
        for _ in range(2):
            pi.wait_child_notify(timeout=180)
        pi.close()
        ledger = (rig.project / ".workflow" / ("LEDGER-m%s.md" % tag)).read_text("utf-8")
        return rig, sid, ledger

    def test_pass_marks_the_pass_items_only(self):
        rig, sid, ledger = self.run_flow("p")
        self.assertNotIn("- [x]", ledger)
        self.assertNotIn("1. first", ledger)
        self.assertNotIn("2. second", ledger)
        self.assertIn("- [ ] 3. third", ledger)
        self.assertIn("- [ ] V. fresh-eyes verification passed", ledger)
        done = (rig.project / ".workflow" / "LEDGER-mp.done.md").read_text("utf-8")
        self.assertIn("- [x] 1. first\n", done)
        self.assertIn("- [x] 2. second\n", done)
        log = (rig.project / ".workflow" / "LEDGER-mp.log").read_text("utf-8")
        self.assertRegex(log, r"\[1\] verified by reviewer PASS \(run \S+\)")
        self.assertRegex(log, r"\[2\] verified by reviewer PASS \(run \S+\)")
        self.assertIn("[3] reviewer: a.txt:3 not covered", log)
        self.assertEqual([(r["items"], r.get("skipped")) for r in events(rig, sid, "ledger_mark_by_review")], [("1,2", "")])

    def test_fail_marks_nothing(self):
        rig, sid, ledger = self.run_flow("f")
        self.assertNotIn("- [x]", ledger)
        self.assertFalse((rig.project / ".workflow" / "LEDGER-mf.done.md").exists())
        self.assertEqual(events(rig, sid, "ledger_mark_by_review"), [])


if __name__ == "__main__":
    unittest.main()
