"""roles.<id>.file: only a truly relative path resolves against the config dir; rooted paths stay unchanged (posix and win32)."""
import os
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import foreman_config as fc  # noqa: E402


class RoleFilePathsTest(unittest.TestCase):
    def test_rooted_path_unchanged_and_relative_resolved(self):
        base = Path(os.path.abspath("cfgdir"))
        data = {"roles": {"a": {"file": "/opt/x.md"}, "b": {"file": "roles/x.md"}}}
        fc.absolutize_role_files(data, base)
        self.assertEqual(data["roles"]["a"]["file"], "/opt/x.md")
        self.assertEqual(data["roles"]["b"]["file"], os.path.normpath(os.path.join(str(base), "roles/x.md")))


if __name__ == "__main__":
    unittest.main()
