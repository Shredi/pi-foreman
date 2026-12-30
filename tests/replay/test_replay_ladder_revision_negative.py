"""Replay: builder launches that are NOT a climbing revision (ladder item 3, negative cases).

Same config as test_replay_ladder_fail_climb.py. Each case is one fixture:
- ladder_builder_after_pass: a fresh builder after a reviewer PASS: no `revision` event, no climb.
- ladder_two_builders_phase: after a FAIL, the second builder in the prompt names another phase (P2). The
  phase round chains are gone (review-loop), so it is a revision like any further builder after the FAIL:
  traced `unchanged`, `rung_top`, and run on the live strong rung.
- ladder_builder_keyword: D5/D6 after a FAIL, the everyday listed entry is refused without a reason,
  then accepted with a reason: `revision` decision `unchanged`, no climb.
Same prerequisites and skips as test_replay.py.
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from driver import load_fixture
from test_replay import REASON, ReplayCase
from test_replay_ladder_fail_climb import CONFIG
from test_replay_review_flow import usage


@unittest.skipIf(REASON is not None, "replay prerequisites missing: %s" % REASON)
class TestLadderRevisionNegative(ReplayCase):
    def run_case(self, name, notices):
        rig = self.rig(name.replace("_", "-"), load_fixture(name), config=CONFIG)
        (rig.project / "a.txt").write_text("alpha\n", "utf-8")
        pi = rig.start()
        sid = pi.session_id()
        pi.prompt("[[replay:c1]] build it", timeout=60)
        for _ in range(notices):
            pi.wait_child_notify(timeout=180)
        pi.drain(20)
        pi.close()
        safe = "".join(c for c in sid if c.isalnum() or c in "-_")
        trace = rig.traces()["trace-" + safe]
        builders = [(x["kind"], x["model"]) for x in usage(rig, sid) if x["role"] == "builder"]
        revs = [(r["decision"], r["reason"]) for r in trace if r.get("event") == "revision" and r.get("decision") in ("climb", "unchanged", "no_strong", "keyword")]
        rungs = [r for r in trace if r.get("event") in ("rung_up", "rung_top")]
        return builders, revs, rungs, trace

    def test_builder_after_pass_does_not_climb(self):
        builders, revs, rungs, _ = self.run_case("ladder_builder_after_pass", 3)
        self.assertEqual(revs, [])
        self.assertEqual(rungs, [])
        self.assertEqual(builders, [("first", "builder"), ("first", "builder")])

    def test_second_builder_naming_another_phase_is_a_revision_without_chains(self):
        builders, revs, rungs, _ = self.run_case("ladder_two_builders_phase", 4)
        # only the first builder climbs; the P2 builder is traced `unchanged` (no round chains since the revision caps went)
        self.assertEqual(revs, [("climb", "review_fail"), ("unchanged", "review_fail")])
        # the P2 builder is a revision too, and the live rung is already strong: traced rung_top, no second rung_up
        self.assertEqual([r["event"] for r in rungs], ["rung_up", "rung_top"])
        # builders run in parallel and usage lines are written at run end: order varies
        self.assertIn(("first", "builder"), builders)
        self.assertEqual(sorted(builders), [("first", "builder"), ("strong-relaunch", "finalizer"), ("strong-relaunch", "finalizer")])  # the P2 builder takes the live strong rung

    def test_listed_weak_pick_after_fail_needs_a_reason_and_does_not_climb(self):
        builders, revs, rungs, trace = self.run_case("ladder_builder_keyword", 4)
        self.assertEqual([r["reason"] for r in trace if r["event"] == "launch_refused"], ["model_below_floor"])
        self.assertEqual(revs, [("unchanged", "review_fail")])
        self.assertEqual([r["event"] for r in rungs if r.get("reason") == "review_fail"], [])
        self.assertEqual(builders, [("first", "builder"), ("revision", "builder")])
        sized = [(r["model"], r["rung"], r["picked"]) for r in trace if r["event"] == "launch_sizing" and r.get("floor") == "review_fail"]
        self.assertEqual(sized, [("foreman-fake/builder", "default", "foreman")])


if __name__ == "__main__":
    unittest.main()
