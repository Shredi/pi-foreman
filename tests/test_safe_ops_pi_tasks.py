"""Cleanup of collapsed untracked .pi/ records, in temporary linked worktrees."""
from __future__ import annotations

import contextlib
import io
import json
import os
import shutil
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_safe_ops_workflow_untracked import RepoCase, g, put, safe_ops

import foreman_close
import foreman_worktree


DIRTY = "git status is not empty (changes or untracked files)"
TASK = ".pi/tasks/s-1/output"
NESTED = "an untracked folder holds a nested repository: "


def directory_link(at, target):
    if os.name == "nt":
        subprocess.run(["cmd", "/c", "mklink", "/J", str(at), str(target)], check=True, capture_output=True)
        assert at.is_junction()
    else:
        at.symlink_to(target, target_is_directory=True)


class PiTasksTest(RepoCase):
    def setUp(self):
        super().setUp()
        self.pi = self.wt / ".pi"
        self.tasks = self.pi / "tasks"
        # Per-worktree data stays untracked. An ignored sibling is still real data on disk.
        put(self.repo, ".git/info/exclude", "*.log\n")

    def check(self, **kw):
        return safe_ops.check_worktree(str(self.repo), str(self.wt), self.cfg, **kw)

    def refused(self, detail=DIRTY, name="worktree_dirty", **kw):
        with self.assertRaises(safe_ops.Precondition) as cm:
            self.check(**kw)
        self.assertEqual((cm.exception.name, cm.exception.detail), (name, detail))
        self.assertTrue(self.wt.is_dir())

    def remove(self, plan=(".pi/tasks/",), **kw):
        chk = self.check(**kw)
        self.assertEqual(chk["untracked"], list(plan))
        self.assertTrue(safe_ops.remove_worktree(chk)["branchDeleted"])
        self.assertFalse(self.wt.exists())

    def test_only_tasks_are_removed(self):
        put(self.wt, TASK)
        self.assertEqual(safe_ops.git(["status", "--porcelain", "-z", "--untracked-files=normal"], str(self.wt))[1], "?? .pi/\0")
        self.remove()

    def test_tasks_with_an_ignored_log_are_removed(self):
        put(self.wt, TASK)
        put(self.wt, ".pi/tasks/s-1/ignored.log")
        self.remove()

    def test_every_sibling_blocks_even_when_empty_ignored_or_disposable(self):
        task = put(self.wt, TASK)
        for sibling, data in [("settings.json", '{"custom":true}'), ("settings.json", '{"packages":[".."]}'),
                              ("extensions/x.ts", "export {}"), ("personal.txt", "keep"), ("personal.log", "keep"),
                              ("empty", None), (".DS_Store", "keep"), ("node_modules/index.js", "keep")]:
            with self.subTest(sibling=sibling, data=data):
                path = self.pi / sibling
                if data is None:
                    path.mkdir()
                else:
                    put(self.pi, sibling, data)
                self.refused()
                self.assertEqual(task.read_text(encoding="utf-8"), "x\n")
                self.assertEqual(None if path.is_dir() else path.read_text(encoding="utf-8"), data)
                if path.parent != self.pi:
                    shutil.rmtree(path.parent)
                elif data is None:
                    path.rmdir()
                else:
                    path.unlink()

    def test_user_file_without_tasks_blocks(self):
        user = put(self.pi, "personal.txt", "keep")
        self.refused()
        self.assertEqual(user.read_text(encoding="utf-8"), "keep")

    def test_tasks_as_a_file_blocks(self):
        task = put(self.pi, "tasks", "keep")
        self.refused()
        self.assertEqual(task.read_text(encoding="utf-8"), "keep")

    def test_tasks_as_a_link_outside_blocks(self):
        self.pi.mkdir()
        marker = put(self.tmp, "outside/keep", "outside")
        directory_link(self.tasks, marker.parent)
        self.refused()
        self.assertTrue(safe_ops.is_link(self.tasks))
        self.assertEqual(marker.read_text(encoding="utf-8"), "outside")

    def test_tasks_as_a_link_inside_blocks(self):
        # A tracked target inside the worktree gives the status check no other dirty record.
        put(self.repo, "inside/keep", "inside")
        g(self.repo, "add", "inside")
        g(self.repo, "commit", "-qm", "tracked target")
        g(self.wt, "merge", "--ff-only", "main")
        self.pi.mkdir()
        directory_link(self.tasks, self.wt / "inside")
        self.refused()
        self.assertTrue(safe_ops.is_link(self.tasks))
        self.assertEqual((self.wt / "inside/keep").read_text(encoding="utf-8"), "inside")

    def test_pi_as_a_link_blocks(self):
        marker = put(self.tmp, "outside/tasks/keep", "outside")
        directory_link(self.pi, marker.parent.parent)
        self.refused()
        self.assertTrue(safe_ops.is_link(self.pi))
        self.assertEqual(marker.read_text(encoding="utf-8"), "outside")

    def test_link_inside_tasks_is_not_followed_and_only_the_link_goes(self):
        put(self.wt, TASK)
        marker = put(self.tmp, "outside/.git/keep", "outside")
        directory_link(self.tasks / "link", marker.parent.parent)
        self.remove()
        self.assertEqual(marker.read_text(encoding="utf-8"), "outside")

    def test_nested_git_files_and_directories_at_both_depths(self):
        task = put(self.wt, TASK)
        for marker in (".git", ".GIT"):
            for depth in ("", "a/b/c/"):
                for contents in ("", "/HEAD"):
                    rel = depth + marker + contents
                    with self.subTest(path=rel):
                        item = put(self.tasks, rel)
                        try:
                            if marker == ".git" or sys.platform in ("darwin", "win32"):
                                self.refused(NESTED + ".pi/tasks/")
                            else:
                                self.assertEqual(self.check()["untracked"], [".pi/tasks/"])
                            self.assertEqual((task.read_text(encoding="utf-8"), item.read_text(encoding="utf-8")), ("x\n", "x\n"))
                        finally:
                            item.unlink(missing_ok=True)
                            if contents:
                                item.parent.rmdir()

    def test_case_variant_git_in_untracked_workflow(self):
        note = put(self.wt, ".workflow/note.md")
        for depth in ("", "a/b/c/"):
            for contents in ("", "/HEAD"):
                rel = depth + ".GIT" + contents
                with self.subTest(path=rel):
                    item = put(note.parent, rel)
                    try:
                        if sys.platform in ("darwin", "win32"):
                            self.refused(NESTED + ".workflow/", top_level=(".workflow",))
                        else:
                            self.assertEqual(self.check(top_level=(".workflow",))["untracked"], [".workflow/"])
                        self.assertEqual((note.read_text(encoding="utf-8"), item.read_text(encoding="utf-8")), ("x\n", "x\n"))
                    finally:
                        item.unlink(missing_ok=True)
                        if contents:
                            item.parent.rmdir()

    def test_nested_repository_beside_tasks_blocks(self):
        task = put(self.wt, TASK)
        other = self.pi / "other"
        other.mkdir()
        g(other, "init", "-q")
        self.refused()
        self.assertTrue((other / ".git/HEAD").is_file())
        self.assertEqual(task.read_text(encoding="utf-8"), "x\n")

    def test_lstat_and_listing_failures_refuse_without_deleting(self):
        task = put(self.wt, TASK)
        for method, where, detail in [("lstat", self.pi, DIRTY), ("lstat", self.tasks, DIRTY),
                                      ("listdir", self.pi, DIRTY), ("scandir", self.tasks, "untracked .pi/tasks/ could not be read")]:
            with self.subTest(method=method, where=where):
                real = getattr(os, method)
                triggered = False

                def denied(p, *args, denied_path=where, original=real, **kw):
                    nonlocal triggered
                    if not isinstance(p, int) and Path(p) == denied_path:
                        triggered = True
                        raise PermissionError(str(denied_path))
                    return original(p, *args, **kw)

                with mock.patch.object(os, method, denied):
                    self.refused(detail)
                self.assertTrue(triggered, f"{method} attempted for {where}")
                self.assertEqual(task.read_text(encoding="utf-8"), "x\n")

    def test_tasks_vanishes_after_listing_pi(self):
        put(self.wt, TASK)
        moved = self.tmp / "moved-tasks"
        real = os.listdir

        def rename_after_list(p):
            entries = real(p)
            if Path(p) == self.pi:
                self.tasks.rename(moved)
            return entries

        with mock.patch.object(os, "listdir", rename_after_list):
            self.refused()
        self.assertEqual((moved / "s-1/output").read_text(encoding="utf-8"), "x\n")

    def test_tasks_over_the_cap_refuses(self):
        task = put(self.wt, TASK)
        with mock.patch.object(safe_ops, "IGNORED_WALK_CAP", 1):
            self.refused("untracked .pi/tasks/ too large to check")
        self.assertEqual(task.read_text(encoding="utf-8"), "x\n")

    @unittest.skipIf(os.name == "nt" or getattr(os, "geteuid", lambda: 0)() == 0, "needs POSIX permission bits and an unprivileged user")
    def test_unreadable_tasks_refuses(self):
        task = put(self.wt, TASK)
        real = safe_ops.git

        def deny_after_status(args, *rest, **kw):
            result = real(args, *rest, **kw)
            if args[0] == "status":
                self.tasks.chmod(0)
            return result

        try:
            with mock.patch.object(safe_ops, "git", deny_after_status):
                self.refused("untracked .pi/tasks/ could not be read")
        finally:
            self.tasks.chmod(0o700)
        self.assertEqual(task.read_text(encoding="utf-8"), "x\n")

    def test_case_variants_are_not_admitted(self):
        for rel in (".pi/Tasks/output", ".PI/tasks/output"):
            with self.subTest(path=rel):
                task = put(self.wt, rel)
                self.refused()
                self.assertEqual(task.read_text(encoding="utf-8"), "x\n")
                shutil.rmtree(task.parent.parent)

    def test_config_without_tasks_refuses(self):
        task = put(self.wt, TASK)
        self.cfg = safe_ops.ops_config({"worktreeDisposable": ["node_modules/"]})
        self.refused()
        self.assertEqual(task.read_text(encoding="utf-8"), "x\n")

    def test_config_disposing_of_pi_keeps_its_old_behavior(self):
        put(self.wt, TASK)
        put(self.pi, "personal.txt")
        self.cfg = safe_ops.ops_config({"worktreeDisposable": [".pi/", ".pi/tasks/"]})
        self.remove((".pi/",))

    def test_git_refuses_a_file_added_to_pi_after_the_check(self):
        put(self.wt, TASK)
        chk = self.check()
        new = put(self.pi, "just-added", "keep")
        with self.assertRaises(safe_ops.ActionError) as cm:
            safe_ops.remove_worktree(chk)
        self.assertEqual(cm.exception.name, "git_failed")
        self.assertFalse(self.tasks.exists())
        self.assertEqual(new.read_text(encoding="utf-8"), "keep")

    def test_tracked_pi_still_matches_tasks_directly(self):
        put(self.repo, ".pi/tracked")
        g(self.repo, "add", ".pi/tracked")
        g(self.repo, "commit", "-qm", "track .pi")
        g(self.wt, "merge", "--ff-only", "main")
        put(self.wt, TASK)
        # The old rule checks only the top of .pi/tasks/, not inside it.
        put(self.tasks, "sub/.git/HEAD")
        self.remove()

    def test_ignored_file_outside_tasks_still_blocks(self):
        task = put(self.wt, TASK)
        ignored = put(self.wt, "personal.log", "keep")
        self.refused("ignored file outside safety.ops.worktreeDisposable: personal.log", name="ignored_files")
        self.assertEqual((task.read_text(encoding="utf-8"), ignored.read_text(encoding="utf-8")), ("x\n", "keep"))

    def test_session_close_selfclean_removes_untracked_tasks(self):
        put(self.wt, TASK)
        state = self.tmp / "agent/pi-foreman/state"
        state.mkdir(parents=True)
        output = self.tmp / "cleanup.json"
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            code = foreman_close.main(["selfclean", "--ws", str(self.wt), "--branch", "feat", "--state", str(state),
                                       "--session", "child-1", "--wait-pid", "99999999", "--out", str(output)])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(output.read_text(encoding="utf-8"))["status"], "removed")
        self.assertFalse(self.wt.exists())

    def test_sweep_removes_untracked_tasks(self):
        self.wt = self.tmp / "repo.worktrees" / "feat"
        self.wt.parent.mkdir()
        g(self.repo, "worktree", "move", str(self.tmp / "wt"), str(self.wt))
        put(self.wt, TASK)
        state = self.tmp / "agent/pi-foreman/state"
        state.mkdir(parents=True)
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            foreman_worktree.main(["sweep", "--cwd", str(self.repo), "--state", str(state), "--session", "s"])
        self.assertIn("removed: %s" % self.wt, out.getvalue().splitlines())
        self.assertFalse(self.wt.exists())


if __name__ == "__main__":
    unittest.main()
