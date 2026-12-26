"""Driver: PiRpc.close() never raises TimeoutExpired (Windows: Pi can exit slowly after stdin EOF).

The child is a plain Python or Node process, so no Pi CLI is needed.
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import driver
from driver import PiRpc, wait_until

EXITS_ON_EOF = "import sys; sys.stdin.read()"
IGNORES_EOF = "import time; time.sleep(120)"
# Preload for the process that lists the descendants: the real listing starts 6 s late, below a process whose PID is in PID_FILE.
SLOW_LISTING = """
const cp = require("node:child_process");
const { spawnSync } = cp;
const late = `require("node:fs").writeFileSync(${JSON.stringify(PID_FILE)}, String(process.pid));
setTimeout(() => require("node:child_process").spawnSync(process.argv[1], process.argv.slice(2), { stdio: "inherit", windowsHide: true }), 6000);`;
cp.spawnSync = (file, args, options) =>
  spawnSync(process.execPath, ["-e", late, file, ...args], { ...options, env: { ...process.env, NODE_OPTIONS: "" } });
require("node:module").syncBuiltinESMExports();
"""


def rpc(code):
    return PiRpc([sys.executable, "-c", code], cwd=Path.cwd(), env=dict(os.environ))


class TestClose(unittest.TestCase):
    def test_timely_exit_returns_zero(self):
        p = rpc(EXITS_ON_EOF)
        p.close(timeout=20)
        self.assertEqual(p.proc.returncode, 0)

    def test_slow_exit_is_stopped_without_raising(self):
        p = rpc(IGNORES_EOF)
        p.close(timeout=0.5)
        self.assertIsNotNone(p.proc.returncode)

    def test_slow_process_listing_still_records_the_child_and_ends(self):
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory(ignore_cleanup_errors=True)))
        gate, cwd = tmp / "gate", tmp / "cwd"
        gate.mkdir()
        cwd.mkdir()
        record, child_file, listing_file = tmp / "spawned-pids", gate / "sync-child-pid", tmp / "listing-pid"
        preload = tmp / "slow-listing.cjs"
        preload.write_text(SLOW_LISTING.replace("PID_FILE", json.dumps(str(listing_file))), "utf-8")
        fixture = Path(__file__).with_name("fixtures") / "sync-child.cjs"
        p = PiRpc(["node", str(fixture), str(gate)], cwd=cwd, env=dict(os.environ), spawned_pids=record)
        try:
            child = int(wait_until(lambda: child_file.is_file() and child_file.read_text("utf-8"), interval=0.02))
            with patch.dict(os.environ, {"NODE_OPTIONS": driver.node_require_option(preload)}):
                p.close(timeout=0.1)
            self.assertFalse(driver._pid_alive(int(listing_file.read_text("utf-8"))), "the listing outlived close(): " + p.close_diagnostics)
            self.assertIn("%d\t" % child, record.read_text("utf-8") if record.is_file() else "", p.close_diagnostics)
        finally:
            (gate / "sync-child-release").touch()
            p.close(timeout=0.1)
        wait_until(lambda: not driver._pid_alive(child), interval=0.02)


if __name__ == "__main__":
    unittest.main()
