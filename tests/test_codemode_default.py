"""D277: codemode is on by default for every role, so a builder child gets the codemode tool."""
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import foreman_config as fc  # noqa: E402


class CodemodeDefaultTest(unittest.TestCase):
    def test_defaults_turn_codemode_on_for_builder_and_session_foreman(self):
        roles = json.loads((ROOT / "config" / "foreman.defaults.json").read_text(encoding="utf-8"))["roles"]
        for role in ("foreman", "session-foreman", "explorer", "builder", "reviewer"):
            self.assertIs(roles[role]["codemode"], True, role)
        self.assertTrue(fc.effective_codemode({"roles": roles}, "p1", "builder"))


if __name__ == "__main__":
    unittest.main()
