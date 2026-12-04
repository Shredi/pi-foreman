"""Item 9: the close's own `.workflow/result-*.md`, appended to after the archive was taken, does not block `worktree_remove`
(it archives the folder fresh); the byte-equal exemption of `check_worktree` stays strict and an unrelated ignored file is refused."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_safe_ops_ignored_files import g
from test_safe_ops_workflow_archive import ArchiveBase, put, safe_ops

RESULT = ".workflow/result-20261203-1200-abcd1234.md"


class ResultAppendTest(ArchiveBase):
    ignore = True

    def appended(self):
        put(self.wt, RESULT, "result\n")
        snap = safe_ops.archive_workflow(str(self.wt), str(self.dest))
        with open(self.wt / RESULT, "a", encoding="utf-8") as f:
            f.write("## Merge cleanup\n")
        return snap

    def test_a_result_appended_after_the_archive_is_removed_with_the_worktree_and_archived_final(self):
        self.appended()
        safe_ops.op_worktree_remove(self.req())
        self.assertFalse(self.wt.exists())
        self.assertEqual((self.dest / Path(RESULT).name).read_text("utf-8"), "result\n## Merge cleanup\n")

    def test_the_byte_equal_check_stays_strict_for_a_stale_copy(self):
        snap = self.appended()
        with self.assertRaises(safe_ops.Precondition) as cm:
            safe_ops.check_worktree(str(self.wt), str(self.wt), safe_ops.ops_config({}), copied=snap["copied"])
        self.assertEqual(cm.exception.name, "ignored_files")

    def test_an_unrelated_ignored_file_is_still_refused(self):
        put(self.wt, ".gitignore", ".workflow/\nnotes.secret\n")
        g(self.wt, "add", ".gitignore")
        g(self.wt, "commit", "-q", "-m", "ignore")
        self.appended()
        put(self.wt, "notes.secret", "s\n")
        with self.assertRaises(safe_ops.Precondition) as cm:
            safe_ops.op_worktree_remove(self.req())
        self.assertEqual(cm.exception.name, "ignored_files")
        self.assertTrue(self.wt.exists())


if __name__ == "__main__":
    unittest.main()
