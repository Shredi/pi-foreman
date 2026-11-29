"""D247 revision: the reaper gives a case variant of `.workflow/` the old rules (no copy, no exemption, no delete)."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_foreman_session_reap_archive as ra
import foreman_session as fsn
import safe_ops


class ReapCaseTest(unittest.TestCase):
    git = ra.ReapArchiveTest.git

    def setUp(self):
        ra.ReapArchiveTest.setUp(self)
        (self.wt / ".workflow" / "notes.md").unlink()
        (self.wt / ".workflow").rmdir()

    def test_tracked_variant_with_a_handoff_is_not_copied_or_broken(self):
        (self.wt / ".Workflow").mkdir()
        (self.wt / ".Workflow" / "keep.md").write_text("k\n", "utf-8")
        self.git(self.wt, "add", "-f", ".Workflow")
        self.git(self.wt, "commit", "-q", "-m", "wf")
        self.git(self.repo, "merge", "-q", "--ff-only", "child")
        self.entry["handoff"] = str(self.hand)
        with mock.patch.object(safe_ops, "CASE_INSENSITIVE", True):
            why = fsn.remove_closed_worktree(self.adir, self.entry, [])
        self.assertNotIn("git_failed", why or "")
        self.assertFalse((self.hand / "workflow").exists())
        if why:
            self.assertTrue((self.wt / ".Workflow" / "keep.md").is_file())

    def test_untracked_variant_is_kept_without_a_copy(self):
        (self.wt / ".Workflow").mkdir()
        (self.wt / ".Workflow" / "n.md").write_text("n\n", "utf-8")
        self.entry["handoff"] = str(self.hand)
        with mock.patch.object(safe_ops, "CASE_INSENSITIVE", True):
            why = fsn.remove_closed_worktree(self.adir, self.entry, [])
        self.assertTrue(why)
        self.assertTrue((self.wt / ".Workflow" / "n.md").is_file())
        self.assertFalse((self.hand / "workflow").exists())


if __name__ == "__main__":
    unittest.main()
