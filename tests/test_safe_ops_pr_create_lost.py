"""One host create; recover only one exact open match after an unclear answer."""
import subprocess
import unittest
from pathlib import Path
from unittest import mock

from test_safe_ops_pr import PrCase, GH_URL, j
import pr_ops


class LostCreateTest(PrCase):
    def setUp(self):
        super().setUp()
        self.hosts("gh", "glab")
        self.ready()
        self.sha = self.git("rev-parse", "HEAD").strip()
        self.sleep = self.enterContext(mock.patch.object(pr_ops, "sleep"))
        self.gh = dict(number=12, url=GH_URL, headRefName="feat", headRefOid=self.sha,
                       baseRefName=self.default, isDraft=True, isCrossRepository=False)
        self.glab = dict(iid=12, web_url="https://gitlab.example/own/repo/-/merge_requests/12", source_branch="feat",
                         sha=self.sha, target_branch=self.default, draft=True, state="opened",
                         source_project_id=42, target_project_id=42)

    def scenario(self, kind, create, looks, **args):
        before = len(self.calls())
        create_cmd, list_cmd = ("gh pr create", "gh pr list") if kind == "gh" else ("glab api", "glab mr list")
        self.scn({create_cmd: create, list_cmd: looks, "gh --version": {"stdout": "gh version 2.106.0\n"}})
        res = self.pr("pr_create", host=kind, title="T", body="B", draft=True, **args)
        calls = [c["argv"] for c in self.calls()[before:]]
        self.assertEqual(len([c for c in calls if c[:len(create_cmd.split())] == create_cmd.split()]), 1, calls)
        return res, [c for c in calls if c[:3] == list_cmd.split()]

    def host_failed(self, res):
        self.assertEqual((res["ok"], res.get("error")), (False, "pr_host_failed"), res)

    def recovered(self, res, row):
        self.ok(res)
        self.assertIs(res.get("recovered"), True)
        self.assertEqual((res["number"], res["url"], res["head"], res["base"]),
                         (12, row.get("url", row.get("web_url")), "feat", self.default))

    def test_exact_match_on_multiline_5xx_connection_loss_and_missing_answer(self):
        for kind, row in (("gh", self.gh), ("glab", self.glab)):
            replies = [{"exit": 1, "stderr": "create failed\nHTTP 502 Bad Gateway"},
                       {"exit": 1, "stderr": "Post https://example.test: connection reset by peer"}, {"stdout": ""}]
            if kind == "glab":
                replies += [{"stdout": j({})}, {"stdout": j({"iid": 12})}]
            for reply in replies:
                with self.subTest(kind=kind, reply=reply):
                    res, calls = self.scenario(kind, reply, {"stdout": j([row])})
                    self.recovered(res, row)
                    argv = (["gh", "pr", "list", "--head", "feat", "--base", self.default, "--state", "open", "--limit", "51",
                             "--json", "number,url,headRefName,headRefOid,baseRefName,isDraft,isCrossRepository"] if kind == "gh" else
                            ["glab", "mr", "list", "--source-branch", "feat", "--target-branch", self.default, "--per-page", "51", "--output", "json"])
                    self.assertEqual(calls, [argv])
        self.sleep.assert_not_called()

    def test_timeout_recovers_but_start_failure_does_not(self):
        run = subprocess.run
        for kind, row in (("gh", self.gh), ("glab", self.glab)):
            for timeout in (True, False):
                with self.subTest(kind=kind, timeout=timeout):
                    self.scn({("gh pr list" if kind == "gh" else "glab mr list"): {"stdout": j([row])}})
                    argv_seen = []
                    def run_or_fail(argv, *args, seen=argv_seen, should_timeout=timeout, **kwargs):
                        if argv[1:3] == ["pr", "create"] or argv[1:2] == ["api"]:
                            seen.append(argv)
                            if should_timeout:
                                raise subprocess.TimeoutExpired(argv, 30)
                            raise OSError("start failed")
                        return run(argv, *args, **kwargs)
                    before = len(self.calls())
                    with mock.patch.object(pr_ops.subprocess, "run", run_or_fail):
                        res = self.pr("pr_create", host=kind, title="T", body="B", draft=True)
                    self.assertEqual(len(argv_seen), 1)
                    if timeout:
                        self.recovered(res, row)
                    else:
                        self.host_failed(res)
                        self.assertEqual(len(self.calls()), before)

    def test_mismatch_and_bad_lookup_keep_original_error_and_ambiguity_is_not_retried(self):
        for kind, row, mismatches in (
            ("gh", self.gh, dict(headRefName="other", headRefOid="f" * 40, baseRefName="other", isCrossRepository=True, isDraft=False)),
            ("glab", self.glab, dict(source_branch="other", sha="f" * 40, target_branch="other", source_project_id=7, draft=False, state="closed")),
        ):
            cases = [([], 2), ([row, row], 1)] + [([{**row, k: v}], 2) for k, v in mismatches.items()]
            for k, v in row.items():
                wrong_type = 0 if type(v) is bool else True if type(v) is int else 1
                cases.extend((rows, 2) for rows in ([{**row, k: None}], [{**row, k: wrong_type}], [{f: x for f, x in row.items() if f != k}]))
            lookups = [({"stdout": j(rows)}, n) for rows, n in cases] + [({"stdout": "bad JSON"}, 2), ({"exit": 1}, 2)]
            for lookup, n in lookups:
                with self.subTest(kind=kind, lookup=lookup):
                    res, calls = self.scenario(kind, {"exit": 1, "stderr": "HTTP 502"}, lookup)
                    self.host_failed(res)
                    self.assertTrue(res["message"].endswith(": HTTP 502"), res)
                    self.assertEqual(len(calls), n)

    def test_glab_api_error_with_method_and_url_can_recover(self):
        res, calls = self.scenario("glab", {"exit": 1, "stderr": "POST https://example.test/api/v4/projects/12/merge_requests: 502 Bad Gateway"},
                                   {"stdout": j([self.glab])})
        self.recovered(res, self.glab)
        self.assertEqual(len(calls), 1)

    def test_second_lookup_can_find_after_empty_or_failed_first_lookup(self):
        for kind, row in (("gh", self.gh), ("glab", self.glab)):
            for first in ({"stdout": "[]"}, {"exit": 1}):
                with self.subTest(kind=kind, first=first):
                    self.sleep.reset_mock()
                    self.sleep.side_effect = lambda _, kind=kind, row=row: self.scn({
                        ("gh pr list" if kind == "gh" else "glab mr list"): {"stdout": j([row])},
                    })
                    res, calls = self.scenario(kind, {"exit": 1, "stderr": "HTTP 502"}, first)
                    self.recovered(res, row)
                    self.assertEqual(len(calls), 2)
                    self.sleep.assert_called_once_with(2)

    def test_clear_error_wins_even_with_a_5xx_line(self):
        for kind, row in (("gh", self.gh), ("glab", self.glab)):
            for err in (f"run {kind} auth login", "one already exists", "draft pull requests are not supported",
                        "permission denied", "could not read issue #502"):
                with self.subTest(kind=kind, err=err):
                    text = "HTTP 502\n" + err if "auth login" in err or "already exists" in err or "draft" in err else err
                    res, calls = self.scenario(kind, {"exit": 1, "stderr": text}, {"stdout": j([row])})
                    if "auth login" in err:
                        self.refused(res, "pr_auth_missing")
                    else:
                        self.host_failed(res)
                    self.assertEqual(calls, [])

    def test_attachment_result_distinguishes_unknown_degraded_and_printed_url(self):
        for kind, row, args, expected in (
            ("gh", self.gh, {}, {"attach_requested": 1, "attach_partial": "create answer was lost; upload status is unknown"}),
            ("gh", self.gh, {"attach_degrade": "disabled"}, {"attach_degraded": "disabled"}),
            ("glab", self.glab, {}, {"attach_degraded": "not GitHub"}),
        ):
            with self.subTest(kind=kind, expected=expected):
                res, _ = self.scenario(kind, {"exit": 1, "stderr": "HTTP 502"}, {"stdout": j([row])}, attach=["a.png"], **args)
                self.recovered(res, row)
                self.assertEqual({k: v for k, v in res.items() if k.startswith("attach")}, expected)
        res, calls = self.scenario("gh", {"exit": 1, "stderr": "HTTP 502", "stdout": GH_URL}, {"stdout": j([self.gh])}, attach=["a.png"])
        self.ok(res)
        self.assertEqual(res["attach_partial"], "HTTP 502")
        self.assertNotIn("recovered", res)
        self.assertEqual(calls, [])

    def test_cmd_lookup_passes_both_branch_arguments_to_the_shim_check(self):
        # Public branch arguments are already narrower; an implicit base comes from config.
        for kind in ("gh", "glab"):
            for head, base in (("feat&x", self.default), ("feat", "main&x")):
                with self.subTest(kind=kind, head=head, base=base):
                    host = pr_ops.Host(kind, str(Path(self.fake, kind + ".cmd")))
                    with mock.patch.object(pr_ops.subprocess, "run") as run:
                        self.assertIsNone(pr_ops._created_after_all(host, self.repo, head, self.sha, base, True))
                        run.assert_not_called()

    def test_no_lookup_for_unknown_base_or_templates(self):
        self.git("symbolic-ref", "--delete", "refs/remotes/origin/HEAD")
        res, calls = self.scenario("gh", {"exit": 1, "stderr": "HTTP 502"}, {"stdout": j([self.gh])})
        self.host_failed(res)
        self.assertEqual(calls, [])
        self.scn({"gh pr create": {"exit": 1, "stderr": "HTTP 502"}})
        before = len(self.calls())
        res = self.pr("pr_create", host={"create": "gh pr create"}, title="T", body="B", base=self.default)
        self.host_failed(res)
        self.assertEqual([c["argv"] for c in self.calls()[before:]], [["gh", "pr", "create"]])


if __name__ == "__main__":
    unittest.main()
