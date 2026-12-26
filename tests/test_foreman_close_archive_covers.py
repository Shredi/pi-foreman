"""scripts/foreman_close.py + safe_ops.py: sockets and FIFOs under `.workflow/` never block; with something left out, only the
left-out notes (and other ignored files) block (temp repos only)."""
from __future__ import annotations

import contextlib
import io
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPTS = Path(__file__).resolve().parent.parent / "scripts"
sys.path.insert(0, str(SCRIPTS))
import _isolation  # noqa: E402,F401  (agent dir -> temp)
import foreman_close as fcl  # noqa: E402
import safe_ops  # noqa: E402

POSIX = os.name == "posix"


def g(cwd, *args):
    r = subprocess.run(["git", "-c", "user.name=T", "-c", "user.email=t@example.invalid"] + list(args), cwd=str(cwd),
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True)
    return r.stdout.decode().strip()


def make_socket(path):
    """Bind a unix socket at `path` (relative bind: the path limit of sockaddr_un is short)."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    old = os.getcwd()
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        os.chdir(str(path.parent))
        s.bind(path.name)
    finally:
        os.chdir(old)
    return s


class ArchiveCovers(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(os.path.realpath(tempfile.mkdtemp(prefix="archive_covers_")))
        self.addCleanup(shutil.rmtree, str(self.tmp), True)
        patch = mock.patch.dict(os.environ, {"GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"})
        patch.start()
        self.addCleanup(patch.stop)
        self.state = self.tmp / "agent" / "pi-foreman" / "state"
        self.state.mkdir(parents=True)
        self.repo = self.tmp / "repo"
        self.repo.mkdir()
        g(self.repo, "init", "-q", "-b", "main")
        (self.repo / "README").write_text("x\n", encoding="utf-8")
        (self.repo / ".gitignore").write_text(".workflow/\n*.env\n", encoding="utf-8")
        g(self.repo, "add", ".")
        g(self.repo, "commit", "-q", "-m", "init")
        self.wt = self.tmp / "wt"
        g(self.repo, "worktree", "add", "-q", "-b", "feat", str(self.wt))
        self.src = self.wt / ".workflow"
        self.put("LEDGER.md", b"# l\n")
        self.handoff = self.tmp / "handoff"
        self.handoff.mkdir()

    def put(self, rel, data=b"x\n", root=None):
        p = (root or self.src) / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
        return p

    def selfclean(self, *extra):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            code = fcl.main(["selfclean", "--ws", str(self.wt), "--branch", "feat", "--state", str(self.state),
                             "--session", "child-1", "--archive", str(self.handoff / "workflow"), *extra])
        return code, json.loads(out.getvalue())

    def merged(self):
        g(self.repo, "merge", "--ff-only", "feat")  # feat == main tip: merged, so no verified-merged fact is needed

    def directory_link(self, link, target):
        if os.name == "nt":
            subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(target)], check=True, capture_output=True)
        else:
            link.symlink_to(target, target_is_directory=True)

    def bound_log(self):
        agent_dir = self.state.parents[1]
        (agent_dir / "foreman.json").write_text(json.dumps({
            "safety": {"ops": {"worktreeDisposable": ["node_modules/", "*.log"]}},
        }), encoding="utf-8")
        ledger = self.put("LEDGER-x.md", b"ledger\n")
        (self.state / "fable-orch-model-child-1.json").write_text(json.dumps({"ledger": str(ledger)}), encoding="utf-8")
        return self.put("LEDGER-x.log", b"log\n" * 8)

    def assert_archive_refusal(self, result, detail):
        code, out = result
        self.assertEqual(out["leftOut"], [detail])
        self.assertEqual((code, out["ok"]), (3, False), out)
        self.assertEqual(out["reason"], "archive_left_out: " + detail)

    @unittest.skipUnless(POSIX and os.geteuid() != 0, "mode 000 requires POSIX and a non-root user")
    def test_unreadable_directory_inside_disposable_folder_blocks(self):
        locked = self.put("node_modules/locked/notes.md").parent
        locked.chmod(0o000)
        self.addCleanup(locked.chmod, 0o700)
        self.assert_archive_refusal(self.selfclean(), "1 unreadable or special entries")

    def test_link_named_like_disposable_folder_blocks(self):
        link = self.src / "node_modules"
        outside = self.tmp / "outside"
        content = self.put("data.txt", b"outside\n", root=outside)
        self.directory_link(link, outside)
        self.assert_archive_refusal(self.selfclean(), "1 links")
        self.assertTrue(safe_ops.is_link(link))
        self.assertEqual(content.read_text(encoding="utf-8"), "outside\n")

    def test_over_cap_bound_ledger_log_blocks_under_custom_pattern(self):
        log = self.bound_log()
        with mock.patch.object(fcl, "SNAPSHOT_CAP", 16):
            self.assert_archive_refusal(self.selfclean(), "1 files over the 64 MiB cap: LEDGER-x.log")
        self.assertTrue(log.is_file())

    def test_linked_archive_path_for_bound_ledger_log_blocks_under_custom_pattern(self):
        log = self.bound_log()
        outside = self.tmp / "outside"
        content = self.put("data.txt", b"outside\n", root=outside)
        dest = self.handoff / "workflow"
        dest.mkdir()
        self.directory_link(dest / log.name, outside)
        self.assert_archive_refusal(self.selfclean(), "1 files whose archive path holds a link")
        self.assertTrue(log.is_file())
        self.assertEqual(content.read_text(encoding="utf-8"), "outside\n")

    @unittest.skipIf(os.name == "nt", "Windows does not allow control characters in file names")
    def test_over_cap_name_is_clean_in_the_remove_refusal(self):
        note = self.put("big-a\nb\x1b[31m\u202ec\u2028d.bin", b"x" * 32)
        with mock.patch.object(safe_ops, "SNAPSHOT_CAP", 16), self.assertRaises(safe_ops.Precondition) as cm:
            safe_ops.op_worktree_remove({"cwd": str(self.wt), "args": {"path": str(self.wt)},
                                         "workflowArchive": str(self.handoff / "workflow")})
        self.assertEqual(cm.exception.name, "worktree_dirty")
        self.assertEqual(cm.exception.detail, "the .workflow/ archive left out: 1 files over the 0 MiB cap: "
                         "big-a?b?[31m?c?d.bin; nothing was removed")
        self.assertTrue(note.is_file())

    def test_over_cap_name_with_a_surrogate_is_clean_in_the_selfclean_answer(self):
        # APFS and Windows cannot create this name. Supply the scanner's result at the archive boundary.
        def snapshot(_src, _skip_abs, left):
            left.update(skip=[], links=0, other=0, special=0, linkPaths=[], otherPaths=[])
            return [("big-\udcff.bin", 32, 0)]

        with mock.patch.object(safe_ops, "_snapshot_files", side_effect=snapshot), mock.patch.object(fcl, "SNAPSHOT_CAP", 16):
            self.assert_archive_refusal(self.selfclean("--exempt-workflow"), "1 files over the 64 MiB cap: big-?.bin")

    def test_explicit_workflow_exemption_cannot_override_archive_refusal(self):
        self.put("big.bin", b"x" * 32)
        with mock.patch.object(fcl, "SNAPSHOT_CAP", 16):
            self.assert_archive_refusal(self.selfclean("--exempt-workflow"), "1 files over the 64 MiB cap: big.bin")

    def test_required_omission_in_session_cwd_archive_does_not_block_target(self):
        self.put("other.bin", b"x" * 32, root=self.repo / ".workflow")
        with mock.patch.object(fcl, "SNAPSHOT_CAP", 16):
            code, out = self.selfclean("--session-cwd", str(self.repo))
        self.assertEqual((code, out["ok"], out.get("reason")), (0, True, None))
        self.assertEqual(out["leftOut"], ["session cwd: 1 files over the 64 MiB cap: other.bin"])

    def test_omitted_file_and_link_inside_disposable_folder_do_not_block(self):
        self.put("node_modules/cache")
        self.directory_link(self.src / "node_modules" / "link", self.repo)
        with mock.patch.object(safe_ops, "SNAPSHOT_DISPOSABLE_CAP", 1):
            code, out = self.selfclean()
        self.assertEqual((code, out["ok"], out.get("reason"), out["leftOut"]), (0, True, None, []))
        self.assertEqual(out["leftOutDisposable"], [".workflow/node_modules/cache", ".workflow/node_modules/link"])

    @unittest.skipUnless(POSIX and hasattr(os, "mkfifo"), "unix socket and FIFO")
    def test_only_socket_and_fifo_do_not_block(self):
        (self.src / "LEDGER.md").unlink()
        self.addCleanup(make_socket(self.src / "app.sock").close)
        os.mkfifo(self.src / "pipe")
        code, out = self.selfclean()
        self.assertEqual((code, out["ok"], out.get("reason"), out["leftOut"], out["special"]), (0, True, None, [], 2))

    @unittest.skipUnless(POSIX, "unix socket")
    def test_a_socket_only_case_cleans_up(self):
        self.put("scratch/a.md")
        sock = make_socket(self.src / "h" / "app.sock")
        self.addCleanup(sock.close)
        code, out = self.selfclean()
        self.assertEqual((code, out.get("reason"), out["leftOut"], out["special"]), (0, None, [], 1))
        self.assertEqual(out["archived"], 2)
        self.assertTrue((self.handoff / "workflow" / "scratch" / "a.md").is_file())

    @unittest.skipUnless(POSIX and hasattr(os, "mkfifo"), "FIFO")
    def test_a_fifo_behaves_like_a_socket(self):
        os.mkfifo(str(self.src / "pipe"))
        code, out = self.selfclean()
        self.assertEqual((code, out["leftOut"], out["special"]), (0, [], 1))

    @unittest.skipUnless(POSIX, "unix socket")
    def test_another_ignored_file_outside_the_archive_still_blocks_naming_it(self):
        sock = make_socket(self.src / "h" / "app.sock")
        self.addCleanup(sock.close)
        self.put("secret.env", root=self.wt)
        code, out = self.selfclean()
        self.assertEqual((code, out["reason"], out["files"]), (3, "ignored_files", ["secret.env"]))

    def test_an_over_cap_note_blocks_naming_only_it(self):
        for i in range(5):
            self.put("notes/n%d.md" % i)
        self.put("big.bin", b"\0" * 32)
        with mock.patch.object(fcl, "SNAPSHOT_CAP", 16):
            code, out = self.selfclean()
        self.assertEqual((code, out["reason"], out["files"]), (3, "ignored_files", [".workflow/big.bin"]))
        self.assertEqual(out["filesMore"], 0)
        self.assertEqual(out["leftOut"], ["1 files over the 64 MiB cap: big.bin"])

    def test_a_note_changed_after_the_copy_blocks_when_something_was_left_out(self):
        self.put("big.bin", b"\0" * 32)
        self.put("notes/a.md", b"one\n")
        with mock.patch.object(safe_ops, "SNAPSHOT_CAP", 16):
            snap = safe_ops.archive_workflow(str(self.wt), str(self.handoff / "w"))
        self.put("notes/a.md", b"two!\n")
        with self.assertRaises(safe_ops.Precondition) as cm:
            safe_ops.check_worktree(str(self.wt), str(self.wt), safe_ops.ops_config({}), verified_merged=True, copied=snap["copied"])
        self.assertEqual(sorted(cm.exception.files), [".workflow/big.bin", ".workflow/notes/a.md"])

    def test_an_oserror_in_the_compare_counts_as_not_covered(self):
        self.put("notes/a.md", b"one\n")
        snap = safe_ops.archive_workflow(str(self.wt), str(self.handoff / "w"))
        with mock.patch.object(safe_ops.filecmp, "cmp", side_effect=OSError("boom")):
            self.assertFalse(safe_ops.workflow_covered(str(self.wt), ".workflow/notes/a.md", snap["copied"]))
        self.assertTrue(safe_ops.workflow_covered(str(self.wt), ".workflow/notes/a.md", snap["copied"]))
        self.assertFalse(safe_ops.workflow_covered(str(self.wt), ".workflow/notes/a.md", None))

    def test_the_copied_dict_names_workspace_relative_paths(self):
        self.put("notes/a.md", b"one\n")
        snap = safe_ops.archive_workflow(str(self.wt), str(self.handoff / "w"))
        self.assertEqual(sorted(snap["copied"]), [".workflow/LEDGER.md", ".workflow/notes/a.md"])
        self.assertEqual(snap["special"], 0)

    @unittest.skipUnless(POSIX, "unix socket")
    def test_archive_before_remove_archives_and_removes_with_a_socket(self):
        self.merged()
        self.put("scratch/a.md")
        sock = make_socket(self.src / "h" / "app.sock")
        self.addCleanup(sock.close)
        dest = self.handoff / "rm"
        chk = safe_ops.check_worktree(str(self.wt), str(self.wt), safe_ops.ops_config({}), top_level=(".workflow",), archive_workflow=True)
        done = safe_ops.archive_before_remove(chk, str(dest))
        self.assertEqual(done["files"], 2)
        safe_ops.remove_worktree(chk)
        self.assertFalse(self.wt.exists())
        self.assertTrue((dest / "scratch" / "a.md").is_file())


if __name__ == "__main__":
    unittest.main()
