"""D246: `foreman session open --check-only` runs the quick local open checks (and, with --worktree, the local part of
the worktree plan) and writes nothing; no fetch and no base resolution."""
from __future__ import annotations

import os
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_foreman_session_worktree as base  # noqa: E402
import foreman_session as fsn  # noqa: E402

git = base.git


class CheckOnlyTest(unittest.TestCase):
    run_main = base.WorktreeOpenTest.run_main

    def setUp(self):
        base.WorktreeOpenTest.setUp(self)

    def nothing_written(self):
        self.assertFalse(self.target.exists())
        self.assertFalse((self.agent / "pi-foreman" / "handoffs").exists())
        self.assertFalse((self.agent / "pi-foreman" / "state" / "sessions.json").exists())

    def test_a_good_worktree_open_prints_ok_and_writes_nothing(self):
        with mock.patch.object(fsn, "create_worktree") as create:
            code, out, err = self.run_main("--worktree", "--check-only")
        self.assertEqual((code, out.strip()), (0, "ok"), err)
        create.assert_not_called()
        self.nothing_written()

    def test_a_checkout_without_origin_is_refused(self):
        git(self.work, "remote", "remove", "origin")
        code, out, err = self.run_main("--worktree", "--check-only")
        self.assertNotEqual(code, 0)
        self.assertIn("remote named origin", out + err)
        self.nothing_written()

    def test_an_existing_branch_is_refused(self):
        git(self.work, "branch", "round/demo")
        code, out, err = self.run_main("--worktree", "--check-only")
        self.assertNotEqual(code, 0)
        self.assertIn("the branch exists", out + err)
        self.nothing_written()

    def test_a_bad_label_is_refused(self):
        code, out, err = self.run_main("--worktree", "--check-only", label="-bad")
        self.assertNotEqual(code, 0)
        self.assertIn("label", out + err)
        self.nothing_written()

    def test_a_base_of_an_unfetched_remote_branch_is_not_checked(self):
        with mock.patch.object(fsn, "git_out", wraps=fsn.git_out) as spy:
            code, out, err = self.run_main("--worktree", "--check-only", "--base", "origin/not-fetched-yet")
        self.assertEqual(code, 0, err)
        self.assertFalse([c for c in spy.call_args_list if c.args[1][:1] in (["fetch"], ["ls-remote"])])
        self.nothing_written()

    def test_a_base_starting_with_a_dash_is_refused(self):
        code, out, err = self.run_main("--worktree", "--check-only", "--base", "-x")
        self.assertNotEqual(code, 0)
        self.assertIn("--base", out + err)

    def test_without_worktree_it_checks_the_brief_and_writes_nothing(self):
        code, out, err = self.run_main("--check-only")
        self.assertEqual((code, out.strip()), (0, "ok"), err)
        self.nothing_written()
        self.brief.unlink()
        code, out, err = self.run_main("--check-only")
        self.assertNotEqual(code, 0)

    def test_with_machine_it_is_refused(self):
        code, out, err = self.run_main("--check-only", "--machine", "beta")
        self.assertNotEqual(code, 0)
        self.assertIn("--check-only", out + err)


if __name__ == "__main__":
    unittest.main()
