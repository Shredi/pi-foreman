"""pages.share in the layered config: three keys, user and overlay layers only (docs/share.md, plan D4)."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import foreman_config as fc  # noqa: E402

DEFAULTS = {"masterName": "", "port": 47318, "host": ""}
USER = {"masterName": "Ada", "port": 50001, "host": "box.example"}


class PagesShareLayersTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(os.path.realpath(self.tmp.name))
        self.agent = root / "agent"
        self.agent.mkdir()
        self.project = root / "proj"
        (self.project / ".pi").mkdir(parents=True)
        (self.project / ".git").mkdir()

    def load(self, proj=None, session=None, l2=None):
        if l2 is not None:
            (self.agent / "foreman.json").write_text(json.dumps(l2))
        if proj is not None:
            (self.project / ".pi" / "foreman.json").write_text(json.dumps(proj))
        return fc.load_config(agent_dir=str(self.agent), project_dir=str(self.project), trusted_project=True,
                              l3_paths=[], session_json=json.dumps(session) if session is not None else None)

    def share(self, res):
        return res["config"]["pages"]["share"]

    def test_defaults(self):
        res = self.load()
        self.assertEqual(self.share(res), DEFAULTS)
        self.assertEqual(res["config"]["pages"]["server"]["port"], 47317)

    def test_user_layer_sets_every_key(self):
        res = self.load(l2={"pages": {"share": USER}})
        self.assertEqual(self.share(res), USER)
        self.assertEqual(res["errors"], [])

    def test_project_and_session_cannot_set_any_key(self):
        for layer in ("project", "session"):
            data = {"pages": {"share": {"masterName": "x", "port": 1234, "host": "evil.example"}}}
            res = self.load(proj=data) if layer == "project" else self.load(session=data)
            self.assertEqual(self.share(res), DEFAULTS, layer)
            text = "\n".join(res["warnings"])
            for key in USER:
                self.assertIn("%s pages.share.%s ignored" % (layer, key), text)

    def test_project_and_session_cannot_change_a_user_value(self):
        res = self.load(l2={"pages": {"share": USER}}, proj={"pages": {"share": {"port": 1, "host": "x"}}},
                        session={"pages": {"share": {"masterName": "y"}}})
        self.assertEqual(self.share(res), USER)

    def test_schema_rejects_an_unknown_share_key(self):
        res = self.load(l2={"pages": {"share": {"enabled": True}}})
        self.assertTrue(res["errors"] or res["warnings"])


if __name__ == "__main__":
    unittest.main()
