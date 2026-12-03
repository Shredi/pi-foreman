import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import foreman_config as fc  # noqa: E402

PROV = {
    "p1": {"roles": {r: {"model": "p1/m-" + r, "thinking": "low"} for r in ["foreman"] + fc.CHILD_ROLES}},
}


class ConfigTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.agent = Path(self.tmp.name) / "agent"
        self.agent.mkdir()
        self.project = Path(self.tmp.name) / "proj"
        (self.project / ".pi").mkdir(parents=True)
        self._env = os.environ.get("PI_CODING_AGENT_DIR")
        os.environ["PI_CODING_AGENT_DIR"] = str(self.agent)
        self.addCleanup(self._restore_env)

    def _restore_env(self):
        if self._env is None:
            os.environ.pop("PI_CODING_AGENT_DIR", None)
        else:
            os.environ["PI_CODING_AGENT_DIR"] = self._env

    def l2(self, data):
        (self.agent / "foreman.json").write_text(json.dumps(data))

    def proj(self, data):
        (self.project / ".pi" / "foreman.json").write_text(json.dumps(data))

    def load(self, **kw):
        kw.setdefault("project_dir", str(self.project))
        return fc.load_config(**kw)

    def test_layer_order_last_wins(self):
        l3 = Path(self.tmp.name) / "l3.json"
        l3.write_text(json.dumps({"fanout": {"max": 5}, "maxThinking": "low"}))
        self.l2({"fanout": {"max": 2}})
        self.proj({"maxThinking": "medium"})
        res = self.load(l3_paths=[str(l3)], trusted_project=True,
                        session_json='{"maxThinking": "xhigh"}')
        self.assertEqual(res["layers"], ["L1", "L3:l3.json", "L2", "project", "session"])
        self.assertEqual(res["config"]["fanout"]["max"], 2)
        self.assertEqual(res["config"]["maxThinking"], "xhigh")
        self.assertEqual(res["errors"], [])

    def test_l3_discovery(self):
        for pkg in ("org-pkg", "@scope/other"):
            d = self.agent / "npm" / "node_modules" / pkg
            d.mkdir(parents=True)
            (d / "foreman.json").write_text(json.dumps({"fanout": {"max": 4}}))
            (d / "package.json").write_text(json.dumps(
                {"name": pkg, "pi": {"foreman": {"config": "foreman.json"}}}))
        plain = self.agent / "npm" / "node_modules" / "plain"
        plain.mkdir()
        (plain / "package.json").write_text('{"name": "plain"}')
        res = self.load()
        self.assertEqual(res["layers"], ["L1", "L3:@scope/other", "L3:org-pkg"])
        self.assertEqual(res["config"]["fanout"]["max"], 4)

    def test_read_roots_user_only(self):
        self.l2({"gate": {"policy": {"userFile": "~/my-policy.md"}}})
        self.proj({"gate": {"policy": {"userFile": "/etc/passwd"}}})
        res = self.load(trusted_project=True)
        self.assertEqual(res["errors"], [])
        self.assertEqual(res["config"]["gate"]["policy"]["userFile"], "~/my-policy.md")
        self.assertIn("gate.policy ignored", "\n".join(res["warnings"]))
        self.l2({})
        self.assertNotIn("policy", self.load(trusted_project=True)["config"]["gate"])

    def test_ladder_context_cap_is_user_or_overlay_only(self):
        self.l2({"ladder": {"contextCap": {"builder": 300000, "reviewer": 0}}})
        self.proj({"ladder": {"contextCap": {"builder": 1000}}})
        res = self.load(trusted_project=True)
        self.assertEqual(res["errors"], [])
        self.assertEqual(res["config"]["ladder"]["contextCap"], {"builder": 300000, "reviewer": 0})
        self.assertIn("project ladder.contextCap ignored", "\n".join(res["warnings"]))
        self.l2({"ladder": {"contextCap": {"builder": -1}}})
        self.assertTrue(self.load()["errors"])

    def test_ladder_keys_user_only_and_presets_valid(self):
        p1 = dict(PROV["p1"], strongAbove=6000, childMaxTurns=5, ranks=[{"match": "m-*", "tier": 2}])
        self.l2({"ladder": {"childPolicy": "at-or-below", "strongAbove": 5000, "childMaxTurns": 9},
                 "roles": {"builder": {"strongAbove": 7000, "childMaxTurns": 4}}, "providers": {"p1": p1}})
        self.proj({"ladder": {"childPolicy": "any", "reviewerClimb": {"enabled": True}}, "providers": {"p1": {"ranks": [], "strongAbove": 1}},
                   "roles": {"builder": {"childMaxTurns": 999}}})
        res = self.load(trusted_project=True)
        self.assertEqual(res["errors"], [])
        cfg = res["config"]
        self.assertEqual(cfg["ladder"], {"childPolicy": "at-or-below", "strongAbove": 5000, "childMaxTurns": 9, "maxTurns": {"builder": 100}, "contextCap": {"builder": 250000}, "strongOnRevision": True, "sizing": {"enabled": True, "largeFileLines": 1500, "maxModules": 2, "strongRisks": ["guard", "permission", "parser", "concurrency", "security"], "topRisks": ["design"], "topRung": None}, "reviewerClimb": {"enabled": False}, "idleDownshift": {"enabled": True, "causes": ["child", "wake", "intercom", "other"]}, "research": {"factCriticalRung": None}, "reviewPanel": {"shadows": [], "gates": ["pre-pr"], "visible": True, "waitSeconds": 600}})
        self.assertEqual((cfg["providers"]["p1"]["ranks"], cfg["providers"]["p1"]["strongAbove"]), (p1["ranks"], 6000))
        self.assertEqual(cfg["roles"]["builder"]["childMaxTurns"], 4)
        self.assertIn("project ladder.childPolicy ignored", "\n".join(res["warnings"]))
        self.l2({"childMaxThinking": "medium"})
        self.proj({"childMaxThinking": "max"})
        res = self.load(trusted_project=True)
        self.assertEqual(res["config"]["childMaxThinking"], "medium")
        self.proj({"childMaxThinking": "low"})
        self.assertEqual(self.load(trusted_project=True)["config"]["childMaxThinking"], "low")
        self.l2({})
        self.assertNotIn("childMaxThinking", self.load()["config"])
        self.assertEqual(self.load()["config"]["ladder"], {"strongAbove": 100000, "childMaxTurns": 60, "maxTurns": {"builder": 100}, "contextCap": {"builder": 250000}, "strongOnRevision": True, "sizing": {"enabled": True, "largeFileLines": 1500, "maxModules": 2, "strongRisks": ["guard", "permission", "parser", "concurrency", "security"], "topRisks": ["design"], "topRung": None}, "reviewerClimb": {"enabled": False}, "idleDownshift": {"enabled": True, "causes": ["child", "wake", "intercom", "other"]}, "research": {"factCriticalRung": None}, "reviewPanel": {"shadows": [], "gates": ["pre-pr"], "visible": True, "waitSeconds": 600}})
        self.l2({"ladder": {"childPolicy": "sometimes"}})
        self.assertTrue(self.load()["errors"])
        presets = sorted((ROOT / "config" / "presets").glob("*.json"))
        self.assertTrue(presets)
        for preset in presets:  # opt-in overlay files: valid as an L2 layer, never merged by default
            self.l2(json.loads(preset.read_text(encoding="utf-8")))
            self.assertEqual(self.load()["errors"], [], preset.name)

    def test_deny_tools_union_across_layers(self):
        self.l2({"roles": {"explorer": {"denyTools": ["fake_*"]}}})
        self.proj({"roles": {"explorer": {"denyTools": []}, "reviewer": {"denyTools": ["x"]}}})
        res = self.load(trusted_project=True)
        self.assertEqual(res["config"]["roles"]["explorer"]["denyTools"], ["mcp__*", "fake_*"])
        self.assertEqual(res["config"]["roles"]["reviewer"]["denyTools"], ["mcp__*", "x"])
        self.assertEqual(res["config"]["roles"]["builder"].get("denyTools"), None)
        self.assertEqual(res["errors"], [])

    def test_resources_defaults_and_project_loosening_dropped(self):
        res0 = self.load()
        self.assertEqual(res0["config"]["resources"],
                         {"maxLoadPerCore": 1.5, "minFreeMemMB": 1024, "minFreeDiskGB": 5, "sampleSeconds": 30})
        self.assertEqual(res0["errors"], [])
        self.proj({"resources": {"maxLoadPerCore": 3.0, "minFreeMemMB": 100, "minFreeDiskGB": 1, "sampleSeconds": 10}})
        res = self.load(trusted_project=True)
        self.assertEqual(res["config"]["resources"],
                         {"maxLoadPerCore": 1.5, "minFreeMemMB": 1024, "minFreeDiskGB": 5, "sampleSeconds": 30})
        joined = "\n".join(res["warnings"])
        for key in ("maxLoadPerCore", "minFreeMemMB", "minFreeDiskGB", "sampleSeconds"):
            self.assertIn("resources." + key, joined)

    def test_resources_project_tightening_kept(self):
        self.l2({"resources": {"maxLoadPerCore": 2.0, "sampleSeconds": 60}})
        self.proj({"resources": {"maxLoadPerCore": 1.0, "minFreeMemMB": 2048, "minFreeDiskGB": 10.5}})
        res = self.load(trusted_project=True)
        self.assertEqual(res["config"]["resources"],
                         {"maxLoadPerCore": 1.0, "minFreeMemMB": 2048, "minFreeDiskGB": 10.5, "sampleSeconds": 60})
        self.assertEqual(res["warnings"], [])
        self.assertEqual(res["errors"], [])

    def test_resources_schema_rejects_bad_user_values(self):
        self.l2({"resources": {"maxLoadPerCore": 0, "sampleSeconds": 1}})
        res = self.load()
        msgs = res["errors"] + res["warnings"]
        self.assertTrue(any("maxLoadPerCore" in e for e in msgs))
        self.assertTrue(any("sampleSeconds" in e for e in msgs))

    def test_project_ignored_without_trust(self):
        self.proj({"fanout": {"max": 9}})
        self.assertEqual(self.load()["config"]["fanout"]["max"], 3)
        self.assertEqual(self.load(trusted_project=True)["config"]["fanout"]["max"], 9)

    def test_project_tightens_but_never_loosens(self):
        self.l2({"safety": {"review": {"required": True},
                            "permissions": {"deny": ["a"], "allow": ["x", "y"]}}})
        self.proj({"safety": {
            "review": {"required": False},
            "permissions": {"deny": ["b"], "ask": ["c"], "allow": ["y", "z"]},
            "git": {"protectedBranches": ["release"]},
            "requiredChildExtensions": ["ext"],
            "preconditionOps": {"x": 1}}})
        res = self.load(trusted_project=True)
        s = res["config"]["safety"]
        self.assertIs(s["review"]["required"], True)  # project false ignored
        # safety.permissions is gone from the tighten table: the project value changes nothing
        self.assertEqual(s["permissions"]["deny"], ["a"])
        self.assertNotIn("ask", s["permissions"])
        self.assertEqual(s["permissions"]["allow"], ["x", "y"])
        self.assertEqual(s["git"]["protectedBranches"], ["main", "master", "release"])
        self.assertEqual(s["requiredChildExtensions"], ["ext"])
        self.assertNotIn("preconditionOps", s)
        joined = "\n".join(res["warnings"])
        for key in ("safety.review.required", "safety.preconditionOps"):
            self.assertIn(key, joined)

    def test_project_can_tighten_booleans(self):
        self.proj({"safety": {"review": {"required": True}}})
        s = self.load(trusted_project=True)["config"]["safety"]
        self.assertIs(s["review"]["required"], True)

    def test_children_may_push_is_an_accepted_no_op(self):
        for value in (True, False):
            self.l2({"safety": {"children": {"mayPush": value}}})
            self.proj({"safety": {"children": {"mayPush": value}}})
            res = self.load(trusted_project=True)
            self.assertNotIn("mayPush", "\n".join(res["warnings"]))
            self.assertEqual(res["errors"], [])

    def test_bridge_isolation_default_and_project_cannot_switch_off(self):
        self.assertEqual(self.load()["config"]["bridge"]["isolateClaudeConfig"], "auto")
        self.l2({"bridge": {"isolateClaudeConfig": False}})
        self.proj({"bridge": {"isolateClaudeConfig": True}})
        res = self.load(trusted_project=True)
        self.assertIs(res["config"]["bridge"]["isolateClaudeConfig"], False)
        self.assertIn("bridge.isolateClaudeConfig", "\n".join(res["warnings"]))

    def test_review_model_only_from_user_or_overlay(self):
        self.l2({"providers": {"p1": {"review": {"model": "p1/small", "timeoutMs": 5000}}}})
        self.proj({"providers": {"p1": {"review": {"model": "p1/other"}}, "p2": {"review": {"model": "p2/x"}}}})
        res = self.load(trusted_project=True)
        self.assertEqual(res["config"]["providers"]["p1"]["review"], {"model": "p1/small", "timeoutMs": 5000})
        self.assertNotIn("review", res["config"]["providers"].get("p2", {}))
        self.assertIn("providers.p2.review", "\n".join(res["warnings"]))

    def test_project_cannot_add_allow(self):
        self.l2({"gate": {"tmpAccess": False}})
        self.proj({"gate": {"tmpAccess": True, "allow": ["rm *"], "logMaxBytes": 5000}})
        res = self.load(trusted_project=True)
        self.assertEqual(res["config"]["gate"]["tmpAccess"], False)
        self.assertNotIn("allow", res["config"]["gate"])
        self.assertEqual(res["config"]["gate"]["logMaxBytes"], 20971520)
        self.assertIn("gate.allow ignored", "\n".join(res["warnings"]))

    def test_unknown_key_warns(self):
        self.l2({"bogus": 1, "fanout": {"wide": 2}})
        res = self.load()
        self.assertIn("unknown key bogus", res["warnings"])
        self.assertIn("unknown key fanout.wide", res["warnings"])
        self.assertEqual(res["errors"], [])

    def test_review_by_occasion_schema(self):
        self.l2({"ceremony": {"reviewByOccasion": {"pre-pr": {"thinking": "high"}, "bogus": {"thinking": "low"}}}})
        res = self.load()
        self.assertIn("unknown key ceremony.reviewByOccasion.bogus", res["warnings"])
        self.assertEqual(res["errors"], [])
        self.l2({"ceremony": {"reviewByOccasion": {"item": {"thinking": "max"}}}})
        self.assertTrue(self.load()["errors"])

    def test_deprecated_ui_spinner_is_still_accepted(self):
        self.l2({"ui": {"symbols": "nerd", "spinner": False}})
        res = self.load()
        self.assertEqual(res["errors"], [])
        self.assertNotIn("unknown key ui.spinner", res["warnings"])
        self.assertIs(res["config"]["ui"]["spinner"], False)

    def test_invalid_safety_drops_only_that_entry(self):
        self.l2({"safety": {"review": {"required": "yes"}, "git": {"protectedBranches": ["dev"]}}})
        res = self.load()
        self.assertFalse(res["safetyFallback"])
        self.assertIs(res["config"]["safety"]["review"]["required"], False)
        self.assertEqual(res["config"]["safety"]["git"]["protectedBranches"], ["dev"])
        self.assertEqual(res["errors"], [])
        self.assertTrue(any("L2 invalid safety value dropped: safety.review.required" in w for w in res["warnings"]))

    def test_invalid_other_value_is_error(self):
        self.l2({"fanout": {"max": 0}})
        res = self.load()
        self.assertFalse(res["safetyFallback"])
        self.assertTrue(res["errors"])

    def test_role_without_model_and_no_fallback_errors(self):
        self.l2({"providers": {"p1": {"roles": {"builder": {"model": "p1/b"}}}}})
        cfg = self.load()["config"]
        with self.assertRaises(fc.ConfigError) as cm:
            fc.resolve_role(cfg, "explorer", "p1")
        self.assertEqual(str(cm.exception), "role explorer has no model for provider p1 and no fallback")
        self.assertIn("error", fc.resolve_all(cfg, "p1")["explorer"])

    def test_fallback_resolves(self):
        self.l2({"providers": {
            "p1": {"roles": {"builder": {"model": "p1/b"}}, "fallback": {"provider": "p2"}},
            "p2": {"roles": {"explorer": {"model": "p2/e", "thinking": "low"}}}}})
        cfg = self.load()["config"]
        self.assertEqual(fc.resolve_role(cfg, "explorer", "p1")["model"], "p2/e")
        self.assertEqual(fc.resolve_role(cfg, "builder", "p1")["model"], "p1/b")

    def test_strong_resolves_capped_and_via_fallback(self):
        self.l2({"maxThinking": "high", "providers": {
            "p1": {"roles": {"builder": {"model": "p1/b", "strong": {"model": "p1/big", "thinking": "max"}}},
                   "fallback": {"provider": "p2"}},
            "p2": {"roles": {"explorer": {"model": "p2/e", "strong": {"model": "p2/E"}},
                             "reviewer": {"model": "p2/r"}}}}})
        cfg = self.load()["config"]
        self.assertEqual(fc.resolve_role(cfg, "builder", "p1")["strong"], {"model": "p1/big", "thinking": "high"})
        self.assertEqual(fc.resolve_role(cfg, "explorer", "p1")["strong"], {"model": "p2/E", "thinking": None})
        self.assertNotIn("strong", fc.resolve_role(cfg, "reviewer", "p1"))

    def test_strong_only_from_the_provider_model_came_from(self):
        # MINOR-8: p maps builder.model itself, so q's strong never applies, even with q as fallback.
        self.l2({"providers": {"p": {"roles": {"builder": {"model": "p/b"}}, "fallback": {"provider": "q"}},
                               "q": {"roles": {"builder": {"model": "q/b", "strong": {"model": "q/STRONG"}}}}}})
        cfg = self.load()["config"]
        self.assertEqual(fc.resolve_role(cfg, "builder", "p")["model"], "p/b")
        self.assertNotIn("strong", fc.resolve_role(cfg, "builder", "p"))

    def test_resolve_all_includes_overlay_roles(self):
        self.l2({"roles": {"auditor": {"tools": ["read"]}},
                 "providers": {"p1": {"roles": {"auditor": {"model": "p1/a"}}}}})
        roles = fc.resolve_all(self.load()["config"], "p1")
        self.assertEqual(roles["auditor"]["model"], "p1/a")
        self.assertEqual(list(roles), ["foreman"] + fc.CHILD_ROLES + ["auditor"])

    def test_max_thinking_caps(self):
        self.l2({"maxThinking": "medium", "providers": {"p1": {"roles": {
            "builder": {"model": "p1/b", "thinking": "xhigh"},
            "explorer": {"model": "p1/e", "thinking": "low"}}}}})
        cfg = self.load()["config"]
        self.assertEqual(fc.resolve_role(cfg, "builder", "p1")["thinking"], "medium")
        self.assertEqual(fc.resolve_role(cfg, "explorer", "p1")["thinking"], "low")

    def test_generate_subagents_shape(self):
        self.l2({"providers": PROV})
        cfg = self.load()["config"]
        out = fc.generate_subagents(cfg)
        sub = out["subagents"]
        self.assertEqual(out["errors"], [])
        self.assertEqual(set(sub), {"agentOverridesByProvider", "agentOverrides", "forceTopLevelAsync"})
        self.assertIs(sub["forceTopLevelAsync"], True)
        self.assertEqual(set(sub["agentOverridesByProvider"]["p1"]), set(fc.CHILD_ROLES))
        self.assertEqual(sub["agentOverridesByProvider"]["p1"]["builder"],
                         {"model": "p1/m-builder", "thinking": "low"})
        self.assertNotIn("foreman", sub["agentOverrides"])
        for role, entry in sub["agentOverrides"].items():
            self.assertIsInstance(entry["tools"], list)
            self.assertEqual("codemode" in entry["tools"], role in ("explorer", "reviewer"), role)
        self.assertEqual(sub["agentOverrides"]["reviewer"]["tools"],
                         ["read", "ls", "grep", "find", "bash", "write", "foreman_copy", "foreman_report", "test_run", "review_verdict"] + list(fc.PR_ROLE_TOOLS["reviewer"]) + ["tool_search", "codemode"])
        json.dumps(out)

    def test_children_never_get_the_intercom_tool(self):
        self.l2({"providers": PROV})
        cfg = self.load()["config"]
        cfg["roles"]["builder"]["tools"].append("intercom")
        cfg["roles"]["foreman"]["tools"] = ["read", "intercom"]
        self.assertNotIn("intercom", fc.generate_subagents(cfg)["subagents"]["agentOverrides"]["builder"]["tools"])
        self.assertNotIn("intercom", fc.resolve_role(cfg, "builder", "p1")["tools"])
        self.assertIn("intercom", fc.resolve_role(cfg, "foreman", "p1")["tools"])

    def test_ledger_helper_reviewer_has_review_verdict_and_no_ledger_tool_in_every_mode(self):
        self.l2({"providers": PROV})
        cfg = self.load()["config"]
        self.assertEqual(cfg["ceremony"]["ledgerHelper"], "tool")
        for mode in ("tool", "bash", "off"):
            cfg["ceremony"]["ledgerHelper"] = mode
            sub = fc.generate_subagents(cfg)["subagents"]["agentOverrides"]
            for role in fc.CHILD_ROLES:
                self.assertEqual("review_verdict" in sub[role]["tools"], role == "reviewer", (mode, role))
                self.assertNotIn("foreman_ledger", sub[role]["tools"], (mode, role))
            tools = fc.resolve_role(cfg, "reviewer", "p1")["tools"]
            self.assertIn("review_verdict", tools, mode)
            self.assertNotIn("foreman_ledger", tools, mode)

    def test_builder_has_work_report_and_no_other_role_does(self):
        self.l2({"providers": PROV})
        cfg = self.load()["config"]
        sub = fc.generate_subagents(cfg)["subagents"]["agentOverrides"]
        for role in fc.CHILD_ROLES:
            self.assertEqual("work_report" in sub[role]["tools"], role == "builder", role)
        self.assertIn("work_report", fc.resolve_role(cfg, "builder", "p1")["tools"])

    def test_git_pack_tools_for_bash_roles_only_when_on(self):
        self.l2({"providers": PROV, "tools": {"git": True}})
        cfg = self.load()["config"]
        sub = fc.generate_subagents(cfg)["subagents"]["agentOverrides"]
        for role in fc.CHILD_ROLES:
            has = "bash" in cfg["roles"][role]["tools"]
            self.assertEqual(all(t in sub[role]["tools"] for t in fc.GIT_PACK_TOOLS), has, role)
            self.assertEqual("git_log" in fc.resolve_role(cfg, role, "p1")["tools"], has, role)
        self.assertNotIn("git_status", fc.resolve_role(cfg, "foreman", "p1")["tools"])
        cfg["tools"]["git"] = False
        sub = fc.generate_subagents(cfg)["subagents"]["agentOverrides"]
        self.assertFalse(any(t in sub[r]["tools"] for r in sub for t in fc.GIT_PACK_TOOLS))
        self.assertNotIn("git_status", fc.resolve_role(cfg, "builder", "p1")["tools"])

    def test_pr_pack_role_sets(self):
        self.l2({"providers": PROV})
        cfg = self.load()["config"]
        sub = fc.generate_subagents(cfg)["subagents"]["agentOverrides"]
        for role in fc.CHILD_ROLES:
            has_bash = "bash" in cfg["roles"][role]["tools"]
            want = (fc.PR_ROLE_TOOLS.get(role, fc.PR_READ_TOOLS)) if has_bash else ()
            got = tuple(t for t in sub[role]["tools"] if t.startswith("pr_"))
            self.assertEqual(got, tuple(want), role)
            self.assertEqual(tuple(t for t in fc.resolve_role(cfg, role, "p1")["tools"] if t.startswith("pr_")), tuple(want), role)
        self.assertEqual(fc.PR_ROLE_TOOLS["reviewer"], ("pr_status", "pr_comments"))
        self.assertEqual(fc.with_pr_pack(cfg, "no-bash", ["read"]), ["read"])
        cfg["roles"]["extra"] = {"tools": ["read", "bash"]}
        self.assertEqual(fc.with_pr_pack(cfg, "extra", ["bash"]), ["bash"] + list(fc.PR_READ_TOOLS))
        cfg["roles"]["builder"]["tools"] += ["pr_create", "pr_watch"]
        for t in ("pr_create", "pr_watch", "pr_unwatch"):
            self.assertIn(t, fc.CHILD_DENIED_TOOLS)
            self.assertNotIn(t, fc.generate_subagents(cfg)["subagents"]["agentOverrides"]["builder"]["tools"])
            self.assertNotIn(t, fc.resolve_role(cfg, "builder", "p1")["tools"])
        cfg["tools"]["pr"] = False
        sub = fc.generate_subagents(cfg)["subagents"]["agentOverrides"]
        self.assertFalse([t for r in sub for t in sub[r]["tools"] if t.startswith("pr_")])

    def test_pr_host_semantic_issues(self):
        def errors(host):
            return [m for _lvl, _path, m in fc.semantic_issues({"tools": {"prHost": host}})]
        for ok in ("auto", "gh", "glab", {"status": "gh pr view {number} --json x", "create": "my-tool --t {title} {draft}"}):
            self.assertEqual(errors(ok), [], ok)
        for bad in ("hub", {"merge": "gh x"}, {"status": ""}, {"status": "x" * 1025}, {"status": "gh 'unclosed"},
                    {"status": "gh pr view {numbre}"}, {"status": "gh pr view --pr={number}"}, {"status": "{number} view"}):
            self.assertTrue(errors(bad), bad)
        self.assertEqual(errors(None), [])

    def test_provider_codemode_override_writes_provider_tools(self):
        prov = json.loads(json.dumps(PROV))
        prov["p1"]["roles"]["builder"]["codemode"] = True
        self.l2({"providers": prov})
        entry = fc.generate_subagents(self.load()["config"])["subagents"]["agentOverridesByProvider"]["p1"]
        self.assertIn("codemode", entry["builder"]["tools"])
        self.assertNotIn("tools", entry["reviewer"])

    def test_cli_contract(self):
        self.l2({"providers": PROV})
        base = [sys.executable, str(ROOT / "scripts" / "foreman_config.py")]
        env = dict(os.environ)
        r = subprocess.run(base + ["resolve", "--role", "explorer", "--provider", "p1", "--json",
                                   "--project-dir", str(self.project)],
                           capture_output=True, text=True, env=env)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)["tools"][-1], "codemode")
        r = subprocess.run(base + ["resolve", "--role", "explorer", "--provider", "nope"],
                           capture_output=True, text=True, env=env)
        self.assertEqual(r.returncode, 3)
        r = subprocess.run(base + ["merged", "--json", "--provider", "p1"],
                           capture_output=True, text=True, env=env)
        out = json.loads(r.stdout)
        self.assertEqual(r.returncode, 0)
        self.assertEqual(out["layers"], ["L1", "L2"])
        self.assertIn("model", out["roles"]["builder"])

    def test_display_names(self):
        cfg = self.load()["config"]
        self.assertEqual(fc.display_name(cfg, "foreman"), "Picard")
        self.assertEqual(fc.display_name(cfg, "reviewer"), "Watson")
        self.l2({"displayNames": "plain"})
        cfg = self.load()["config"]
        self.assertEqual(fc.display_name(cfg, "builder"), "builder")
        self.l2({"displayNames": "nonexistent"})
        self.assertTrue(self.load()["errors"])

    def apply(self, *argv):
        import contextlib
        import io
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            rc = fc.main(["apply-preset", *argv, "--agent-dir", str(self.agent)])
        return rc, out.getvalue(), err.getvalue()

    def test_apply_preset_merges_and_backs_up(self):
        self.l2({"quiet": True, "fanout": {"max": 2}, "ladder": {"childPolicy": "any"}})
        rc, _o, _e = self.apply("google")
        self.assertEqual(rc, 0)
        text = (self.agent / "foreman.json").read_text(encoding="utf-8")
        self.assertTrue(text.endswith("}\n"))
        got = json.loads(text)
        self.assertEqual((got["quiet"], got["fanout"]["max"]), (True, 2))
        self.assertEqual(got["ladder"]["childPolicy"], "at-or-below")  # preset wins
        self.assertIn("google", got["providers"])
        baks = sorted(p.name for p in self.agent.glob("foreman.json.bak-*"))
        self.assertEqual(len(baks), 1)
        self.assertTrue(re.fullmatch(r"foreman\.json\.bak-\d{8}", baks[0]))
        self.assertEqual(json.loads((self.agent / baks[0]).read_text(encoding="utf-8"))["fanout"]["max"], 2)
        self.assertEqual(self.load()["errors"], [])
        self.apply("google")
        baks = sorted(p.name for p in self.agent.glob("foreman.json.bak-*"))
        self.assertEqual(len(baks), 2)
        self.assertTrue(any(re.fullmatch(r"foreman\.json\.bak-\d{8}-\d{6}", b) for b in baks))

    def test_apply_preset_dry_run_and_foreman_override(self):
        rc, out, _e = self.apply("google", "--foreman", "google/other-model", "--dry-run")
        self.assertEqual(rc, 0)
        self.assertEqual(list(self.agent.iterdir()), [])
        self.assertEqual(json.loads(out)["providers"]["google"]["roles"]["foreman"]["model"], "google/other-model")
        self.assertEqual(self.apply("google", "--foreman", "google/other-model")[0], 0)
        got = json.loads((self.agent / "foreman.json").read_text(encoding="utf-8"))
        self.assertEqual(got["providers"]["google"]["roles"]["foreman"]["model"], "google/other-model")
        self.assertEqual(list(self.agent.glob("foreman.json.bak-*")), [])  # no file before: no backup

    def test_apply_preset_refuses_invalid_merge_and_unknown_name(self):
        self.l2({"maxThinking": "bogus"})
        before = (self.agent / "foreman.json").read_text(encoding="utf-8")
        rc, _o, err = self.apply("google")
        self.assertEqual(rc, 1)
        self.assertEqual((self.agent / "foreman.json").read_text(encoding="utf-8"), before)
        self.assertEqual(list(self.agent.glob("foreman.json.bak-*")), [])
        rc, _o, err = self.apply("nope")
        self.assertEqual(rc, 2)
        self.assertIn("google", err)


class PrConfigTest(unittest.TestCase):
    """The find/search template keys of tools.prHost (round 58)."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.agent = Path(self.tmp.name) / "agent"
        self.agent.mkdir()
        self.project = Path(self.tmp.name) / "proj"
        (self.project / ".pi").mkdir(parents=True)
        saved = os.environ.get("PI_CODING_AGENT_DIR")
        os.environ["PI_CODING_AGENT_DIR"] = str(self.agent)
        self.addCleanup(lambda: os.environ.pop("PI_CODING_AGENT_DIR", None) if saved is None else os.environ.__setitem__("PI_CODING_AGENT_DIR", saved))

    def load(self, user=None, project=None):
        (self.agent / "foreman.json").write_text(json.dumps(user or {}))
        if project is not None:
            (self.project / ".pi" / "foreman.json").write_text(json.dumps(project))
        return fc.load_config(project_dir=str(self.project), trusted_project=True)

    def test_template_keys_find_and_search_and_the_new_placeholders(self):
        def errors(host):
            return [m for _lvl, _path, m in fc.semantic_issues({"tools": {"prHost": host}})]
        self.assertEqual(errors({"find": "my-tool find {mode} {head} {author} --state {state} -R {repo} --host {host}",
                                 "search": "my-tool search {author} --host {host}"}), [])
        self.assertTrue(errors({"search": "my-tool {reviewer}"}))
        self.assertTrue(errors({"find": "my-tool --kind={mode}"}))
        self.assertTrue(errors({"batch": "my-tool"}))
        self.assertTrue(errors({"search": "{host} x"}))
        for ph in ("{host}", "{mode}", "{author}", "{state}"):
            self.assertIn(ph, fc.PR_PLACEHOLDERS)
        self.assertEqual(fc.PR_HOST_KEYS[-2:], ("find", "search"))


def render_prompt(text, values):
    """Mirror of ledgercall.ts applyVariants (keys compared case-insensitively)."""
    vals = {k.lower(): v for k, v in values.items()}
    out = []
    for ln in text.splitlines(keepends=True):
        m = re.match(r"<!--([A-Za-z][A-Za-z0-9.]*)=([A-Za-z0-9|_-]+)-->", ln)
        if not m:
            out.append(ln)
        elif vals.get(m.group(1).lower()) in m.group(2).lower().split("|"):
            out.append(ln[m.end():])
    return "".join(out)


LOOP_RULE = ("- Review and revise until a review passes; no count limits the rounds. The adapter stops you with `[review_loop]` when a review FAIL repeats the findings of the round before, "
             "or brings no new finding and no change to the work since then. Then stop: report the open findings to the owner and ask with `ask_user_question` (an answer lifts the stop) or wait for a new prompt. A new owner prompt, an answered `ask_user_question`, a parent brief, "
             "or a `/ceremony` tier change by the user lifts the stop; your own `foreman_triage`, a ledger `Tier:` line or an automatic escalation does not. While it stands, builder and reviewer "
             "launches are refused; `occasion: \"second-opinion\"` and a `resume` are not.\n")


def review_loop_rewrite(want):
    """The review-loop change (revision-round limit replaced by the loop guard; the post-PASS recheck budget removed) applied to an older rendering."""
    want = re.sub(r"- Revision rounds per user prompt:.*?a `resume` of a builder run\.\n", lambda _: LOOP_RULE, want, flags=re.S)
    recheck = "- After a reviewer PASS, run at most `ceremony.recheckBudget` own checks, then finish."
    want = want.replace(recheck + "\n", "").replace(recheck + " ", "- ")
    return want.replace(" It does not count against `ceremony.recheckBudget`.", "")


class PackageFilesTest(unittest.TestCase):
    def test_package_json_private(self):
        pkg = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
        self.assertIs(pkg["private"], True)
        self.assertEqual(pkg["name"], "pi-foreman")

    def test_role_files(self):
        files = sorted(p.name for p in (ROOT / "agents").iterdir())
        self.assertEqual(files, sorted(r + ".md" for r in fc.CHILD_ROLES))
        for name in files:
            text = (ROOT / "agents" / name).read_text(encoding="utf-8")
            front = text.split("---")[1]
            self.assertRegex(front, r"(?m)^async: true$", name)
            self.assertRegex(front, r"(?m)^name: " + re.escape(name[:-3]) + "$", name)
            self.assertIn("## Output contract", text, name)
            self.assertLessEqual(len(text.splitlines()), 30, name)

    def test_research_lines_in_explorer_and_foreman_prompts(self):
        explorer = (ROOT / "agents" / "explorer.md").read_text(encoding="utf-8")
        self.assertIn("reported as missing under Gaps", explorer)
        self.assertNotIn("no network task", explorer.lower())
        kept = render_prompt((ROOT / "instructions" / "foreman.md").read_text(encoding="utf-8"), {"research": "on"})
        self.assertIn("tag the explorer launch `[research]`", kept)

    def test_foreman_instructions_neutral(self):
        text = (ROOT / "instructions" / "foreman.md").read_text(encoding="utf-8").lower()
        # tagged variant lines (<!--key=a|b-->, ledgercall.ts applyVariants): each rendering counts
        for mode in ("tool", "bash", "off"):
            for heavy in ("strict", "eee843d"):
                for review in ("on", "off"):
                    for trivial in ("builder", "off"):
                        kept = render_prompt(text, {"ledgerhelper": mode, "heavythreshold": heavy, "reviewperrevision": review,
                                                    "trivialpath": trivial, "ladder": "on", "factrulings": "on", "launchbriefs": "on", "reviewmarks": "on", "research": "on",
                                                    "planreview": "on", "tools.pr": "on"})
                        self.assertLessEqual(len(kept.splitlines()), 70, (mode, heavy, review, trivial))
        for word in ("claude", "sonnet", "opus", "fable", "gpt", "gemini", "copilot", "openrouter"):
            self.assertNotIn(word, text)

    def test_foreman_instructions_eee843d_byte_identical(self):
        old = subprocess.run(["git", "show", "eee843d:instructions/foreman.md"], cwd=str(ROOT), capture_output=True)
        if old.returncode != 0:
            self.skipTest("commit eee843d not available")
        text = (ROOT / "instructions" / "foreman.md").read_text(encoding="utf-8")
        # trivialPath "off" = ceremony.required.trivial without builder; ladder "off" = the pre-ladder model line
        # (the adapter always renders ladder "on"); factRulings "off" = no rule on foreman rulings, reviewMarks "off" = no harness marks after a PASS (both always "on" too).
        knobs = {"ledgerHelper": "off", "heavyThreshold": "eee843d", "reviewPerRevision": "off", "trivialPath": "off", "ladder": "off", "factRulings": "off", "launchBriefs": "off", "reviewMarks": "off", "research": "off", "tools.pr": "off", "show": "off"}  # show "off" = no foreman_show explain rule (always "on" too)
        # round 29: the launch-wait rule is the one deliberate change since eee843d (async launches)
        old_wait = "- The launch result is the wait: it returns when the child finishes or asks. Do not call bg_wait after it and do not narrate between waits. Call `bg_wait <id>` only when the result says the child is still running. Do not poll with bash."
        new_wait = "- A launch returns at once with its receipt. Launch, then end your turn: the child's completion notice (or its question) starts your next turn, and you read the report there or at the result path. Several children may run at once, with one writer per checkout. Call `bg_wait <id>` only for a result you need in this same turn."
        expected = old.stdout.decode("utf-8")
        self.assertIn(old_wait, expected)
        # round 37: the read-budget rule reminds instead of refusing
        old_reads = "Your own reads are budgeted (`ceremony.foremanReads`) and refused past the limit until an explorer has started;"
        new_reads = "Your own reads are budgeted (`ceremony.foremanReads`): past the limit you get a reminder to delegate, never a refusal;"
        self.assertIn(old_reads, expected)
        # round 43: the PR body carries the changelog section; PRs never edit CHANGELOG.md
        old_pr = "Children never open PRs."
        new_pr = "Children never open PRs. The PR body opens with a plain `## Summary` for the owner (owner text: what changes and why), with one small `mermaid` diagram when the change has a flow or a before-and-after; then comes the `## Changelog` section (one to three user-facing bullets), then the dense part. You draft it in the scratch dir at every tier. For a runtime or UI change in a repo with a way to drive it, the PR body also carries a short `## Verification` section (the command run and the path of the kept log or screenshot, from the builder's report). PRs never edit CHANGELOG.md. When the round started CI runs on its branch or change before it asked for review (a PR, a merge request, a review change), the dense part of the body lists every such run: its run or build id (or URL), commit and result, and for each failure one line on what failed and which fix followed; a rerun or recheck of the same commit is its own entry. A child's result.md carries the same list. A round may run CI before the review request or rely on the review's own CI, its choice; either way every failed run is on record. Screenshots in the PR: a builder's screenshot of a UI change goes into the PR through `attach` (pr_create, or `pr_attach` for an open PR), as still images (png, jpg, jpeg, webp). A builder keeps its screenshot under `$FOREMAN_OUT`, outside the checkout, and cannot write the foreman checkout's `.workflow/`: copy the ones for the PR with a shell `cp` into `.workflow/screenshots/` of the checkout the PR comes from. Launch the final `[pre-pr]` reviewer with the same `attach` list: it opens each image and FAILs on private data (hosts, addresses, personal paths, names, tokens), and only the files its PASS covers, unchanged, go out; a later addition needs a new PASS on the head. Name each image in the body as a markdown image reference `![<alt>](<checkout-relative path>)`, usually in `## Verification`: gh rewrites it to the uploaded image; an image the body does not name gh appends to the body. On a public repository an attached image is public at once, so the `[pre-pr]` reviewer's private-data check is the only guard. On an old gh (under 2.99.0), GitLab or a server without upload the PR opens without images and the body names the files."
        self.assertIn(old_pr, expected)
        # roles-slim: the planner, finalizer and senior-reviewer roles are gone; one (old, new) pair per changed rendered line
        role_pairs = [
            # structured verdicts: V is closed by a `review_verdict` result for the item (listed first: the next pairs rewrite the same line)
            ("Item V is closed only by a fresh `reviewer` or `senior-reviewer` launch that runs `ledger mark V --verifier` after its own check.", "Item V is closed only by a fresh `reviewer` launched with `items` naming V: it gives V a `pass` result in its `review_verdict` call after its own check."),
            ("needs a `reviewer` or `senior-reviewer` PASS on the current head", "needs a `reviewer` PASS on the current head"),
            ("a commit made after the PASS, a finalizer's included, makes the review stale. Heavy order: builder, finalizer, reviewer, PR.", "a commit made after the PASS makes the review stale. Heavy order: builder(s), reviewer, PR."),
            ("a `reviewer` (or `senior-reviewer`) PASS.", "a `reviewer` PASS."),
            ("- heavy: ledger, then `planner` (single launch; it writes `.workflow/scratch/plan-<topic>.md`), then `foreman_checkpoint({path})`, then builder(s), `finalizer`, `reviewer`, PR. Builders may fan out up to the configured width. `finalizer` closes the task; it is also required before you may finish.",
             "- heavy: ledger, then your own plan in `.workflow/scratch/plan-<topic>.html` (an HTML page the owner reads in the browser; `plan-<topic>.md` also works), then plan review, then `foreman_checkpoint({path})`, then builder(s), `reviewer`, PR. Builders may fan out up to the configured width. Heavy follows standard for commit and Changelog: after the `reviewer` PASS you stage explicit paths and commit, and you draft `## Changelog` in the scratch dir."),
            ("Call it only after the planner's completion notice (refused while a planner runs) and change nothing", "Change nothing"),
            ("re-plan (relaunch `planner` or edit the plan yourself), then checkpoint again.", "revise the plan yourself, then checkpoint again."),
            ("closed only by a fresh `reviewer` or `senior-reviewer` launch", "closed only by a fresh `reviewer` launch"),
            ("- Launch only the roles `explorer`, `planner`, `builder`, `reviewer`, `senior-reviewer`, `finalizer`. Other agents are refused. `planner` only as a single launch, never in `tasks`, `chain` or `resume`; it writes only under `.workflow/`.",
             "- Launch only the roles `explorer`, `builder`, `reviewer`. Other agents are refused."),
            # html plans: the standard line names the HTML plan form
            ("then your own short plan in `.workflow/scratch/plan-<topic>.md` (scratchpad mode allows it)",
             "then your own short plan in `.workflow/scratch/plan-<topic>.html` (an HTML page, or `plan-<topic>.md`; scratchpad mode allows it), the HTML from `{{planSkeleton}}`"),
            # the SECURITY: revision-cap rule lost its removed `planner` tag, so it renders in every variant (eee843d never had it)
            ("raise the tier with `/ceremony`.\n- The count starts again", "raise the tier with `/ceremony`. A builder launch that answers a reviewer FAIL with a `SECURITY:` finding does not count against that limit (at most twice the limit in all).\n- The count starts again"),
            # rules diet: prohibitions with exceptions or plain preferences read as the wanted behaviour
            ("notice; do not rely on that.", "notice."),
            ("`write` tool, never through the shell. Writing it", "`write` tool. Writing it"),
            ("change workspace files yourself (`write`, `edit`, `foreman_move`, `foreman_copy`), and then only", "change workspace files yourself, and then only"),
            ("launch a builder instead. `.workflow/` (ledger, notes) stays writable. Do not work", "launch a builder instead. Do not work"),
            ("stays unbound and the gates treat the session as having no ledger.", "stays unbound, so the gates see none."),
            # D28: finish refusals are counted per unchanged state, not per user prompt
            ("After two refusals per user prompt the finish goes through,", "After two refusals of the same unchanged state (missing steps and work) the finish goes through,"),
            # git guard removed: the PR tool refuses without a PASS, a shell-opened PR is not refused, a watch follows it
            ("on the current head; the adapter refuses it otherwise. Start", "on the current head. The PR tool `pr_create` refuses without it; a PR opened from the shell is not refused, but the rule stays: review before the PR. After you open a PR from the shell, start a watch on it with `pr_watch`. Start"),
            # review per checkout: the finish rule names the checkout
            ("A FAIL, or a builder launch or project edit after the review, leaves the reviewer step open until a re-review passes.", "A FAIL, or a builder launch or project edit in a checkout after its review, leaves that checkout's reviewer step open until a re-review passes there; the finish needs a standing PASS in every checkout you worked in."),
            # builders push (PR-B): the child push line names who pushes
            ("- Children run detached with a strict tool allowlist. They never push.",
             "- Children run detached with a strict tool allowlist. A builder from a single launch pushes its own branch; other children never push, and a builder from a `tasks` or `chain` launch does not either (the foreman pushes for it, or launches a builder that must push on its own). No child opens or merges a PR."),
            # D71 addendum: a refused shell write keeps the tier; only a refused tool edit raises it
            ("A refused project edit makes the task standard: write the ledger and delegate.", "A refused `write`, `edit`, `foreman_move` or `foreman_copy` on a project file makes the task standard: write the ledger and delegate. A refused shell write keeps the tier, and the change still goes to a builder."),
            # structured verdicts: V is closed by a `review_verdict` result for the item, a FAIL is recorded by the tool
            ("If the reviewer reports FAIL, you may relaunch", "If the reviewer records FAIL, you may relaunch"),
        ]
        for old_text, _ in role_pairs:
            self.assertIn(old_text, expected)
        # round 68: the launch `mcp` field is named in the launch rule (no `mcp` = no MCP for the child)
        old_launch = "`output` and `outputMode` are refused (`output_path`). Workflow scripts"
        new_launch = "`output` and `outputMode` are refused (`output_path`). `mcp: [\"server\", \"server/tool\"]` gives a child MCP tools from its role's ceiling (single launches only; no `mcp` or `[]` = none). Name each tool the task will probably need as `server/tool`, so it is in the child's tool list from the first request, and add the bare `server` so the child finds the rest with `tool_search`. Workflow scripts"
        self.assertIn(old_launch, expected)
        # token-diet item 9: the ask_user_question rule (schema, notes, ask by file when the tool is absent)
        old_ask = "- Plan mode is not part of the ceremony; the checkpoint is.\n"
        new_ask = "- Plan mode is not part of the ceremony; the checkpoint is. Questions to the owner go through `ask_user_question`: 1 to 4 questions, each with a `header` chip and 2 to 4 options that are objects with a `label` and a `description`. An answer may carry `user notes:` or a `global note:`; treat them as part of the answer. When `ask_user_question` is not in your tool list (no human at the pane), ask the parent in a message, or by file (`ask.md`) when intercom cannot reach it. Ask once: a question goes to the parent or, when a human is at the pane and the decision is the owner's, to the owner as a dialog.\n"
        self.assertIn(old_ask, expected)
        want = expected.replace(old_wait, new_wait).replace(old_reads, new_reads).replace(old_pr, new_pr).replace(old_launch, new_launch).replace(old_ask, new_ask)
        for old_text, new_text in role_pairs:
            want = want.replace(old_text, new_text)
        # D117: a commit of the reviewed files unchanged keeps the PASS; one order is stated (the (current, new) pair after the roles-slim pairs)
        old_order = 'Review is the last step before the PR: a commit made after the PASS makes the review stale. Heavy order: builder(s), reviewer, PR.'
        new_order = 'Review is the last step before the PR: commit exactly the reviewed files, push, then open the PR; a commit that adds or changes anything after the PASS makes the review stale. Heavy order: builder(s), reviewer, PR.'
        self.assertIn(old_order, want)
        want = want.replace(old_order, new_order)
        # D224: the item-line limit is folded into the ledger line (no new line)
        old_lim = "One line per requirement: `- [ ] N. item`. The last item"
        new_lim = "One line per requirement: `- [ ] N. item`. A full line (text plus notes) holds at most 1000 characters; the tools and the write guard refuse a longer one, so keep evidence in a file and link it. The last item"
        self.assertIn(old_lim, want)
        want = want.replace(old_lim, new_lim)
        want = review_loop_rewrite(want)
        self.assertEqual(render_prompt(text, knobs), want)

    def test_defaults_validate(self):
        res = fc.load_config(agent_dir=tempfile.gettempdir() + os.sep + "pf-no-such-agent-dir")
        self.assertEqual((res["warnings"], res["errors"]), ([], []))


class SlimRolesTest(unittest.TestCase):
    """Three launchable roles; the reviewer is modular (security-review skill); the rules text names no removed role."""

    def test_default_roles_are_foreman_session_foreman_explorer_builder_reviewer(self):
        defaults = json.loads((ROOT / "config" / "foreman.defaults.json").read_text(encoding="utf-8"))
        self.assertEqual(sorted(defaults["roles"]), ["builder", "explorer", "foreman", "reviewer", "session-foreman"])
        self.assertEqual(fc.CHILD_ROLES, ["explorer", "builder", "reviewer"])
        self.assertEqual(defaults["ceremony"]["required"]["heavy"], ["builder", "reviewer"])
        self.assertEqual(fc.REQUIRED_STEPS, ["builder", "reviewer"])

    def test_reviewer_default_skills_name_security_review(self):
        defaults = json.loads((ROOT / "config" / "foreman.defaults.json").read_text(encoding="utf-8"))
        self.assertEqual(defaults["roles"]["reviewer"]["skills"], ["security-review"])
        res = fc.load_config(agent_dir=tempfile.gettempdir() + os.sep + "pf-no-such-agent-dir")
        self.assertEqual((res["warnings"], res["errors"]), ([], []))
        self.assertEqual(res["config"]["roles"]["reviewer"]["skills"], ["security-review"])

    def test_security_review_skill_parses_with_its_name(self):
        text = (ROOT / "skills" / "security-review" / "SKILL.md").read_text(encoding="utf-8")
        m = re.match(r"---\n(.*?)\n---\n", text, re.S)
        self.assertIsNotNone(m)
        front = dict(line.split(": ", 1) for line in m.group(1).splitlines())
        self.assertEqual(front["name"], "security-review")
        self.assertLess(len(front["description"]), 1024)

    def test_default_rules_render_has_the_loop_rule_and_names_no_removed_role(self):
        text = (ROOT / "instructions" / "foreman.md").read_text(encoding="utf-8")
        values = {"ledgerhelper": "tool", "heavythreshold": "strict", "reviewperrevision": "on", "trivialpath": "builder", "ladder": "on",
                  "factrulings": "on", "launchbriefs": "on", "reviewmarks": "on", "research": "on", "planreview": "on", "tools.pr": "on"}
        kept = render_prompt(text, values)
        self.assertIn(LOOP_RULE, kept)
        self.assertNotIn("revisionRounds", kept)
        for word in ("planner", "finalizer", "senior-reviewer"):
            self.assertNotIn(word, kept)


class SessionForemanRoleTest(unittest.TestCase):
    def test_excluded_from_child_roles_and_subagents(self):
        agent, project = tempfile.mkdtemp(), tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, agent, True)
        self.addCleanup(shutil.rmtree, project, True)
        cfg = fc.load_config(agent_dir=agent, project_dir=project)["config"]
        cfg["providers"] = PROV
        self.assertIn(fc.SESSION_FOREMAN, cfg["roles"])
        self.assertNotIn(fc.SESSION_FOREMAN, fc.child_roles(cfg))
        cfg["roles"]["extra-role"] = dict(cfg["roles"]["builder"])
        self.assertIn("extra-role", fc.child_roles(cfg))
        self.assertNotIn(fc.SESSION_FOREMAN, fc.child_roles(cfg))
        sub = fc.generate_subagents(cfg)["subagents"]
        self.assertNotIn(fc.SESSION_FOREMAN, sub["agentOverrides"])
        for entries in sub["agentOverridesByProvider"].values():
            self.assertNotIn(fc.SESSION_FOREMAN, entries)

    def test_resolve_maps_for_claude_bridge_and_is_none_when_unmapped(self):
        preset = json.loads((ROOT / "config" / "presets" / "claude-bridge.json").read_text(encoding="utf-8"))
        res = fc.resolve_session_foreman({"providers": preset["providers"]}, "claude-bridge")
        self.assertEqual(res["model"], "claude-bridge/claude-opus-5-5")
        # unmapped: None means the session keeps its own (foreman) model
        self.assertIsNone(fc.resolve_session_foreman({"providers": PROV}, "p1"))
        self.assertIsNone(fc.resolve_session_foreman({}, "p1"))

    def test_every_preset_carries_the_mapping(self):
        presets = sorted((ROOT / "config" / "presets").glob("*.json"))
        self.assertTrue(presets)
        for preset in presets:
            providers = json.loads(preset.read_text(encoding="utf-8")).get("providers", {})  # rank-tier templates carry none
            for name in providers:
                res = fc.resolve_session_foreman({"providers": providers}, name)
                self.assertTrue(res and res["model"], "%s/%s" % (preset.name, name))


class PrFollowTest(unittest.TestCase):
    def test_pr_follow_is_child_denied(self):
        self.assertIn("pr_follow", fc.CHILD_DENIED_TOOLS)

    def test_pr_follow_is_not_a_child_pr_pack_tool(self):
        self.assertNotIn("pr_follow", fc.PR_READ_TOOLS)
        for tools in fc.PR_ROLE_TOOLS.values():
            self.assertNotIn("pr_follow", tools)


class PrAttachChildDeniedTest(unittest.TestCase):
    def test_pr_attach_is_child_denied(self):
        self.assertIn("pr_attach", fc.CHILD_DENIED_TOOLS)

    def test_pr_attach_is_filtered_from_child_tools(self):
        self.assertNotIn("pr_attach", fc.PR_READ_TOOLS)
        for tools in fc.PR_ROLE_TOOLS.values():
            self.assertNotIn("pr_attach", tools)


if __name__ == "__main__":
    unittest.main()
