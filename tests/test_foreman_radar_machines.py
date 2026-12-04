"""Radar side of the remote sidebar: `foreman radar --json` carries `machines` ({name: {foremanArgv}}) from sessions.machines."""
from __future__ import annotations

import contextlib
import io
import json
import sys
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "scripts"))

from test_foreman_radar import NOW, Fixture  # noqa: E402
import foreman_radar as fr  # noqa: E402


class RadarMachinesTests(Fixture):
    def doc(self, machines):
        self.adir.mkdir(parents=True, exist_ok=True)
        (self.adir / "foreman.json").write_text(json.dumps({"sessions": {"machines": machines}}), "utf-8")
        out = io.StringIO()
        with contextlib.redirect_stdout(out), mock.patch.object(fr.time, "time", return_value=NOW):
            self.assertEqual(fr.main(["--agent-dir", str(self.adir), "--json"]), 0)
        return json.loads(out.getvalue().splitlines()[0])

    def test_present_with_the_default_and_a_configured_argv(self):
        d = self.doc({"box-a": {"foremanArgv": ["node", "/opt/foreman.mjs"]}, "box-b": {}})
        self.assertEqual(d["machines"], {"box-a": {"foremanArgv": ["node", "/opt/foreman.mjs"]},
                                         "box-b": {"foremanArgv": ["foreman"]}})

    def test_invalid_entries_are_dropped(self):
        d = self.doc({"ok": {"foremanArgv": ["foreman"]}, "bad word": {}, "dash": {"foremanArgv": ["-x"]},
                      "many": {"foremanArgv": ["a"] * 9}, "str": {"foremanArgv": "foreman"}, "notdict": 3,
                      "semi": {"foremanArgv": ["a;b"]}})
        self.assertEqual(d["machines"], {"ok": {"foremanArgv": ["foreman"]}})

    def test_absent_when_none_or_all_invalid(self):
        self.assertNotIn("machines", self.doc({}))
        self.assertNotIn("machines", self.doc({"bad": {"foremanArgv": []}}))


if __name__ == "__main__":
    unittest.main()
