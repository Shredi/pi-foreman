"""Replay: pr_checks and pr_watch through the real Pi tool path against a fake gh (PR tools, ledger item 24).

The fake gh (tests/fixtures/fake_pr_host.py behind sh and .cmd shims, first on PATH) reports one pending
check. The foreman reads it with pr_checks, then starts pr_watch (no number: the PR comes from gh pr view, a github.com URL).
Arming the watch calls `gh pr view` once; while the session stays live the watch is store-only and the host sees
no further call (the wait exceeds the 30 s tick floor). The trace holds `tool_pack` for both tools and `pr_watch`
outcomes `started` and `tracker_down` (the watch stays armed), and never the PR number.
Same prerequisites and skips as test_replay.py.
"""
from __future__ import annotations

import json
import os
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "fixtures"))
from driver import load_fixture, shape, tool_results
from pr_host_shims import make_bin
from test_replay import REASON, ReplayCase

KEYS = ("event", "pack", "op", "outcome")
CHECKS = [{"name": "build", "state": "PENDING", "bucket": "pending", "link": "https://example.com/run/1",
           "startedAt": "2026-10-11T10:00:00Z", "completedAt": None}]
VIEW = {"number": 7, "url": "https://github.com/acme/app/pull/7", "title": "t", "state": "OPEN", "isDraft": False,
        "mergeable": "MERGEABLE", "reviewDecision": "", "headRefOid": "0123456789abcdef", "baseRefName": "main",
        "updatedAt": "2026-10-11T10:00:00Z", "comments": [], "reviews": []}


@unittest.skipIf(REASON is not None, "replay prerequisites missing: %s" % REASON)
class TestPrOps(ReplayCase):
    def test_checks_then_watch_makes_no_host_call_while_live(self):
        rig = self.rig("props", load_fixture("pr_ops"), config={"tools": {"prWatchSeconds": 5, "prGithubHosts": ["github.com"]}})
        host = rig.root / "host"
        host.mkdir()
        scenario = {"gh pr checks": {"stdout": json.dumps(CHECKS), "exit": 8}, "gh pr view": {"stdout": json.dumps(VIEW)}, "gh api": {"stdout": "[]"}}
        (host / "scenario.json").write_text(json.dumps(scenario), "utf-8")
        calls = host / "calls.jsonl"
        bin_dir = make_bin(str(rig.root), ["gh"])
        pi = rig.start(env={"PATH": bin_dir + os.pathsep + rig.env()["PATH"], "FAKE_PR_HOST_DIR": str(host)})
        sid = pi.session_id()
        res = tool_results(pi.prompt("[[replay:p1]] start", timeout=60))
        self.assertEqual([(n, e) for n, e, _ in res], [("pr_checks", False), ("pr_watch", False)], res)
        self.assertIn('"pending"', res[0][2])
        self.assertIn('"watching":true', res[1][2])

        def count():
            return len(calls.read_text("utf-8").splitlines()) if calls.exists() else 0

        # pr_watch is store-only: it never polls the host itself (the PR tracker does). A tick (floor 30 s) writes `tracker_down`, so once it is there a tick has passed
        armed = count()
        safe = "".join(c for c in sid if c.isalnum() or c in "-_")
        rig.wait_trace(lambda t: any(r.get("event") == "pr_watch" and r.get("outcome") == "tracker_down" for r in t.get("trace-" + safe, [])), timeout=120)
        self.assertEqual(count(), armed, "the host was called while the watch lived")
        pi.close()
        trace = rig.traces()["trace-" + safe]
        ev = [r for r in trace if r.get("event") in ("tool_pack", "pr_watch")]
        self.assertEqual(shape(ev, KEYS), [
            {"event": "tool_pack", "pack": "git", "op": "pr_checks"},
            {"event": "tool_pack", "pack": "git", "op": "pr_watch"},
            {"event": "pr_watch", "outcome": "started"},
            {"event": "pr_watch", "outcome": "tracker_down"},
        ])
        self.assertNotIn('"number"', json.dumps(ev))
        self.golden("pr_ops", {"session": shape(ev, KEYS)})


if __name__ == "__main__":
    unittest.main()
