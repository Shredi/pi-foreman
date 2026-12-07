"""Radar tests that lived in the removed Herdr pane plugin's test files: they exercise only scripts/foreman_radar.py."""
import datetime
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import _isolation  # noqa: E402,F401
import foreman_radar as fr  # noqa: E402
from test_foreman_radar import Fixture, live  # noqa: E402
from test_foreman_radar import NOW as RADAR_NOW  # noqa: E402

NOW = datetime.datetime(2026, 10, 27, 12, 0, 0, tzinfo=datetime.timezone.utc).timestamp()


def iso(ago):
    return datetime.datetime.fromtimestamp(NOW - ago, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class RadarSymbolTableTest(unittest.TestCase):
    def test_radar_symbol_table_has_the_key(self):
        for name, want in (("unicode", "❓"), ("emoji", "❓"), ("ascii", "?")):
            self.assertEqual(fr.load_symbols(name)["needs-you"], want)


class RadarOwner(Fixture):
    def doc(self):
        return fr.json_doc(self.snap(), RADAR_NOW, "unicode", fr.load_symbols("unicode"))

    def test_owner_is_carried_only_for_the_four_states(self):
        d = live("s1", "a", "fm-a")
        self.put_live(d)
        self.assertNotIn("owner", self.doc()["roots"][0])
        for state in ("present", "away", "grace", "unknown"):
            with self.subTest(state=state):
                d["owner"] = state
                self.put_live(d)
                self.assertEqual(self.doc()["roots"][0]["owner"], state)
        for bad in ("here", "", 3, None, True):
            with self.subTest(bad=bad):
                d["owner"] = bad
                self.put_live(d)
                self.assertNotIn("owner", self.doc()["roots"][0])

    def test_owner_does_not_change_presence_or_away(self):
        d = live("s1", "a", "fm-a")
        d["away"] = True
        d["owner"] = "grace"
        self.put_live(d)
        root = self.doc()["roots"][0]
        self.assertIs(root["away"], True)
        self.assertEqual(root["owner"], "grace")


class World(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.adir = os.path.join(self.tmp, "agent")
        self.live = os.path.join(self.adir, "pi-foreman", "state", "live")
        os.makedirs(self.live)

    def put(self, sid, **kw):
        d = {"v": 1, "sessionId": sid, "intercomId": "fm-" + sid, "parentIntercom": None, "handoff": None,
             "label": sid, "cwd": "/x/" + sid, "pid": 1, "paneId": "w1:p1", "startedAt": iso(600),
             "heartbeatAt": iso(1), "lastEventAt": iso(1), "state": "idle", "presence": "idle", "runs": []}
        d.update(kw)
        with open(os.path.join(self.live, sid + ".json"), "w", encoding="utf-8") as fh:
            json.dump(d, fh)


class PersistedParentLinksTest(World):
    def put_handoff(self, name, **files):
        h = os.path.join(self.adir, "pi-foreman", "handoffs", name)
        os.makedirs(h, exist_ok=True)
        for fn, text in files.items():
            with open(os.path.join(h, fn), "w", encoding="utf-8") as fh:
                fh.write(text)
        return h

    def write_registry(self, entries):
        with open(os.path.join(self.adir, "pi-foreman", "state", "sessions.json"), "w", encoding="utf-8") as fh:
            json.dump({"version": 1, "sessions": entries}, fh)

    def test_children_recorded_under_the_parents_pi_session_id_nest_under_it(self):
        # after a restart the parent's intercom id changed; its Pi session id is what the registry still names
        self.put("sid-p", intercomId="fm-new", paneId="w1:p1")
        entries = []
        for i in range(4):
            h = self.put_handoff("20261027-110000-k%d" % i, child="old-%d\n" % i, parent="sid-p\n")
            entries.append({"label": "k%d" % i, "child": "old-%d" % i, "parent": "sid-p", "status": "open",
                            "opened": "2026-10-27T11:00:00", "handoff": h})
        self.write_registry(entries)
        roots = fr.snapshot(self.adir, NOW, 24.0)
        self.assertEqual([r["name"] for r in roots], ["sid-p"])
        self.assertEqual(len([c for c in roots[0]["children"] if c["kind"] == "session"]), 4)

    def test_registry_child_gets_its_pi_session_id_from_the_handoff_live_json(self):
        self.put("sid-p", paneId="w1:p1")
        h = self.put_handoff("20261027-110000-k0", child="fm-k0\n", parent="fm-sid-p\n",
                             **{"live.json": json.dumps({"intercomId": "fm-k0", "piSessionId": "pi-k0"})})
        self.write_registry([{"label": "k0", "child": "fm-k0", "parent": "fm-sid-p", "status": "open",
                              "opened": "2026-10-27T11:00:00", "handoff": h}])
        roots = fr.snapshot(self.adir, NOW, 24.0)
        (kid,) = [c for c in roots[0]["children"] if c["kind"] == "session"]
        self.assertEqual(kid["sid"], "pi-k0")


if __name__ == "__main__":
    unittest.main()
