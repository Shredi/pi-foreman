"""D247: the closed-child reaper copies the worktree's `.workflow/` into `<handoff>/workflow` before it removes the worktree."""
from __future__ import annotations

import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import foreman_session as fsn
import safe_ops


CHILD = "00000000-0000-0000-0000-0000000000c1"


class ReapArchiveTest(unittest.TestCase):
    def git(self, cwd, *args):
        return subprocess.run(["git", "-C", str(cwd), "-c", "core.autocrlf=false", "-c", "user.name=t", "-c", "user.email=t@example.invalid"] + list(args),
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, check=True).stdout.decode()

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="reap_arch_")).resolve()
        self.addCleanup(shutil.rmtree, str(self.tmp), True)
        self.adir = self.tmp / "agent"
        self.adir.mkdir()
        (self.adir / "foreman.json").write_text(json.dumps({"close": {"worktreeDir": str(self.tmp / "wts" / "<repo>")}}), "utf-8")
        self.repo = self.tmp / "repo"
        self.repo.mkdir()
        self.git(self.repo, "init", "-q", "-b", "main")
        (self.repo / "a.txt").write_text("a\n", "utf-8")
        self.git(self.repo, "add", "a.txt")
        self.git(self.repo, "commit", "-q", "-m", "init")
        self.wt = self.tmp / "wts" / "repo" / "child"
        self.git(self.repo, "worktree", "add", "-q", "-b", "child", str(self.wt))
        self.entry = {"cwd": str(self.wt), "child": CHILD}
        self.hand = self.tmp / "handoff"
        self.hand.mkdir()
        (self.wt / ".workflow").mkdir()
        (self.wt / ".workflow" / "notes.md").write_text("n\n", "utf-8")

    def test_the_folder_is_copied_and_the_worktree_goes(self):
        self.entry["handoff"] = str(self.hand)
        self.assertIsNone(fsn.remove_closed_worktree(self.adir, self.entry, []))
        self.assertFalse(self.wt.exists())
        self.assertEqual((self.hand / "workflow" / "notes.md").read_text("utf-8"), "n\n")

    def test_a_link_keeps_the_worktree_and_a_retry_adds_no_folder(self):
        self.entry["handoff"] = str(self.hand)
        os.symlink(str(self.repo / "a.txt"), str(self.wt / ".workflow" / "lnk"))
        why = fsn.remove_closed_worktree(self.adir, self.entry, [])
        self.assertIn("archive left out", why or "")
        self.assertTrue(self.wt.exists())
        self.assertIsNotNone(fsn.remove_closed_worktree(self.adir, self.entry, []))
        self.assertEqual([p.name for p in self.hand.iterdir()], ["workflow"])

    def test_the_archive_preview_cleans_the_handoff_path(self):
        handoff = self.hand / "round-\u202e\u2028"
        handoff.mkdir()
        self.entry["handoff"] = str(handoff)
        plan, reason = fsn.decide_closed_worktree(self.adir, self.entry, [], [])
        self.assertIsNone(reason)
        out = io.StringIO()
        fsn.run_reap_actions(plan, self.entry, out)
        self.assertIn(f".workflow/ to {self.hand / 'round-??' / 'workflow'}", out.getvalue())

    def test_the_archive_refusal_is_not_truncated(self):
        self.entry["handoff"] = str(self.hand)
        names = [f"{n}-{'x' * 105}.md" for n in range(3)]
        for name in names:
            (self.wt / ".workflow" / name).write_bytes(b"xx")
        with mock.patch.object(safe_ops, "SNAPSHOT_CAP", 1):
            why = fsn.remove_closed_worktree(self.adir, self.entry, [])
        self.assertIsNotNone(why)
        self.assertTrue(all(name in why for name in names), why)
        self.assertTrue(why.endswith("; nothing was removed"), why)
        self.assertTrue(self.wt.exists())

    def test_no_handoff_dir_keeps_the_worktree(self):
        self.assertEqual(fsn.remove_closed_worktree(self.adir, self.entry, []), "no handoff dir for the .workflow/ archive")
        self.assertTrue(self.wt.exists())

    def test_tracked_workflow_without_a_handoff_is_removed_as_before(self):
        self.git(self.wt, "add", "-f", ".workflow")
        self.git(self.wt, "commit", "-q", "-m", "wf")
        self.git(self.repo, "merge", "-q", "--ff-only", "child")
        self.assertIsNone(fsn.remove_closed_worktree(self.adir, self.entry, []))
        self.assertFalse(self.wt.exists())


if __name__ == "__main__":
    unittest.main()
