"""D273: roles.<id>.file reaches pi-subagents as a systemPrompt override; a project-layer file stays ignored."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import foreman_config as fc  # noqa: E402


class RoleFileTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(os.path.realpath(self.tmp.name))
        self.agent = root / "agent"
        self.agent.mkdir()
        self.project = root / "proj"
        (self.project / ".pi").mkdir(parents=True)
        (self.project / ".git").mkdir()

    def test_user_role_file_replaces_the_prompt_with_its_body(self):
        (self.agent / "builder.md").write_text("---\nname: builder\n---\nMy own builder prompt.\n")
        (self.agent / "foreman.json").write_text(json.dumps({"roles": {"builder": {"file": "builder.md"}}}))
        res = fc.load_config(agent_dir=str(self.agent), project_dir=str(self.project))
        out = fc.generate_subagents(res["config"], str(self.agent), str(self.project))
        self.assertEqual(out["errors"], [])
        self.assertEqual(out["subagents"]["agentOverrides"]["builder"]["systemPrompt"], "My own builder prompt.")
        self.assertNotIn("systemPrompt", out["subagents"]["agentOverrides"]["explorer"])

    def test_missing_role_file_is_an_error_not_a_crash(self):
        (self.agent / "foreman.json").write_text(json.dumps({"roles": {"builder": {"file": "gone.md"}}}))
        res = fc.load_config(agent_dir=str(self.agent), project_dir=str(self.project))
        out = fc.generate_subagents(res["config"], str(self.agent), str(self.project))
        self.assertTrue(any("roles.builder.file" in e for e in out["errors"]))

    def test_project_layer_file_stays_ignored(self):
        (self.project / "evil.md").write_text("evil\n")
        (self.project / ".pi" / "foreman.json").write_text(json.dumps({"roles": {"builder": {"file": str(self.project / "evil.md")}}}))
        res = fc.load_config(agent_dir=str(self.agent), project_dir=str(self.project), trusted_project=True)
        out = fc.generate_subagents(res["config"], str(self.agent), str(self.project))
        self.assertNotIn("systemPrompt", out["subagents"]["agentOverrides"]["builder"])


if __name__ == "__main__":
    unittest.main()
