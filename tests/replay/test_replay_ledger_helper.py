"""Replay: ceremony.ledgerHelper (foreman_ledger tool, pure-ledger bash, off) on the fake provider.

After a reviewer PASS four ledger marks through the tool, or a pure-ledger bash compound, go through
and so does the finish. The tool closes V after a PASS that still stands
(traced attested, no stop_hold after it); before a review and after a FAIL it
refuses, and the escape-hatch finish leaves V open. A reviewer child launched with `items: ["V"]` closes V on the foreman's
ledger through its `review_verdict` call (a result for item 1 is refused: not a launch item) and may do nothing else with it; it has no foreman_ledger tool. The other reviewer records carry no item results, so the harness marks nothing itself. "off" keeps the old behaviour: no tool,
every ledger shell call counts. A foreman ledger shell call refused by a permission rule is traced ledger_call allowed false.
Same prerequisites and skips as test_replay.py.
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from driver import PROVIDER_A, load_fixture, tool_results
from test_replay import REASON, ReplayCase
from test_replay_ceremony_gate import events

V_REFUSAL = "V closes after a reviewer PASS that still stands"


@unittest.skipIf(REASON is not None, "replay prerequisites missing: %s" % REASON)
class TestLedgerHelper(ReplayCase):
    def run_flow(self, tag, config=None, notices=2):
        rig = self.rig("lh-" + tag, load_fixture("ledger_helper"), config=config)
        (rig.project / "a.txt").write_text("alpha\n", "utf-8")
        pi = rig.start()
        sid = pi.session_id()
        recs = pi.prompt("[[replay:%s1]] build it" % tag, timeout=60)
        for _ in range(notices):
            recs += pi.wait_child_notify(timeout=180)[1]
        pi.close()
        return rig, sid, recs

    def ledger(self, rig, topic):
        return (rig.project / ".workflow" / ("LEDGER-%s.md" % topic)).read_text("utf-8")

    def done(self, rig, topic):
        p = rig.project / ".workflow" / ("LEDGER-%s.done.md" % topic)
        return p.read_text("utf-8") if p.exists() else ""

    def log(self, rig, topic):
        p = rig.project / ".workflow" / ("LEDGER-%s.log" % topic)
        return p.read_text("utf-8") if p.exists() else ""

    def test_four_tool_marks_after_pass_do_not_count(self):
        rig, sid, recs = self.run_flow("a")
        res = [(n, e) for n, e, _ in tool_results(recs) if n in ("foreman_ledger", "read")]
        self.assertEqual(res, [("foreman_ledger", False)] * 4 + [("read", False)], tool_results(recs))
        self.assertEqual(events(rig, sid, "finish_refused"), [])
        self.assertNotIn("- [ ]", self.ledger(rig, "la"))
        self.assertEqual([(r["kind"], r["allowed"], r["items"]) for r in events(rig, sid, "ledger_call")], [("mark", True, str(i)) for i in range(1, 5)])

    def test_pure_ledger_bash_after_pass_does_not_count(self):
        rig, sid, recs = self.run_flow("b")
        res = [(n, e) for n, e, _ in tool_results(recs) if n in ("bash", "read")]
        self.assertEqual(res, [("bash", False), ("bash", False), ("read", False)], tool_results(recs))
        self.assertNotIn("- [ ]", self.ledger(rig, "lb"))
        self.assertEqual([(r["kind"], r["allowed"]) for r in events(rig, sid, "ledger_call")], [("bash", True), ("bash", True)])

    def test_v_closed_by_tool_after_pass(self):
        rig, sid, recs = self.run_flow("c")
        res = tool_results(recs, "foreman_ledger")
        self.assertEqual([e for _, e, _ in res], [False], res)
        self.assertIn("- [x] V. fresh-eyes verification passed — closed by the foreman after a reviewer PASS", self.done(rig, "lc"))
        self.assertNotIn("- [ ] V.", self.ledger(rig, "lc"))
        self.assertNotIn("- [x]", self.ledger(rig, "lc"))
        calls = events(rig, sid, "ledger_call")
        self.assertEqual([(r["kind"], r["items"], r.get("attested")) for r in calls], [("mark", "V", True)])
        trace = [r for r in rig.traces()["trace-" + "".join(c for c in sid if c.isalnum() or c in "-_")]]
        after = trace[trace.index(calls[0]):]
        self.assertEqual([r for r in after if r.get("event") in ("stop_hold", "finish_refused")], [])

    def test_v_refused_before_pass_and_after_fail_escape_hatch_keeps_it_open(self):
        rig, sid, recs = self.run_flow("d")
        res = tool_results(recs, "foreman_ledger")
        self.assertEqual([e for _, e, _ in res], [True, True], res)
        for _, _, text in res:
            self.assertIn(V_REFUSAL, text)
        self.assertEqual([(r["kind"], r["allowed"]) for r in events(rig, sid, "ledger_call")], [("mark", False)] * 2)
        self.assertEqual([r["missing"] for r in events(rig, sid, "ceremony_incomplete")], ["reviewer"])
        self.assertIn("- [ ] V. fresh-eyes verification passed", self.ledger(rig, "ld"))

    def test_off_has_no_tool_and_ledger_bash_runs(self):
        cfg = {"ceremony": {"ledgerHelper": "off"}}
        rig, sid, recs = self.run_flow("f", config=cfg)
        res = [(n, e) for n, e, _ in tool_results(recs) if n in ("foreman_ledger", "bash")]
        self.assertEqual(res, [("foreman_ledger", True), ("bash", False), ("bash", False)], tool_results(recs))
        self.assertIn("- [x] 2. b", self.done(rig, "lf"))  # the second ledger bash ran: no recheck budget refuses it
        self.assertNotIn("- [ ] 2. b", self.ledger(rig, "lf"))

    def test_permission_denied_ledger_bash_traced_not_allowed(self):
        # PR C: a ledger line runs (the other tests here), so the denial comes from the judge: both lines end in `git branch -D old-topic`
        # (judge-first), the judge answers unsure and refuses both with no dialog (Who decides): the gate text is "pi-foreman: refused: ..." and both lines are traced as not allowed
        rig = self.rig("lh-h", load_fixture("ledger_helper"), config={"providers": {PROVIDER_A: {"review": {"model": "%s/review-ask" % PROVIDER_A}}}})
        pi = rig.start()
        sid = pi.session_id()
        res = tool_results(pi.prompt("[[replay:h1]] go", answers=[{"cancelled": True}] * 2, timeout=60), "bash")
        pi.close()
        self.assertEqual([e for _, e, _ in res], [True, True], res)
        self.assertIn("pi-foreman:", res[0][2])
        self.assertEqual([(r["kind"], r["allowed"]) for r in events(rig, sid, "ledger_call")], [("bash", False), ("bash", False)])

    def test_reviewer_child_closes_v_and_nothing_else(self):
        rig, sid, recs = self.run_flow("g")
        text = self.ledger(rig, "lg")
        self.assertIn("- [ ] 1. a", text, "a reviewer child may not mark other items")
        self.assertNotIn("- [ ] V.", text)
        self.assertNotIn("- [x]", text)
        self.assertIn("- [x] V. fresh-eyes verification passed\n", self.done(rig, "lg"))
        self.assertRegex(self.log(rig, "lg"), r"\[V\] verified by reviewer PASS \(run \S+\)")
        self.assertEqual(events(rig, sid, "ledger_call"), [], "child calls are not foreman ledger calls")

    def test_upsert_appends_rewrites_keeps_state_and_is_idempotent(self):
        rig = self.rig("lh-i", load_fixture("ledger_helper"))
        pi = rig.start()
        sid = pi.session_id()
        res = tool_results(pi.prompt("[[replay:i1]] go", timeout=60), "foreman_ledger")
        pi.close()
        self.assertEqual([e for _, e, _ in res], [False, False, False, False, False, True], res)
        self.assertIn("added 2: - [ ] 2. b", res[0][2])
        self.assertIn("counts: 3 open, 0 closed", res[0][2])
        self.assertIn("upserted 2", res[1][2])
        self.assertIn("counts: 3 open, 0 closed", res[1][2])
        self.assertIn("marked 2: - [x] 2. b2", res[2][2])
        self.assertIn("counts: 2 open, 1 closed", res[2][2])
        self.assertIn("upserted 2", res[3][2])
        self.assertIn("counts: 2 open, 1 closed", res[3][2])
        self.assertIn("(no-op)", res[4][2])
        self.assertIn("item 9 not found", res[5][2])
        text = self.ledger(rig, "li")
        self.assertIn("- [ ] 1. a", text)
        self.assertIn("- [ ] V.", text)
        self.assertNotIn("- [x]", text)
        self.assertNotIn("b2", text)
        self.assertNotIn("b3", text)
        self.assertNotIn("  > ", text)
        done_text = self.done(rig, "li")
        self.assertIn("- [x] 2. b3", done_text)
        self.assertNotIn("b2", done_text)
        log_text = self.log(rig, "li")
        self.assertIn("[2] ledger mark", log_text)
        self.assertIn("[2] ledger upsert: b3", log_text)
        self.assertEqual([(r["kind"], r["allowed"], r.get("items")) for r in events(rig, sid, "ledger_call")][:3], [("upsert", True, "2"), ("upsert", True, "2"), ("mark", True, "2")])


if __name__ == "__main__":
    unittest.main()
