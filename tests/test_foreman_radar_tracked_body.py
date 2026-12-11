"""A tracked PR's own `bodyText` (state meta, written by the poll) shows in openPrs while the search feed is empty; a search twin's body still wins."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "scripts"))

import test_foreman_radar_open_prs as base  # noqa: E402
from test_foreman_radar import Fixture  # noqa: E402

GOOD, tracked = base.GOOD, base.tracked


def with_body(body, **over):
    t = tracked(**over)
    t["meta"]["bodyText"] = body
    return t


class TrackedBody(Fixture):
    enable, put_cache, doc = base.OpenPrsTests.enable, base.OpenPrsTests.put_cache, base.OpenPrsTests.doc
    put_state, put_search = base.TrackedPrsTests.put_state, base.TrackedPrsTests.put_search

    def test_tracked_pr_with_body_and_empty_search_carries_it(self):
        self.put_search([])
        self.put_state([with_body("Fixes the flaky wait.")])
        (p,) = self.doc()["openPrs"]
        self.assertEqual((p["tracked"], p["bodyText"]), (True, "Fixes the flaky wait."))

    def test_body_is_cut_to_500_and_only_a_string_counts(self):
        self.put_state([with_body("b" * 900)])
        self.assertEqual(len(self.doc()["openPrs"][0]["bodyText"]), 500)
        for bad in (5, ["x"], ""):
            self.put_state([with_body(bad)])
            self.assertNotIn("bodyText", self.doc()["openPrs"][0])

    def test_a_non_empty_search_twin_body_wins_and_an_empty_one_leaves_the_tracked_body(self):
        self.put_search([dict(GOOD, bodyText="Twin body")])
        self.put_state([with_body("Tracked body")])
        self.assertEqual(self.doc()["openPrs"][0]["bodyText"], "Twin body")
        self.put_search([dict(GOOD)])
        self.assertEqual(self.doc()["openPrs"][0]["bodyText"], "Tracked body")


if __name__ == "__main__":
    unittest.main()
