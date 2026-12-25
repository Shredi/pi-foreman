"""pr_rerun (host op of the PR watch: rerun runs whose failure is cancelled jobs only) and the workflowRunId of pr_batch (watch)."""
import json
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import test_safe_ops_pr as prt
import test_safe_ops_pr_expect as exp
import pr_ops
from test_safe_ops import safe_ops

HEAD = "abc1234567"
T = ["2026-01-01T00:0%d:00Z" % i for i in range(10)]


def job(name, conclusion, start=0, end=1):
    return {"name": name, "status": "completed", "conclusion": conclusion, "startedAt": T[start], "completedAt": T[end], "databaseId": 1}


def view(*jobs, head=HEAD, status="completed"):
    return {"stdout": json.dumps({"headSha": head, "status": status, "jobs": list(jobs)})}


class RerunTest(prt.PrCase):
    def rerun(self, runs, head=HEAD, pr_host="auto"):
        return safe_ops.handle({"op": "pr_rerun", "args": {"number": 7, "repo": "own/repo", "host": "github.com", "head": head, "runs": runs},
                                "cwd": self.repo, "config": {"prHost": pr_host}})

    def reruns(self):
        return [c["argv"] for c in self.calls() if c["argv"][1:3] == ["run", "rerun"]]

    def test_op_is_allowlisted(self):
        self.assertIn("pr_rerun", safe_ops.PR_OPS)

    def test_all_cancelled_reruns_the_failed_jobs_of_the_run(self):
        self.hosts("gh")
        self.scn({"gh run view 11": view(job("a", "cancelled"), job("b", "success")), "gh run rerun": {"stdout": ""}})
        res = self.ok(self.rerun(["11"]))
        self.assertEqual((res["rerun"], res["refused"]), (["11"], {}))
        self.assertEqual(self.reruns(), [["gh", "run", "rerun", "11", "--failed", "-R", "github.com/own/repo"]])
        self.assertEqual(self.calls()[0]["argv"], ["gh", "run", "view", "11", "--json", "headSha,status,jobs", "-R", "github.com/own/repo"])

    def test_a_failure_that_started_after_the_cancelled_job_ended_is_the_aggregate_and_reruns(self):
        self.hosts("gh")
        self.scn({"gh run view 11": view(job("a", "cancelled", 0, 3), job("agg", "failure", 3, 4)), "gh run rerun": {"stdout": ""}})
        self.assertEqual(self.ok(self.rerun(["11"]))["rerun"], ["11"])
        self.assertEqual(len(self.reruns()), 1)

    def test_a_failure_that_started_before_the_cancelled_job_ended_is_refused(self):
        self.hosts("gh")
        self.scn({"gh run view 11": view(job("a", "cancelled", 0, 3), job("real", "failure", 1, 2)), "gh run rerun": {"stdout": ""}})
        res = self.ok(self.rerun(["11"]))
        self.assertEqual(res["rerun"], [])
        self.assertIn("11", res["refused"])
        self.assertEqual(self.reruns(), [])

    def test_timed_out_is_refused(self):
        self.hosts("gh")
        self.scn({"gh run view 11": view(job("a", "cancelled", 0, 1), job("b", "timed_out", 2, 3)), "gh run rerun": {"stdout": ""}})
        self.assertIn("11", self.ok(self.rerun(["11"]))["refused"])
        self.assertEqual(self.reruns(), [])

    def test_no_cancelled_job_head_mismatch_and_unfinished_runs_are_refused(self):
        self.hosts("gh")
        for v in (view(job("a", "failure")), view(job("a", "cancelled"), head="def7654321"), view(job("a", "cancelled"), status="in_progress")):
            self.scn({"gh run view 11": v, "gh run rerun": {"stdout": ""}})
            self.assertIn("11", self.ok(self.rerun(["11"]))["refused"])
        self.assertEqual(self.reruns(), [])

    def test_two_runs_one_ineligible_reruns_none(self):
        self.hosts("gh")
        self.scn({"gh run view 11": view(job("a", "cancelled")), "gh run view 12": view(job("b", "failure")), "gh run rerun": {"stdout": ""}})
        res = self.ok(self.rerun(["11", "12"]))
        self.assertEqual((res["rerun"], list(res["refused"])), ([], ["12"]))
        self.assertEqual(self.reruns(), [])

    def test_bad_arguments_and_other_hosts_make_no_call(self):
        self.hosts("gh")
        self.scn({"gh": {"stdout": ""}})
        for runs in ([], ["1", "2", "3", "4", "5", "6"], ["x"], ["1", "1"], [11]):
            self.refused(self.rerun(runs), "bad_request")
        self.refused(self.rerun(["11"], head="--oops"), "bad_request")
        self.refused(self.rerun(["11"], pr_host={"create": "t"}), "pr_unsupported")
        self.assertEqual(self.calls(), [])

    def test_glab_is_unsupported(self):
        self.hosts("glab")
        self.scn({})
        self.refused(self.rerun(["11"], pr_host="glab"), "pr_unsupported")
        self.assertEqual(self.calls(), [])


class WorkflowRunIdTest(prt.RepoLessCase):
    def node(self, name, wf_id):
        nd = dict(prt.run(name, conclusion="CANCELLED"), databaseId=5)
        nd["checkSuite"] = {"app": {"slug": "github-actions"}, "workflowRun": {"databaseId": wf_id, "event": "push", "workflow": {"name": "CI"}}}
        return nd

    def test_the_watch_runs_carry_the_workflow_run_id_and_the_query_asks_for_it(self):
        self.scn({"gh api graphql": {"stdout": prt.j(exp.answer(own=[self.node("a", 123456789012), self.node("b", None), prt.run("c")]))}})
        runs = self.ok(self.at("pr_batch", prs=[exp.ENTRY], watch=True))["prs"][0]["runs"]
        self.assertIn("workflowRun { databaseId event", json.loads(self.calls()[0]["body"])["query"])
        self.assertEqual({r["name"]: r.get("workflowRunId") for r in runs}, {"a": "123456789012", "b": None, "c": None})

    def test_a_host_that_rejects_the_field_is_asked_again_without_the_runs(self):
        bad = (1, prt.j({"errors": [{"type": "undefinedField", "message": "Field 'databaseId' doesn't exist on type 'WorkflowRun'"}]}), "")
        good = exp.answer(own=[prt.run("a")])
        asked = []

        def fake(argv, root, subst=()):
            with open(argv[argv.index("--input") + 1], encoding="utf-8") as f:
                q = json.load(f)["query"]
            asked.append(q)
            return bad if "workflowRun { databaseId" in q else (0, prt.j(good), "")
        with mock.patch.object(pr_ops, "run_host", fake):
            got = self.ok(self.at("pr_batch", prs=[exp.ENTRY], watch=True))["prs"][0]
        self.assertEqual(len(asked), 2)
        self.assertNotIn("workflowRun", asked[1])
        self.assertEqual(got["runs"][0]["name"], "a")


class WorkflowRunBranchTest(prt.RepoLessCase):
    node = WorkflowRunIdTest.node

    def in_progress(self, name="pending", branch="topic", size=0):
        nd = self.node(name, 901)
        nd.update(status="IN_PROGRESS", conclusion=None, detailsUrl="x" * size)
        nd["checkSuite"]["branch"] = {"name": branch}
        return nd

    def test_branch_is_added_only_after_the_existing_cut(self):
        passes = [dict(prt.run("required-%02d" % i), databaseId=100+i, detailsUrl="y" * 216) for i in range(41)]
        required = [n["name"] for n in passes]
        nodes = [self.in_progress(branch="topic/" + "x" * 190, size=120), *passes]
        without = self.in_progress(size=120)
        del without["checkSuite"]["branch"]
        previous = pr_ops.watch_runs(prt.rollup(without, *passes), required)
        self.assertEqual(len(previous), 42)
        self.assertGreater(len(json.dumps(previous)), 11800)
        self.assertEqual(pr_ops.watch_runs(prt.rollup(*nodes), required), previous)
        small = pr_ops.watch_runs(prt.rollup(nodes[0]))
        self.assertEqual((small[0]["bucket"], small[0]["headBranch"]), ("pending", nodes[0]["checkSuite"]["branch"]["name"]))

    def test_batch_drops_only_branch_when_cleaning_changes_its_name(self):
        node = self.in_progress()
        del node["checkSuite"]["branch"]
        self.scn({"gh api graphql": {"stdout": prt.j(exp.answer(own=[node]))}})
        baseline = self.ok(self.at("pr_batch", prs=[exp.ENTRY], watch=True))
        run, = baseline["prs"][0]["runs"]
        self.assertEqual((run["bucket"], run["workflowRunId"]), ("pending", "901"))
        for case, branch in (("token", "topic/" + "ghp_" + "a" * 24),
                             ("control", "topic/with\x07control"),
                             ("over cap", "topic/" + "x" * 195)):
            with self.subTest(case=case):
                node["checkSuite"]["branch"] = {"name": branch}
                self.scn({"gh api graphql": {"stdout": prt.j(exp.answer(own=[node]))}})
                got = self.ok(self.at("pr_batch", prs=[exp.ENTRY], watch=True))
                self.assertFalse(json.dumps(branch)[1:-1] in json.dumps(got), "raw branch leaked in JSON answer")
                self.assertEqual(got, baseline)

    def test_batch_keeps_an_unchanged_branch_with_a_slash(self):
        branch = "topic/improve-ci"
        self.scn({"gh api graphql": {"stdout": prt.j(exp.answer(own=[self.in_progress(branch=branch)]))}})
        got = self.ok(self.at("pr_batch", prs=[exp.ENTRY], watch=True))
        run, = got["prs"][0]["runs"]
        self.assertEqual((run["bucket"], run["workflowRunId"], run["headBranch"]), ("pending", "901", branch))

    def ask(self, good, rejects):
        asked = []

        def fake(argv, root, subst=()):
            with open(argv[argv.index("--input") + 1], encoding="utf-8") as f:
                q = json.load(f)["query"]
            asked.append(q)
            for token, field in rejects:
                if token in q:
                    return 1, prt.j({"errors": [{"type": "undefinedField", "message": "Field '%s' doesn't exist on type 'Object'" % field}]}), ""
            return 0, prt.j(good), ""

        with mock.patch.object(pr_ops, "run_host", fake):
            got = self.ok(self.at("pr_batch", prs=[exp.FLAGGED], watch=True))["prs"][0]
        return got, asked

    def test_branch_rejection_preserves_the_full_old_query_and_facts(self):
        pending = self.in_progress()
        good = exp.answer(own=[pending, dict(self.node("failed", 902), databaseId=6)], nodes=[exp.merged("main", exp.MERGE, exp.ck("still needed"))])
        del pending["checkSuite"]["branch"]
        got, asked = self.ask(good, [("branch { name }", "branch")])
        self.assertEqual(len(asked), 2)
        self.assertEqual(asked[0].replace("branch { name } ", ""), asked[1])
        self.assertEqual({r["name"]: (r["workflowRunId"], r["expected"]) for r in got["runs"]}, {"pending": ("901", True), "failed": ("902", True)})
        self.assertEqual(got["baseline"]["names"], ["still needed"])
        self.assertTrue(all("headBranch" not in r for r in got["runs"]))

    def test_four_fallbacks_reach_the_base_query(self):
        rejects = [("branch { name }", "branch"), ("mergeStateStatus", "mergeStateStatus"), ("reviewThreads", "reviewThreads"), ("checkSuite", "checkSuite")]
        got, asked = self.ask(exp.answer(own=[prt.run("build")]), rejects)
        self.assertEqual(len(asked), 5)
        self.assertEqual([next((token for token, _ in rejects if token in q), None) for q in asked], [*(token for token, _ in rejects), None])
        self.assertEqual(got["runs"][0]["name"], "build")


if __name__ == "__main__":
    unittest.main()
