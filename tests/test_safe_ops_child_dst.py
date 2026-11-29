"""D249: copy accepts a destination under one of the request's top-level dstRoots (a child's own scratch and kept out dir),
realpath'd; foreign dirs, `..`, symlink escapes and .git stay refused. dstRoots inside args, or on a move, is ignored."""
import os
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_safe_ops import NO_SYMLINK, SYMLINKS, SafeOpsCase
import safe_ops


class ChildDstCopyTest(SafeOpsCase):
    def setUp(self):
        super().setUp()
        self.own = os.path.join(self.tmp, "scratch", "own")
        self.foreign = os.path.join(self.tmp, "scratch", "foreign")
        os.makedirs(self.own)
        os.makedirs(self.foreign)
        self.write("a.txt", "a\n")

    def run_op(self, roots, dst, op="copy", in_args=False):
        args = {"src": "a.txt", "dst": dst}
        req = {"op": op, "args": args, "cwd": self.repo, "config": {}}
        if in_args:
            args["dstRoots"] = roots
        else:
            req["dstRoots"] = roots
        return safe_ops.handle(req)

    def test_copy_into_own_root_allowed(self):
        res = self.run_op([self.own], os.path.join(self.own, "a.txt"))
        self.assertTrue(res["ok"], res)
        self.assertEqual(Path(self.own, "a.txt").read_text("utf-8"), "a\n")

    def test_foreign_and_dotdot_refused(self):
        self.failed(self.run_op([self.own], os.path.join(self.foreign, "a.txt")), "outside_workspace")
        self.failed(self.run_op([self.own], os.path.join(self.own, "..", "foreign", "a.txt")), "outside_workspace")

    @unittest.skipUnless(SYMLINKS, NO_SYMLINK)
    def test_symlink_escape_refused(self):
        os.symlink(self.foreign, os.path.join(self.own, "link"), target_is_directory=True)
        self.failed(self.run_op([self.own], os.path.join(self.own, "link", "a.txt")), "outside_workspace")

    def test_git_inside_root_refused(self):
        os.makedirs(os.path.join(self.own, ".git"))
        self.failed(self.run_op([self.own], os.path.join(self.own, ".git", "a.txt")), "inside_git_dir")

    def test_args_dst_roots_ignored_and_move_gets_none(self):
        self.failed(self.run_op([self.own], os.path.join(self.own, "a.txt"), in_args=True), "outside_workspace")
        self.failed(self.run_op([self.own], os.path.join(self.own, "m.txt"), op="move"), "outside_workspace")
        self.assertTrue(os.path.exists(os.path.join(self.repo, "a.txt")))


if __name__ == "__main__":
    unittest.main()
