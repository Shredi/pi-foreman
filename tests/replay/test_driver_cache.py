"""The Python replay rig shares caches without giving up the 60 s cold-start check."""
from __future__ import annotations

import contextlib
import io
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import driver
from driver import PiRpc, Rig, scenario_tmp_base, wait_until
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
        # rpiv-ask-user-question loads its views from a timer 2 s after its start, so how many of them a boot caches depends on when
        # it is closed. The second start leaves that package out and its files leave the cache here: any that return are a failure.
        delayed = [f for f in jiti_files() if f.name.startswith("rpiv-")]
        self.assertTrue(delayed, "the package with the delayed load has no rpiv- files: did jiti rename them?")
        for f in delayed:
            (jiti / f).unlink()
        first = jiti_files()
        self.assertTrue(first, "empty jiti cache after boot: did jiti rename its cache folder?")
        self.assertTrue(any(p.is_file() for p in (self.cache / "node").rglob("*")), "warm-up did not fill Node's cache")

        packages = [{"source": str(driver.REPO), "extensions": [
            "!node_modules/pi-intercom/**", "!node_modules/pi-background-tasks/**", "!node_modules/@juicesharp/**"]}]
        rig = Rig("py-cache-reuse", {}, settings={"packages": packages})
        try:
            env = rig.env()
            self.assertEqual(env.get("NODE_COMPILE_CACHE"), str(self.cache / "node"))
            self.assertIsNone(env.get("FOREMAN_REPLAY_CACHE"))
            self.assertEqual((rig.tmp / "jiti").resolve(), jiti)
            self.assertTrue(rig.start().session_id())
        finally:
            rig.close()
        self.assertFalse(rig.root.exists(), rig.close_diagnostics)
        self.assertEqual(jiti_files(), first)

    def test_close_reaps_the_detached_stop_owner_cache_writer(self):
        preload = Path(__file__).with_name("fixtures") / "cache-writer.cjs"
        (self.cache / "unique-module.cjs").write_text("module.exports = 42;", "utf-8")
        pid_file = self.cache / "writer-pid"
        done = self.cache / "writer-exiting"
        release = self.cache / "release"
        is_alive = getattr(driver, "_pid_alive", None)
        rig = Rig("py-cache-writer", {})
        ready = False

        def probe(pid):
            if pid_file.is_file() and pid_file.read_text("utf-8") == str(pid):
                release.touch()
            return is_alive(pid)

        try:
            rpc = rig.start(env={"NODE_OPTIONS": driver.node_require_option(preload),
                                 "REPLAY_CACHE_WRITER_GATE": str(self.cache)})
            self.assertTrue(rpc.session_id())
            ready = True
            with patch.object(driver, "_pid_alive", probe, create=True):
                rig.close()
            self.assertTrue(done.is_file(), "Rig.close returned before the stop-owner process could finish")
            self.assertFalse(is_alive(int(pid_file.read_text("utf-8"))))
            written = Path(done.read_text("utf-8"))
            self.assertEqual(written.parent, self.cache / "node")
            self.assertTrue(any(written.iterdir()))
        finally:
            release.touch()
            rig.close()
            if ready:
                wait_until(done.is_file, timeout=15, interval=0.02)
                if is_alive is not None:
                    wait_until(lambda: not is_alive(int(pid_file.read_text("utf-8"))), timeout=15, interval=0.02)
        shutil.rmtree(self.cache / "node")
        self.assertFalse((self.cache / "node").exists())

    def test_close_reports_a_live_pid_at_the_bound_without_killing_it(self):
        rig = self.rig("py-cache-bound", {})
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
        try:
            (rig.root / "spawned-pids").write_text("%d\n" % child.pid, "utf-8")
            rig._process_wait_timeout = 0.1
            before = time.monotonic()
            with contextlib.redirect_stderr(io.StringIO()) as stderr:
                rig.close()
            self.assertEqual(stderr.getvalue().splitlines(), ["replay: processes still alive after close: %d" % child.pid])
            self.assertIsNone(child.poll())
            self.assertFalse(rig.root.exists())
            self.assertLess(time.monotonic() - before, 5)
        finally:
            if child.poll() is None:
                child.kill()
            child.wait()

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


class TestNodeRequireOption(unittest.TestCase):
    def test_node_loads_preload_from_unicode_space_and_quote_paths(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        source = root / "preload.cjs"
        source.write_text("globalThis.replayPreload = true;", "utf-8")
        names = ["café", "with space"]
        if os.name != "nt":  # Windows cannot create a path containing a double quote.
            names.append('with"quote')
        for name in names:
            with self.subTest(name=name):
                directory = root / name
                directory.mkdir()
                preload = Path(shutil.copyfile(source, directory / source.name))
                result = subprocess.run(
                    ["node", "-p", "globalThis.replayPreload"],
                    env={**os.environ, "NODE_OPTIONS": driver.node_require_option(preload)},
                    capture_output=True, encoding="utf-8", errors="replace", timeout=10,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.strip(), "true")


class TestCloseDiagnostics(unittest.TestCase):
    def test_waits_for_synchronous_child_of_terminated_pi(self):
        gate = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ))
        os.environ.pop("FOREMAN_REPLAY_KEEP", None)
        os.environ.pop("FOREMAN_REPLAY_CACHE", None)
        rig = Rig("py-sync-child", {})
        self.addCleanup(rig.close)
        fixture = Path(__file__).with_name("fixtures") / "sync-child.cjs"
        pid_file = gate / "sync-child-pid"
        release = gate / "sync-child-release"
        is_alive = driver._pid_alive
        probed = False

        def probe(pid):
            nonlocal probed
            if pid == int(pid_file.read_text("utf-8")):
                probed = True
                release.touch()
            return is_alive(pid)

        try:
            with patch.object(rig, "pi_args", return_value=["node", str(fixture), str(gate)]):
                p = rig.start()
            wait_until(pid_file.is_file, interval=0.02)
            p.close(timeout=0.1)
            self.assertNotEqual(p.proc.returncode, 0)
            with patch.object(driver, "_pid_alive", probe):
                rig.close()
            self.assertTrue(probed, "Rig.close never waited for the synchronous child; " + rig.close_diagnostics)
            self.assertFalse(rig.root.exists(), rig.close_diagnostics)
        finally:
            release.touch()

    def test_busy_root_assertion_keeps_close_evidence(self):
        self.enterContext(patch.dict(os.environ))
        os.environ.pop("FOREMAN_REPLAY_KEEP", None)
        rig = Rig("py-close-evidence", {})
        self.addCleanup(rig.close)
        p = PiRpc([sys.executable, "-c", "import time; time.sleep(120)"], cwd=rig.project, env=rig.env())
        rig.procs.append(p)
        p.close(timeout=0.1)
        (rig.root / "spawned-pids").write_text("%d\tfixture-python\n" % os.getpid(), "utf-8")
        rig._process_wait_timeout = 0
        with (patch.object(shutil, "rmtree", side_effect=PermissionError(13, "injected removal error")),
              patch.object(time, "sleep"), contextlib.redirect_stderr(io.StringIO())):
            rig.close()
        with self.assertRaises(AssertionError) as err:
            self.assertFalse(rig.root.exists(), rig.close_diagnostics)
        self.assertIn("removal=EACCES", str(err.exception))
        self.assertIn("alive at wait bound=%d (fixture-python)" % os.getpid(), str(err.exception))
        self.assertRegex(str(err.exception), r"Pi .*terminated=terminate.*EOF=\d+ms.*terminate=\d+ms.*pipes=\d+ms")
        self.assertRegex(str(err.exception), r"broker=\d+ms.*descendants=\d+ms.*remove=\d+ms")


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
