"""Driver: a rig's teardown SIGTERMs the pi-intercom broker its session left in the agent dir.

The broker is a plain Python child that writes its pid to <agent>/intercom/broker.pid, as the real one does.
"""
from __future__ import annotations

import json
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
from driver import stop_intercom_broker, wait_until
from test_replay import ReplayCase

SLEEPS = "import time; time.sleep(120)"


class TestStopIntercomBroker(unittest.TestCase):
    def setUp(self):
        self.agent = Path(tempfile.mkdtemp(prefix="pf-replay-brokertest-"))
        self.addCleanup(self._cleanup)
        self.child = subprocess.Popen([sys.executable, "-c", SLEEPS])
        self.addCleanup(self._kill_child)

    def _cleanup(self):
        for _ in range(5):
            try:
                shutil.rmtree(str(self.agent))
                return
            except OSError:
                time.sleep(0.5)

    def _kill_child(self):
        if self.child.poll() is None:
            self.child.kill()
        self.child.wait()

    def test_sigterms_the_pid_in_the_agent_dirs_broker_pid_file(self):
        intercom = self.agent / "intercom"
        intercom.mkdir()
        (intercom / "broker.pid").write_text(str(self.child.pid), "utf-8")
        stop_intercom_broker(self.agent)
        self.assertIsNotNone(self.child.wait(timeout=20))
        self.assertNotEqual(self.child.returncode, 0)

    def test_no_broker_pid_file_is_a_no_op(self):
        stop_intercom_broker(self.agent)
        self.assertIsNone(self.child.poll())

    def test_a_stale_pid_file_for_a_gone_process_is_ignored(self):
        gone = subprocess.Popen([sys.executable, "-c", ""])
        gone.wait()
        intercom = self.agent / "intercom"
        intercom.mkdir()
        (intercom / "broker.pid").write_text(str(gone.pid), "utf-8")
        stop_intercom_broker(self.agent)  # must not raise
        self.assertIsNone(self.child.poll())


class TestRigBroker(ReplayCase):
    def test_close_waits_after_signaling_the_intercom_broker(self):
        gate = Path(self.enterContext(tempfile.TemporaryDirectory()))
        preload = Path(__file__).with_name("fixtures") / "cache-writer.cjs"
        self.enterContext(patch.dict(os.environ))
        os.environ.pop("FOREMAN_REPLAY_KEEP", None)
        rig = self.rig("broker-wait", {}, intercom=True)
        rpc = rig.start(env={"NODE_OPTIONS": "--require=" + json.dumps(str(preload)),
                             "REPLAY_CACHE_BROKER_GATE": str(gate)})
        self.assertTrue(rpc.session_id())
        pid_file = rig.agent / "intercom" / "broker.pid"
        pid = int(wait_until(lambda: pid_file.is_file() and pid_file.read_text("utf-8").strip()))
        release = gate / "release"
        exiting = gate / "broker-exiting"
        is_alive = getattr(driver, "_pid_alive", None)
        probed = []

        def probe(child):
            if child == pid:
                probed.append(child)
                release.touch()
            return is_alive(child)

        try:
            with patch.object(driver, "_pid_alive", probe, create=True):
                rig.close()
            self.assertIn(pid, probed, "close signaled the broker but did not wait for it")
            self.assertFalse(is_alive(pid))
            if os.name != "nt":  # Windows terminates the broker without running its JS signal handler.
                self.assertEqual(exiting.read_text("utf-8"), str(pid))
        finally:
            release.touch()
            if os.name != "nt":
                wait_until(exiting.is_file, timeout=15, interval=0.02)


if __name__ == "__main__":
    unittest.main()
