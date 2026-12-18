"""Unit tests for scripts/make_banner.py."""
from __future__ import annotations

import contextlib
import importlib.util
import io
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

REPO = Path(__file__).resolve().parent.parent
SRC = REPO / "scripts" / "make_banner.py"


def load_module():
    spec = importlib.util.spec_from_file_location("make_banner", SRC)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def run_main(mod, argv: list[str]) -> tuple[int, str, str]:
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = mod.main(argv)
    return code, out.getvalue(), err.getvalue()


class MakeBannerTest(unittest.TestCase):
    def test_build_svg_matches_banner_and_is_lf(self):
        mod = load_module()
        svg = mod.build_svg()
        self.assertTrue(svg.startswith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1100 300"'))
        self.assertTrue(svg.endswith("</svg>\n"))
        self.assertNotIn("\r", svg)
        for token in ("pi-", "foreman", "explorer", "builder", "reviewer", "LEDGER"):
            self.assertIn(token, svg)
        self.assertEqual((REPO / "banner.svg").read_bytes(), svg.encode("utf-8"))

    def test_generate_writes_utf8_lf_and_prints_path(self):
        mod = load_module()
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = Path(os.path.realpath(tmpdir))
            banner = tmp_path / "banner.svg"
            with patch.object(mod, "OUT", banner):
                code, out, err = run_main(mod, [])
            self.assertEqual(code, 0)
            self.assertEqual(out, f"wrote {banner}\n")
            self.assertEqual(err, "")
            self.assertEqual(banner.read_bytes(), mod.build_svg().encode("utf-8"))

    def test_check_passes_when_current(self):
        mod = load_module()
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = Path(os.path.realpath(tmpdir))
            banner = tmp_path / "banner.svg"
            with patch.object(mod, "OUT", banner):
                self.assertEqual(run_main(mod, [])[0], 0)
                code, out, err = run_main(mod, ["--check"])
            self.assertEqual((code, out, err), (0, "", ""))

    def test_check_fails_when_missing(self):
        mod = load_module()
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = Path(os.path.realpath(tmpdir))
            banner = tmp_path / "banner.svg"
            with patch.object(mod, "OUT", banner):
                code, out, err = run_main(mod, ["--check"])
            self.assertEqual(code, 1)
            self.assertEqual(out, "")
            self.assertEqual(err, "banner.svg is stale; run: python scripts/make_banner.py\n")

    def test_check_fails_when_stale_or_crlf(self):
        mod = load_module()
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = Path(os.path.realpath(tmpdir))
            banner = tmp_path / "banner.svg"
            with patch.object(mod, "OUT", banner):
                banner.write_text("<svg>stale</svg>\n", encoding="utf-8")
                code, out, err = run_main(mod, ["--check"])
                self.assertEqual((code, out, err), (1, "", "banner.svg is stale; run: python scripts/make_banner.py\n"))
                banner.write_bytes(mod.build_svg().replace("\n", "\r\n").encode("utf-8"))
                code2, out2, err2 = run_main(mod, ["--check"])
                self.assertEqual((code2, out2, err2), (1, "", "banner.svg is stale; run: python scripts/make_banner.py\n"))


if __name__ == "__main__":
    unittest.main()
