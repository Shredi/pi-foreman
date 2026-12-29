"""Close and archive/remove only discard named disposable contents (real linked worktrees)."""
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
import test_safe_ops_workflow_archive as fixtures
from test_safe_ops_ignored_files import g, put, safe_ops

import foreman_close as fcl


class WorkflowCleanupLinks(fixtures.ArchiveBase):
    def setUp(self):
        super().setUp()
        self.state = self.tmp / "agent" / "pi-foreman" / "state"
        self.state.mkdir(parents=True)
        put(self.wt, ".workflow/note.md", "keep in archive\n")

    def selfclean(self, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            code = fcl.main(["selfclean", "--ws", str(self.wt), "--branch", "feat", "--state", str(self.state),
                             "--session", "child-1", *args])
        return code, json.loads(out.getvalue()) if out.getvalue() else None

    def link(self, kind, rel):
        outside = self.tmp / "outside"
        content = put(outside, "data.txt", "keep outside\n")
        link = self.wt / ".workflow" / rel
        link.parent.mkdir(parents=True, exist_ok=True)
        if kind == "junction":
            subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(outside)], check=True, capture_output=True)
            self.assertTrue(link.is_junction())
        else:
            os.symlink(content if kind == "file" else outside, link, target_is_directory=kind == "folder")
            self.assertTrue(link.is_symlink())
        return link, content

    def check_link_removal(self, path, kind):
        link, content = self.link(kind, "node_modules/pkg/link")
        record = "!!" if self.ignore else "??"
        _, status, _ = safe_ops.git(["status", "--porcelain", "--ignored=traditional"], str(self.wt))
        self.assertIn(f"{record} .workflow/\n", status)
        try:
            with mock.patch.object(safe_ops, "delete_untracked", wraps=safe_ops.delete_untracked) as delete:
                if path == "selfclean":
                    code, out = self.selfclean("--archive", str(self.dest))
                    self.assertEqual(code, 0, out)
                    self.assertEqual(out["leftOut"], [])
                    self.assertIn("node_modules/pkg/link", " ".join(out["leftOutDisposable"]))
                    code, _ = self.selfclean("--wait-pid", "0", "--exempt-workflow")
                    self.assertEqual(code, 0)
                else:
                    result = safe_ops.op_worktree_remove(self.req())
                    self.assertIn("node_modules/pkg/link", " ".join(result["workflowArchive"]["leftOutDisposable"]))
                delete.assert_called_once()
                self.assertEqual(delete.call_args.args[1], [] if path == "selfclean" and self.ignore else [".workflow/"])
            self.assertFalse(os.path.lexists(link))
            self.assertFalse(self.wt.exists())
            self.assertFalse((self.dest / "node_modules" / "pkg" / "link").exists())
            self.assertEqual((self.dest / "note.md").read_text("utf-8"), "keep in archive\n")
        finally:
            self.assertEqual(content.read_text("utf-8"), "keep outside\n")

    def test_selfclean_unlinks_file_symlink(self):
        self.check_link_removal("selfclean", "file")

    def test_selfclean_unlinks_folder_symlink(self):
        self.check_link_removal("selfclean", "folder")

    @unittest.skipUnless(os.name == "nt", "junctions exist only on Windows")
    def test_selfclean_unlinks_junction(self):
        self.check_link_removal("selfclean", "junction")

    def test_archive_remove_unlinks_file_symlink(self):
        self.check_link_removal("archive", "file")

    def test_archive_remove_unlinks_folder_symlink(self):
        self.check_link_removal("archive", "folder")

    @unittest.skipUnless(os.name == "nt", "junctions exist only on Windows")
    def test_archive_remove_unlinks_junction(self):
        self.check_link_removal("archive", "junction")

    def test_link_outside_disposable_folder_blocks_both_paths(self):
        link, content = self.link("file", "link")
        code, out = self.selfclean("--archive", str(self.dest))
        self.assertEqual(code, 3, out)
        self.assertIn("1 links", out["leftOut"])
        self.refused("worktree_dirty")
        self.assertTrue(os.path.lexists(link))
        self.assertEqual(content.read_text("utf-8"), "keep outside\n")

    def archive_with_patterns(self, patterns):
        config = {"worktreeDisposable": patterns}
        (self.state.parents[1] / "foreman.json").write_text(json.dumps({"safety": {"ops": config}}), encoding="utf-8")
        code, out = self.selfclean("--archive", str(self.dest))
        return config, code, out

    def assert_link_archive_rule(self, rel, patterns, *, disposable):
        # A directory link works without Windows symlink privileges, and must still be judged as a link.
        link, content = self.link("junction" if os.name == "nt" else "folder", rel)
        config, code, out = self.archive_with_patterns(patterns)
        with self.subTest(path="selfclean"):
            if disposable:
                self.assertEqual((code, out["ok"], out["leftOut"]), (0, True, []), out)
                self.assertEqual(out["leftOutDisposable"], [".workflow/" + rel])
            else:
                self.assertEqual((code, out["ok"], out["leftOut"]), (3, False, ["1 links"]), out)
                self.assertNotIn("leftOutDisposable", out)
        with self.subTest(path="archive_before_remove"):
            if disposable:
                result = safe_ops.op_worktree_remove(self.req(config=config))
                self.assertEqual(result["workflowArchive"]["leftOutDisposable"], [".workflow/" + rel])
                self.assertFalse(self.wt.exists())
            else:
                self.assertIn("left out: 1 links", self.refused("worktree_dirty", config=config).detail)
                self.assertTrue(os.path.lexists(link))
        self.assertFalse(os.path.lexists(self.dest / rel))
        self.assertEqual(content.read_text(encoding="utf-8"), "keep outside\n")

    def test_file_pattern_does_not_exempt_a_link_directly_in_workflow(self):
        self.assert_link_archive_rule("run.log", ["*.log"], disposable=False)

    def test_file_pattern_does_not_exempt_a_link_in_an_ordinary_subfolder(self):
        self.assert_link_archive_rule("notes/run.log", ["*.log"], disposable=False)

    def test_anchored_file_pattern_does_not_exempt_a_link(self):
        self.assert_link_archive_rule("run.log", [".workflow/run.log"], disposable=False)

    def test_folder_pattern_does_not_exempt_a_link_with_that_name(self):
        self.assert_link_archive_rule("node_modules", ["node_modules/"], disposable=False)

    def test_link_directly_inside_a_disposable_folder_is_exempt(self):
        self.assert_link_archive_rule("node_modules/run.log", ["node_modules/"], disposable=True)

    def test_link_nested_below_a_disposable_folder_is_exempt(self):
        self.assert_link_archive_rule("node_modules/pkg/run.log", ["node_modules/"], disposable=True)

    def test_link_inside_a_disposable_folder_matched_by_an_anchored_pattern_is_exempt(self):
        self.assert_link_archive_rule("cache/run.log", [".workflow/cache/"], disposable=True)

    def test_file_pattern_still_exempts_a_regular_file(self):
        put(self.wt, ".workflow/run.log")
        with mock.patch.object(safe_ops, "SNAPSHOT_DISPOSABLE_CAP", 1):
            config, code, out = self.archive_with_patterns(["*.log"])
            self.assertEqual((code, out["ok"], out["leftOut"]), (0, True, []), out)
            self.assertEqual(out["leftOutDisposable"], [".workflow/run.log"])
            result = safe_ops.op_worktree_remove(self.req(config=config))
        self.assertEqual(result["workflowArchive"]["leftOutDisposable"], [".workflow/run.log"])
        self.assertFalse(self.wt.exists())
        self.assertFalse((self.dest / "run.log").exists())


class IgnoredWorkflowCleanupLinks(WorkflowCleanupLinks):
    ignore = True


class WorkflowArchiveLimits(fixtures.ArchiveBase):
    def test_large_package_folder_does_not_spend_the_notes_budget(self):
        pkg = put(self.wt, ".workflow/aaa/node_modules/pkg/large.bin")
        with pkg.open("wb") as stream:
            stream.truncate(17 * 1024 * 1024)
        put(self.wt, ".workflow/notes.md", "session note\n")
        put(self.wt, ".workflow/aaa/node_modules/pkg/tiny.js", "tiny\n")
        result = safe_ops.op_worktree_remove(self.req())
        self.assertEqual(result["workflowArchive"]["leftOutDisposable"], [".workflow/aaa/node_modules/pkg/large.bin"])
        self.assertEqual((self.dest / "notes.md").read_text("utf-8"), "session note\n")
        self.assertTrue((self.dest / "aaa/node_modules/pkg/tiny.js").is_file())
        self.assertFalse(self.wt.exists())

    def test_note_over_64_mib_still_blocks_and_is_named(self):
        note = put(self.wt, ".workflow/note.bin")
        with mock.patch.object(safe_ops, "SNAPSHOT_CAP", 1):
            refusal = self.refused("worktree_dirty")
        self.assertIn("over the 0 MiB cap: note.bin", refusal.detail)
        self.assertTrue(note.exists())
        self.assertEqual(safe_ops.SNAPSHOT_CAP, 64 * 1024 * 1024)

    def test_notes_over_16_mib_fit_and_disposable_files_wait(self):
        note = put(self.wt, ".workflow/z-note.bin")
        with note.open("wb") as stream:
            stream.truncate(17 * 1024 * 1024)
        put(self.wt, ".workflow/node_modules/cache")
        result = safe_ops.op_worktree_remove(self.req())
        self.assertEqual(result["workflowArchive"]["leftOutDisposable"], [".workflow/node_modules/cache"])
        self.assertEqual((self.dest / "z-note.bin").stat().st_size, 17 * 1024 * 1024)
        self.assertFalse(self.wt.exists())

    def test_patterns_are_relative_to_worktree_not_workflow(self):
        put(self.wt, ".workflow/.pi/tasks/run.log")
        put(self.wt, ".workflow/tmp/pkg/cache.bin")
        with mock.patch.object(safe_ops, "SNAPSHOT_DISPOSABLE_CAP", 2, create=True):
            result = safe_ops.op_worktree_remove(self.req(config={"worktreeDisposable": [".pi/tasks/", "tmp/"]}))
        self.assertEqual(result["workflowArchive"]["leftOutDisposable"], [".workflow/tmp/pkg/cache.bin"])
        self.assertTrue((self.dest / ".pi/tasks/run.log").exists())
        self.assertFalse((self.dest / "tmp/pkg/cache.bin").exists())

    def test_bound_ledger_then_notes_then_disposable_use_one_budget(self):
        ledger = put(self.wt, ".workflow/z-ledger.md", "ll")
        put(self.wt, ".workflow/a/node_modules/pkg/cache", "cc")
        put(self.wt, ".workflow/b-note.md", "nnn")
        with mock.patch.object(safe_ops, "SNAPSHOT_CAP", 6):
            result = safe_ops.archive_workflow(str(self.wt), str(self.dest), ledger=str(ledger))
        self.assertEqual(list(result["copied"]), [".workflow/z-ledger.md", ".workflow/b-note.md"])
        self.assertEqual(result["leftOut"], [])
        self.assertEqual(result["leftOutDisposable"], [".workflow/a/node_modules/pkg/cache"])

    def test_untracked_nested_repository_inside_disposable_folder_still_blocks_selfclean(self):
        put(self.wt, ".workflow/note.md")  # ensures Git reports the otherwise empty nested repository's parent folder
        put(self.wt, ".workflow/node_modules/repo/.git/HEAD", "ref: refs/heads/main\n")
        state = self.tmp / "agent" / "pi-foreman" / "state"
        state.mkdir(parents=True)
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            code = fcl.main(["selfclean", "--ws", str(self.wt), "--branch", "feat", "--archive", str(self.dest), "--state", str(state)])
        self.assertEqual((code, json.loads(stdout.getvalue())["reason"]), (3, "worktree_dirty"))


class WorkflowArchiveScan(fixtures.ArchiveBase):
    ignore = True

    def test_unreadable_entry_in_disposable_folder_is_recorded_and_blocks_remove(self):
        blocked = put(self.wt, ".workflow/node_modules/pkg/locked/data").parent
        scandir = os.scandir

        def scan(path):
            if Path(path) == blocked:
                raise PermissionError(13, "unreadable")
            return scandir(path)

        with mock.patch.object(safe_ops.os, "scandir", side_effect=scan):
            error = self.refused("worktree_dirty")
            self.assertIn("1 unreadable or special entries", error.detail)
            self.assertTrue(blocked.is_dir())
            report = {"skip": [], "links": 0, "other": 0, "special": 0, "linkPaths": [], "otherPaths": []}
            safe_ops._snapshot_files(str(self.wt / ".workflow"), str(self.dest), report)
            self.assertEqual((report["other"], report["otherPaths"]), (1, ["node_modules/pkg/locked"]))

    def test_renamed_disposable_link_refuses_on_a_changed_snapshot(self):
        keep = put(self.tmp, "outside.txt", "outside\n")
        old = put(self.wt, ".workflow/node_modules/a/p").parent / "link"
        os.symlink(keep, old)
        new = old.with_name("moved")
        put(self.wt, ".workflow/note.md", "keep\n")
        copy = safe_ops._copy_note

        def copy_and_move(src, dst, folder_ident):
            if Path(src).name == "note.md":
                old.rename(new)
            return copy(src, dst, folder_ident)

        with mock.patch.object(safe_ops, "_copy_note", side_effect=copy_and_move):
            error = self.refused("worktree_dirty")
        self.assertIn("changed while it was archived", error.detail)
        self.assertTrue(os.path.lexists(new))
        self.assertEqual(keep.read_text("utf-8"), "outside\n")


class DevelopSettingsCleanup(fixtures.ArchiveBase):
    rel = ".pi/settings.json"
    plain = '{"packages":[".."]}'
    override = {"source": "npm:pi-foreman", "extensions": [], "skills": [], "prompts": [], "themes": []}

    def setUp(self):
        super().setUp()
        put(self.repo, ".git/info/exclude", ".pi/\n")

    def check(self):
        return safe_ops.check_worktree(str(self.wt), str(self.wt), safe_ops.ops_config({}))

    def test_exact_generated_shape_is_allowed_even_without_a_trailing_newline(self):
        path = put(self.wt, self.rel, self.plain)
        self.assertEqual(self.check()["disposable"]["with_git"], [".pi/"])
        safe_ops.op_worktree_remove(self.req(archive=None))
        self.assertFalse(path.exists())
        self.assertFalse(self.wt.exists())

    def test_individually_ignored_settings_at_the_64_kib_limit_are_allowed(self):
        put(self.repo, ".git/info/exclude", "/.pi/settings.json\n")
        put(self.wt, ".pi/tracked.md")  # an indexed sibling prevents Git collapsing the whole .pi/ directory
        g(self.wt, "add", ".pi/tracked.md")
        g(self.wt, "commit", "-qm", "tracked sibling")
        g(self.repo, "merge", "--ff-only", "feat")
        put(self.wt, self.rel, self.plain.ljust(64 * 1024))
        _, status, _ = safe_ops.git(["status", "--porcelain", "--ignored=traditional"], str(self.wt))
        self.assertIn("!! .pi/settings.json\n", status)
        self.assertEqual(self.check()["disposable"]["with_git"], [self.rel])

    def test_override_form_is_allowed_for_remote_and_native_sources(self):
        for source in ("npm:pi-foreman", str(self.tmp / "installed")):
            with self.subTest(source=source):
                put(self.wt, self.rel, json.dumps({"packages": ["..", dict(self.override, source=source)]}) + "\n")
                self.assertEqual(self.check()["branch"], "feat")

    def test_other_settings_shapes_remain_protected(self):
        for text in (
            '{"packages":[".."],"theme":"dark"}', '{"packages":["..","npm:other"]}', '{"packages":[".."',
            '{"packages":[".."],"packages":[".."]}', ' ' * (64 * 1024) + self.plain,
            json.dumps({"packages": [self.override, ".."]}), json.dumps({"packages": ["..", dict(self.override, extensions=["x"])]}),
            json.dumps({"packages": ["..", dict(self.override, source=42)]}), json.dumps({"packages": ["..", dict(self.override, extra=[])]}),
        ):
            with self.subTest(text=text[:80]):
                path = put(self.wt, self.rel, text)
                self.assertEqual(self.refused("ignored_files", archive=None).files, [self.rel])
                self.assertTrue(path.is_file())

    def test_settings_link_and_nested_settings_are_protected(self):
        target = put(self.tmp, "outside.json", self.plain)
        link = self.wt / self.rel
        link.parent.mkdir()
        os.symlink(target, link)
        put(self.wt, "sub/.pi/settings.json", self.plain)
        put(self.repo, ".git/info/exclude", ".pi/\nsub/\n")
        self.assertCountEqual(self.refused("ignored_files", archive=None).files, [self.rel, "sub/.pi/settings.json"])
        self.assertEqual(target.read_text(encoding="utf-8"), self.plain)

    def test_untracked_and_tracked_settings_keep_previous_rule(self):
        put(self.repo, ".git/info/exclude", "")
        file = put(self.wt, self.rel, self.plain)
        self.refused("worktree_dirty", archive=None)
        g(self.wt, "add", self.rel)
        g(self.wt, "commit", "-qm", "tracked settings")
        g(self.repo, "merge", "--ff-only", "feat")
        self.assertEqual(self.check()["disposable"]["with_git"], [])
        file.write_text(self.plain + "\n", encoding="utf-8")
        self.refused("worktree_dirty", archive=None)

    def test_contract_real_setup_develop_outputs_both_admitted_forms(self):
        root = Path(__file__).resolve().parents[1]
        checkout, agent, home = (self.tmp / name for name in ("setup-checkout", "setup-agent", "setup-home"))
        checkout.mkdir()  # deliberately no .git: the real setup must not try to reinstall checkout dependencies
        home.mkdir()
        for rel in ("setup.mjs", "package.json", "packages.lock.json", "extensions/core-adapter/profiles.mjs",
                    "extensions/core-adapter/bridgelogin.mjs", "extensions/core-adapter/harnessid.mjs"):
            target = checkout / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(root / rel, target)
        for rel in ("config", "scripts", "setup"):
            shutil.copytree(root / rel, checkout / rel, ignore=shutil.ignore_patterns("__pycache__"))
        env = dict(os.environ, HOME=str(home), USERPROFILE=str(home), XDG_CONFIG_HOME=str(home / ".config"),
                   HERDR_APP_HOME=str(home / "herdr"), PI_FOREMAN_HOME=str(home), PI_CODING_AGENT_DIR=str(agent),
                   NODE_TEST_CONTEXT="child-v8", PI_FOREMAN_ALLOW_REAL_HOME="0", CI="1", PI_FOREMAN_PICKER="off",
                   PI_FOREMAN_PYTHON=sys.executable, FAKE_PI_LOG=str(self.tmp / "pi.jsonl"),
                   PI_FOREMAN_PI_BIN=str(root / "tests/installer/fixtures/fake-pi.mjs"))
        output = checkout / self.rel
        # Default add-ons can run a real npm install for qmd even with fake Pi.
        cmd = ["node", str(checkout / "setup.mjs"), "--develop", "--no-env", "--no-addons", "--agent-dir", str(agent)]
        for packages in ([], ["git:github.com/Shredi/pi-foreman"]):
            with self.subTest(packages=packages):
                put(agent, "settings.json", json.dumps({"packages": packages}))
                try:
                    # Allow two 90 s Pi version probes, the Python probe and three 30 s config calls.
                    result = subprocess.run(cmd, cwd=checkout, env=env, stdout=subprocess.PIPE,
                                            stderr=subprocess.STDOUT, timeout=300)
                except subprocess.TimeoutExpired as exc:
                    log = (exc.stdout or b"").decode("utf-8", errors="replace")
                    self.fail(f"setup --develop timed out after {exc.timeout} s; output so far:\n{log}")
                self.assertEqual(result.returncode, 0, result.stdout.decode("utf-8", errors="replace"))
                self.assertEqual(len(json.loads(output.read_bytes())["packages"]), 1 + len(packages))
                put(self.wt, self.rel).write_bytes(output.read_bytes())
                self.assertEqual(self.check()["branch"], "feat")


if __name__ == "__main__":
    unittest.main()
