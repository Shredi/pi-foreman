"""Watch window, config side: `sidebar.watch` has a default, is user or overlay only (the sources run programs) and the schema checks it."""
from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "scripts"))

import foreman_config as fc  # noqa: E402

SRC = {"sidebar": {"watch": {"sources": {"ci": {"command": "node /x/y.mjs", "seconds": 120, "include": ["a*"], "exclude": ["*b"], "repos": ["acme/*"]}}}}}


class WatchConfigTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.agent = Path(self.tmp.name) / "agent"
        self.agent.mkdir()
        self.project = Path(self.tmp.name) / "proj"
        (self.project / ".pi").mkdir(parents=True)
        self._env = os.environ.get("PI_CODING_AGENT_DIR")
        os.environ["PI_CODING_AGENT_DIR"] = str(self.agent)
        self.addCleanup(lambda: os.environ.pop("PI_CODING_AGENT_DIR", None) if self._env is None else os.environ.update(PI_CODING_AGENT_DIR=self._env))

    def load(self, **kw):
        return fc.load_config(project_dir=str(self.project), **kw)

    def test_default_is_no_sources(self):
        self.assertEqual(self.load()["config"]["sidebar"]["watch"], {"sources": {}})

    def test_user_layer_is_kept_and_valid(self):
        (self.agent / "foreman.json").write_text(json.dumps(SRC))
        res = self.load()
        self.assertEqual(res["config"]["sidebar"]["watch"], SRC["sidebar"]["watch"])
        self.assertEqual(res["errors"], [])

    def test_session_layer_is_ignored(self):
        res = self.load(session_json=json.dumps(SRC))
        self.assertEqual(res["config"]["sidebar"]["watch"], {"sources": {}})
        self.assertEqual(res["errors"], [])

    def test_overlay_layer_is_kept(self):
        ov = Path(self.tmp.name) / "overlay.json"
        ov.write_text(json.dumps(SRC))
        res = self.load(l3_paths=[str(ov)])
        self.assertEqual(res["config"]["sidebar"]["watch"], SRC["sidebar"]["watch"])

    def test_project_layer_is_ignored(self):
        (self.project / ".pi" / "foreman.json").write_text(json.dumps(SRC))
        res = self.load(trusted_project=True)
        self.assertEqual(res["config"]["sidebar"]["watch"], {"sources": {}})
        self.assertIn("sidebar.watch", "\n".join(res["warnings"]))

    def test_schema_rejects_unknown_and_bad_keys(self):
        (self.agent / "foreman.json").write_text(json.dumps({"sidebar": {"watch": {"bogus": 1, "sources": {
            "ci": {"command": "c", "seconds": 5, "timeoutSeconds": 500, "extra": 1}, "Bad Name": {"command": "c"}}}}}))
        res = self.load()
        text = "\n".join(res["errors"] + res["warnings"])
        for needle in ("bogus", "seconds", "timeoutSeconds", "extra"):
            self.assertIn(needle, text)


if __name__ == "__main__":
    unittest.main()
