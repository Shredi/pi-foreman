"""The terminal names read by the watcher must stay in step with the Python launcher."""
import json
import unittest
from pathlib import Path

from test_foreman_remote_reap import fsn


class TerminalNamesTest(unittest.TestCase):
    def test_terminal_names_shared_with_typescript(self):
        table = Path(__file__).parent / "fixtures" / "hc-terminal-names.json"
        for machine, child, remote_name, attach_name in json.loads(table.read_text(encoding="utf-8")):
            with self.subTest(machine=machine, child=child):
                self.assertEqual(fsn.hc_name(child), remote_name)
                self.assertEqual(fsn.hc_attach_name(machine, child), attach_name)
