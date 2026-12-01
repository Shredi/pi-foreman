"""D259: every error of a pr_* op names the host it asked, in the form `gh (github.com): <first line>`.

The host is the explicit (or fallback) host name; with a repo and no host `gh default host`; else `checkout remote host`.
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parent / "fixtures"))
from test_safe_ops import safe_ops
from test_safe_ops_pr import GH_STATUS, PrCase, j

GHE = "ghe.example.test"


class HostNamedTest(PrCase):
    def setUp(self):
        super().setUp()
        self.hosts("gh")

    def action_error(self, res, name):
        """An ActionError answer (`error`), not a precondition."""
        self.assertEqual((res["ok"], res.get("error")), (False, name), res)
        return res

    def at(self, op, hosts=None, **args):
        cfg = {"prHost": "auto"}
        if hosts is not None:
            cfg["githubHosts"] = hosts
        return safe_ops.handle({"op": op, "args": args, "cwd": self.repo, "config": cfg})

    def test_not_found_names_the_explicit_host(self):
        self.scn({"gh pr view": {"stderr": "no pull requests found for branch x\n", "exit": 1}})
        res = self.refused(self.at("pr_status", [GHE, "github.com"], number=7, repo="o/r", host="github.com"), "pr_not_found")
        self.assertIn("gh (github.com): no pull request for this branch or number", res["message"])

    def test_not_found_with_a_repo_and_no_host_names_the_default_host(self):
        self.scn({"gh pr view": {"stderr": "no pull requests found for branch x\n", "exit": 1}})
        res = self.refused(self.at("pr_status", None, number=7, repo="o/r"), "pr_not_found")
        self.assertIn("gh (gh default host): ", res["message"])

    def test_the_fallback_host_of_the_list_is_named(self):
        self.scn({"gh pr view": {"stderr": "Could not resolve to a Repository with the name 'o/r'.\n", "exit": 1}})
        res = self.action_error(self.at("pr_status", [GHE], number=7, repo="o/r"), "pr_host_failed")
        self.assertIn("gh (%s): Could not resolve to a Repository" % GHE, res["message"])

    def test_no_repo_names_the_checkout_remote_host(self):
        self.scn({"gh pr view": {"stderr": "no pull requests found for branch x\n", "exit": 1}})
        res = self.refused(self.at("pr_status", None), "pr_not_found")
        self.assertIn("gh (checkout remote host): ", res["message"])

    def test_auth_and_other_errors_name_the_host(self):
        self.scn({"gh pr view": {"stderr": "To get started with GitHub CLI, please run:  gh auth login\n", "exit": 4}})
        res = self.refused(self.at("pr_status", [GHE], number=7, repo="o/r", host=GHE), "pr_auth_missing")
        self.assertIn("gh (%s) is not logged in: run `gh auth login`" % GHE, res["message"])
        self.scn({"gh pr view": {"stdout": "<html>"}})
        res = self.action_error(self.at("pr_status", [GHE], number=7, repo="o/r", host=GHE), "pr_host_failed")
        self.assertIn("gh (%s): printed no JSON" % GHE, res["message"])

    def test_the_other_read_ops_name_the_host(self):
        self.scn({"gh pr checks": {"stderr": "boom\n", "exit": 1}})
        res = self.action_error(self.at("pr_checks", [GHE], number=7, repo="o/r", host=GHE), "pr_host_failed")
        self.assertIn("gh (%s): boom" % GHE, res["message"])
        self.scn({"gh pr list": {"stderr": "boom\n", "exit": 1}})
        res = self.action_error(self.at("pr_find", [GHE], head="feat", repo="o/r", host=GHE), "pr_host_failed")
        self.assertIn("gh (%s): boom" % GHE, res["message"])

    def test_batch_names_its_host_or_the_default(self):
        self.scn({"gh api graphql": {"stdout": "", "stderr": "gh: HTTP 502\n", "exit": 1}})
        res = self.action_error(self.at("pr_batch", [GHE], host=GHE, prs=[{"repo": "acme/lib", "n": 5}]), "pr_host_failed")
        self.assertIn("gh (%s): " % GHE, res["message"])
        res = self.action_error(self.at("pr_batch", None, prs=[{"repo": "acme/lib", "n": 5}]), "pr_host_failed")
        self.assertIn("gh (gh default host): ", res["message"])


if __name__ == "__main__":
    unittest.main()
