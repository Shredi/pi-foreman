"""Done runs that ended longer ago than the done TTL leave the radar tree; the session total keeps their cost."""
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "scripts"))

import foreman_radar as fr  # noqa: E402

NOW = 1_800_000_000.0


def iso(ago):
    import datetime
    return datetime.datetime.fromtimestamp(NOW - ago, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def run(i, state, ended_ago=None):
    r = {"launchId": "L%d" % i, "role": "builder", "state": state, "cost": 0.5, "tokensIn": 10, "tokensOut": 5}
    if ended_ago is not None:
        r["endedAt"] = iso(ended_ago)
    return r


class RunPrune(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.adir = Path(self.tmp) / "agent"

    def snap(self, runs, ttl):
        d = {"v": 1, "sessionId": "s1", "intercomId": "fm-s1", "label": "s1", "cwd": "/w", "pid": 101, "mode": "tui",
             "startedAt": iso(7200), "heartbeatAt": iso(5), "lastEventAt": iso(5), "state": "working", "tokensIn": 7, "tokensOut": 3, "cost": 0.1, "runs": runs}
        p = self.adir / "pi-foreman" / "state" / "live" / "s1.json"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(d), "utf-8")
        with mock.patch.object(fr, "pid_dead", return_value=False), mock.patch.object(fr, "herdr_panes", return_value=None):
            roots = fr.snapshot(self.adir, NOW, 24.0, None, ttl)
        self.assertEqual(len(roots), 1)
        return roots[0]

    def test_old_ended_runs_are_dropped_and_the_total_stays(self):
        runs = [run(i, "done", 7200) for i in range(400)]
        kept = self.snap(runs, None)
        pruned = self.snap(runs, 30.0)
        self.assertEqual(len(kept["children"]), 400)
        self.assertEqual(pruned["children"], [])
        self.assertEqual(pruned["tot"], kept["tot"])
        self.assertGreater(pruned["tot"][2], 200)  # 400 runs at 0.5 each reached the total

    def test_recent_running_and_unended_runs_stay(self):
        runs = [run(1, "done", 7200), run(2, "done", 60), run(3, "working"), run(4, "done")]
        node = self.snap(runs, 30.0)
        self.assertEqual(sorted(c["key"] for c in node["children"]), ["run:s1:L2", "run:s1:L3", "run:s1:L4"])

    def test_ttl_zero_drops_every_ended_run(self):
        node = self.snap([run(1, "done", 60), run(2, "working")], 0.0)
        self.assertEqual([c["key"] for c in node["children"]], ["run:s1:L2"])


if __name__ == "__main__":
    unittest.main()
