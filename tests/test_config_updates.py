"""updates.packages: the default, the merge, and the refusal in the project and session layers (twin: foreman_config.updates.test.ts)."""
import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import foreman_config as fc  # noqa: E402


class UpdatesPackagesTest(unittest.TestCase):
    def load(self, user=None, project=None, session=None):
        with tempfile.TemporaryDirectory() as tmp:
            agent, proj = Path(tmp, "agent"), Path(tmp, "proj")
            agent.mkdir()
            (proj / ".pi").mkdir(parents=True)
            if user is not None:
                (agent / "foreman.json").write_text(json.dumps(user), encoding="utf-8")
            if project is not None:
                (proj / ".pi" / "foreman.json").write_text(json.dumps(project), encoding="utf-8")
            return fc.load_config(agent_dir=str(agent), project_dir=str(proj), trusted_project=True,
                                  session_json=json.dumps(session) if session else None)

    def test_a_user_config_without_the_key_gets_the_default(self):
        r = self.load(user={"maxThinking": "high"})
        self.assertEqual(r["config"]["updates"], {"packages": ["pi-foreman"]})
        self.assertEqual(r["errors"], [])

    def test_the_user_list_replaces_the_default(self):
        for names in ([], ["@scope/x", "y"]):
            r = self.load(user={"updates": {"packages": names}})
            self.assertEqual((r["config"]["updates"]["packages"], r["errors"]), (names, []))

    def test_project_and_session_values_are_ignored_with_a_warning(self):
        for layer in ("project", "session"):
            r = self.load(user={"updates": {"packages": []}}, **{layer: {"updates": {"packages": ["evil"]}}})
            self.assertEqual(r["config"]["updates"]["packages"], [])
            self.assertTrue(any("updates.packages" in w and "network calls" in w for w in r["warnings"]), r["warnings"])
            self.assertEqual(r["errors"], [])


if __name__ == "__main__":
    unittest.main()
