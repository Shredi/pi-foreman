"""scripts/foreman_radar.py: a remote registry entry carries its terminal address as hcTerminal; a handoff-only child
(no registry entry, no live file) with no recent handoff-dir activity is closed, a recent one and a registry-backed one stay."""
from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

SCRIPTS = Path(__file__).resolve().parent.parent / "scripts"
sys.path.insert(0, str(SCRIPTS))
import foreman_radar as fr  # noqa: E402

NOW = 1_800_000_000.0


def stamp(ago):
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(NOW - ago))


class Base(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, True)
        self.adir = Path(tmp) / "agent"
        self.base = self.adir / "pi-foreman"
        (self.base / "state").mkdir(parents=True)

    def registry(self, sessions):
        (self.base / "state" / "sessions.json").write_text(json.dumps({"version": 1, "sessions": sessions}), "utf-8")

    def handoff(self, child, ago):
        d = self.base / "handoffs" / (time.strftime("%Y%m%d-%H%M%S", time.localtime(NOW - ago)) + "-x")
        d.mkdir(parents=True)
        (d / "child").write_text(child + "\n", "utf-8")
        (d / "parent").write_text("p1\n", "utf-8")
        for p in (d / "child", d / "parent", d):
            os.utime(p, (NOW - ago, NOW - ago))
        return d

    def nodes(self):
        return {n["key"]: n for n in self.flat(fr.snapshot(self.adir, NOW, 24.0))}

    def flat(self, ns):
        for n in ns:
            yield n
            yield from self.flat(n.get("children") or [])


class RemoteTerminal(Base):
    def test_remote_entry_gets_its_hc_address(self):
        self.registry([{"label": "demo", "child": "c1", "handoff": "/m/x", "opened": stamp(600), "parent": "", "status": "open",
                        "machine": "alpha", "remoteLive": {"state": "working"}, "hc": {"address": "alpha/t5"}}])
        self.assertEqual(self.nodes()["c1"]["hcTerminal"], "alpha/t5")

    def test_remote_entry_without_an_address_has_none(self):
        self.registry([{"label": "demo", "child": "c1", "handoff": "/m/x", "opened": stamp(600), "parent": "", "status": "open",
                        "machine": "alpha", "remoteLive": {"state": "working"}, "hc": {"address": 7}}])
        self.assertIsNone(self.nodes()["c1"]["hcTerminal"])


class LocalTerminal(Base):
    def test_local_entry_gets_its_hc_address(self):
        self.registry([{"label": "demo", "child": "c1", "handoff": "/m/x", "opened": stamp(600), "parent": "", "status": "open",
                        "hc": {"address": "t5"}}])
        self.assertEqual(self.nodes()["c1"]["hcTerminal"], "t5")

    def test_only_latest_open_registry_entry_gets_reused_local_address(self):
        for first_age, second_age, winner in [(900, 200, "c2"), (200, 900, "c1"), (200, 200, "c2")]:
            with self.subTest(first_age=first_age, second_age=second_age):
                self.registry([
                    {"label": child, "child": child, "handoff": "/m/" + child, "opened": stamp(age),
                     "parent": "", "status": "open", "hc": {"address": "t5"}}
                    for child, age in [("c1", first_age), ("c2", second_age)]
                ])
                nodes = self.nodes()
                self.assertEqual({key: node["hcTerminal"] for key, node in nodes.items()},
                                 {"c1": "t5" if winner == "c1" else None, "c2": "t5" if winner == "c2" else None})

    def test_pending_local_entry_gets_its_hc_address(self):
        self.registry([{"label": "demo", "child": "c1", "handoff": "/m/x", "opened": stamp(30), "parent": "", "status": "pending",
                        "hc": {"address": "t5"}}])
        self.assertEqual(self.nodes()["c1"]["hcTerminal"], "t5")

    def test_closed_gone_failed_local_entries_have_none(self):
        self.registry([
            {"label": "closed", "child": "c1", "handoff": "/m/x1", "opened": stamp(900), "parent": "", "status": "closed", "hc": {"address": "t5"}},
            {"label": "gone", "child": "c2", "handoff": "/m/x2", "opened": stamp(900), "parent": "", "status": "open", "gone": True, "hc": {"address": "t5"}},
            {"label": "failed", "child": "c3", "handoff": "/m/x3", "opened": stamp(900), "parent": "", "status": "failed", "hc": {"address": "t5"}},
        ])
        nodes = self.nodes()
        self.assertIsNone(nodes["c1"]["hcTerminal"])
        self.assertIsNone(nodes["c2"]["hcTerminal"])
        self.assertIsNone(nodes["c3"]["hcTerminal"])

    def test_local_entry_without_hc_has_none(self):
        self.registry([
            {"label": "no-hc", "child": "c1", "handoff": "/m/x1", "opened": stamp(600), "parent": "", "status": "open"},
            {"label": "bad-hc", "child": "c2", "handoff": "/m/x2", "opened": stamp(600), "parent": "", "status": "open", "hc": {"address": ""}},
        ])
        nodes = self.nodes()
        self.assertIsNone(nodes["c1"]["hcTerminal"])
        self.assertIsNone(nodes["c2"]["hcTerminal"])

    def test_live_file_hc_terminal_wins_over_registry(self):
        ho = self.handoff("fm-live-1", 60)
        live_dir = self.base / "state" / "live"
        live_dir.mkdir(parents=True, exist_ok=True)
        (live_dir / "s1.json").write_text(json.dumps({
            "sessionId": "s1", "intercomId": "fm-live-1", "label": "demo", "handoff": str(ho),
            "hcTerminal": "t9", "heartbeatAt": stamp(10), "lastEventAt": stamp(10), "startedAt": stamp(60),
        }), "utf-8")
        (live_dir / "s2.json").write_text(json.dumps({
            "sessionId": "s2", "intercomId": "fm-live-2", "label": "demo2", "handoff": "/m/other",
            "heartbeatAt": stamp(10), "lastEventAt": stamp(10), "startedAt": stamp(60),
        }), "utf-8")
        self.registry([
            {"label": "demo", "child": "c1", "handoff": str(ho), "opened": stamp(60), "parent": "", "status": "open", "hc": {"address": "t5"}},
            {"label": "demo2", "child": "fm-live-2", "handoff": "/m/other", "opened": stamp(60), "parent": "", "status": "open", "hc": {"address": "t6"}},
        ])
        nodes = self.nodes()
        self.assertEqual(nodes["fm-live-1"]["hcTerminal"], "t9")
        self.assertIsNone(nodes["fm-live-2"]["hcTerminal"])

    def test_only_live_file_node_owns_reused_address(self):
        live_dir = self.base / "state" / "live"
        live_dir.mkdir()
        for sid, age in [("a-current", 5), ("z-old-live-file", 700)]:
            (live_dir / (sid + ".json")).write_text(json.dumps({
                "sessionId": sid, "intercomId": sid, "state": "blocked", "hcTerminal": "t5",
                "heartbeatAt": stamp(age), "lastEventAt": stamp(age), "startedAt": stamp(age + 30),
            }), "utf-8")
        self.registry([
            {"child": "old-open", "handoff": "/m/open", "opened": stamp(85), "status": "open", "hc": {"address": "t5"}},
            {"child": "pending", "handoff": "/m/pending", "opened": stamp(15), "status": "pending", "hc": {"address": "t5"}},
            {"child": "remote", "handoff": "/m/remote", "opened": stamp(10), "status": "open", "machine": "alpha", "hc": {"address": "t5"}},
        ])
        self.assertEqual({key: node["hcTerminal"] for key, node in self.nodes().items()}, {
            "a-current": "t5", "z-old-live-file": None, "old-open": None, "pending": None, "remote": "t5",
        })

    def test_registry_address_owner_uses_latest_open_or_restart_epoch(self):
        for restart_age, other_age, other_status, reverse in [
            (200, 900, "open", False),  # restart beats a later open
            (1800, 1700, "open", False),  # a newer open beats its own older restart
            (200, 200, "open", True),  # later in registry wins a tie across sources
            (200, 900, "pending", False),  # pending can claim but cannot duplicate the address
        ]:
            with self.subTest(restart_age=restart_age, other_age=other_age, other_status=other_status, reverse=reverse):
                entries = [
                    {"child": "restarted", "handoff": "/m/restarted", "opened": stamp(1600), "restartedEpoch": NOW - restart_age,
                     "status": "open", "hc": {"address": "t5"}},
                    {"child": "other", "handoff": "/m/other", "opened": stamp(other_age), "status": other_status, "hc": {"address": "t5"}},
                ]
                self.registry(entries[::-1] if reverse else entries)
                self.assertEqual([key for key, node in self.nodes().items() if node["hcTerminal"] == "t5"], ["restarted"])


class ReusedLocalTerminal(unittest.TestCase):
    def live(self, state="idle", age=5, **fields):
        return dict(sessionId="s1", intercomId="old", hcTerminal="t5", state=state, heartbeatAt=stamp(age), **fields)

    def entry(self, child, age, status="open", **fields):
        return dict(child=child, opened=stamp(age), status=status, hc={"address": "t5"}, **fields)

    def addresses(self, live, registry, alive=()):
        with mock.patch.object(fr, "process_alive", side_effect=lambda pid: pid in alive):
            roots = fr.build(dict(live=live, registry=registry, handoffs={}, usage={}, trace={}), NOW)
        return {node["key"]: node["hcTerminal"] for node in roots}

    def test_retained_ended_live_file_only_keeps_unclaimed_address(self):
        for state in ("done", "closed", "failed", "gone"):
            with self.subTest(state=state):
                live = [self.live(state)]
                self.assertEqual(self.addresses(live, []), {"old": "t5"})
                self.assertEqual(self.addresses(live, [self.entry("new", 200)]), {"old": None, "new": "t5"})

    def test_ended_registry_record_disqualifies_its_live_file(self):
        for status, fields in [("done", {}), ("closed", {}), ("failed", {}), ("gone", {}), ("open", {"gone": True})]:
            with self.subTest(status=status, fields=fields):
                live = [self.live(handoff="/m/old", pid=123)]
                registry = [self.entry("registry-alias", 100, status, handoff="/m/old", **fields), self.entry("new", 200)]
                self.assertEqual(self.addresses(live, registry, alive=(123,)), {"old": None, "new": "t5"})

    def test_dead_process_loses_even_if_its_heartbeat_is_newest(self):
        for age in (5, 80):
            with self.subTest(age=age):
                live = [self.live(age=age, pid=123)]
                self.assertEqual(self.addresses(live, [self.entry("new", 40)]), {"old": None, "new": "t5"})
                self.assertEqual(self.addresses(live, []), {"old": "t5"})

    def test_newest_sign_of_life_wins_with_live_file_as_tiebreaker(self):
        for heartbeat, opened, restart, winner in [
            (80, 900, 600, "new"),  # a live process with an older heartbeat does not win
            (700, 900, None, "new"),  # long-open registry child beats an older lost record
            (80, 40, 600, "old"),  # live-file node also gets the registry opened time
            (80, 900, 40, "old"),  # and the restart time, including through a handoff alias
            (80, 900, 60, "old"),  # at equal times, the live file beats the later registry entry
            (40, 900, 600, "old"),  # heartbeat can still be newest
        ]:
            with self.subTest(heartbeat=heartbeat, opened=opened, restart=restart):
                live = [self.live(age=heartbeat, handoff="/m/old", pid=123)]
                registry = [self.entry("registry-alias", opened, handoff="/m/old", restartedEpoch=None if restart is None else NOW - restart),
                            self.entry("new", 200 if heartbeat == 700 else 60)]
                self.assertEqual(self.addresses(live, registry, alive=(123,)), {
                    "old": "t5" if winner == "old" else None, "new": "t5" if winner == "new" else None,
                })

    def test_equal_heartbeat_live_files_use_later_registry_order(self):
        live = [self.live(), dict(self.live(), sessionId="s2", intercomId="new")]
        registry = [self.entry("new", 40), self.entry("old", 40)]
        self.assertEqual(self.addresses(live, registry), {"old": "t5", "new": None})


class HandoffOnly(Base):
    def test_stale_handoff_only_child_is_closed(self):
        self.handoff("fm-old-1", 9 * 3600)
        n = self.nodes()["fm-old-1"]
        self.assertEqual(n["state"], "closed")

    def test_recent_handoff_only_child_stays(self):
        self.handoff("fm-new-1", 60)
        self.assertNotEqual(self.nodes()["fm-new-1"]["state"], "closed")

    def test_old_dir_with_a_recent_file_stays(self):
        d = self.handoff("fm-busy-1", 9 * 3600)
        (d / "plan.md").write_text("x", "utf-8")
        os.utime(d / "plan.md", (NOW - 30, NOW - 30))
        self.assertNotEqual(self.nodes()["fm-busy-1"]["state"], "closed")

    def test_registry_entry_with_unknown_terminal_stays(self):
        d = self.handoff("c2", 9 * 3600)
        self.registry([{"label": "a", "child": "c2", "handoff": str(d), "opened": stamp(9 * 3600), "parent": "", "status": "open",
                        "hc": {"address": "t9"}}])
        with mock.patch.object(fr, "hc_terminal_addresses", return_value=None), mock.patch.object(fr, "herdr_panes", return_value=None):
            n = self.nodes()["c2"]
        self.assertNotEqual(n["state"], "closed")


if __name__ == "__main__":
    unittest.main()
