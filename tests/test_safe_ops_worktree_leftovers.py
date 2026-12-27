"""Exercise leftover cleanup after Git has actually deregistered a worktree."""

import contextlib
import io
import json
import os
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

from test_safe_ops_workflow_archive import ArchiveBase, g, safe_ops

import foreman_close as fcl
import foreman_session as fs
import foreman_worktree as fw


class LeftoverBase(ArchiveBase):
    def setUp(self):
        super().setUp()
        self.agent = self.tmp / "agent"
        self.state = self.agent / "pi-foreman" / "state"
        self.state.mkdir(parents=True)
        trust = mock.Mock()
        self.release = trust.release
        self.enterContext(mock.patch.dict(sys.modules, {"foreman_trust": trust}))

    def leave_after_git(self, create):
        git = safe_ops.git

        def remove(args, cwd, check=False):
            result = git(args, cwd, check=check)
            if args[:2] == ["worktree", "remove"] and Path(args[2]) == self.wt and result[0] == 0:
                create()
            return result

        return mock.patch.object(safe_ops, "git", side_effect=remove)

    def request(self, **extra):
        return safe_ops.handle(self.req(archive=None, op="worktree_remove", **extra))

    def another_worktree(self, path=None):
        path = path or self.tmp / "z-second"
        g(self.repo, "worktree", "add", "-q", "-b", "z-second", str(path))
        return path

    def keep_file(self, rel="left/data.txt"):
        path = self.wt / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("kept\n", encoding="utf-8")
        return path

    def assert_remaining(self, reason, name):
        self.assertIn("worktree_remains", reason)
        self.assertIn("Git removed the worktree entry", reason)
        self.assertIn(str(self.wt), reason)
        self.assertIn("folder remains", reason)
        self.assertIn(name, reason)
        self.assertIn("delete the folder by hand", reason)

    def assert_deregistered(self):
        _, listing, _ = safe_ops.git(["worktree", "list", "--porcelain"], str(self.repo), check=True)
        paths = [Path(line.removeprefix("worktree ")) for line in listing.splitlines() if line.startswith("worktree ")]
        self.assertNotIn(self.wt, paths)


class PostGitLeftovers(LeftoverBase):
    def test_only_empty_folders_are_cleared(self):
        with self.leave_after_git(lambda: (self.wt / "a" / "b").mkdir(parents=True)):
            result = self.request()
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["action"], "worktree_remove")
        self.assertTrue(result["branchDeleted"])
        self.assertFalse(self.wt.exists())

    def test_files_are_kept_and_at_most_three_named_but_branch_and_trust_go(self):
        names = [f"data-{i}.txt" for i in range(4)]
        with self.leave_after_git(lambda: [self.keep_file("left/" + name) for name in names]):
            result = self.request()
        self.assertEqual((result["ok"], result.get("error")), (False, "worktree_remains"))
        self.assert_remaining(result["message"], "data-0.txt")
        self.assertEqual(sum(name in result["message"] for name in names), 3)
        for name in names:
            self.assertEqual((self.wt / "left" / name).read_text(encoding="utf-8"), "kept\n")
        self.assert_deregistered()
        self.release.assert_called_once_with(str(self.wt))
        self.assertEqual(safe_ops.git(["branch", "--list", "feat"], str(self.repo))[1].strip(), "")

    def test_verified_branch_that_has_moved_is_reported_as_kept(self):
        tip = safe_ops.git(["rev-parse", "HEAD"], str(self.wt), check=True)[1].strip()
        git = safe_ops.git

        def move_after_remove(args, cwd, check=False):
            result = git(args, cwd, check=check)
            if args[:2] == ["worktree", "remove"]:
                self.keep_file()
                g(self.repo, "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "new tip")
                g(self.repo, "branch", "-f", "feat", "HEAD")
            return result

        with mock.patch.object(safe_ops, "git", side_effect=move_after_remove):
            result = self.request(verifiedMerged=tip, verifiedBranch="feat")
        self.assertFalse(result["ok"], result)
        self.assert_remaining(result["message"], "data.txt")
        self.assertIn("branch feat was not deleted", result["message"])
        self.assertNotEqual(safe_ops.git(["rev-parse", "feat"], str(self.repo), check=True)[1].strip(), tip)

    def test_symlink_is_kept_without_visiting_its_target(self):
        outside = self.tmp / "outside"
        (outside / "empty").mkdir(parents=True)
        link = self.wt / "links" / "external"

        def create():
            link.parent.mkdir(parents=True)
            os.symlink(outside, link, target_is_directory=True)

        with self.leave_after_git(create):
            result = self.request()
        self.assertFalse(result["ok"], result)
        self.assert_remaining(result["message"], "external")
        self.assertTrue(link.is_symlink())
        self.assertTrue((outside / "empty").is_dir())

    def test_replacement_worktree_link_is_not_touched(self):
        outside = self.tmp / "outside"
        (outside / "empty").mkdir(parents=True)
        with self.leave_after_git(lambda: os.symlink(outside, self.wt, target_is_directory=True)):
            result = self.request()
        self.assertFalse(result["ok"], result)
        self.assert_remaining(result["message"], "wt")
        self.assertTrue(self.wt.is_symlink())
        self.assertTrue((outside / "empty").is_dir())

    def test_failed_rmdir_and_unreadable_directory_do_not_stop_other_cleanup(self):
        locked, unreadable, clear = [self.wt / name / "nested" for name in ("locked", "unreadable", "clear")]

        def create():
            for path in (locked, unreadable, clear):
                path.mkdir(parents=True)

        rmdir, scandir = os.rmdir, os.scandir

        def remove(path, **kw):
            if Path(path) == locked:
                raise PermissionError("rmdir denied")
            return rmdir(path, **kw)

        def scan(path):
            if Path(path) == unreadable:
                raise PermissionError("scan denied")
            return scandir(path)

        with self.leave_after_git(create), mock.patch.object(os, "rmdir", side_effect=remove), \
                mock.patch.object(os, "scandir", side_effect=scan):
            result = self.request()
        self.assertFalse(result["ok"], result)
        self.assert_remaining(result["message"], "locked")
        self.assertIn("unreadable", result["message"])
        self.assertTrue(locked.is_dir() and unreadable.is_dir())
        self.assertFalse(clear.parent.exists())


class LeftoverLinkSwaps(LeftoverBase):
    def replace_with_link(self, folder, outside):
        folder.rename(folder.with_name(folder.name + "-original"))
        if os.name == "nt":
            subprocess.run(["cmd", "/c", "mklink", "/J", str(folder), str(outside)], check=True, capture_output=True)
        else:
            folder.symlink_to(outside, target_is_directory=True)

    def swap_after_listing(self, folder, outside, children=()):
        armed = False
        scandir = os.scandir

        def create():
            nonlocal armed
            folder.mkdir(parents=True)
            for name in children:
                (folder / name).mkdir()
            armed = True

        def scan(path):
            nonlocal armed
            if not armed or Path(path) != folder:
                return scandir(path)
            with scandir(path) as it:
                entries = list(it)
            armed = False
            self.replace_with_link(folder, outside)
            return contextlib.nullcontext(entries)

        with self.leave_after_git(create), mock.patch.object(os, "scandir", side_effect=scan):
            result = self.request()
        self.assertFalse(armed, "the fixture never swapped the directory")
        return result

    def test_parent_swapped_after_git_remove_keeps_outside_worktree_and_its_empty_folders(self):
        parent = self.tmp / "parent"
        parent.mkdir()
        moved = parent / self.wt.name
        g(self.repo, "worktree", "move", str(self.wt), str(moved))
        self.wt = moved
        outside = self.tmp / "outside"
        victim = outside / self.wt.name / "empty"
        victim.mkdir(parents=True)

        with self.leave_after_git(lambda: self.replace_with_link(parent, outside)):
            result = self.request()
        self.assertTrue(victim.is_dir())
        self.assertEqual(result.get("error"), "worktree_remains", result)
        self.assert_remaining(result["message"], self.wt.name)
        self.assert_deregistered()

    def test_listed_folder_swapped_for_link_does_not_visit_its_outside_children(self):
        outside = self.tmp / "outside"
        victim = outside / "empty"
        victim.mkdir(parents=True)
        result = self.swap_after_listing(self.wt / "sub", outside, [victim.name])
        self.assertTrue(victim.is_dir())
        self.assertEqual(result.get("error"), "worktree_remains", result)
        self.assertIn("remaining: sub/empty", result["message"])
        self.assert_deregistered()

    def test_worktree_itself_swapped_for_link_does_not_visit_its_outside_children(self):
        outside = self.tmp / "outside"
        victim = outside / "empty"
        victim.mkdir(parents=True)
        result = self.swap_after_listing(self.wt, outside, [victim.name])
        self.assertTrue(victim.is_dir())
        self.assertTrue(safe_ops.is_link(self.wt))
        self.assertEqual(result.get("error"), "worktree_remains", result)
        self.assert_remaining(result["message"], self.wt.name)
        self.assert_deregistered()

    def test_listed_empty_folder_swapped_for_link_is_not_passed_to_final_rmdir(self):
        outside = self.tmp / "outside"
        outside.mkdir()
        folder = self.wt / "sub"
        rmdir = os.rmdir
        attempts = []

        def remove(path, **kw):
            if Path(path) == folder:
                attempts.append(path)
            return rmdir(path, **kw)

        with mock.patch.object(os, "rmdir", side_effect=remove):
            result = self.swap_after_listing(folder, outside)
        self.assertEqual(attempts, [])
        self.assertTrue(outside.is_dir())
        self.assertTrue(safe_ops.is_link(folder))
        self.assertEqual(result.get("error"), "worktree_remains", result)
        self.assertIn("remaining: sub", result["message"])


class LeftoverCallers(LeftoverBase):
    def test_leftover_handover_and_sweep_clean_the_displayed_worktree_path(self):
        raw_path = self.tmp / "wt-\u202e\u2028"
        g(self.repo, "worktree", "move", str(self.wt), str(raw_path))
        self.wt = raw_path
        fcl.record(str(self.state), "top", "worktree", str(self.wt))
        cfg = safe_ops.ops_config({})
        failure = safe_ops.WorktreeRemains("folder remains: wt-??")
        with mock.patch.object(safe_ops, "remove_worktree", side_effect=failure):
            handover = fcl.cleanup([{"kind": "worktree", "path": str(self.wt)}], str(self.state), "top", cfg, True, False)
            result = self.tmp / "result.md"
            child_handovers = [dict(handover["handovers"][0], **{"from": "child-1"})]
            report = dict(ready=False, uncommitted=[], unmerged=[], openItems=[], pendingChildren=[], childHandovers=child_handovers, **handover)
            with result.open("w", encoding="utf-8") as stream:
                stream.write("\n".join(fcl.render_lines(report)))
            sweep = fw.sweep(str(self.repo), {}, str(self.state), "top")
        shown = str(self.tmp / "wt-??")
        self.assertEqual(handover["handovers"][0]["path"], str(raw_path))
        with self.subTest(surface="result.md"):
            lines = result.read_text(encoding="utf-8").splitlines()
            self.assertTrue(any(line.startswith(f"handover: {shown}{fcl.SEP}worktree_remains") for line in lines), lines)
            self.assertTrue(any(line.startswith(f"child handover: {shown}{fcl.SEP}worktree_remains") for line in lines), lines)
        with self.subTest(surface="sweep"):
            self.assertTrue(any(line.startswith(f"skipped: {shown}{fw.SEP}worktree_remains") for line in sweep), sweep)
            self.assertNotIn(str(raw_path), "\n".join(sweep))

    def test_selfclean_write_error_cleans_the_displayed_output_path(self):
        target = self.tmp / "cleanup-\u202e\u2028.json"
        stderr = io.StringIO()
        outcome = {"status": "failed", "reason": "worktree_dirty"}
        failure = OSError(f"open failed for {target}")
        with mock.patch.object(fcl, "selfclean_remove", return_value=outcome), \
                mock.patch.object(fcl, "write_json", side_effect=failure), contextlib.redirect_stderr(stderr):
            code = fcl.main(["selfclean", "--ws", str(self.wt), "--branch", "feat", "--state", str(self.state),
                             "--session", "child-1", "--wait-pid", "0", "--out", str(target)])
        self.assertEqual(code, 3)
        shown = self.tmp / "cleanup-??.json"
        self.assertEqual(stderr.getvalue(), f"foreman close selfclean: could not write {shown}: open failed for {shown}\n")

    def test_selfclean_also_reports_long_path_and_removes_second_target(self):
        long_path = self.tmp / ("first-" + "x" * 85)
        g(self.repo, "worktree", "move", str(self.wt), str(long_path))
        self.wt = long_path
        second = self.another_worktree()
        first_out, second_out = self.tmp / "first.json", self.tmp / "second.json"
        also = {"worktree": str(second), "branch": "z-second", "sha": None, "out": str(second_out)}
        with self.leave_after_git(self.keep_file):
            code = fcl.main(["selfclean", "--ws", str(self.wt), "--branch", "feat", "--state", str(self.state),
                             "--session", "child-1", "--wait-pid", "0", "--exempt-workflow", "--out", str(first_out),
                             "--also", json.dumps(also)])
        self.assertEqual(code, 3)
        first = json.loads(first_out.read_text(encoding="utf-8"))
        self.assertEqual(first["status"], "failed")
        self.assert_remaining(first["reason"], "data.txt")
        self.assertEqual(json.loads(second_out.read_text(encoding="utf-8"))["status"], "removed")
        self.assertFalse(second.exists())

    def test_selfclean_reports_leftover_without_an_out_file(self):
        err = io.StringIO()
        with self.leave_after_git(self.keep_file), contextlib.redirect_stderr(err):
            code = fcl.main(["selfclean", "--ws", str(self.wt), "--branch", "feat", "--state", str(self.state),
                             "--session", "child-1", "--wait-pid", "0", "--exempt-workflow"])
        self.assertEqual(code, 3)
        self.assert_remaining(err.getvalue(), "data.txt")

    def test_manifest_reports_leftover_as_handover_and_removes_second_target(self):
        second = self.another_worktree()
        for path in (self.wt, second):
            fcl.record(str(self.state), "top", "worktree", str(path))
        out = io.StringIO()
        with self.leave_after_git(self.keep_file), contextlib.redirect_stdout(out):
            code = fcl.main(["--cwd", str(self.repo), "--session", "top", "--state", str(self.state), "--json"])
        self.assertEqual(code, 3)
        report = json.loads(out.getvalue())
        self.assertEqual(report["removed"], [str(second)])
        self.assertEqual(len(report["handovers"]), 1)
        self.assert_remaining(report["handovers"][0]["reason"], "data.txt")

    def test_worktree_sweep_reports_leftover_and_continues(self):
        second = self.another_worktree()
        out = io.StringIO()
        with self.leave_after_git(self.keep_file), contextlib.redirect_stdout(out):
            code = fw.main(["sweep", "--cwd", str(self.repo), "--state", str(self.state), "--session", "top"])
        self.assertEqual(code, 0)
        lines = out.getvalue().splitlines()
        self.assertNotIn(f"removed: {self.wt}", lines)
        line, = [line for line in lines if line.startswith(f"skipped: {self.wt} ")]
        self.assert_remaining(line, "data.txt")
        self.assertIn(f"removed: {second}", lines)
        self.assertFalse(second.exists())

    def test_prune_reports_leftover_continues_and_does_not_mark_it_removed_later(self):
        root = self.tmp / "repo.worktrees"
        root.mkdir()
        managed = root / "first"
        g(self.repo, "worktree", "move", str(self.wt), str(managed))
        self.wt = managed
        second = self.another_worktree(root / "z-second")
        fs.write_registry(self.agent, {"sessions": [
            dict(child=child, label=child, status="closed", cwd=str(path), worktreePending=True, reaped=True)
            for child, path in (("first", self.wt), ("second", second))
        ]})

        def prune():
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                self.assertEqual(fs.main(["prune", "--all", "--agent-dir", str(self.agent)]), 0)
            return out.getvalue()

        with self.leave_after_git(self.keep_file), mock.patch.object(fs, "hc_bin", return_value=None):
            self.assert_remaining(prune(), "data.txt")
            with mock.patch.object(fs.time, "time", return_value=fs.time.time() + fs.REAP_RETRY_PAUSE + 1):
                prune()
        first, second_row = fs.read_registry(self.agent)["sessions"]
        self.assert_remaining(first["lastError"], "data.txt")
        self.assertFalse(first.get("worktreeDone"))
        self.assertTrue(second_row["worktreeDone"])
        self.assertFalse(second.exists())


@unittest.skipUnless(os.name == "nt", "junctions exist only on Windows")
class WindowsJunctionLeftovers(LeftoverBase):
    def make_junction(self, rel, name):
        outside = self.tmp / name
        outside.mkdir()
        data = outside / "keep.txt"
        data.write_text("outside\n", encoding="utf-8")
        junction = self.wt / rel
        junction.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(["cmd", "/c", "mklink", "/J", str(junction), str(outside)], check=True, capture_output=True)
        self.assertTrue(junction.is_junction())
        return junction, data

    def check_junction_removal(self, junctions):
        (self.repo / ".git" / "info" / "exclude").write_text("node_modules/\n", encoding="utf-8")
        (self.wt / "node_modules" / "marker.txt").write_text("ignored\n", encoding="utf-8")
        self.assertEqual(safe_ops.check_worktree(str(self.wt), str(self.wt), safe_ops.ops_config({}))["disposable"],
                         {"untracked": [], "with_git": ["node_modules/"]})
        try:
            result = safe_ops.op_worktree_remove(self.req(archive=None))
            self.assertEqual(result["action"], "worktree_remove")
            for junction, _ in junctions:
                self.assertFalse(os.path.lexists(junction))
            self.assertFalse(self.wt.exists())
        finally:
            for _, data in junctions:
                self.assertEqual(data.read_text(encoding="utf-8"), "outside\n")

    def test_op_remove_clears_top_level_ignored_node_modules_junction(self):
        self.check_junction_removal([self.make_junction("node_modules/pkg", "outside")])

    def test_op_remove_clears_two_junctions_across_nested_levels(self):
        self.check_junction_removal([
            self.make_junction("node_modules/pkg/first", "outside-first"),
            self.make_junction("node_modules/pkg/deeper/second", "outside-second"),
        ])


if __name__ == "__main__":
    unittest.main()
