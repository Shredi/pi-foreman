"""The Python replay rig shares caches without giving up the 60 s cold-start check."""
from __future__ import annotations

import contextlib
import io
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from driver import PiRpc, Rig, scenario_tmp_base
from test_replay import ReplayCase


class TestRigCache(ReplayCase):
    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ))
        os.environ.pop("NODE_COMPILE_CACHE", None)
        os.environ.pop("NODE_DISABLE_COMPILE_CACHE", None)
        os.environ.pop("FOREMAN_REPLAY_KEEP", None)
        self.cache = Path(self.enterContext(tempfile.TemporaryDirectory(dir=scenario_tmp_base()))).resolve()
        os.environ["FOREMAN_REPLAY_CACHE"] = str(self.cache)

    def test_warm_command_fills_cache_and_second_start_adds_no_jiti_files(self):
        jiti = self.cache / "jiti"

        def jiti_files():
            return {p.relative_to(jiti) for p in jiti.rglob("*") if p.is_file()}

        subprocess.run([sys.executable, str(Path(__file__).with_name("driver.py")), "warm"], check=True)
        first = jiti_files()
        self.assertTrue(first, "empty jiti cache after boot: did jiti rename its cache folder?")
        self.assertTrue(any(p.is_file() for p in (self.cache / "node").rglob("*")), "warm-up did not fill Node's cache")

        rig = Rig("py-cache-reuse", {})
        try:
            env = rig.env()
            self.assertEqual(env.get("NODE_COMPILE_CACHE"), str(self.cache / "node"))
            self.assertIsNone(env.get("FOREMAN_REPLAY_CACHE"))
            self.assertEqual((rig.tmp / "jiti").resolve(), jiti)
            self.assertTrue(rig.start().session_id())
        finally:
            rig.close()
        self.assertFalse(rig.root.exists())
        self.assertEqual(jiti_files(), first)

    def test_link_conflict_warns_once_and_boots_cold(self):
        os.environ["NODE_COMPILE_CACHE"] = str(self.cache / "inherited")
        rig = self.rig("py-cache-conflict", {})
        collision = rig.tmp / "jiti"
        collision.write_text("a regular file", "utf-8")
        with contextlib.redirect_stderr(io.StringIO()) as stderr:
            self.assertIsNone(rig.env().get("NODE_COMPILE_CACHE"))
            self.assertTrue(rig.start().session_id())
        lines = stderr.getvalue().splitlines()
        self.assertEqual(len(lines), 1, lines)
        self.assertIn("replay cache: cannot link jiti; starting cold:", lines[0])
        self.assertEqual(collision.read_text("utf-8"), "a regular file")

    def test_cold_start_answers_within_60_seconds(self):
        del os.environ["FOREMAN_REPLAY_CACHE"]
        rig = self.rig("py-cache-cold", {})
        self.assertIsNone(rig.env().get("NODE_COMPILE_CACHE"))
        self.assertFalse((rig.tmp / "jiti").exists())
        self.assertTrue(rig.start().session_id())  # the existing first-answer deadline is 60 s


class TestRecordTimeout(unittest.TestCase):
    def test_timeout_reports_process_age_and_whether_pi_is_running(self):
        p = PiRpc([sys.executable, "-c", "import sys; sys.stdin.read()"], cwd=Path.cwd(), env=dict(os.environ))
        try:
            with self.assertRaisesRegex(TimeoutError, r"no RPC record in time; Pi started \d+\.\d+s ago \(still running: yes\)"):
                p.session_id(timeout=0.1)
        finally:
            p.close()
        with self.assertRaisesRegex(TimeoutError, r"no RPC record in time; Pi started \d+\.\d+s ago \(still running: no\)"):
            p._next(time.time() - 1)
