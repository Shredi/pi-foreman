"""Watch window, radar side: `foreman radar --json` and `--follow` carry `watch` (state/watch.json, only while sources are configured),
`watchSources` (the number of usable configured sources) and `prAuthors` (radar.openPrs.authors); one config load serves them and the strip flag."""
from __future__ import annotations

import contextlib
import io
import json
import sys
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "scripts"))

from test_foreman_radar import NOW, Fixture  # noqa: E402
import foreman_radar as fr  # noqa: E402

ITEM = {"id": "example-org/widgets/nightly/test", "title": "nightly / test", "state": "fail"}
STATE = {"v": 1, "at": 1, "sources": {"github-ci": {"lastRun": 5, "ok": True, "items": [ITEM]},
                                      "zuul": {"lastRun": 6, "ok": False, "error": "timeout", "items": []}}}
CMD = {"command": "node /x/y.mjs"}
KEYS_BEFORE = {"v", "now", "symbols", "recentRunSeconds", "roots", "strip"}


class RadarWatchTests(Fixture):
    def put_watch(self, doc):
        p = self.base / "state" / "watch.json"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(doc if isinstance(doc, str) else json.dumps(doc), "utf-8")

    def configure(self, cfg):
        self.adir.mkdir(parents=True, exist_ok=True)
        (self.adir / "foreman.json").write_text(json.dumps(cfg), "utf-8")

    def doc(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), mock.patch.object(fr.time, "time", return_value=NOW):
            self.assertEqual(fr.main(["--agent-dir", str(self.adir), "--json"]), 0)
        return json.loads(out.getvalue())

    def test_watch_state_is_passed_on_when_sources_are_configured(self):
        self.configure({"sidebar": {"watch": {"sources": {"github-ci": CMD, "zuul": CMD}}}})
        self.put_watch(STATE)
        d = self.doc()
        self.assertEqual(d["watchSources"], 2)
        self.assertEqual(d["watch"]["github-ci"], {"ok": True, "lastRun": 5, "items": [ITEM]})
        self.assertEqual(d["watch"]["zuul"]["error"], "timeout")

    def test_no_sources_gives_an_empty_watch_even_with_a_file(self):
        self.configure({})
        self.put_watch(STATE)
        d = self.doc()
        self.assertEqual((d["watch"], d["watchSources"]), ({}, 0))

    def test_missing_or_bad_file_gives_empty(self):
        self.configure({"sidebar": {"watch": {"sources": {"a": CMD}}}})
        self.assertEqual(self.doc()["watch"], {})
        for bad in ("not json", json.dumps([1]), json.dumps({"v": 2, "sources": {}}), json.dumps({"v": 1, "sources": [1]})):
            self.put_watch(bad)
            self.assertEqual(self.doc()["watch"], {}, bad)

    def test_bad_source_entries_are_dropped_and_items_capped(self):
        self.configure({"sidebar": {"watch": {"sources": {"a": CMD}}}})
        many = [dict(ITEM, id=str(i)) for i in range(80)] + ["junk"]
        self.put_watch({"v": 1, "sources": {"a": {"ok": True, "items": many}, "Bad Name": {"ok": True, "items": []},
                                            "b": {"ok": "yes", "items": []}, "c": {"ok": True}}})
        w = self.doc()["watch"]
        self.assertEqual(list(w), ["a"])
        self.assertEqual(len(w["a"]["items"]), 50)

    def test_watch_sources_counts_only_usable_sources_up_to_ten(self):
        srcs = {f"s{i:02d}": CMD for i in range(12)}
        srcs.update({"Bad Name": CMD, "nocmd": {"command": "  "}, "notobj": 3})
        self.configure({"sidebar": {"watch": {"sources": srcs}}})
        self.assertEqual(self.doc()["watchSources"], 10)

    def test_pr_authors_come_from_the_config(self):
        self.configure({"radar": {"openPrs": {"authors": ["renovate", "dependabot", "", 3]}}})
        self.assertEqual(self.doc()["prAuthors"], ["renovate", "dependabot"])

    def test_default_config_has_no_authors(self):
        self.configure({})
        self.assertEqual(self.doc()["prAuthors"], [])

    def test_one_config_load_serves_strip_sources_and_authors(self):
        self.configure({"sidebar": {"strip": {"enabled": False}, "watch": {"sources": {"a": CMD}}}, "radar": {"openPrs": {"authors": ["x"]}}})
        self.assertEqual(fr.config_sidebar(self.adir), (False, 1, ["x"]))
        self.assertFalse(hasattr(fr, "config_strip"))
        with mock.patch("foreman_config.load_config", side_effect=RuntimeError("boom")):
            self.assertEqual(fr.config_sidebar(self.adir), (False, 0, []))
        self.configure({})
        self.assertEqual(fr.config_sidebar(self.adir), (True, 0, []))

    def test_follow_carries_the_fields(self):
        self.put_watch(STATE)
        out = io.StringIO()
        with contextlib.redirect_stdout(out), mock.patch.object(fr.time, "time", return_value=NOW):
            fr.follow(self.adir, 0, 24, 3600, "unicode", fr.load_symbols("unicode"), max_ticks=1, watch_cfg=(2, ["renovate"]))
        d = json.loads(out.getvalue().splitlines()[0])
        self.assertEqual((d["watchSources"], d["prAuthors"], sorted(d["watch"])), (2, ["renovate"], ["github-ci", "zuul"]))

    def test_json_doc_without_watch_is_unchanged(self):
        d = fr.json_doc([], NOW, "unicode", fr.load_symbols("unicode"))
        for k in ("watch", "watchSources", "prAuthors"):
            self.assertNotIn(k, d)

    def test_key_set_changes_only_by_the_new_keys(self):
        self.configure({})
        keys = set(self.doc())
        added = {"watch", "watchSources", "prAuthors", "updates", "updatesBlocked"}
        self.assertEqual(keys - added, KEYS_BEFORE)
        self.assertLessEqual(added, keys)


if __name__ == "__main__":
    unittest.main()
