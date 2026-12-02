"""D292: the daemon reports a pane when its tokens changed or once per token lifetime, not every tick (counts only)."""
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "integrations" / "herdr" / "pi-foreman-sidebar"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import _isolation  # noqa: E402,F401
import sidebar  # noqa: E402
from test_herdr_sidebar import SYMS, node  # noqa: E402

PANES = 50


def snap(working=3, age=12):
    roots = []
    for i in range(PANES):
        sym = "working" if i < working else "idle"
        roots.append(node("s%d" % i, "session", "demo%d" % i, sym, sym, SYMS["unicode"], pane="p%d" % i,
                          cwd="/x/%d" % i, age=age))
    return {"v": 1, "roots": roots}


class DaemonReportCountTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        args = type("A", (), {"width": 40, "lead_cells": None, "no_view": True, "agent_dir": None})()
        self.pub = sidebar.Publisher(args, self.tmp)
        self.pub.joins_for = lambda s: ({"s%d" % i: "p%d" % i for i in range(PANES)}, [])
        self.reports = []
        self.fail = False

        def fake_call(method, params):
            if method == "pane.report_metadata":
                if self.fail:
                    raise sidebar.HerdrError("down")
                self.reports.append((params["pane_id"], dict(params["tokens"])))
            return {}
        self.pub._call = fake_call

    def count(self, pane):
        return sum(1 for p, _ in self.reports if p == pane)

    def test_an_idle_pane_is_reported_once_per_lifetime_window_over_60_s(self):
        s = snap()
        for tick in range(12):  # the daemon's 5 s snapshots for a minute
            self.pub.publish(s, mono=100.0 + 5 * tick)
        idle = ["p%d" % i for i in range(3, PANES)]
        for pane in idle:
            self.assertLessEqual(self.count(pane), 4, pane)

    def test_no_gap_between_reports_exceeds_the_ttl_whatever_the_snapshot_time(self):
        ttl = sidebar.DAEMON_TTL_MS / 1000.0
        for snapshot_s in (0, 1, 2, 3, 5):
            self.reports.clear()
            self.pub.sent.clear()
            self.pub.last_tick = None
            s = snap()
            t = 1000.0
            last = {}
            gaps = []
            for _ in range(60):
                before = len(self.reports)
                self.pub.publish(s, mono=t)
                for pane, _tok in self.reports[before:]:
                    if pane in last:
                        gaps.append(t - last[pane])
                    last[pane] = t
                t += 5 + snapshot_s
            self.assertTrue(gaps)
            self.assertLess(max(gaps), ttl, "snapshot %s s" % snapshot_s)

    def test_a_changed_pane_is_reported_at_once_and_the_others_stay_quiet(self):
        self.pub.publish(snap(), mono=100.0)
        before = len(self.reports)
        self.assertGreaterEqual(before, PANES)
        self.pub.publish(snap(), mono=105.0)
        self.assertEqual(len(self.reports), before, "nothing changed: no report")
        changed = snap()
        changed["roots"][10]["name"] = "renamed"
        self.pub.publish(changed, mono=110.0)
        self.assertEqual({p for p, _ in self.reports[before:]}, {"p10"})

    def test_a_failed_report_is_tried_again_next_tick(self):
        s = snap()
        self.fail = True
        self.pub.publish(s, mono=100.0)
        self.assertEqual(self.reports, [])
        self.fail = False
        self.pub.publish(s, mono=105.0)
        self.assertGreaterEqual(len(self.reports), PANES)

    def test_a_pane_that_ends_is_cleared_once(self):
        self.pub.publish(snap(), mono=100.0)
        n = len(self.reports)
        shorter = snap()
        shorter["roots"] = shorter["roots"][:-1]
        self.pub.joins_for = lambda s: ({"s%d" % i: "p%d" % i for i in range(PANES - 1)}, [])
        self.pub.publish(shorter, mono=105.0)
        gone = [t for p, t in self.reports[n:] if p == "p%d" % (PANES - 1)]
        self.assertTrue(gone and all(v is None for t in gone for v in t.values()))
        m = len(self.reports)
        self.pub.publish(shorter, mono=110.0)
        self.assertEqual(len(self.reports), m, "the clear is not repeated")


if __name__ == "__main__":
    unittest.main()
