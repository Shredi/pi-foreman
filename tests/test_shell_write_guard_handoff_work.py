"""Bare `work` entry of the own handoff dir stays parent-protected; literal absolute ruling.md / result.md spellings."""
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import shell_write_guard as swg



class HandoffWorkEntry(unittest.TestCase):
    def setUp(self):
        base = os.path.realpath(tempfile.mkdtemp(prefix="pf-swg-hw-"))
        self.addCleanup(shutil.rmtree, base, True)
        self.ws = os.path.join(base, "ws").replace(os.sep, "/")
        # forward slashes: bash would eat the backslashes of a native Windows path
        self.h = os.path.join(base, "agent", "handoffs", "h1").replace(os.sep, "/")
        os.makedirs(self.ws)
        os.makedirs(os.path.join(self.h, "work"))
        self.owned = [os.path.join(base, "agent", "handoffs")]

    def d(self, cmd):
        return swg.decide(cmd, self.ws, self.ws, "bash", None, None, self.owned, self.h)

    def test_literal_absolute_names(self):
        self.assertIsNotNone(self.d(f"echo x > {self.h}/ruling.md"))
        self.assertIsNone(self.d(f"echo x > {self.h}/result.md"))

    def test_into_work_allowed(self):
        self.assertIsNone(self.d(f"echo x > {self.h}/work/a.txt"))
        self.assertIsNone(self.d(f"mkdir -p {self.h}/work/sub"))
        self.assertIsNone(self.d(f"rm -rf {self.h}/work/sub"))

    def test_work_entry_itself_refused(self):
        for cmd in (f"rm -rf {self.h}/work", f"mv {self.h}/work {self.ws}/x", f"rm -rf {self.h}/work/",
                    'rm -rf "$PI_FOREMAN_HANDOFF_DIR/work"'):
            with self.subTest(cmd=cmd):
                self.assertIsNotNone(self.d(cmd))


class UnreadableSourceIntoAFolder(unittest.TestCase):
    """The name such a copy writes is unknown, the folder is not: a folder that is really somewhere else than below `work/` is refused with
    `unresolved` False, so the line never reaches the permission judge."""

    def setUp(self):
        HandoffWorkEntry.setUp(self)
        os.makedirs(os.path.join(self.ws, "src"))
        os.makedirs(os.path.join(self.h, "work", "real"))
        os.makedirs(os.path.join(self.h, "work", "repo", ".git"))
        try:
            for name, to in (("ws", self.ws), ("src", self.ws + "/src"), ("root", self.h), ("entry", self.h + "/work"), ("near", self.h + "/work/real")):
                os.symlink(to, os.path.join(self.h, "work", name), target_is_directory=True)
        except (OSError, NotImplementedError):
            self.skipTest("symlinks unavailable")

    def flags(self, folder, want, before=""):
        d = '"$PI_FOREMAN_HANDOFF_DIR/%s"' % folder
        lines = ["%s %s %s" % (c, s, d) for c in ("cp", "cp -R", "mv", "install", "install -m 644", "ln", "ln -s", "rsync -a")
                 for s in ('"$SRC"', '"$(echo a)"', '"$A" "$B"', '/tmp/a "$B"')]
        lines += ["%s %s" % (c, t) for c in ("cp", "mv", "install", "ln -s")
                  for t in ('-t %s "$SRC"' % d, '-t%s "$SRC"' % d, '"$SRC" -t %s' % d, '--target-directory %s "$SRC"' % d, '--target-directory=%s "$SRC"' % d)]
        lines += ['sudo cp "$SRC" %s' % d, 'env X=1 mv "$SRC" %s' % d, 'find /tmp/x -exec cp "$SRC" %s \\;' % d]
        for cmd in lines:
            with self.subTest(cmd=before + cmd):
                hit = swg.decide(before + cmd, self.ws, self.ws, "bash", None, None, None, self.h)
                self.assertIsNotNone(hit, "the refusal stays")
                self.assertIs(hit.unresolved, want)

    def test_a_link_to_the_project_or_the_handoff_root_leaves_no_flag(self):
        for folder in ("work/ws", "work/ws/", "work/src", "work/ws/src", "work/root", "work/root/", ""):
            self.flags(folder, False)

    def test_a_git_folder_leaves_no_flag(self):
        self.flags("work/repo/.git", False)

    def test_a_real_folder_below_work_keeps_the_flag(self):
        for folder in ("work/real", "work/real/", "work/near", "work", "work/", "work/entry", "work/new/"):
            self.flags(folder, True)

    def test_a_relative_folder_is_followed_too(self):
        for name, want in (("ws", False), ("root", False), ("real", True)):
            hit = swg.decide('cd "$PI_FOREMAN_HANDOFF_DIR/work"; cp "$SRC" %s' % name, self.ws, self.ws, "bash", None, None, None, self.h)
            self.assertIs(hit.unresolved, want, name)

    def test_the_other_writers_check_the_folder_when_the_source_is_unreadable(self):
        d = '"$PI_FOREMAN_HANDOFF_DIR/work/ws"'
        for cmd in ('cd %s; ln -s "$V"' % d, 'cd %s; curl -O "$V"' % d, 'curl --output-dir %s -O "$V"' % d, 'wget -P %s "$V"' % d, 'wget "$V" -P %s' % d,
                    'tar -xf "$V" -C %s' % d, 'unzip "$V" -d %s' % d, 'dd if="$V" of=%s/f' % d, 'cat "$V" > %s/f' % d, 'cat "$V" | tee %s/f' % d,
                    'git -C %s mv "$V" b' % d, 'echo a | xargs cp -t %s' % d):
            with self.subTest(cmd=cmd):
                hit = swg.decide(cmd, self.ws, self.ws, "bash", None, None, None, self.h)
                self.assertIsNotNone(hit)
                self.assertIs(hit.unresolved, False)
        for cmd in ("Copy-Item $V H/work/ws", "Move-Item $V -Destination H/work/ws", "Copy-Item $V H"):
            with self.subTest(cmd=cmd):
                hit = swg.decide(cmd.replace("H", self.h), self.ws, self.ws, "powershell", None, None, None, self.h)
                self.assertIsNotNone(hit)
                self.assertIs(hit.unresolved, False)


if __name__ == "__main__":
    unittest.main()
