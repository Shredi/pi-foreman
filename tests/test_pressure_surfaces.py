"""Pressure surfaces (R5 P1c): presence file -> radar JSON, and the retro line."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "scripts"))

import _isolation  # noqa: E402,F401
import foreman_radar as fr  # noqa: E402
import foreman_retro as retro  # noqa: E402
import test_foreman_radar as tr  # noqa: E402


class RadarPressure(tr.Fixture):
    def doc(self):
        syms = fr.load_symbols("unicode")
        return fr.json_doc(self.snap(), tr.NOW, "unicode", syms)

    def test_pressure_is_carried_only_when_not_ok(self):
        d = tr.live("s1", "a", "fm-a")
        d["pressure"] = {"level": "high", "reasons": ["mem"]}
        self.put_live(d)
        self.assertEqual(self.doc()["roots"][0]["pressure"], {"level": "high", "reasons": ["mem"]})

    def test_absent_or_ok_pressure_is_omitted(self):
        d = tr.live("s1", "a", "fm-a")
        self.put_live(d)
        self.assertNotIn("pressure", self.doc()["roots"][0])
        d["pressure"] = {"level": "ok", "reasons": []}
        self.put_live(d)
        self.assertNotIn("pressure", self.doc()["roots"][0])


class RetroPressure(unittest.TestCase):
    def test_counts_and_line(self):
        trace = [{"event": "launch_deferred"}, {"event": "launch_narrowed"}, {"event": "launch_narrowed"}]
        rep = retro.build(None, trace, None, None, str(HERE))
        self.assertEqual((rep["trace"]["launch_deferred"], rep["trace"]["launch_narrowed"]), (1, 2))
        self.assertIn("pressure: deferred 1, narrowed 2", retro.render_text(rep))

    def test_line_omitted_when_both_zero(self):
        rep = retro.build(None, [{"event": "turn"}], None, None, str(HERE))
        self.assertNotIn("pressure:", retro.render_text(rep))


if __name__ == "__main__":
    unittest.main()
