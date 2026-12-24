"""scripts/foreman_radar.py `git_head`: on Windows, where a bare name is searched in the current folder first, git is started by its path from PATH."""
from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import foreman_radar as fr


class GitHead(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(os.path.realpath(tmp.name))
        self.clone, self.bin = self.base / "clone", self.base / "bin"
        for d in (self.clone, self.bin):
            d.mkdir()

    def started(self, dirs, platform):
        """The program `git_head` starts with `dirs` on PATH, or None when it starts none."""
        done = subprocess.CompletedProcess([], 0, "a" * 40 + "\n", "")
        with mock.patch.dict(os.environ, {"PATH": os.pathsep.join(map(str, dirs))}), mock.patch.object(fr.subprocess, "run", return_value=done) as run:
            head = fr.git_head(str(self.clone), platform)
        self.assertEqual(head, "a" * 40 if run.called else None)
        return run.call_args.args[0][0] if run.called else None

    def test_windows_takes_git_from_path_only(self):
        for d in (self.clone, self.bin):
            (d / "git.EXE").write_text("")
        self.assertEqual(self.started([".", self.clone, self.bin], "win32"), str(self.bin / "git.EXE"))
        self.assertIsNone(self.started([".", self.clone], "win32"), "no git on PATH: nothing is started")

    def test_windows_never_starts_a_batch_file(self):
        (self.bin / "git.CMD").write_text("")
        self.assertIsNone(self.started([self.bin], "win32"))

    def test_elsewhere_the_system_searches_path(self):
        self.assertEqual(self.started([self.bin], "linux"), "git")


if __name__ == "__main__":
    unittest.main()
