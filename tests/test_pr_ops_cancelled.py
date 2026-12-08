"""pr_ops: a cancelled check run is marked `cancelled` ("before start" when it never started, else "yes") on the watch rows and on the
gh and glab fallbacks; every other failed row (a failure, a status context error, a gh fail row) and every passed row carry no mark."""
import unittest

import test_safe_ops_pr  # noqa: F401  (puts the scripts on the path)
import pr_ops
from test_pr_ops_newest_run import ck, roll, sc

T1 = "2026-01-01T00:00:00Z"
ZERO = "0001-01-01T00:00:00Z"


def row(rolled, name):
    return next(r for r in pr_ops.watch_runs(rolled) if r["name"] == name)


class NeverStartedTest(unittest.TestCase):
    def test_none_empty_and_zero_time_never_started(self):
        for v in (None, "", ZERO, "0001-01-01T00:00:00"):
            self.assertTrue(pr_ops.never_started(v), repr(v))
        self.assertFalse(pr_ops.never_started(T1))


class WatchCancelledTest(unittest.TestCase):
    def test_a_cancelled_check_run_without_a_start_is_before_start(self):
        self.assertEqual(row(roll(ck("j", "CANCELLED", None)), "j")["cancelled"], "before start")

    def test_a_cancelled_check_run_with_a_zero_start_is_before_start(self):
        self.assertEqual(row(roll(ck("j", "CANCELLED", ZERO)), "j")["cancelled"], "before start")

    def test_a_cancelled_check_run_that_started_is_yes(self):
        r = row(roll(ck("j", "CANCELLED", T1)), "j")
        self.assertEqual((r["bucket"], r["cancelled"]), ("failed", "yes"))

    def test_a_failure_gets_no_mark(self):
        for concl in ("FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED"):
            r = row(roll(ck("j", concl, T1)), "j")
            self.assertEqual(r["bucket"], "failed", concl)
            self.assertNotIn("cancelled", r, concl)

    def test_a_status_context_error_gets_no_mark(self):
        r = row(roll(sc("ci", "ERROR", T1)), "ci")
        self.assertEqual(r["bucket"], "failed")
        self.assertNotIn("cancelled", r)

    def test_stale_and_a_success_without_a_start_stay_passed_without_a_mark(self):
        stale = row(roll(ck("s", "STALE", None)), "s")
        ok = row(roll(ck("g", "SUCCESS", None)), "g")
        for r in (stale, ok):
            self.assertEqual(r["bucket"], "passed")
            self.assertNotIn("cancelled", r)


class GhGlabCancelledTest(unittest.TestCase):
    def test_gh_cancel_bucket_without_a_start_is_before_start(self):
        got = pr_ops.gh_checks([{"name": "j", "bucket": "cancel", "state": "CANCELLED", "startedAt": None, "link": "u"}])
        self.assertEqual(got["failed"][0]["cancelled"], "before start")
        self.assertEqual(got["failed"][0]["conclusion"], "cancelled")

    def test_gh_cancel_bucket_that_started_is_yes(self):
        got = pr_ops.gh_checks([{"name": "j", "bucket": "cancel", "state": "CANCELLED", "startedAt": T1}])
        self.assertEqual(got["failed"][0]["cancelled"], "yes")

    def test_gh_fail_bucket_with_error_state_gets_no_mark(self):
        got = pr_ops.gh_checks([{"name": "j", "bucket": "fail", "state": "ERROR", "startedAt": T1}])
        self.assertNotIn("cancelled", got["failed"][0])

    def test_glab_canceled_without_a_start_is_before_start_and_with_a_start_yes(self):
        got = pr_ops.glab_checks([{"name": "a", "status": "canceled", "started_at": None},
                                  {"name": "b", "status": "canceled", "started_at": T1}])
        self.assertEqual([f["cancelled"] for f in got["failed"]], ["before start", "yes"])

    def test_glab_failed_gets_no_mark(self):
        got = pr_ops.glab_checks([{"name": "a", "status": "failed", "started_at": T1}])
        self.assertNotIn("cancelled", got["failed"][0])


if __name__ == "__main__":
    unittest.main()
