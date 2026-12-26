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
