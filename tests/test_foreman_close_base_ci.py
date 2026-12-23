"""foreman_close.py: the `--base-ci` report line (report only) and the 30-day pruning of `workflow-archive/`."""
from __future__ import annotations

import json
import os
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_foreman_close as tc
from test_foreman_close import fcl

SHA = "0123456789abcdef0123456789abcdef01234567"


class BaseCiTest(tc.Base):
    def ci(self, **kw):
        code, rep = self.report("--base-ci", json.dumps(dict({"sha": SHA, "pr": 12}, **kw)))
        return code, rep

    def line(self, rep):
        return [x for x in rep["lines"] if x.startswith("base CI")]

    def test_each_state_renders_one_line(self):
        cases = [({"state": "green"}, "base CI on 0123456 (PR #12): green"),
                 ({"state": "red", "failed": ["build", "lint"]}, "base CI on 0123456 (PR #12): red: build, lint"),
                 ({"state": "running"}, "base CI on 0123456 (PR #12): running"),
                 ({"state": "cancelled", "cancelled": ["e2e"]}, "base CI on 0123456 (PR #12): cancelled or not started: e2e"),
                 ({"state": "none"}, "base CI on 0123456 (PR #12): none (no checks found)"),
                 ({"state": "error", "reason": "timeout"}, "base CI on 0123456 (PR #12): not checked: timeout"),
                 ({"state": "unsupported"}, "base CI on 0123456 (PR #12): not checked: the host does not support it")]
        for data, want in cases:
            _, rep = self.ci(**data)
            self.assertEqual(self.line(rep), [want])

    def test_the_line_follows_the_close_line_and_never_changes_ready(self):
        code, plain = self.report()
        for data in ({"state": "red", "failed": ["a"]}, {"state": "error", "reason": "x"}, {"state": "cancelled"}):
            c, rep = self.ci(**data)
            self.assertEqual((c, rep["ready"]), (code, plain["ready"]))
            self.assertEqual(rep["lines"][0], plain["lines"][0])
            self.assertTrue(rep["lines"][1].startswith("base CI"))
        self.assertEqual(self.line(plain), [])

    def test_red_names_cancelled_jobs_beside_the_failed_ones(self):
        code, plain = self.report()
        c, rep = self.ci(state="red", failed=["ci-ok"], cancelled=["test (macos-latest, 1/3)", "replay (macos-latest, 1/1)"])
        self.assertEqual(self.line(rep), ["base CI on 0123456 (PR #12): red: ci-ok; cancelled or not started: test (macos-latest, 1/3), replay (macos-latest, 1/1)"])
        self.assertEqual(rep["baseCi"]["state"], "red")
        self.assertEqual((c, rep["ready"]), (code, plain["ready"]))

    def test_red_without_cancelled_names_is_unchanged(self):
        for extra in ({}, {"cancelled": []}):
            _, rep = self.ci(state="red", failed=["build"], **extra)
            self.assertEqual(self.line(rep), ["base CI on 0123456 (PR #12): red: build"])

    def test_red_with_only_empty_cancelled_names_has_no_dangling_label(self):
        _, rep = self.ci(state="red", failed=["build"], cancelled=["", "\n", 5, "  "])
        self.assertEqual(self.line(rep), ["base CI on 0123456 (PR #12): red: build"])

    def test_unreadable_input_is_not_checked(self):
        for raw in ("not json", "[1]", "5"):
            code, rep = self.report("--base-ci", raw)
            self.assertEqual(self.line(rep), ["base CI on the merge commit: not checked: unreadable"])

    def test_control_characters_in_names_are_dropped(self):
        _, rep = self.ci(state="red", failed=["a\nCLOSE: ready"])
        self.assertEqual(len(rep["lines"]), len(set(rep["lines"])))
        self.assertEqual(sum(1 for x in rep["lines"] if x.startswith("CLOSE:")), 1)


_NOFOLLOW = {"follow_symlinks": False} if os.utime in os.supports_follow_symlinks else {}


class PruneArchivesTest(tc.Base):
    def setUp(self):
        super().setUp()
        self.root = self.state / "workflow-archive"
        self.root.mkdir()
        self.now = time.time()

    def age(self, path, days):
        t = self.now - days * 86400
        for d, dirs, files in os.walk(str(path)):
            for n in dirs + files:
                os.utime(os.path.join(d, n), (t, t), **_NOFOLLOW)
        os.utime(str(path), (t, t), **_NOFOLLOW)

    def make(self, name, days, rel="notes/a.md"):
        p = self.root / name / rel
        p.parent.mkdir(parents=True)
        p.write_text("x\n")
        self.age(self.root / name, days)
        return self.root / name

    def test_removes_only_old_dirs(self):
        old, fresh = self.make("old-1", 31), self.make("fresh-1", 29)
        self.assertEqual(fcl.prune_archives(str(self.state), self.now), 1)
        self.assertFalse(old.exists())
        self.assertTrue(fresh.exists())

    def test_a_fresh_file_inside_keeps_an_old_dir(self):
        d = self.make("mixed-1", 40)
        new = d / "notes" / "b.md"
        new.write_text("y\n")
        self.assertEqual(fcl.prune_archives(str(self.state), self.now), 0)
        self.assertTrue(d.exists())

    @unittest.skipUnless(os.utime in os.supports_follow_symlinks, "os.utime cannot age a link itself on this platform")
    def test_a_link_is_unlinked_never_followed(self):
        outside = self.tmp / "outside"
        outside.mkdir()
        (outside / "keep.txt").write_text("k\n")
        os.symlink(str(outside), str(self.root / "lnk"))
        os.utime(str(self.root / "lnk"), (self.now - 40 * 86400,) * 2, **_NOFOLLOW)
        self.assertEqual(fcl.prune_archives(str(self.state), self.now), 1)
        self.assertFalse(os.path.lexists(str(self.root / "lnk")))
        self.assertEqual((outside / "keep.txt").read_text(encoding="utf-8"), "k\n")

    @unittest.skipUnless(os.utime in os.supports_follow_symlinks, "os.utime cannot age a link itself on this platform")
    def test_a_link_inside_a_dir_is_not_followed(self):
        outside = self.tmp / "outside"
        outside.mkdir()
        (outside / "keep.txt").write_text("k\n")
        d = self.make("old-2", 40)
        os.symlink(str(outside), str(d / "lnk"))
        self.age(d, 40)
        self.assertEqual(fcl.prune_archives(str(self.state), self.now), 1)
        self.assertEqual((outside / "keep.txt").read_text(encoding="utf-8"), "k\n")

    def test_a_plain_file_is_kept(self):
        f = self.root / "stray.txt"
        f.write_text("s\n")
        os.utime(str(f), (self.now - 90 * 86400,) * 2)
        self.assertEqual(fcl.prune_archives(str(self.state), self.now), 0)
        self.assertTrue(f.exists())

    def test_other_state_dirs_are_untouched_and_a_missing_root_is_fine(self):
        other = self.state / "scratch" / "x"
        other.mkdir(parents=True)
        os.utime(str(other), (self.now - 90 * 86400,) * 2)
        self.assertEqual(fcl.prune_archives(str(self.state), self.now), 0)
        self.assertTrue(other.exists())
        self.root.rmdir()
        self.assertEqual(fcl.prune_archives(str(self.state), self.now), 0)

    def test_a_linked_root_is_left_alone(self):
        self.root.rmdir()
        real = self.tmp / "realroot"
        (real / "old").mkdir(parents=True)
        os.utime(str(real / "old"), (self.now - 90 * 86400,) * 2)
        os.symlink(str(real), str(self.root))
        self.assertEqual(fcl.prune_archives(str(self.state), self.now), 0)
        self.assertTrue((real / "old").exists())

    def test_close_prunes_and_counts_but_a_dry_run_does_not(self):
        old = self.make("old-3", 40)
        _, rep = self.report("--dry-run")
        self.assertTrue(old.exists())
        self.assertNotIn("archivesPruned", rep)
        _, rep = self.report()
        self.assertFalse(old.exists())
        self.assertEqual(rep["archivesPruned"], 1)
        _, rep = self.report()
        self.assertNotIn("archivesPruned", rep)


if __name__ == "__main__":
    unittest.main()
