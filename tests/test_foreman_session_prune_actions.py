"""Exercise the prune command against a fake hc and a real linked Git worktree."""
import inspect
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from itertools import product
from pathlib import Path
from unittest import mock

TESTS = Path(__file__).resolve().parent
sys.path.insert(0, str(TESTS))
from test_foreman_session_prune import NOW, entry, fs  # noqa: E402
import safe_ops  # noqa: E402


class PruneActions(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.adir = self.root / "agent"
        self.addresses = {}
        self.calls = []
        self.fail_kill = False
        self.fail_archive = False
        run = subprocess.run
        archive = safe_ops.archive_before_remove
        self.real_remove_worktree = safe_ops.remove_worktree

        def fake_hc(cmd, **kw):
            if cmd[0] != "fake-hc":
                return run(cmd, **kw)
            verb, address = cmd[1:3]
            if verb == "get":
                if address not in self.addresses:
                    return subprocess.CompletedProcess(cmd, 3, b"", b"not_found")
                return subprocess.CompletedProcess(cmd, 0, json.dumps(self.addresses[address]).encode(), b"")
            self.calls.append((verb, address))
            if verb == "kill":
                if self.fail_kill:
                    raise subprocess.TimeoutExpired(cmd, kw["timeout"])
                self.addresses[address]["state"] = "finished"
            elif verb == "rm":
                del self.addresses[address]
            else:
                self.fail("unexpected hc verb: " + verb)
            return subprocess.CompletedProcess(cmd, 0, b"", b"")

        def fake_archive(chk, dest, **kw):
            self.calls.append(("archive", dest))
            if self.fail_archive:
                raise safe_ops.Precondition("worktree_dirty", "test archive failed")
            return archive(chk, dest, **kw)

        for obj, name, args in (
            (fs, "hc_bin", {"return_value": "fake-hc"}),
            (fs, "hc_terminal_addresses", {"side_effect": lambda: set(self.addresses)}),
            (fs, "herdr_pane_ids", {"return_value": None}),
            (fs.time, "time", {"return_value": NOW}),
            (subprocess, "run", {"side_effect": fake_hc}),
            (safe_ops, "archive_before_remove", {"side_effect": fake_archive}),
            (safe_ops, "remove_worktree", {"side_effect": lambda chk: self.calls.append(("worktree", chk["target"]))}),
        ):
            patch = mock.patch.object(obj, name, **args)
            patch.start()
            self.addCleanup(patch.stop)

    def seed(self, row, state=None, **terminal):
        fs.write_registry(self.adir, {"sessions": [row]})
        if state:
            self.addresses[row["hc"]["address"]] = {"name": fs.hc_name(row["child"]), **terminal, "state": state}

    def stored(self):
        return fs.read_registry(self.adir)["sessions"][0]

    def prune(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            self.assertEqual(fs.main(["prune", "--all", "--agent-dir", str(self.adir), *args]), 0, err.getvalue())
        return out.getvalue()

    def preview(self):
        before = fs.registry_path(self.adir).read_bytes()
        text = self.prune("--dry-run")
        self.assertEqual(fs.registry_path(self.adir).read_bytes(), before)
        self.assertEqual(self.calls, [])
        return text

    def remote(self, *, status="closing", **fields):
        return entry("child", status, machine="alpha", hc={"address": "alpha/t9"}, **fields)

    def test_local_finished_removal(self):
        self.seed(entry("child", "closed"), "finished", name=fs.hc_name("child"))
        self.assertIn("would remove terminal", self.preview())
        self.prune()
        self.assertEqual(self.calls, [("rm", "t9-child")])
        self.assertTrue(self.stored()["reaped"])

    def test_scoped_prune_does_not_read_or_reap_foreign_closed_children(self):
        wt, handoff = self.worktree()
        foreign = entry("theirs", "closed", parent="other", cwd=str(wt), handoff=str(handoff), worktreePending=True)
        orphan = entry("orphan", "closed", reaped=True, cwd=str(wt), handoff=str(handoff), worktreePending=True)
        rows = [entry("mine", "closed", parent="me"), foreign, orphan, entry("done", "closed", reaped=True)]
        fs.write_registry(self.adir, {"sessions": rows})
        for row in rows[:2]:
            self.addresses[row["hc"]["address"]] = {"state": "finished", "name": fs.hc_name(row["child"])}

        def run(*extra):
            out = io.StringIO()
            with redirect_stdout(out):
                self.assertEqual(fs.main(["prune", "--parent-id", "me", "--agent-dir", str(self.adir), *extra]), 0)
            return [line for line in out.getvalue().splitlines() if line.startswith("skipped ")]

        with mock.patch.object(fs, "hc_terminal_info", wraps=fs.hc_terminal_info) as read, \
                mock.patch.object(fs, "decide_closed_worktree", wraps=fs.decide_closed_worktree) as worktree, \
                mock.patch.object(fs, "write_registry", wraps=fs.write_registry) as write:
            preview = run("--dry-run")
            self.assertEqual(fs.read_registry(self.adir)["sessions"], rows)
            self.assertEqual(self.calls, [])
            write.assert_not_called()
            actual = run()
            self.assertEqual(actual, preview)
            self.assertEqual(actual, ["skipped %s  %s  %s" % (child, child, fs.SKIPPED_NOTE) for child in ("theirs", "orphan")])
            self.assertEqual([call.args[1] for call in read.call_args_list], ["t9-mine", "t9-mine"])
            worktree.assert_not_called()
            write.assert_called_once()
        self.assertEqual(self.calls, [("rm", "t9-mine")])
        self.assertEqual(fs.read_registry(self.adir)["sessions"], [dict(rows[0], reaped=True), *rows[1:]])
        self.assertTrue((wt / ".workflow" / "notes.md").is_file())
        self.assertFalse((handoff / "workflow").exists())

    def test_all_plain_shell_list_and_reap_leave_closed_cleanup_unscoped(self):
        for argv, current in ((["prune", "--all", "--parent-id", "me"], "me"), (["prune"], ""),
                              (["list", "--json"], "me"), (["reap"], "me")):
            with self.subTest(argv=argv):
                self.calls.clear()
                self.seed(entry("theirs", "closed", parent="other"), "finished")
                out, err = io.StringIO(), io.StringIO()
                with mock.patch.dict(os.environ, {"PI_INTERCOM_SESSION_ID": current, "PI_INTERCOM_STABLE_ID": ""}), \
                        redirect_stdout(out), redirect_stderr(err):
                    self.assertEqual(fs.main([*argv, "--agent-dir", str(self.adir)]), 0)
                self.assertEqual(self.calls, [("rm", "t9-theirs")])
                self.assertTrue(self.stored()["reaped"])
                self.assertNotIn("skipped", out.getvalue() + err.getvalue())

    def test_explicit_blank_parent_id_is_refused_before_prune_reads(self):
        for parent_id, current, dry_run, all_entries in product(("", " \t "), (None, "", "me"), (False, True), (False, True)):
            with self.subTest(parent_id=parent_id, current=current, dry_run=dry_run, all_entries=all_entries):
                self.seed(entry("theirs", "closed", parent="other"), "finished")
                self.calls.clear()
                env = {} if current is None else {fs.ENV_PUBLISHED: current, fs.ENV_STABLE: current}
                argv = ["prune", "--parent-id", parent_id, "--agent-dir", str(self.adir)]
                if dry_run:
                    argv.append("--dry-run")
                if all_entries:
                    argv.append("--all")
                out, err = io.StringIO(), io.StringIO()
                with mock.patch.dict(os.environ, env, clear=True), redirect_stdout(out), redirect_stderr(err), \
                        mock.patch.object(fs, "agent_dir", wraps=fs.agent_dir) as resolve, \
                        mock.patch.object(fs, "read_registry", wraps=fs.read_registry) as read, \
                        mock.patch.object(fs, "write_registry", wraps=fs.write_registry) as write:
                    code = fs.main(argv)
                self.assertEqual(code, 1)
                self.assertIn("refused: --parent-id must not be empty", err.getvalue())
                self.assertEqual(out.getvalue(), "")
                resolve.assert_not_called()
                read.assert_not_called()
                write.assert_not_called()
                self.assertEqual(self.calls, [])

    def test_foreign_entry_requires_nonempty_string_identity_when_scoped(self):
        for owner, row, expected in (
            ("", {"parent": ""}, True), ("", {"parent": None}, True), (42, {"parent": 42}, True),
            ("me", {"parent": ""}, True), ("me", {"parent": None}, True), ("me", {}, True),
            ("me", {"parent": 42}, True), ("me", {"parent": "me"}, False),
            (" \t ", {"parent": " \t "}, True), ("me", {"parent": " \t "}, True),
            ("me", {"parent": " me "}, True), (" me ", {"parent": "me"}, True),
            (" me ", {"parent": " me "}, False),
            (None, {}, False), (None, {"parent": "other"}, False),
        ):
            with self.subTest(owner=owner, row=row):
                self.assertEqual(fs.foreign_entry(row, owner), expected)

    def test_remote_finished_removal_and_close(self):
        self.seed(self.remote(), "finished")
        text = self.preview()
        self.assertIn("would remove terminal", text)
        self.assertIn("\n  then close", text)
        self.prune()
        self.assertEqual(self.calls, [("rm", "alpha/t9")])
        self.assertEqual(self.stored()["status"], "closed")

    def test_later_entry_sees_terminal_removed_by_earlier_expired_attempt(self):
        first = self.remote(closeTriedAt=1)
        second = dict(self.remote(), child="other", label="other")
        self.seed(first, "finished")
        fs.write_registry(self.adir, {"sessions": [first, second]})
        self.assertEqual(self.preview().count("remove terminal"), 1)
        self.prune()
        self.assertEqual(self.calls, [("rm", "alpha/t9")])
        self.assertEqual([s["status"] for s in fs.read_registry(self.adir)["sessions"]], ["closed", "closed"])

    def test_expired_remote_close_reopens_without_killing(self):
        self.seed(self.remote(closeTriedAt=1), "live")
        self.assertIn("would reopen", self.preview())
        self.prune()
        self.assertEqual(self.calls, [])
        self.assertEqual(self.stored()["status"], "open")
        self.assertIsNone(self.stored()["closeTriedAt"])

    def test_grace_ends_pass_then_a_fresh_pass_can_kill(self):
        wt, handoff = self.worktree()
        self.seed(entry("child", "closed", cwd=str(wt), handoff=str(handoff), worktreePending=True),
                  "live", name=fs.hc_name("child"))
        text = self.preview()
        self.assertIn("would wait: grace", text)
        self.assertNotIn("kill after grace", text)
        self.assertNotIn("remove worktree", text)
        self.prune()
        self.assertEqual(self.calls, [])
        self.assertEqual(self.stored()["reapSeenAt"], NOW)
        with mock.patch.object(fs.time, "time", return_value=NOW + fs.LOCAL_REAP_GRACE):
            text = self.preview()
            self.assertIn("would kill after grace", text)
            self.assertIn("\n  then remove terminal", text)
            self.assertIn("then remove worktree", text)
            self.prune()
        self.assertEqual(self.calls, [("kill", "t9-child"), ("rm", "t9-child"),
                                      ("archive", str(handoff / "workflow")), ("worktree", str(wt))])

    def test_terminal_ownership_mismatch_keeps_terminal_even_after_grace(self):
        self.seed(entry("child", "closed", reapSeenAt=1), "live", name="other")
        text = self.preview()
        self.assertIn("would keep:", text)
        self.assertIn("another name", text)
        self.assertNotIn("kill after grace", text)
        self.prune()
        self.assertEqual(self.calls, [])
        self.assertTrue(self.stored()["reaped"])
        self.assertIn("another name", self.stored()["note"])

    def ready_shell(self):
        self.seed(self.remote(closeTriedAt=1, closedSeenAt=NOW - fs.WATCHER_REAP_WAIT - 5, closedSeenSeq=4,
                              attach={"address": "t3"}), "live", labels={"fm.notice": "4:closed:-:0"})
        self.addresses["t3"] = {"state": "live", "name": fs.hc_attach_name("alpha", "child")}

    def test_prune_helpers_keep_their_callable_signatures(self):
        signatures = {
            "settle_close_attempts": "(adir, out, explicit=False, owner=None, skipped=None)",
            "prune_remote_terminals": "(adir, out=None, owner=None, skipped=None)",
            "reap_local_closed": "(adir, out=None, owner=None, skipped=None)",
            "settle_live": "(adir, s, info, now, hc, leftover, failed, out)",
        }
        for name, signature in signatures.items():
            with self.subTest(helper=name):
                self.assertEqual(str(inspect.signature(getattr(fs, name))), signature)

    def test_settle_live_runs_the_cleanup_and_reports_shell_failure(self):
        self.ready_shell()
        row = self.stored()
        addr = row["hc"]["address"]
        binary = fs.hc_bin()
        info = fs.hc_terminal_info(binary, addr, with_name=True)
        failed, out = [], io.StringIO()
        self.fail_kill = True
        fs.settle_live(self.adir, row, info, NOW, (binary, addr, fs.Deadline(30)), False, failed, out)
        self.assertEqual(failed, [row["label"]])
        self.assertEqual(self.calls, [("kill", addr)])
        self.assertEqual(self.stored()["status"], "closing")
        self.assertEqual(self.stored()["passRetryAt"], NOW)

    def test_remote_shell_removal_and_attach_dependencies(self):
        self.ready_shell()
        text = self.preview()
        self.assertIn("would end shell", text)
        self.assertIn("\n  then remove terminal", text)
        self.assertRegex(text, r"\n +then kill attach terminal")
        self.prune()
        self.assertEqual(self.calls, [("kill", "alpha/t9"), ("rm", "alpha/t9"), ("kill", "t3")])
        self.assertEqual(self.stored()["status"], "closed")

    def test_failed_shell_end_skips_attach_kill(self):
        self.ready_shell()
        self.assertIn("then kill attach terminal", self.preview())
        self.fail_kill = True
        self.prune()
        self.assertEqual(self.calls, [("kill", "alpha/t9")])
        self.assertEqual(self.stored()["status"], "closing")
        self.assertEqual(self.stored()["passRetryAt"], NOW)

    def git(self, cwd, *args):
        return subprocess.check_output(["git", "-C", str(cwd), *args], text=True).strip()

    def worktree(self):
        repo = self.root / "repo"
        repo.mkdir()
        self.git(repo, "init", "-q", "-b", "main")
        # The checkout and safe_ops (which ignores system Git config) must agree on line endings.
        self.git(repo, "config", "core.autocrlf", "false")
        (repo / "tracked").write_bytes(b"hello\n")
        self.git(repo, "add", "tracked")
        self.git(repo, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "init")
        wt = self.root / "wts" / "repo" / "child"
        self.git(repo, "worktree", "add", "-q", "-b", "child", str(wt))
        self.adir.mkdir(exist_ok=True)
        (self.adir / "foreman.json").write_text(json.dumps({"close": {"worktreeDir": str(self.root / "wts" / "<repo>")}}), "utf-8")
        (wt / ".workflow").mkdir()
        (wt / ".workflow" / "notes.md").write_text("notes\n", encoding="utf-8")
        handoff = self.root / "handoff"
        handoff.mkdir()
        return wt, handoff

    def test_archive_preview_keeps_tree_registry_and_touched_index_byte_equal(self):
        wt, handoff = self.worktree()
        self.seed(entry("child", "closed", cwd=str(wt), handoff=str(handoff), worktreePending=True),
                  "finished", name=fs.hc_name("child"))
        index = wt / self.git(wt, "rev-parse", "--git-path", "index")
        os.utime(wt / "tracked", (NOW, NOW))  # content is clean, but plain `git status` would refresh the index
        index_before = index.read_bytes()
        def tree():
            return {p.relative_to(self.root): p.read_bytes() if p.is_file() else None for p in self.root.rglob("*")}

        tree_before = tree()
        with mock.patch.object(safe_ops, "_empty_hooks_dir", wraps=safe_ops._empty_hooks_dir) as hooks_dir:
            text = self.preview()
        hooks_dir.assert_not_called()
        self.assertEqual(index.read_bytes(), index_before)
        self.assertEqual(tree(), tree_before)
        self.assertIn("then archive", text)
        self.assertIn("then remove worktree", text)
        for label in ("disposable paths", "trust release", "branch delete"):
            self.assertIn(label, text)
        self.prune()
        self.assertEqual(self.calls, [("rm", "t9-child"), ("archive", str(handoff / "workflow")), ("worktree", str(wt))])
        self.assertTrue(self.stored()["worktreeDone"])

    def test_preview_disposables_match_paths_deleted_by_real_prune(self):
        wt, handoff = self.worktree()
        repo = self.root / "repo"
        empty_excludes = self.root / "empty-excludes"
        empty_excludes.touch()
        self.git(repo, "config", "core.excludesFile", str(empty_excludes))
        (repo / ".git" / "info" / "exclude").write_text(".workflow/\nbuild/\ncache/\ngpui-kit.d.ts\n", "utf-8")
        for name in ("build/result.txt", "cache/dist/output.txt", "gpui-kit.d.ts", ".coverage.untracked"):
            path = wt / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("disposable\n", "utf-8")
        status = self.git(wt, "status", "--porcelain", "--ignored").splitlines()
        self.assertIn("!! build/", status)
        self.assertIn("?? .coverage.untracked", status)
        self.seed(entry("child", "closed", cwd=str(wt), handoff=str(handoff), worktreePending=True, reaped=True))

        before = {p.name + ("/" if p.is_dir() else ""): p for p in wt.iterdir() if p.name not in {".git", "tracked"}}
        preview = self.preview()
        paths = preview.split("disposable paths: ", 1)[1].split("; trust release", 1)[0].split(", ")
        with self.subTest("the preview lists ignored and untracked disposables"):
            self.assertCountEqual(paths, [".workflow/", "build/", "cache/", "gpui-kit.d.ts", ".coverage.untracked"])
        with mock.patch("foreman_trust.release"), mock.patch.object(safe_ops, "remove_worktree", self.real_remove_worktree):
            self.prune()
        self.assertTrue(self.stored()["worktreeDone"])
        self.assertFalse(wt.exists())
        self.assertTrue((handoff / "workflow" / "notes.md").is_file())
        with self.subTest("the preview matches what the real run deleted"):
            self.assertCountEqual(paths, [path for path, original in before.items() if not original.exists()])

    def test_non_disposable_ignored_file_still_keeps_the_worktree(self):
        wt, handoff = self.worktree()
        (self.root / "repo" / ".git" / "info" / "exclude").write_text("keep.env\n", "utf-8")
        keep = wt / "keep.env"
        keep.write_text("keep\n", "utf-8")
        self.seed(entry("child", "closed", cwd=str(wt), handoff=str(handoff), worktreePending=True, reaped=True))

        preview = self.preview()
        self.assertIn("would keep: ignored_files", preview)
        self.assertNotIn("remove worktree", preview)
        self.prune()
        self.assertEqual(self.stored()["lastError"], "worktree kept: ignored_files")
        self.assertEqual(self.calls, [])
        self.assertEqual(keep.read_text("utf-8"), "keep\n")

    def assert_preview_does_not_make_temp_files(self, wt, handoff, config):
        (self.adir / "foreman.json").write_text(json.dumps(config), "utf-8")
        self.seed(entry("child", "closed", cwd=str(wt), handoff=str(handoff), worktreePending=True, reaped=True))
        tmp = self.root / "probe-tmp"
        tmp.mkdir()
        with mock.patch.object(tempfile, "tempdir", str(tmp)), mock.patch.object(safe_ops, "_EMPTY_HOOKS", []):
            self.assertIn("would archive", self.preview())
        self.assertEqual(list(tmp.iterdir()), [])

    def test_prune_reports_only_three_disposable_paths_and_the_exact_count(self):
        wt, handoff = self.worktree()
        for left, summary in (
            ([], None),
            ([".workflow/cache/a\nb"], "1 disposable paths not archived; go with the worktree: .workflow/cache/a?b"),
            ([".workflow/cache/" + str(i) for i in range(5)],
             "5 disposable paths not archived; go with the worktree: .workflow/cache/0, .workflow/cache/1, .workflow/cache/2"),
        ):
            with self.subTest(left=left):
                self.seed(entry("child", "closed", cwd=str(wt), handoff=str(handoff), worktreePending=True, reaped=True))
                result = {"dir": str(handoff / "workflow"), "files": 1, "leftOutDisposable": left[:3],
                          "leftOutDisposableMore": max(0, len(left) - 3)}
                with mock.patch.object(safe_ops, "archive_before_remove", return_value=result):
                    text = self.prune()
                lines = [line for line in text.splitlines() if "disposable paths not archived" in line]
                self.assertEqual(lines, [] if summary is None else ["workflow archive: " + summary])
                self.assertTrue(self.stored()["worktreeDone"])

    def test_prune_passes_configured_patterns_to_archive(self):
        wt, handoff = self.worktree()
        cfg_file = self.adir / "foreman.json"
        cfg = json.loads(cfg_file.read_text("utf-8"))
        cfg["safety"] = {"ops": {"worktreeDisposable": ["package-cache/"]}}
        cfg_file.write_text(json.dumps(cfg), "utf-8")
        package = wt / ".workflow" / "package-cache" / "a"
        package.parent.mkdir()
        package.write_text("cache\n", "utf-8")
        self.seed(entry("child", "closed", cwd=str(wt), handoff=str(handoff), worktreePending=True, reaped=True))
        with mock.patch("foreman_trust.release"), mock.patch.object(safe_ops, "remove_worktree", self.real_remove_worktree), \
                mock.patch.object(safe_ops, "SNAPSHOT_DISPOSABLE_CAP", 1, create=True):
            text = self.prune()
        self.assertIn("1 disposable paths not archived; go with the worktree: .workflow/package-cache/a", text)
        self.assertFalse(wt.exists())
        self.assertFalse((handoff / "workflow" / "package-cache" / "a").exists())
        self.assertTrue((handoff / "workflow" / "notes.md").is_file())

    def test_default_worktree_root_preview_writes_no_temp_files(self):
        wt, handoff = self.worktree()
        default = self.root / "repo.worktrees" / wt.name
        default.parent.mkdir()
        self.git(self.root / "repo", "worktree", "move", str(wt), str(default))
        self.assert_preview_does_not_make_temp_files(default, handoff, {})

    def test_relative_worktree_root_preview_writes_no_temp_files(self):
        wt, handoff = self.worktree()
        self.assert_preview_does_not_make_temp_files(wt, handoff, {"close": {"worktreeDir": "../wts/<repo>"}})

    def test_cold_cli_writes_no_foreman_bytecode(self):
        wt, handoff = self.worktree()
        self.seed(entry("child", "closed", cwd=str(wt), handoff=str(handoff), worktreePending=True, reaped=True))
        script = Path(fs.__file__).resolve()
        cache = self.root / "pycache"
        env = dict(os.environ, PYTHONPYCACHEPREFIX=str(cache), HC_BIN=str(self.root / "no-hc"))
        env.pop("PYTHONDONTWRITEBYTECODE", None)
        result = subprocess.run([sys.executable, str(script), "prune", "--dry-run", "--all", "--agent-dir", str(self.adir)],
                                env=env, capture_output=True, text=True, check=True)
        self.assertIn("would archive", result.stdout)
        self.assertEqual(list(cache.rglob("foreman_config.*.pyc")), [])

    def test_failed_archive_keeps_worktree(self):
        wt, handoff = self.worktree()
        self.seed(entry("child", "closed", cwd=str(wt), handoff=str(handoff), worktreePending=True, reaped=True))
        text = self.preview()
        self.assertIn("would archive", text)
        self.assertIn("\n  then remove worktree", text)
        self.fail_archive = True
        self.prune()
        self.assertEqual(self.calls, [("archive", str(handoff / "workflow"))])
        self.assertTrue(wt.exists())
        self.assertIn("test archive failed", self.stored()["lastError"])

    def test_a_session_closed_by_this_prune_keeps_its_worktree(self):
        wt, handoff = self.worktree()
        self.seed(entry("child", cwd=str(wt), handoff=str(handoff), worktreePending=True))
        text = self.preview()
        self.assertIn("would prune child", text)
        self.assertIn("would keep:", text)
        self.assertIn("restart", text)
        self.assertNotIn("remove worktree", text)
        self.prune()
        self.assertEqual(self.calls, [])
        self.assertTrue(wt.exists())
        self.assertEqual(self.stored()["closedBy"], "prune")
