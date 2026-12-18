"""D247: `foreman_worktree_remove` copies a top-level `.workflow/` to the adapter's `workflowArchive` folder after every
other check passed, and removes the worktree only when the copy is complete; `.pi-tmp/` is disposable."""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_safe_ops_ignored_files import g, put, safe_ops


class ArchiveBase(unittest.TestCase):
    ignore = False

    def setUp(self):
        self.tmp = Path(os.path.realpath(tempfile.mkdtemp(prefix="wf_archive_test_")))
        self.addCleanup(shutil.rmtree, str(self.tmp), True)
        patch = mock.patch.dict(os.environ, {"GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"})
        patch.start()
        self.addCleanup(patch.stop)
        self.repo = self.tmp / "repo"
        self.repo.mkdir()
        g(self.repo, "init", "-q", "-b", "main")
        put(self.repo, "README")
        if self.ignore:
            put(self.repo, ".gitignore", ".workflow/\n")
        g(self.repo, "add", ".")
        g(self.repo, "commit", "-q", "-m", "init")
        self.wt = self.tmp / "wt"
        g(self.repo, "worktree", "add", "-q", "-b", "feat", str(self.wt))
        self.dest = self.tmp / "handoff" / "workflow"

    def req(self, archive="default", args=None, **extra):
        r = {"cwd": str(self.wt), "args": {"path": str(self.wt)}}
        if archive == "default":
            archive = str(self.dest)
        if archive:
            r["workflowArchive"] = archive
        if args:
            r["args"].update(args)
        r.update(extra)
        return r

    def refused(self, name, **kw):
        with self.assertRaises(safe_ops.Precondition) as cm:
            safe_ops.op_worktree_remove(self.req(**kw))
        self.assertEqual(cm.exception.name, name)
        return cm.exception


class ArchiveRemoveTest(ArchiveBase):
    def test_a_not_ignored_workflow_folder_is_copied_then_removed(self):
        put(self.wt, ".workflow/ledger.md", "x\n")
        res = safe_ops.op_worktree_remove(self.req())
        self.assertFalse(self.wt.exists())
        self.assertEqual((self.dest / "ledger.md").read_text("utf-8"), "x\n")
        self.assertEqual(res["workflowArchive"], {"dir": str(self.dest), "files": 1})

    def test_the_key_in_args_is_ignored(self):
        put(self.wt, ".workflow/ledger.md")
        e = self.refused("worktree_dirty", archive=None, args={"workflowArchive": str(self.dest)})
        self.assertTrue(self.wt.exists())
        self.assertFalse(self.dest.exists())
        self.assertIn("git status", str(e.detail))


class IgnoredWorkflowTest(ArchiveBase):
    ignore = True

    def test_with_the_key_it_is_archived_and_removed(self):
        put(self.wt, ".workflow/ledger.md", "y\n")
        safe_ops.op_worktree_remove(self.req())
        self.assertFalse(self.wt.exists())
        self.assertEqual((self.dest / "ledger.md").read_text("utf-8"), "y\n")

    def test_without_the_key_it_refuses(self):
        put(self.wt, ".workflow/ledger.md")
        self.refused("ignored_files", archive=None)
        self.assertTrue(self.wt.exists())


class ArchiveRefusalTest(ArchiveBase):
    def test_a_link_inside_the_folder_refuses_and_keeps_both(self):
        put(self.wt, ".workflow/ledger.md", "x\n")
        os.symlink(str(self.repo / "README"), str(self.wt / ".workflow" / "lnk"))
        e = self.refused("worktree_dirty")
        self.assertIn("left out", str(e.detail))
        self.assertTrue(self.wt.exists())
        self.assertTrue((self.dest / "ledger.md").exists())
        self.refused("worktree_dirty")  # a retry overwrites the same files
        self.assertEqual([p.name for p in self.dest.parent.iterdir()], ["workflow"])

    def test_a_nested_repository_refuses(self):
        put(self.wt, ".workflow/ledger.md")
        put(self.wt, ".workflow/sub/deep/.git/HEAD", "x\n")
        self.refused("worktree_dirty")
        self.assertTrue(self.wt.exists())
        self.assertFalse(self.dest.exists())

    def test_a_top_level_dot_git_refuses(self):
        put(self.wt, ".workflow/ledger.md")
        put(self.wt, ".workflow/.git", "gitdir: elsewhere\n")
        self.refused("worktree_dirty")
        self.assertTrue(self.wt.exists())
        self.assertFalse(self.dest.exists())

    def test_an_untracked_user_file_refuses_before_any_copy(self):
        put(self.wt, ".workflow/ledger.md")
        put(self.wt, "mine.txt", "m\n")
        self.refused("worktree_dirty")
        self.assertTrue(self.wt.exists())
        self.assertFalse(self.dest.exists())

    def test_a_relative_archive_is_a_bad_request(self):
        put(self.wt, ".workflow/ledger.md")
        self.refused("bad_request", archive="rel/workflow")
        self.assertTrue(self.wt.exists())

    def test_an_archive_inside_the_worktree_is_a_bad_request(self):
        put(self.wt, ".workflow/ledger.md")
        self.refused("bad_request", archive=str(self.wt / "keep"))
        self.assertTrue(self.wt.exists())

    def test_a_copy_error_refuses_and_keeps_the_worktree(self):
        put(self.wt, ".workflow/ledger.md")
        with mock.patch.object(safe_ops, "archive_workflow", side_effect=PermissionError(13, "Permission denied")):
            e = self.refused("worktree_dirty")
        self.assertIn("archive failed: Permission denied", str(e.detail))
        self.assertTrue(self.wt.exists())

    def test_an_unwritable_archive_folder_refuses(self):
        put(self.wt, ".workflow/ledger.md")
        blocker = self.tmp / "blocker"
        blocker.write_text("file\n", "utf-8")
        self.refused("worktree_dirty", archive=str(blocker / "workflow"))
        self.assertTrue(self.wt.exists())


class PiTmpTest(ArchiveBase):
    def test_pi_tmp_is_disposable(self):
        put(self.wt, ".pi-tmp/x", "t\n")
        safe_ops.op_worktree_remove(self.req(archive=None))
        self.assertFalse(self.wt.exists())


class VerifiedMergedArchiveTest(ArchiveBase):
    def setUp(self):
        super().setUp()
        put(self.wt, "new.txt", "n\n")
        g(self.wt, "add", ".")
        g(self.wt, "-c", "user.name=t", "-c", "user.email=t@e.invalid", "commit", "-q", "-m", "work")
        self.sha = subprocess.run(["git", "rev-parse", "HEAD"], cwd=str(self.wt), stdout=subprocess.PIPE, check=True).stdout.decode().strip()
        put(self.wt, ".workflow/ledger.md", "v\n")

    def test_verified_merged_with_the_key_archives_and_removes(self):
        res = safe_ops.op_worktree_remove(self.req(verifiedMerged=self.sha, verifiedBranch="feat"))
        self.assertFalse(self.wt.exists())
        self.assertEqual((self.dest / "ledger.md").read_text("utf-8"), "v\n")
        self.assertEqual(res["workflowArchive"]["files"], 1)

    def test_a_stale_merge_refuses_before_the_copy(self):
        self.refused("verified_merged_stale", verifiedMerged="0" * 40, verifiedBranch="feat")
        self.assertTrue(self.wt.exists())
        self.assertFalse(self.dest.exists())


class TrackedWorkflowTest(ArchiveBase):
    def tracked(self, rel="x/r.md"):
        put(self.wt, ".workflow/" + rel, "t\n")
        g(self.wt, "add", "-f", ".workflow")
        g(self.wt, "-c", "user.name=t", "-c", "user.email=t@e.invalid", "commit", "-q", "-m", "wf")
        g(self.repo, "merge", "-q", "--ff-only", "feat")  # merged: the old rules then let the remove through

    def test_tracked_files_are_removed_as_before_without_an_archive(self):
        self.tracked()
        safe_ops.op_worktree_remove(self.req())
        self.assertFalse(self.wt.exists())
        self.assertFalse(self.dest.exists())

    def test_tracked_files_are_not_deleted_before_git_refuses(self):
        self.tracked()
        put(self.wt, ".workflow/x/extra.md", "e\n")  # untracked inside a tracked folder: old rules refuse
        with self.assertRaises(safe_ops.Precondition):
            safe_ops.op_worktree_remove(self.req())
        self.assertTrue((self.wt / ".workflow" / "x" / "r.md").exists())
        self.assertFalse(self.dest.exists())

    def test_a_tracked_closed_folder_is_not_left_out(self):
        self.tracked("closed/a.md")
        res = safe_ops.op_worktree_remove(self.req())
        self.assertFalse(self.wt.exists())
        self.assertNotIn("workflowArchive", res)


class ArchiveLinkTest(ArchiveBase):
    def test_a_link_as_the_archive_folder_is_a_bad_request(self):
        put(self.wt, ".workflow/ledger.md")
        real = self.tmp / "real"
        real.mkdir()
        self.dest.parent.mkdir()
        os.symlink(str(real), str(self.dest))
        self.refused("bad_request")
        self.assertTrue(self.wt.exists())
        self.assertEqual(list(real.iterdir()), [])

    def test_a_link_as_a_parent_of_the_archive_is_a_bad_request(self):
        put(self.wt, ".workflow/ledger.md")
        real = self.tmp / "real"
        real.mkdir()
        os.symlink(str(real), str(self.tmp / "h"))
        self.refused("bad_request", archive=str(self.tmp / "h" / "workflow"))
        self.assertEqual(list(real.iterdir()), [])
        self.assertTrue(self.wt.exists())

    def test_archive_workflow_does_not_follow_a_link_inside_dest(self):
        put(self.wt, ".workflow/sub/a.md", "a\n")
        outside = self.tmp / "outside"
        outside.mkdir()
        self.dest.mkdir(parents=True)
        os.symlink(str(outside), str(self.dest / "sub"))
        res = safe_ops.archive_workflow(str(self.wt), str(self.dest))
        self.assertEqual(res["files"], 0)
        self.assertTrue(any("link" in x for x in res["leftOut"]))
        self.assertEqual(list(outside.iterdir()), [])

    def test_a_resolved_nonexisting_archive_below_a_link_is_removed(self):
        put(self.wt, ".workflow/ledger.md", "x\n")
        real = self.tmp / "realbase"
        real.mkdir()
        os.symlink(str(real), str(self.tmp / "baselink"))
        dest = real / "gone" / "h" / "workflow"
        res = safe_ops.op_worktree_remove(self.req(archive=str(dest)))
        self.assertFalse(self.wt.exists())
        self.assertEqual((dest / "ledger.md").read_text("utf-8"), "x\n")
        self.assertEqual(res["workflowArchive"], {"dir": str(dest), "files": 1})


class ArchiveSinceSiblingsTest(ArchiveBase):
    def test_since_preserves_done_and_log_siblings_and_skips_links(self):
        put(self.wt, ".workflow/LEDGER-topic.md", "# Ledger: topic\n")
        put(self.wt, ".workflow/LEDGER-topic.done.md", "- [x] 1. done\n")
        put(self.wt, ".workflow/LEDGER-topic.log", "2026-01-01 hint\n")
        put(self.wt, ".workflow/old-other.md", "old\n")
        ledger = self.wt / ".workflow" / "LEDGER-topic.md"
        done = self.wt / ".workflow" / "LEDGER-topic.done.md"
        log = self.wt / ".workflow" / "LEDGER-topic.log"
        old = self.wt / ".workflow" / "old-other.md"
        for p in (ledger, done, log, old):
            os.utime(p, (1000, 1000))
        res = safe_ops.archive_workflow(str(self.wt), str(self.dest), since=2000, ledger=str(ledger))
        self.assertEqual(sorted(res["copied"].keys()), [
            ".workflow/LEDGER-topic.done.md",
            ".workflow/LEDGER-topic.log",
            ".workflow/LEDGER-topic.md",
        ])
        self.assertIn("1 files older than the session", res["leftOut"])

    def test_since_skips_symlink_done_and_log_siblings(self):
        put(self.wt, ".workflow/LEDGER-topic.md", "# Ledger: topic\n")
        outside = self.tmp / "outside.txt"
        outside.write_text("secret\n", "utf-8")
        os.symlink(str(outside), str(self.wt / ".workflow" / "LEDGER-topic.done.md"))
        os.symlink(str(outside), str(self.wt / ".workflow" / "LEDGER-topic.log"))
        ledger = self.wt / ".workflow" / "LEDGER-topic.md"
        os.utime(ledger, (1000, 1000))
        res = safe_ops.archive_workflow(str(self.wt), str(self.dest), since=2000, ledger=str(ledger))
        self.assertEqual(list(res["copied"].keys()), [".workflow/LEDGER-topic.md"])
        self.assertFalse((self.dest / "LEDGER-topic.done.md").exists())
        self.assertFalse((self.dest / "LEDGER-topic.log").exists())


if __name__ == "__main__":
    unittest.main()
