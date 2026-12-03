import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from test_herdr_sidebar import B, tnode, sidebar  # noqa: E402


def row(waits, width=60):
    n = tnode("s", "s", "⠼", waits=waits)
    return sidebar.compose({"symbols": "unicode", "roots": [n]}, width)["P-s"]["fm_a3"].replace(B, " ").strip()


class WaitSummaryTest(unittest.TestCase):
    def test_one_wait_is_unchanged(self):
        self.assertEqual(row([{"id": "w", "kind": "pid", "note": "suites", "age_s": 240}]), "◷ suites 4m")

    def test_three_waits_give_count_and_soonest_timer(self):
        waits = [{"id": "a", "kind": "pid", "note": "old pid", "age_s": 900},
                 {"id": "b", "kind": "timer", "note": "later timer", "age_s": 60, "left_s": 3600},
                 {"id": "c", "kind": "timer", "note": "soon timer", "age_s": 30, "left_s": 240}]
        self.assertEqual(row(waits), "◷ 3 waits · next: soon timer in 4m")

    def test_without_timer_the_oldest_wait_is_next_and_has_no_time(self):
        waits = [{"kind": "child", "note": "new child", "age_s": 10}, {"kind": "pid", "note": "old pid", "age_s": 500}]
        self.assertEqual(row(waits), "◷ 2 waits · next: old pid")

    def test_long_note_is_cut_with_ellipsis_and_the_count_stays(self):
        waits = [{"kind": "timer", "note": "x" * 70, "left_s": 90}, {"kind": "pid", "note": "p", "age_s": 5}]
        self.assertEqual(row(waits, 80), "◷ 2 waits · next: %s… in 1m" % ("x" * 29))
        self.assertTrue(row(waits, 20).startswith("◷ 2 waits"))


if __name__ == "__main__":
    unittest.main()
