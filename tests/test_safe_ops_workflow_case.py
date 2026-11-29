"""D247 revision: case variants of `.workflow`, and `check_worktree`'s default (base) behaviour for tracked `.workflow/`."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_safe_ops_ignored_files import g, put, safe_ops
from test_safe_ops_workflow_archive import ArchiveBase


class WorkflowCaseTest(ArchiveBase):
    def commit_tracked(self, name):
        put(self.wt, name + "/keep.md", "k\n")
        g(self.wt, "add", "-f", name)
        g(self.wt, "commit", "-q", "-m", "wf")
        g(self.repo, "merge", "-q", "--ff-only", "feat")

    def check_no_damage(self, name):
        try:
            safe_ops.op_worktree_remove(self.req())
            self.assertFalse(self.wt.exists())  # removed as before
        except safe_ops.Precondition as e:
            self.assertNotEqual(e.name, "git_failed")
            self.assertTrue((self.wt / name / "keep.md").is_file())  # refused: nothing deleted
        self.assertFalse(self.dest.exists())  # never copied

    @unittest.skipUnless(safe_ops.CASE_INSENSITIVE, "needs a case-insensitive disk")
    def test_tracked_variant_on_a_case_insensitive_disk(self):
        self.commit_tracked(".Workflow")
        self.check_no_damage(".Workflow")

    def test_tracked_variant_with_case_insensitive_mock(self):
        self.commit_tracked(".Workflow")
        with mock.patch.object(safe_ops, "CASE_INSENSITIVE", True):
            self.assertTrue(safe_ops.workflow_tracked(self.wt))
            self.assertFalse(safe_ops.workflow_archivable(self.wt))
            self.check_no_damage(".Workflow")

    def test_untracked_variant_is_not_archived_and_refuses_as_before(self):
        put(self.wt, ".Workflow/n.md", "n\n")
        with mock.patch.object(safe_ops, "CASE_INSENSITIVE", True):
            self.assertFalse(safe_ops.workflow_archivable(self.wt))
            self.refused("worktree_dirty")
        self.assertTrue((self.wt / ".Workflow" / "n.md").is_file())
        self.assertFalse(self.dest.exists())

    def test_exact_untracked_name_is_archivable(self):
        put(self.wt, ".workflow/n.md", "n\n")
        self.assertTrue(safe_ops.workflow_archivable(self.wt))


class TrackedDefaultTest(ArchiveBase):
    ignore = False

    def test_check_worktree_default_keeps_the_exemption_for_tracked_workflow(self):
        put(self.wt, ".gitignore", ".workflow/scratch/\n")
        put(self.wt, ".workflow/README.md", "r\n")
        g(self.wt, "add", ".gitignore", ".workflow/README.md")
        g(self.wt, "commit", "-q", "-m", "wf")
        put(self.wt, ".workflow/scratch/n.md", "n\n")
        chk = safe_ops.check_worktree(str(self.wt), str(self.wt), safe_ops.ops_config(None),
                                    verified_merged=True, top_level=(".workflow",))
        self.assertEqual(chk["target"], str(self.wt))


if __name__ == "__main__":
    unittest.main()
