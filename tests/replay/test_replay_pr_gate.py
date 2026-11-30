"""Replay: review before PR (ledger items 10-12, 17) on the fake provider.

One foreman session walks the gate: a shell `gh pr create` is not refused for a missing or stale
review (the PR watch reports an unreviewed head instead); a `git push -o merge_request.create` on
the default branch goes to the judge (`danger-git-push`), `-o ci.skip` is not gated by the PR rule; a registered
package PR tool goes through the permission system (the owner allows it) and is refused without a
reviewer PASS at HEAD (no_review, stale_review). A child's `gh pr create` is refused (child) and
the PR tool in a workspace that is not a repository refuses (head_unknown). `gh` is a fake
program on PATH that leaves a marker file, so "allowed" means the program really ran.

Run: python -m unittest discover -s tests/replay -v (same prerequisites as test_replay.py).
"""
from __future__ import annotations

import os
import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from driver import load_fixture, tool_results, trace_of
from test_replay import REASON, ReplayCase

PR_TOOL = "github_create_pr"
ASK_YES = [{"confirmed": True, "value": "Yes"}] * 12  # answers a select and a confirm alike


def commit(project, msg):
    subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", msg],
                   cwd=str(project), check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)


def fake_gh(rig):
    """A `gh` that only records its arguments; returns (bin dir, marker file)."""
    bindir = rig.root / "fakebin"
    bindir.mkdir()
    marker = rig.root / "gh-ran.txt"
    (bindir / "gh").write_text('#!/bin/sh\necho "$@" >> "%s"\necho fake gh ran\n' % marker, "utf-8")
    (bindir / "gh").chmod(0o755)
    (bindir / "gh.cmd").write_text('@echo off\r\necho %%* >> "%s"\r\necho fake gh ran\r\n' % marker, "utf-8")
    return bindir, marker


def last(res):
    return res[-1]


@unittest.skipIf(REASON is not None, "replay prerequisites missing: %s" % REASON)
class TestPrGate(ReplayCase):
    def pr_rig(self, name):
        rig = self.rig(name, load_fixture("pr_gate"))
        commit(rig.project, "chore: init")
        bindir, marker = fake_gh(rig)
        env = {"PATH": str(bindir) + os.pathsep + os.environ.get("PATH", ""), "FOREMAN_FAKE_PR_TOOL": PR_TOOL}
        return rig, env, marker

    def attempt(self, pi, tag):
        return tool_results(pi.prompt("[[replay:%s]] go" % tag, answers=ASK_YES, timeout=90))

    def test_gate_walk(self):
        rig, env, marker = self.pr_rig("prgate")
        pi = rig.start(env=env)

        # a shell-opened PR is not refused for a missing review (the watch reports an unreviewed head)
        none = last(self.attempt(pi, "pr-gh"))
        self.assertFalse(none[1], none)
        self.assertNotIn("pr_refused", none[2])
        self.assertIn("fake gh ran", none[2])
        self.assertTrue(marker.exists(), "gh did not run without a review")

        self.attempt(pi, "pr-review")
        pi.wait_child_notify(timeout=120, answers=ASK_YES)
        # a tracked change, so the tree differs from the reviewed one (an empty commit keeps the review, D117)
        (rig.project / "after-review.txt").write_text("more work\n", "utf-8")
        subprocess.run(["git", "add", "after-review.txt"], cwd=str(rig.project), check=True)
        commit(rig.project, "feat: more work after the review")
        stale = last(self.attempt(pi, "pr-gh"))
        self.assertFalse(stale[1], stale)
        self.assertNotIn("pr_refused", stale[2])

        mr = last(self.attempt(pi, "pr-mr"))
        # push-judge-rule: no code check reads push options, so the push on the default branch goes to the judge (label `danger-git-push`);
        # the replay's review model clears every call, so the push is judged and runs: a judge look with that label, no git-push-protected block
        self.assertNotIn("git-push-protected", mr[2])
        gate = [r for recs_ in rig.traces().values() for r in recs_ if r.get("event") == "guard" and r.get("guard") == "gate" and r.get("toolFamily") == "bash"]
        self.assertIn(("allowed", "judge:danger-git-push"), [(r.get("decision"), r.get("rule")) for r in gate], gate)
        self.assertNotIn("git-push-protected", [r.get("rule") for r in gate])
        ci = last(self.attempt(pi, "pr-ci"))
        self.assertNotIn("pr_refused", ci[2], "ci.skip must not be gated by the PR rule")

        tool = last(self.attempt(pi, "pr-tool"))
        self.assertTrue(tool[1], tool)
        self.assertIn("pr_refused:stale_review", tool[2])
        pi.close()

        reasons = [r.get("reason") for r in trace_of(rig.traces(), "foreman") if r.get("event") == "pr_refused"]
        self.assertEqual(reasons, ["stale_review"])

    def test_pr_tool_after_empty_commit_keeps_review(self):
        rig, env, _ = self.pr_rig("prempty")
        pi = rig.start(env=env)
        self.attempt(pi, "pr-review")
        pi.wait_child_notify(timeout=120, answers=ASK_YES)
        # an empty commit keeps the reviewed tree, so the review stays valid (D117)
        commit(rig.project, "chore: empty commit after the review")
        tool = last(self.attempt(pi, "pr-tool"))
        pi.close()
        self.assertFalse(tool[1], tool)
        self.assertNotIn("pr_refused", tool[2])
        reasons = [r.get("reason") for r in trace_of(rig.traces(), "foreman") if r.get("event") == "pr_refused"]
        self.assertNotIn("stale_review", reasons)

    def test_pr_tool_without_review(self):
        rig, env, _ = self.pr_rig("prtool")
        pi = rig.start(env=env)
        tool = last(self.attempt(pi, "pr-tool"))
        pi.close()
        self.assertTrue(tool[1], tool)
        self.assertIn("pr_refused:no_review", tool[2])

    def test_child_pr_refused(self):
        rig, env, marker = self.pr_rig("prchild")
        pi = rig.start(env=env)
        pi.prompt("[[replay:pr-child]] go", answers=ASK_YES, timeout=90)
        notice, _ = pi.wait_child_notify(timeout=120, answers=ASK_YES)
        pi.close()
        self.assertIn("child: pr attempt finished", notice)
        self.assertTrue([p for p in rig.root.rglob("control.txt") if p.is_file()], "the child's harmless bash call did not run")
        self.assertFalse(marker.exists(), "the child's gh pr create reached the program")

    def test_non_repository_head_unknown(self):
        rig, env, marker = self.pr_rig("prnogit")
        # rename, not delete: git objects are read-only on Windows and rmtree fails there
        os.rename(str(rig.project / ".git"), str(rig.project / "git-off"))
        pi = rig.start(env=env)
        res = last(self.attempt(pi, "pr-tool"))
        pi.close()
        self.assertTrue(res[1], res)
        self.assertIn("pr_refused:head_unknown", res[2])
        self.assertFalse(marker.exists())


if __name__ == "__main__":
    unittest.main()
