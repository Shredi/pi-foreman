"""worktree_remove: top-level `containRefs` (set by the adapter) lets HEAD count as merged when a `refs/remotes/*` ref holds it."""
from __future__ import annotations

import os
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_safe_ops_report_fixes as rf


class ContainRefsTest(rf.WorktreeCase):
    def setUp(self):
        super().setUp()
        remote = os.path.join(self.tmp, "remote.git")
        self.git("init", "-q", "--bare", remote)
        self.git("remote", "add", "origin", remote)
        self.wt = self.add_worktree()
        self.write("f.txt", "x", base=self.wt)
        self.git("add", "f.txt", cwd=self.wt)
        self.git("commit", "-q", "-m", "work", cwd=self.wt)
        self.git("push", "-q", "origin", "feat:round", cwd=self.wt)  # a tracking ref the worktree's own branch does not follow
        self.git("push", "-q", "origin", "main:other", cwd=self.wt)  # a tracking ref that lacks the commit
        self.git("fetch", "-q", "origin")

    def test_not_contained_without_the_refs(self):
        self.failed(self.request(self.wt), "not_merged")
        self.assertTrue(os.path.isdir(self.wt))

    def test_a_remote_ref_that_holds_head_is_accepted(self):
        res = self.request(self.wt, containRefs=["refs/remotes/origin/round"])
        self.assertTrue(res["ok"], res)
        self.assertFalse(os.path.exists(self.wt))

    def test_a_remote_ref_without_head_still_refuses(self):
        self.failed(self.request(self.wt, containRefs=["refs/remotes/origin/other"]), "not_merged")

    def test_a_ref_outside_refs_remotes_is_ignored(self):
        for ref in ("refs/heads/feat", "feat", "HEAD", "refs/tags/x", "--all"):
            self.failed(self.request(self.wt, containRefs=[ref]), "not_merged")
        self.assertTrue(os.path.isdir(self.wt))

    def test_a_missing_ref_is_ignored(self):
        self.failed(self.request(self.wt, containRefs=["refs/remotes/origin/gone"]), "not_merged")

    def test_a_later_ref_is_used_after_an_ignored_one(self):
        res = self.request(self.wt, containRefs=["refs/remotes/origin/gone", "refs/heads/feat", "refs/remotes/origin/round"])
        self.assertTrue(res["ok"], res)

    def test_revision_forms_of_a_ref_are_ignored(self):
        self.git("push", "-q", "-f", "origin", "main:round", cwd=self.wt)  # the remote no longer holds the commit
        self.git("fetch", "-q", "origin")
        for ref in ("refs/remotes/origin/round@{1}", "refs/remotes/origin/round^0", "refs/remotes/origin/round~0"):
            self.failed(self.request(self.wt, containRefs=[ref]), "not_merged")
        self.assertTrue(os.path.isdir(self.wt))

    def test_a_detached_worktree_is_not_accepted_by_a_contain_ref(self):
        self.git("checkout", "-q", "--detach", cwd=self.wt)
        self.failed(self.request(self.wt, containRefs=["refs/remotes/origin/round"]), "not_merged")
        self.assertTrue(os.path.isdir(self.wt))

    def test_bad_shape_is_a_bad_request(self):
        self.failed(self.request(self.wt, containRefs="refs/remotes/origin/round"), "bad_request")


if __name__ == "__main__":
    unittest.main()
