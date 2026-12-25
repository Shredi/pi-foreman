"""safety.git.protectedBranches: the shipped value, and a project layer only adds to it."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import foreman_config as fc  # noqa: E402


class ProtectedBranchesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(os.path.realpath(self.tmp.name))
        self.agent = root / "agent"
        self.agent.mkdir()
        self.project = root / "proj"
        (self.project / ".pi").mkdir(parents=True)
        (self.project / ".git").mkdir()

    def load(self, proj=None):
        if proj is not None:
            (self.project / ".pi" / "foreman.json").write_text(json.dumps(proj))
        return fc.load_config(agent_dir=str(self.agent), project_dir=str(self.project), trusted_project=True)

    def test_shipped_protected_branches(self):
        self.assertEqual(self.load()["config"]["safety"]["git"]["protectedBranches"], ["main", "master"])

    def test_protected_branches_still_union(self):
        res = self.load(proj={"safety": {"git": {"protectedBranches": ["release/*"]}}})
        self.assertEqual(res["config"]["safety"]["git"]["protectedBranches"], ["main", "master", "release/*"])


if __name__ == "__main__":
    unittest.main()
