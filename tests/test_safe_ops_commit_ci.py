"""pr_ops `commit_ci` (CI state of one commit) and the additive `mergeCommit` of pr_status, against a fake gh/glab."""
import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_safe_ops_pr as pt
from test_safe_ops import safe_ops

SHA = "a" * 40


def run(name, status="completed", conclusion="success", started="2026-01-01T00:00:00Z"):
    return {"name": name, "status": status, "conclusion": conclusion, "started_at": started}


def body(*runs, total=None):
    return json.dumps({"total_count": len(runs) if total is None else total, "check_runs": list(runs)})


class CommitCiTest(pt.PrCase):
    def setUp(self):
        super().setUp()
        self.hosts("gh")

    def ci(self, *runs, **kw):
        self.scn({"gh api": {"stdout": body(*runs, **kw)}})
        return self.ok(self.pr("commit_ci", sha=SHA))

    def test_green_with_skipped_and_neutral(self):
        res = self.ci(run("a"), run("b", conclusion="skipped"), run("c", conclusion="neutral"))
        self.assertEqual((res["state"], res["failed"], res["cancelled"], res["total"]), ("green", [], [], 3))

    def test_red_names_the_failed_jobs(self):
        res = self.ci(run("a"), run("build", conclusion="failure"), run("lint", conclusion="timed_out"), run("x", conclusion="cancelled"))
        self.assertEqual((res["state"], res["failed"], res["cancelled"]), ("red", ["build", "lint"], ["x"]))

    def test_running(self):
        for st in ("queued", "in_progress", "waiting", "pending"):
            self.assertEqual(self.ci(run("a"), run("b", status=st, conclusion=None))["state"], "running")

    def test_running_beats_cancelled_and_red_beats_running(self):
        self.assertEqual(self.ci(run("a", conclusion="cancelled"), run("b", status="queued", conclusion=None))["state"], "running")
        self.assertEqual(self.ci(run("a", conclusion="failure"), run("b", status="queued", conclusion=None))["state"], "red")

    def test_cancelled_and_never_started_are_their_own_state(self):
        res = self.ci(run("a"), run("b", conclusion="cancelled"))
        self.assertEqual((res["state"], res["cancelled"]), ("cancelled", ["b"]))
        res = self.ci(run("a"), run("never", conclusion="success", started=None))
        self.assertEqual((res["state"], res["cancelled"]), ("cancelled", ["never"]))
        self.assertEqual(self.ci(run("a", conclusion="stale"))["state"], "cancelled")

    def test_none(self):
        res = self.ci()
        self.assertEqual((res["state"], res["total"]), ("none", 0))

    def test_total_count_larger_than_one_page_is_kept(self):
        self.assertEqual(self.ci(run("a"), total=140)["total"], 140)

    def test_call_shape_uses_the_repo_placeholders_and_the_sha(self):
        self.ci(run("a"))
        argv = self.calls()[0]["argv"]
        self.assertEqual(argv[:4], ["gh", "api", "--method", "GET"])
        self.assertIn("repos/{owner}/{repo}/commits/%s/check-runs" % SHA, argv)

    def test_explicit_repo_and_host(self):
        self.scn({"gh api": {"stdout": body(run("a"))}})
        self.ok(safe_ops.handle({"op": "commit_ci", "args": {"sha": SHA, "repo": "own/repo", "host": "ghe.example.test"}, "cwd": self.repo, "config": {"prHost": "auto"}}))
        argv = self.calls()[0]["argv"]
        self.assertIn("repos/own/repo/commits/%s/check-runs" % SHA, argv)
        self.assertEqual(argv[argv.index("--hostname") + 1], "ghe.example.test")

    def test_bad_sha_is_refused(self):
        for bad in ("", "zz", "abc", "-x" * 5, 12):
            self.refused(self.pr("commit_ci", sha=bad), "bad_request")

    def test_host_failure_is_an_error(self):
        self.scn({"gh api": {"stderr": "HTTP 500\n", "exit": 1}})
        self.assertEqual(self.pr("commit_ci", sha=SHA)["error"], "pr_host_failed")

    def test_no_json_list_is_an_error(self):
        self.scn({"gh api": {"stdout": "{}"}})
        self.assertEqual(self.pr("commit_ci", sha=SHA)["error"], "pr_host_failed")


class CommitCiUnsupportedTest(pt.PrCase):
    def test_glab_is_unsupported(self):
        self.hosts("glab")
        res = self.ok(self.pr("commit_ci", sha=SHA))
        self.assertEqual(res["state"], "unsupported")
        self.assertEqual(self.calls(), [])

    def test_a_template_host_is_unsupported(self):
        self.hosts("gh")
        res = self.ok(self.pr("commit_ci", host={"status": "gh pr view {number}"}, sha=SHA))
        self.assertEqual(res["state"], "unsupported")


class MergeCommitTest(pt.PrCase):
    def test_gh_status_carries_the_merge_commit_and_asks_for_it(self):
        self.hosts("gh")
        self.scn({"gh pr view 7": {"stdout": json.dumps(dict(pt.GH_STATUS, state="MERGED", mergeCommit={"oid": SHA}))}})
        res = self.ok(self.pr("pr_status", number=7))
        self.assertEqual(res["mergeCommit"], SHA)
        argv = self.calls()[0]["argv"]
        self.assertIn("mergeCommit", argv[argv.index("--json") + 1].split(","))

    def test_an_unmerged_pr_has_null(self):
        self.hosts("gh")
        self.scn({"gh pr view 7": {"stdout": json.dumps(dict(pt.GH_STATUS, mergeCommit=None))}})
        self.assertIsNone(self.ok(self.pr("pr_status", number=7))["mergeCommit"])

    def test_glab_squash_and_merge_sha(self):
        self.assertEqual(safe_ops.handle.__module__, "safe_ops")
        import pr_ops
        self.assertEqual(pr_ops.glab_status({"state": "merged", "merge_commit_sha": SHA})["mergeCommit"], SHA)
        self.assertEqual(pr_ops.glab_status({"state": "merged", "squash_commit_sha": SHA})["mergeCommit"], SHA)

    def test_template_status_has_no_merge_commit_key(self):
        import pr_ops
        self.assertNotIn("mergeCommit", pr_ops.finish_status({"number": 1, "state": "open"}))


if __name__ == "__main__":
    unittest.main()
