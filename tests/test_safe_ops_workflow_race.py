"""audit-011: the `.workflow/` archive refuses when the folder changed after the check or while it was copied."""
from __future__ import annotations

import shutil
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_safe_ops_ignored_files import g, put, safe_ops
from test_safe_ops_workflow_archive import ArchiveBase


class WorkflowRaceTest(ArchiveBase):
    def checked(self):
        return safe_ops.check_worktree(str(self.wt), str(self.wt), safe_ops.ops_config(None),
                                       top_level=(".workflow",), archive_workflow=True)

    def refuses(self, chk):
        with self.assertRaises(safe_ops.Precondition) as cm:
            safe_ops.archive_before_remove(chk, str(self.dest))
        self.assertEqual(cm.exception.name, "worktree_dirty")
        self.assertTrue(self.wt.exists())
        return cm.exception

    def test_folder_made_tracked_after_the_check_refuses(self):
        put(self.wt, ".workflow/ledger.md", "x\n")
        chk = self.checked()
        g(self.wt, "add", "-f", ".workflow/ledger.md")
        e = self.refuses(chk)
        self.assertIn("changed after the check", str(e.detail))
        self.assertFalse(self.dest.exists())

    def test_case_variant_appearing_after_the_check_refuses(self):
        put(self.wt, ".workflow/ledger.md", "x\n")
        chk = self.checked()
        shutil.rmtree(str(self.wt / ".workflow"))
        put(self.wt, ".Workflow/n.md", "n\n")
        with mock.patch.object(safe_ops, "CASE_INSENSITIVE", True):
            self.refuses(chk)
        self.assertFalse(self.dest.exists())

    def test_folder_gone_entirely_goes_on(self):
        put(self.wt, ".workflow/ledger.md", "x\n")
        chk = self.checked()
        shutil.rmtree(str(self.wt / ".workflow"))
        self.assertIsNone(safe_ops.archive_before_remove(chk, str(self.dest)))

    def test_file_written_during_the_copy_refuses(self):
        put(self.wt, ".workflow/ledger.md", "x\n")
        chk = self.checked()
        real = safe_ops._copy_note

        def copy_and_write(src, dst, folder_ident):
            out = real(src, dst, folder_ident)
            put(self.wt, ".workflow/late.md", "late\n")
            return out

        with mock.patch.object(safe_ops, "_copy_note", side_effect=copy_and_write):
            e = self.refuses(chk)
        self.assertIn("while it was archived", str(e.detail))

    def test_file_changed_during_the_copy_refuses(self):
        put(self.wt, ".workflow/ledger.md", "x\n")
        chk = self.checked()
        real = safe_ops._copy_note

        def copy_and_grow(src, dst, folder_ident):
            out = real(src, dst, folder_ident)
            put(self.wt, ".workflow/ledger.md", "xxxxxx\n")
            return out

        with mock.patch.object(safe_ops, "_copy_note", side_effect=copy_and_grow):
            self.refuses(chk)

    def test_an_unchanged_folder_still_archives(self):
        put(self.wt, ".workflow/ledger.md", "x\n")
        chk = self.checked()
        res = safe_ops.archive_before_remove(chk, str(self.dest))
        self.assertEqual(res["files"], 1)
        self.assertIn(".workflow/", chk["untracked"])


class WorkflowArchiveFreshTest(ArchiveBase):
    def test_reused_old_archive_folder_gets_a_fresh_mtime(self):
        import os
        import time
        put(self.wt, ".workflow/ledger.md", "x\n")
        state = self.tmp / "state"
        self.dest = state / "workflow-archive" / "wt"
        self.dest.mkdir(parents=True)
        old = time.time() - 90 * 86400
        os.utime(str(self.dest), (old, old))
        chk = safe_ops.check_worktree(str(self.wt), str(self.wt), safe_ops.ops_config(None),
                                      top_level=(".workflow",), archive_workflow=True)
        safe_ops.archive_before_remove(chk, str(self.dest))
        self.assertGreater(os.lstat(str(self.dest)).st_mtime, time.time() - 3600)
        sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
        import foreman_close as fcl
        self.assertEqual(fcl.prune_archives(str(state)), 0)
        self.assertTrue(self.dest.exists())


if __name__ == "__main__":
    unittest.main()
