"""A planning session asks the owner only for real decisions: the instruction, reviewer and brief-footer texts."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
from test_foreman_config import render_prompt
import test_foreman_session as base

fsn = base.fsn
ROOT = Path(__file__).resolve().parent.parent
KNOBS = {"ledgerhelper": "tool", "reviewperrevision": "on", "trivialpath": "builder",
         "ladder": "on", "factrulings": "on", "launchbriefs": "on", "reviewmarks": "on", "research": "on",
         "planreview": "on", "tools.pr": "on", "sizing": "on", "show": "on", "multisession": "on"}
DECISION = "record it as a `defect` finding whose text starts `DECISION:` (`DECISION: <the question for the user>`)"


class ForemanTextTest(unittest.TestCase):
    def rendered(self, **over):
        text = (ROOT / "instructions" / "foreman.md").read_text(encoding="utf-8")
        return render_prompt(text, {**KNOBS, **over})

    def test_plan_review_line_revises_without_asking(self):
        out = self.rendered()
        self.assertIn("After a FAIL (`plan_revision_required`) revise it and have it reviewed again without asking while the findings are defects or gaps.", out)
        self.assertIn("marked it `DECISION:`", out)
        self.assertIn("Go to the checkpoint with a FAIL only for such findings.", out)
        self.assertNotIn("revise the plan once", out)

    def test_third_fail_in_a_row_cuts_splits_or_asks(self):
        out = self.rendered()
        self.assertIn("From the third FAIL in a row (count in the ledger; a rename keeps it), do not patch: cut the failing part, split it out, or ask (the user at the pane, else the parent). Ask before a cut that changes what the user gets, or if the next review fails too.", out)
        self.assertNotIn("as often as needed", out)
        self.assertNotIn("every fifth", out)

    def test_plan_phase_asks_once_never_both(self):
        out = self.rendered()
        self.assertIn("real decisions only: in a session a parent opened ask the parent with one plain intercom `send` whose first line starts with `Question` (long detail in a file in the handoff dir that the message names), then end your turn: the answer arrives as a message and starts your next turn; no blocking ask, no `foreman_wait`. Only when intercom cannot reach the parent ask by file (`ask.md`). Ask the user with `ask_user_question` instead when the decision is the user's and a human is at the pane; one channel per question.", out)
        self.assertIn("At a `[review_loop]` stop in such a session, report the open findings to the parent the same way and end your turn; the parent lifts the stop with a brief, a message does not.", out)


class ReviewerTextTest(unittest.TestCase):
    def test_reviewer_marks_decision_findings_after_the_verdict_word(self):
        # the plan-review paragraph lives once, in instructions/reviewer.md (it reaches every review role)
        text = (ROOT / "instructions" / "reviewer.md").read_text(encoding="utf-8")
        self.assertIn(DECISION, text)
        self.assertIn("every other finding is a defect the foreman fixes", text)
        role = (ROOT / "agents" / "reviewer.md").read_text(encoding="utf-8")
        self.assertNotIn(DECISION, role)
        self.assertIn("or start with `DECISION:`", role)
        self.assertLessEqual(len(role.splitlines()), 30)


class ReviewerIncompleteRuleTest(unittest.TestCase):
    def test_reviewer_names_the_incomplete_verdict(self):
        text = (ROOT / "agents" / "reviewer.md").read_text(encoding="utf-8")
        self.assertIn("`incomplete` (the checks could not run, or the change looks clean but a mandatory piece of evidence is missing; give a `reason` that names the smallest missing evidence and who must supply it, and give the affected item `open`", text)
        self.assertIn("A fail needs a failed item or a `defect`", text)
        self.assertLessEqual(len(text.splitlines()), 30)


class FooterTextTest(unittest.TestCase):
    def check(self, text, to_parent="by file (`ask.md`)"):
        self.assertIn("Findings of your plan review that are defects or gaps are not questions: revise and have the plan reviewed again; from the third FAIL in a row cut or split the plan, or ask.", text)
        self.assertIn("goes to the user with `ask_user_question`", text)
        self.assertIn("everything else you cannot settle goes to the parent " + to_parent, text)
        self.assertIn("When unsure whether it is a decision, ask the parent.", text)
        self.assertNotIn("Ask the parent questions with", text)

    def test_local_footer(self):
        self.check(fsn.footer("demo", True), "in a message whose first line starts with `Question`")
        self.assertNotIn("Findings of your plan review", fsn.footer("demo", False))

    def test_remote_footer(self):
        self.check(fsn.remote_footer("demo", True))


if __name__ == "__main__":
    unittest.main()
