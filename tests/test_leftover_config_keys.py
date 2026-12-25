"""A config that still sets the config keys removed as dead loads: no error, no safety fallback, one warning per key or group.
The TypeScript twin reads the same fixture (extensions/core-adapter/test/leftover-config-keys.test.ts)."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import foreman_config as fc  # noqa: E402

FIXTURE = json.loads((ROOT / "tests" / "fixtures" / "leftover-config-keys.json").read_text(encoding="utf-8"))


class LeftoverConfigKeysTest(unittest.TestCase):
    maxDiff = None

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(os.path.realpath(tmp.name))
        self.agent = root / "agent"
        self.agent.mkdir()
        self.project = root / "proj"
        (self.project / ".pi").mkdir(parents=True)

    def load(self, user=None, project=None, session=None):
        if user is not None:
            (self.agent / "foreman.json").write_text(json.dumps(user), encoding="utf-8")
        if project is not None:
            (self.project / ".pi" / "foreman.json").write_text(json.dumps(project), encoding="utf-8")
        return fc.load_config(agent_dir=str(self.agent), project_dir=str(self.project), trusted_project=project is not None,
                              session_json=None if session is None else json.dumps(session))

    def check(self, res, warnings):
        self.assertEqual(res["errors"], [])
        self.assertIs(res["safetyFallback"], False)
        self.assertEqual(res["warnings"], warnings)

    def test_user_layer(self):
        self.check(self.load(user=FIXTURE["config"]), FIXTURE["userWarnings"])

    def test_project_layer_only(self):
        self.check(self.load(project=FIXTURE["config"]), [w.replace("{who}", "project") for w in FIXTURE["layerWarnings"]])

    def test_session_layer_only(self):
        self.check(self.load(session=FIXTURE["config"]), [w.replace("{who}", "session") for w in FIXTURE["layerWarnings"]])

    def test_empty_object_under_safety_gives_no_warning_in_the_project_or_session_layer(self):
        self.check(self.load(project=FIXTURE["emptySafetyGroup"]), [])
        self.check(self.load(session=FIXTURE["emptySafetyGroup"]), [])


if __name__ == "__main__":
    unittest.main()
