"""D247 revision: selfclean_check keeps the base behaviour for a tracked `.workflow/` (exempt as before)."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_foreman_close_selfclean as sc

g = sc.g


class SelfCleanTracked(unittest.TestCase):
    setUp = sc.SelfClean.setUp  # same temp repo, worktree and selfclean runner; none of its tests
    selfclean = sc.SelfClean.selfclean

    def test_tracked_readme_with_ignored_scratch_passes_as_on_base(self):
        (self.wt / ".gitignore").write_text(".workflow/*\n!.workflow/README.md\n")
        (self.wt / ".workflow" / "README.md").write_text("r\n")
        g(self.wt, "add", ".gitignore", ".workflow/README.md")
        g(self.wt, "commit", "-q", "-m", "wf")
        tip = g(self.wt, "rev-parse", "HEAD")
        (self.wt / ".workflow" / "scratch").mkdir()
        (self.wt / ".workflow" / "scratch" / "n.md").write_text("n\n")
        code, out = self.selfclean("--verified-merged", tip, "--exempt-workflow")
        self.assertEqual(code, 0, out)


if __name__ == "__main__":
    unittest.main()
