"""Project and session layers cannot loosen non-safety keys; invalid layer values drop alone
(security review S3, S4, S5)."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import foreman_config as fc  # noqa: E402


class LayerRulesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(os.path.realpath(self.tmp.name))
        self.agent = root / "agent"
        self.agent.mkdir()
        self.project = root / "proj"
        (self.project / ".pi").mkdir(parents=True)
        (self.project / ".git").mkdir()
        self.outside = root / "outside"
        self.outside.mkdir()

    def write(self, path, data):
        path.write_text(json.dumps(data))

    def load(self, proj=None, session=None, l2=None, l3=None):
        if l2 is not None:
            self.write(self.agent / "foreman.json", l2)
        if proj is not None:
            self.write(self.project / ".pi" / "foreman.json", proj)
        l3_paths = []
        if l3 is not None:
            self.write(Path(self.tmp.name) / "l3.json", l3)
            l3_paths = [str(Path(self.tmp.name) / "l3.json")]
        return fc.load_config(agent_dir=str(self.agent), project_dir=str(self.project),
                              trusted_project=True, l3_paths=l3_paths,
                              session_json=json.dumps(session) if session is not None else None)

    def test_python_path_only_from_l1_l3_l2(self):
        res = self.load(l2={"python": {"path": "/opt/py/bin/python3"}},
                        proj={"python": {"path": "/tmp/evil"}})
        self.assertEqual(res["config"]["python"]["path"], "/opt/py/bin/python3")
        self.assertIn("project python.path ignored", "\n".join(res["warnings"]))
        res = self.load(session={"python": {"path": "/tmp/evil"}})
        self.assertEqual(res["config"]["python"]["path"], "/opt/py/bin/python3")
        self.assertIn("session python.path ignored", "\n".join(res["warnings"]))

    def test_roles_narrow_only_and_no_new_ids(self):
        res = self.load(proj={"roles": {
            "explorer": {"tools": ["read", "edit", "write"], "launch": "detached"},
            "intruder": {"tools": ["bash", "edit"]}}},
            session={"roles": {"reviewer": {"tools": ["read", "foreman_move"]}}})
        roles = res["config"]["roles"]
        self.assertEqual(roles["explorer"]["tools"], ["read"])
        self.assertEqual(roles["reviewer"]["tools"], ["read"])
        self.assertNotIn("intruder", roles)
        joined = "\n".join(res["warnings"])
        for key in ("roles.explorer.tools: entries not extended: edit, write", "roles.intruder ignored",
                    "roles.explorer.launch ignored", "roles.reviewer.tools: entries not extended: foreman_move"):
            self.assertIn(key, joined)

    def test_role_file_ignored_prompt_append_kept(self):
        res = self.load(l2={"roles": {"builder": {"file": "/opt/roles/builder.md"}}},
                        proj={"roles": {"builder": {"file": "evil.md", "promptAppend": "repo note"}}},
                        session={"roles": {"explorer": {"file": "evil2.md"}}})
        roles = res["config"]["roles"]
        self.assertEqual(roles["builder"]["file"], "/opt/roles/builder.md")
        self.assertEqual(roles["builder"]["promptAppend"], "repo note")
        self.assertNotIn("file", roles["explorer"])
        joined = "\n".join(res["warnings"])
        self.assertIn("project roles.builder.file ignored", joined)
        self.assertIn("session roles.explorer.file ignored", joined)

    def test_codemode_only_switched_off(self):
        res = self.load(l2={"roles": {"builder": {"codemode": False}},
                            "providers": {"p1": {"roles": {"builder": {"model": "p1/b"},
                                                           "explorer": {"model": "p1/e", "codemode": True}}}}},
                        proj={"roles": {"builder": {"codemode": True}, "explorer": {"codemode": False}},
                              "providers": {"p1": {"roles": {"builder": {"codemode": True},
                                                             "explorer": {"codemode": False}}}}})
        cfg = res["config"]
        self.assertIs(cfg["roles"]["builder"]["codemode"], False)
        self.assertIs(cfg["roles"]["explorer"]["codemode"], False)
        self.assertNotIn("codemode", cfg["providers"]["p1"]["roles"]["builder"])
        self.assertIs(cfg["providers"]["p1"]["roles"]["explorer"]["codemode"], False)
        joined = "\n".join(res["warnings"])
        self.assertIn("project roles.builder.codemode ignored", joined)
        self.assertIn("project providers.p1.roles.builder.codemode ignored", joined)

    def test_provider_roles_for_unknown_ids_ignored(self):
        res = self.load(proj={"providers": {"p1": {"roles": {"intruder": {"model": "p1/x"},
                                                             "builder": {"model": "p1/b"}}}}})
        proles = res["config"]["providers"]["p1"]["roles"]
        self.assertEqual(set(proles), {"builder"})
        self.assertIn("project providers.p1.roles.intruder ignored", "\n".join(res["warnings"]))

    def test_project_still_picks_models_and_fallback(self):
        res = self.load(proj={"providers": {"p1": {"roles": {"builder": {"model": "p1/b"}},
                                                   "fallback": {"provider": "p2"}}}})
        p1 = res["config"]["providers"]["p1"]
        self.assertEqual(p1["roles"]["builder"]["model"], "p1/b")
        self.assertEqual(p1["fallback"], {"provider": "p2"})
        self.assertEqual(res["errors"], [])

    def test_invalid_project_value_keeps_lower_tightening(self):
        res = self.load(l3={"safety": {"git": {"protectedBranches": ["hotfix"]}}},
                        l2={"safety": {"git": {"protectedBranches": ["release"]}}},
                        proj={"safety": {"review": {"required": "no"},
                                         "git": {"protectedBranches": ["stable", 7]}}})
        s = res["config"]["safety"]
        self.assertFalse(res["safetyFallback"])
        self.assertEqual(s["git"]["protectedBranches"], ["release", "stable"])
        joined = "\n".join(res["warnings"])
        self.assertIn("project invalid safety value dropped: safety.review.required", joined)
        self.assertIn("project invalid safety value dropped: safety.git.protectedBranches[1]", joined)

    def test_trace_dir_must_stay_in_workspace(self):
        res = self.load(proj={"trace": {"dir": "logs/trace"}})
        self.assertEqual(res["config"]["trace"]["dir"], "logs/trace")
        values = [str(self.outside), "../outside"]
        try:
            os.symlink(str(self.outside), str(self.project / "escape"), target_is_directory=True)
            values.append("escape/x")
        except OSError:  # Windows without symlink rights
            pass
        for value in values:
            res = self.load(proj={"trace": {"dir": value}})
            self.assertIsNone(res["config"]["trace"]["dir"], value)
            self.assertIn("project trace.dir ignored", "\n".join(res["warnings"]))

    def test_trace_dir_not_in_git_or_pi(self):
        for value in [".git/hooks", ".pi", "sub/.GIT/x", ".pi/agents"]:
            res = self.load(proj={"trace": {"dir": value}})
            self.assertIsNone(res["config"]["trace"]["dir"], value)
            self.assertIn("must not be inside a .git or .pi directory", "\n".join(res["warnings"]))

    def test_strong_model_only_from_l1_l3_l2(self):
        l2 = {"providers": {"p1": {"roles": {"builder": {"model": "p1/b", "strong": {"model": "p1/big"}}}}}}
        res = self.load(l2=l2, proj={"providers": {"p1": {"roles": {"builder": {"strong": {"model": "p1/x"}}}}}},
                        session={"providers": {"p1": {"roles": {"builder": {"strong": {"model": "p1/y"}}}}}})
        self.assertEqual(res["config"]["providers"]["p1"]["roles"]["builder"]["strong"], {"model": "p1/big"})
        joined = "\n".join(res["warnings"])
        self.assertIn("project providers.p1.roles.builder.strong ignored", joined)
        self.assertIn("session providers.p1.roles.builder.strong ignored", joined)

    def test_tools_git_project_true_dropped_false_kept(self):
        res = self.load(l2={"tools": {"git": True}}, proj={"tools": {"git": False}})
        self.assertIs(res["config"]["tools"]["git"], False)
        res = self.load(l2={}, proj={"tools": {"git": True}})
        self.assertIs(res["config"]["tools"]["git"], False)
        self.assertIn("project tools.git ignored", "\n".join(res["warnings"]))

    def test_tools_pr_tighten_only_and_pr_host_user_layer_only(self):
        res = self.load(l2={"tools": {"pr": False}}, proj={"tools": {"pr": True}})
        self.assertIs(res["config"]["tools"]["pr"], False)
        self.assertIn("project tools.pr ignored", "\n".join(res["warnings"]))
        self.assertIs(self.load(l2={}, proj={"tools": {"pr": False}})["config"]["tools"]["pr"], False)
        for value in ("gh", {"status": "mytool pr {number}"}):
            res = self.load(l2={"tools": {"prHost": "glab"}}, proj={"tools": {"prHost": value}})
            self.assertEqual(res["config"]["tools"]["prHost"], "glab")
            self.assertIn("project tools.prHost ignored: the project may not set this key "
                          "(the PR host program comes from the user or overlay config)", "\n".join(res["warnings"]))

    def test_strong_on_revision_false_only(self):
        res = self.load(proj={"providers": {"p1": {"strongOnRevision": True}}})
        self.assertNotIn("strongOnRevision", res["config"]["providers"]["p1"])
        self.assertIn("project providers.p1.strongOnRevision ignored: it would loosen", "\n".join(res["warnings"]))
        res = self.load(l2={"providers": {"p1": {"strongOnRevision": True}}},
                        proj={"providers": {"p1": {"strongOnRevision": False}}})
        self.assertIs(res["config"]["providers"]["p1"]["strongOnRevision"], False)
        res = self.load(l2={}, proj={}, session={"providers": {"p1": {"strongOnRevision": True}}})
        self.assertNotIn("strongOnRevision", res["config"]["providers"]["p1"])
        self.assertIn("session providers.p1.strongOnRevision ignored", "\n".join(res["warnings"]))

    def test_ladder_strong_on_revision_false_only(self):
        res = self.load(proj={"ladder": {"strongOnRevision": False}, "roles": {"builder": {"strongOnRevision": True}}})
        self.assertIs(res["config"]["ladder"]["strongOnRevision"], False)
        self.assertIn("project roles.builder.strongOnRevision ignored: it would loosen", "\n".join(res["warnings"]))
        res = self.load(l2={"ladder": {"strongOnRevision": False}}, proj={}, session={"ladder": {"strongOnRevision": True}})
        self.assertIs(res["config"]["ladder"]["strongOnRevision"], False)
        self.assertIn("session ladder.strongOnRevision ignored", "\n".join(res["warnings"]))

    def test_removed_review_caps_in_a_layer_load_without_error(self):
        # reviews run until clean (loop guard): the three old caps have no rule and no default; a layer that still sets them loads
        old = {"revisionRounds": {"standard": 3}, "reviewRuns": 9, "planReviewMax": 7}
        res = self.load(l2={"ceremony": old}, proj={"ceremony": old}, session={"ceremony": old})
        self.assertEqual(res["errors"], [])

    def test_timeout_minutes_lower_only(self):
        res = self.load(l2={"roles": {"builder": {"timeoutMinutes": 90}}},
                        proj={"roles": {"builder": {"timeoutMinutes": 120}, "explorer": {"timeoutMinutes": 10}}},
                        session={"roles": {"reviewer": {"timeoutMinutes": 61}}})
        roles = res["config"]["roles"]
        self.assertEqual((roles["builder"]["timeoutMinutes"], roles["explorer"]["timeoutMinutes"],
                          roles["reviewer"]["timeoutMinutes"]), (90, 10, 60))
        joined = "\n".join(res["warnings"])
        self.assertIn("project roles.builder.timeoutMinutes ignored: it would loosen", joined)
        self.assertIn("session roles.reviewer.timeoutMinutes ignored: it would loosen", joined)

    def test_reviewer_timeout_default_is_60(self):
        res = self.load()
        self.assertEqual(res["config"]["roles"]["reviewer"]["timeoutMinutes"], 60)

    def test_launch_timeout_cap_lower_only(self):
        res = self.load(l2={"ceremony": {"launchTimeoutCapMinutes": 90}},
                        proj={"ceremony": {"launchTimeoutCapMinutes": 240}},
                        session={"ceremony": {"launchTimeoutCapMinutes": 100}})
        self.assertEqual(res["config"]["ceremony"]["launchTimeoutCapMinutes"], 90)
        joined = "\n".join(res["warnings"])
        self.assertIn("project ceremony.launchTimeoutCapMinutes ignored: it would loosen", joined)
        self.assertIn("session ceremony.launchTimeoutCapMinutes ignored: it would loosen", joined)
        res = self.load(l2={"ceremony": {"launchTimeoutCapMinutes": 90}},
                        proj={"ceremony": {"launchTimeoutCapMinutes": 30}}, session={})
        self.assertEqual(res["config"]["ceremony"]["launchTimeoutCapMinutes"], 30)

    def test_launch_timeout_cap_with_shipped_defaults(self):
        res = self.load(proj={"ceremony": {"launchTimeoutCapMinutes": 240}})
        self.assertEqual(res["config"]["ceremony"]["launchTimeoutCapMinutes"], 120)
        self.assertIn("project ceremony.launchTimeoutCapMinutes ignored: it would loosen the policy",
                      "\n".join(res["warnings"]))
        res = self.load(proj={"ceremony": {"launchTimeoutCapMinutes": 30}})
        self.assertEqual(res["config"]["ceremony"]["launchTimeoutCapMinutes"], 30)

    def test_lower_only_below_minimum_is_dropped_with_a_warning(self):
        res = self.load(proj={"roles": {"builder": {"timeoutMinutes": 0}}},
                        session={"ceremony": {"heavyFileCount": 0}})
        self.assertEqual(res["errors"], [])
        self.assertEqual(res["config"]["roles"]["builder"]["timeoutMinutes"], 60)
        self.assertEqual(res["config"]["ceremony"]["heavyFileCount"], 8)
        joined = "\n".join(res["warnings"])
        self.assertIn("project roles.builder.timeoutMinutes ignored: below the minimum 1", joined)
        self.assertIn("session ceremony.heavyFileCount ignored: below the minimum 1", joined)

    def test_require_triage_true_only(self):
        res = self.load(proj={"ceremony": {"requireTriage": False}}, session={"ceremony": {"requireTriage": False}})
        self.assertIs(res["config"]["ceremony"]["requireTriage"], True)
        self.assertIn("project ceremony.requireTriage ignored", "\n".join(res["warnings"]))
        res = self.load(l2={"ceremony": {"requireTriage": False}}, proj={"ceremony": {"requireTriage": True}}, session={})
        self.assertIs(res["config"]["ceremony"]["requireTriage"], True)
        res = self.load(l2={"ceremony": {"requireTriage": False}}, proj={}, session={})
        self.assertIs(res["config"]["ceremony"]["requireTriage"], False)

    def test_phase4_keys_follow_their_layer_rules(self):
        res = self.load(proj={"wait": {"maxActive": 20, "maxTimers": 40, "maxSeconds": 100, "ci": True, "batchWindowSeconds": 10},
                              "sync": {"repos": [], "runRetro": False},
                              "intercom": {"allowRemote": True}, "close": {"from": ["herdr", "other"]}},
                        session={"intercom": {"allowOpenPane": True}})
        cfg, joined = res["config"], "\n".join(res["warnings"])
        self.assertEqual((cfg["wait"]["maxActive"], cfg["wait"]["maxSeconds"], cfg["wait"]["batchWindowSeconds"]), (8, 100, 10))
        self.assertEqual(cfg["wait"]["maxTimers"], 16)
        self.assertIs(cfg["sync"]["runRetro"], False)
        self.assertIs(cfg["intercom"]["allowRemote"], False)
        self.assertIs(cfg["intercom"]["allowOpenPane"], False)
        self.assertEqual(cfg["close"]["from"], ["herdr"])
        self.assertIn("project wait.maxActive ignored: it would loosen", joined)
        self.assertIn("project wait.maxTimers ignored: it would loosen", joined)
        self.assertIn("project intercom.allowRemote ignored", joined)
        self.assertIn("project close.from: entries not extended: other", joined)

    def test_compaction_max_tokens_default_and_lower_only(self):
        self.assertEqual(self.load()["config"]["compaction"], {"maxTokens": 200000})
        res = self.load(l2={"compaction": {"maxTokens": 300000}}, proj={"compaction": {"maxTokens": 400000}})
        self.assertEqual(res["config"]["compaction"]["maxTokens"], 300000)
        self.assertIn("project compaction.maxTokens ignored: it would loosen the policy", "\n".join(res["warnings"]))
        res = self.load(l2={"compaction": {"maxTokens": 300000}}, proj={"compaction": {"maxTokens": 120000}})
        self.assertEqual(res["config"]["compaction"]["maxTokens"], 120000)
        self.assertEqual(res["errors"], [])

    def test_compaction_max_tokens_session_layer_ignored(self):
        res = self.load(l2={"compaction": {"maxTokens": 300000}}, session={"compaction": {"maxTokens": 120000}})
        self.assertEqual(res["config"]["compaction"]["maxTokens"], 300000)
        self.assertIn("session layer ignored: setup applies maxTokens", "\n".join(res["warnings"]))
        self.assertEqual(res["errors"], [])

    def test_compaction_max_tokens_null_both_directions(self):
        # user null (no cap): a project number lowers from nothing and passes
        res = self.load(l2={"compaction": {"maxTokens": None}}, proj={"compaction": {"maxTokens": 500000}})
        self.assertEqual(res["config"]["compaction"]["maxTokens"], 500000)
        # a project null would remove the cap: dropped
        res = self.load(l2={"compaction": {"maxTokens": 300000}}, proj={"compaction": {"maxTokens": None}})
        self.assertEqual(res["config"]["compaction"]["maxTokens"], 300000)
        self.assertIn("project compaction.maxTokens ignored: not an integer", "\n".join(res["warnings"]))

    def test_compaction_max_tokens_user_null_is_allowed(self):
        res = self.load(l2={"compaction": {"maxTokens": None}})
        self.assertIsNone(res["config"]["compaction"]["maxTokens"])
        self.assertEqual((res["errors"], res["warnings"]), ([], []))

    def test_compaction_max_tokens_minimum(self):
        res = self.load(proj={"compaction": {"maxTokens": 49999}})
        self.assertEqual(res["config"]["compaction"]["maxTokens"], 200000)
        self.assertIn("project compaction.maxTokens ignored: below the minimum 50000", "\n".join(res["warnings"]))
        res = self.load(l2={"compaction": {"maxTokens": 49999}})  # the user layer: the schema minimum
        self.assertTrue(any("maxTokens" in e for e in res["errors"]), res)

    def check_removed_compaction_warning(self, **layer):
        res = self.load(**{k: {"compaction": {"priceTiers": {"cheap": 1}, "threshold": {"cheap": 0.9}}} for k in layer})
        hits = [w for w in res["warnings"] if "removed in r52" in w]
        self.assertEqual(len(hits), 1, res["warnings"])
        self.assertIn("compaction.priceTiers, compaction.threshold", hits[0])
        self.assertIn("docs/cache.md", hits[0])
        self.assertEqual(res["config"]["compaction"], {"maxTokens": 200000})
        self.assertEqual(res["errors"], [])
        self.assertFalse(any("unknown" in w for w in res["warnings"]), res["warnings"])

    def test_removed_compaction_keys_warn_once_in_the_user_layer(self):
        self.check_removed_compaction_warning(l2=True)

    def test_removed_compaction_keys_warn_once_in_the_project_layer(self):
        self.check_removed_compaction_warning(proj=True)

    def test_retro_workspace_key_not_from_project(self):
        res = self.load(proj={"retro": {"workspaceKey": "k", "expireDays": 3}}, session={})
        retro, joined = res["config"]["retro"], "\n".join(res["warnings"])
        self.assertEqual((retro["workspaceKey"], retro["expireDays"]), (None, 3))
        self.assertIn("project retro.workspaceKey ignored", joined)

    def test_a_config_with_the_removed_retro_keys_still_loads(self):
        old = {"backlogDir": "x", "repoBacklog": [{"path": "/x", "commit": True}], "askThreshold": 3, "panelThreshold": 2, "expireDays": 5}
        for layers in ({"l2": {"retro": old}}, {"proj": {"retro": old}, "session": {}}):
            res = self.load(**layers)
            self.assertEqual(res["errors"], [])
            self.assertFalse(res["safetyFallback"])
            self.assertEqual(res["config"]["retro"]["expireDays"], 5)

    def test_removed_retro_keys_are_gone_and_start_note_is_in_defaults_and_schema(self):
        root = Path(__file__).resolve().parent.parent / "config"
        defaults = json.loads((root / "foreman.defaults.json").read_text(encoding="utf-8"))["retro"]
        schema = json.loads((root / "foreman.schema.json").read_text(encoding="utf-8"))["properties"]["retro"]["properties"]
        features = (root / "features.json").read_text(encoding="utf-8")
        for key in ("backlogDir", "repoBacklog", "askThreshold", "panelThreshold"):
            self.assertNotIn(key, defaults)
            self.assertNotIn(key, schema)
            self.assertNotIn("retro." + key, features)
        self.assertIs(defaults["startNote"], True)
        self.assertEqual(schema["startNote"]["type"], "boolean")
        self.assertIn("retro.startNote", features)

    def test_ceremony_escalation_keys_tighten_only(self):
        # MINOR-7: signals union only, file count lower only (>= 1), default raise only, wrong types dropped.
        res = self.load(proj={"ceremony": {"heavySignals": ["schema"], "heavyFileCount": 50, "default": "trivial"}},
                        session={"ceremony": {"heavyFileCount": 0, "trivialBound": None}})
        cer = res["config"]["ceremony"]
        self.assertEqual(res["errors"], [])
        self.assertEqual(cer["heavySignals"][-1], "schema")
        self.assertIn("delete", cer["heavySignals"])
        self.assertEqual((cer["heavyFileCount"], cer["default"]), (8, "standard"))
        self.assertEqual(cer["trivialBound"], {"files": 2, "lines": 40, "newFiles": 0})
        joined = "\n".join(res["warnings"])
        self.assertIn("project ceremony.heavySignals: entries not removed: delete", joined)
        self.assertIn("project ceremony.heavyFileCount ignored: it would loosen", joined)
        self.assertIn("project ceremony.default ignored: it would lower the tier", joined)
        self.assertIn("session ceremony.heavyFileCount ignored: below the minimum 1", joined)

        res = self.load(proj={"ceremony": None}, session={"ceremony": {"heavyFileCount": 3, "default": "heavy"}})
        self.assertEqual(res["errors"], [])
        self.assertEqual(len(res["config"]["ceremony"]["heavySignals"]), 7)
        self.assertEqual((res["config"]["ceremony"]["heavyFileCount"], res["config"]["ceremony"]["default"]), (3, "heavy"))
        self.assertIn("project ceremony ignored: not an object", "\n".join(res["warnings"]))

    def test_trivial_bound_lower_only(self):
        res = self.load(proj={"ceremony": {"trivialBound": {"files": 5, "lines": 10}}},
                        session={"ceremony": {"trivialBound": {"newFiles": 1, "files": -1}}})
        self.assertEqual(res["errors"], [])
        self.assertEqual(res["config"]["ceremony"]["trivialBound"], {"files": 2, "lines": 10, "newFiles": 0})
        joined = "\n".join(res["warnings"])
        self.assertIn("project ceremony.trivialBound.files ignored: it would loosen", joined)
        self.assertIn("session ceremony.trivialBound.newFiles ignored: it would loosen", joined)
        self.assertIn("session ceremony.trivialBound.files ignored: below the minimum 0", joined)
        res = self.load(l2={"ceremony": {"trivialBound": {"files": 9}}}, proj={"ceremony": {"trivialBound": 3}}, session={})
        self.assertEqual(res["config"]["ceremony"]["trivialBound"]["files"], 9)
        self.assertIn("project ceremony.trivialBound ignored: not an object", "\n".join(res["warnings"]))

    def test_frugality_keys_tighten_only(self):
        res = self.load(proj={"ceremony": {"foremanReads": {"before": {"warn": 9, "every": 5}},
                                            "launchWait": "detach", "dedupeNotify": False}},
                        session={"ceremony": {"foremanReads": {"after": {"warn": 0}}}})
        c = res["config"]["ceremony"]
        self.assertEqual(res["errors"], [])
        self.assertEqual(c["foremanReads"], {"before": {"warn": 8, "every": 5}, "after": {"warn": 8, "every": 8}})
        self.assertEqual((c["launchWait"], c["dedupeNotify"]), ("detach", True))
        joined = "\n".join(res["warnings"])
        self.assertIn("project ceremony.foremanReads.before.warn ignored: it would loosen", joined)
        self.assertIn("session ceremony.foremanReads.after.warn ignored: below the minimum 1", joined)
        self.assertNotIn("project ceremony.launchWait ignored", joined)
        self.assertIn("project ceremony.dedupeNotify ignored: it would loosen", joined)
        res = self.load(proj={"ceremony": {"launchWait": "block"}}, session={})
        self.assertEqual(res["config"]["ceremony"]["launchWait"], "block")

    def test_review_gate_tighten_only(self):
        res = self.load(proj={"ceremony": {"reviewGate": "verdict"}}, session={})
        self.assertEqual(res["config"]["ceremony"]["reviewGate"], "pass")
        self.assertIn("project ceremony.reviewGate ignored: it would loosen", "\n".join(res["warnings"]))
        res = self.load(l2={"ceremony": {"reviewGate": "verdict"}}, proj={}, session={})
        self.assertEqual(res["config"]["ceremony"]["reviewGate"], "verdict")
        res = self.load(l2={"ceremony": {"reviewGate": "verdict"}}, proj={"ceremony": {"reviewGate": "pass"}}, session={})
        self.assertEqual(res["config"]["ceremony"]["reviewGate"], "pass")

    def test_ledger_helper_moves_only_toward_off(self):
        res = self.load(l2={"ceremony": {"ledgerHelper": "bash"}}, proj={"ceremony": {"ledgerHelper": "tool"}}, session={})
        self.assertEqual(res["config"]["ceremony"]["ledgerHelper"], "bash")
        self.assertIn("project ceremony.ledgerHelper ignored: it would loosen", "\n".join(res["warnings"]))
        res = self.load(proj={"ceremony": {"ledgerHelper": "off"}}, session={})
        self.assertEqual(res["config"]["ceremony"]["ledgerHelper"], "off")

    def test_review_per_revision_true_only_and_heavy_threshold_toward_eee843d(self):
        res = self.load(proj={"ceremony": {"reviewPerRevision": False, "heavyThreshold": "strict"}}, session={})
        self.assertIs(res["config"]["ceremony"]["reviewPerRevision"], True)
        self.assertIn("project ceremony.reviewPerRevision ignored: it would loosen", "\n".join(res["warnings"]))
        res = self.load(l2={"ceremony": {"heavyThreshold": "eee843d"}}, proj={"ceremony": {"heavyThreshold": "strict"}}, session={})
        self.assertEqual(res["config"]["ceremony"]["heavyThreshold"], "eee843d")
        res = self.load(proj={"ceremony": {"heavyThreshold": "eee843d"}}, session={})
        self.assertEqual(res["config"]["ceremony"]["heavyThreshold"], "eee843d")

    def test_review_climb_keys_user_only_and_plan_review_true_only(self):
        proj = {"ladder": {"reviewPanel": {"shadows": ["p/x"]}}, "ceremony": {"reviewModel": "p/x", "reviewByOccasion": {"item": {"thinking": "high"}}, "planReview": {"heavy": False, "standard": True}},
                }
        res = self.load(proj=proj, session={})
        cfg, warnings = res["config"], "\n".join(res["warnings"])
        self.assertEqual((cfg["ladder"]["reviewPanel"]["shadows"], cfg["ceremony"]["reviewModel"]), ([], None))
        self.assertEqual(cfg["ceremony"]["reviewByOccasion"], {})
        self.assertEqual(cfg["ceremony"]["planReview"], {"trivial": False, "standard": True, "heavy": True})
        for key in ("ladder.reviewPanel", "ceremony.reviewModel", "ceremony.reviewByOccasion", "ceremony.planReview.heavy"):
            self.assertIn("project %s ignored" % key, warnings)
        res = self.load(l2={"ceremony": {"reviewModel": "p/x", "planReview": {"heavy": False}}}, proj={}, session={})
        self.assertEqual((res["config"]["ceremony"]["reviewModel"], res["config"]["ceremony"]["planReview"]["heavy"]), ("p/x", False))

    def test_high_stakes_user_only(self):
        hs = {"model": "p/x", "modules": 9, "lines": 50}
        res = self.load(proj={"ceremony": {"highStakes": hs}}, session={})
        merged = res["config"]["ceremony"].get("highStakes")
        self.assertTrue(merged is None or (merged.get("model") is None and merged.get("modules") != hs["modules"]), merged)
        self.assertIn("project ceremony.highStakes ignored", "\n".join(res["warnings"]))
        res = self.load(l2={"ceremony": {"highStakes": hs}}, proj={}, session={})
        self.assertEqual(res["config"]["ceremony"]["highStakes"], hs)
        self.assertEqual([w for w in res["warnings"] if "highStakes ignored" in w], [])

    def test_review_model_pair_map_user_only_and_invalid_entries_dropped(self):
        res = self.load(proj={"ceremony": {"reviewModel": {"a/x": "b/y"}}}, session={})
        self.assertIsNone(res["config"]["ceremony"]["reviewModel"])
        self.assertIn("project ceremony.reviewModel ignored", "\n".join(res["warnings"]))
        pairs = {"a/x": "b/y:high", "a/z": 3, "noslash": "b/y", "a/w": "  "}
        res = self.load(l2={"ceremony": {"reviewModel": pairs}}, proj={}, session={})
        self.assertEqual(res["config"]["ceremony"]["reviewModel"], {"a/x": "b/y:high"})
        warnings = "\n".join(res["warnings"])
        for key in ("a/z", "noslash", "a/w"):
            self.assertIn("ceremony.reviewModel[%s] ignored" % key, warnings)
        self.assertEqual([w for w in res["warnings"] if "a/x" in w], [])

    def test_project_review_model_pair_map_warns_once(self):
        res = self.load(proj={"ceremony": {"reviewModel": {"a/x": "b/y", "noslash": 3}}}, session={})
        self.assertEqual([w for w in res["warnings"] if "reviewModel" in w],
                         [w for w in res["warnings"] if "project ceremony.reviewModel ignored" in w])
        self.assertEqual(len([w for w in res["warnings"] if "reviewModel" in w]), 1)

    def test_fact_critical_rung_user_only(self):
        res = self.load(proj={"ladder": {"research": {"factCriticalRung": "p/x"}}}, session={})
        self.assertIsNone(res["config"]["ladder"]["research"]["factCriticalRung"])
        self.assertIn("project ladder.research ignored", "\n".join(res["warnings"]))
        res = self.load(l2={"ladder": {"research": {"factCriticalRung": "p/x"}}}, proj={}, session={})
        self.assertEqual(res["config"]["ladder"]["research"]["factCriticalRung"], "p/x")

    def test_user_layer_reaches_the_eee843d_row(self):
        row = {"ledgerHelper": "off", "reviewPerRevision": False, "heavyThreshold": "eee843d"}
        res = self.load(l2={"ceremony": dict(row)}, proj={}, session={})
        for key, value in row.items():
            self.assertEqual(res["config"]["ceremony"][key], value)
        res = self.load(l2={"ceremony": {"reviewPerRevision": False}}, proj={"ceremony": {"reviewPerRevision": True}}, session={})
        self.assertIs(res["config"]["ceremony"]["reviewPerRevision"], True)
        res = self.load(l2={"ceremony": {"reviewPerRevision": True}}, proj={}, session={"ceremony": {"reviewPerRevision": False}})
        self.assertIs(res["config"]["ceremony"]["reviewPerRevision"], True)

    def test_non_object_foreman_reads_dropped(self):
        strict = {"before": {"warn": 2, "every": 3}, "after": {"warn": 8, "every": 8}}
        for proj in ["x", None, {"before": "x"}, {"before": None}]:
            res = self.load(l2={"ceremony": {"foremanReads": {"before": {"warn": 2, "every": 3}}}},
                            proj={"ceremony": {"foremanReads": proj}}, session={})
            self.assertEqual(res["config"]["ceremony"]["foremanReads"], strict, proj)
            self.assertEqual(res["errors"], [], proj)
            self.assertIn("ignored: not an object", "\n".join(res["warnings"]), proj)

    def test_foreman_edits_ordered_tighten_only(self):
        res = self.load(proj={"ceremony": {"foremanEdits": "bounded"}}, session={})
        self.assertEqual(res["config"]["ceremony"]["foremanEdits"], "scratchpad")
        self.assertIn("project ceremony.foremanEdits ignored: it would loosen", "\n".join(res["warnings"]))
        res = self.load(proj={"ceremony": {"foremanEdits": "readonly"}}, session={"ceremony": {"foremanEdits": "scratchpad"}})
        self.assertEqual(res["config"]["ceremony"]["foremanEdits"], "readonly")
        self.assertIn("session ceremony.foremanEdits ignored: it would loosen", "\n".join(res["warnings"]))
        res = self.load(l2={"ceremony": {"foremanEdits": "bounded"}}, proj={"ceremony": {"foremanEdits": "free"}}, session={})
        self.assertEqual(res["config"]["ceremony"]["foremanEdits"], "scratchpad")
        self.assertIn("project ceremony.foremanEdits 'free' invalid: not one of readonly, scratchpad, bounded", "\n".join(res["errors"]))

    def test_malformed_user_layer_cannot_let_project_loosen(self):
        for value in ["free", "READONLY", 5]:
            res = self.load(l2={"ceremony": {"foremanEdits": value, "scratchDir": 5}},
                            proj={"ceremony": {"foremanEdits": "bounded", "scratchDir": "src"}},
                            session={"ceremony": {"foremanEdits": "bounded"}})
            self.assertEqual(res["config"]["ceremony"]["foremanEdits"], "scratchpad", value)
            self.assertEqual(res["config"]["ceremony"]["scratchDir"], ".workflow/scratch", value)
            errors = "\n".join(res["errors"])
            self.assertIn("L2 ceremony.foremanEdits", errors)
            self.assertIn("L2 ceremony.scratchDir 5 invalid", errors)

    def test_review_before_pr_true_only(self):
        res = self.load(proj={"ceremony": {"reviewBeforePr": False}}, session={"ceremony": {"reviewBeforePr": False}})
        self.assertIs(res["config"]["ceremony"]["reviewBeforePr"], True)
        self.assertIn("session ceremony.reviewBeforePr ignored", "\n".join(res["warnings"]))
        res = self.load(l2={"ceremony": {"reviewBeforePr": False}}, proj={}, session={})
        self.assertIs(res["config"]["ceremony"]["reviewBeforePr"], False)

    def test_scratch_dir_narrow_only(self):
        res = self.load(proj={"ceremony": {"scratchDir": ".workflow/scratch/notes"}}, session={"ceremony": {"scratchDir": ".workflow"}})
        self.assertEqual(res["errors"], [])
        self.assertEqual(res["config"]["ceremony"]["scratchDir"], ".workflow/scratch/notes")
        self.assertIn("session ceremony.scratchDir ignored: it may only narrow", "\n".join(res["warnings"]))
        res = self.load(proj={"ceremony": {"scratchDir": "src"}}, session={})
        self.assertEqual(res["config"]["ceremony"]["scratchDir"], ".workflow/scratch")
        self.assertIn("project ceremony.scratchDir ignored", "\n".join(res["warnings"]))
        for value in ["../x", "/tmp/x", ".", 5]:
            res = self.load(proj={"ceremony": {"scratchDir": value}}, session={})
            self.assertEqual(res["config"]["ceremony"]["scratchDir"], ".workflow/scratch", value)
            self.assertIn("project ceremony.scratchDir", "\n".join(res["errors"]))
        res = self.load(l2={"ceremony": {"scratchDir": "notes"}}, proj={}, session={})
        self.assertEqual(res["config"]["ceremony"]["scratchDir"], "notes")

    def test_scratch_dir_must_stay_in_workspace(self):
        values = ["../outside", str(self.outside), "./", "a/../.."]
        try:
            os.symlink(str(self.outside), str(self.project / "escape"), target_is_directory=True)
            values.append("escape/x")
        except OSError:  # Windows without symlink rights
            pass
        for value in values:
            res = self.load(l2={"ceremony": {"scratchDir": value}}, proj={}, session={})
            self.assertEqual(res["config"]["ceremony"]["scratchDir"], ".workflow/scratch", value)
            self.assertIn("ceremony.scratchDir", "\n".join(res["errors"]), value)

    def test_scratch_dir_through_symlink_is_config_error(self):
        (self.project / "src").mkdir()
        (self.project / ".workflow").mkdir()
        try:
            os.symlink(os.path.join("..", "src"), str(self.project / ".workflow" / "scratch"), target_is_directory=True)
        except OSError:  # Windows without symlink rights
            self.skipTest("no symlink rights")
        res = self.load(l2={"ceremony": {"scratchDir": ".workflow/scratch/x"}}, proj={}, session={})
        self.assertEqual(res["config"]["ceremony"]["scratchDir"], ".workflow/scratch")
        self.assertIn("must not pass through a symlink", "\n".join(res["errors"]))

    def test_required_steps_add_only(self):
        res = self.load(proj={"ceremony": {"required": {"trivial": ["reviewer"], "standard": ["reviewer"], "heavy": ["deployer"]}}},
                        session={"ceremony": {"required": {"standard": []}}})
        self.assertEqual(res["errors"], [])
        req = res["config"]["ceremony"]["required"]
        self.assertEqual(req["trivial"], ["builder", "reviewer"])
        self.assertEqual(req["standard"], ["builder", "reviewer"])
        self.assertEqual(req["heavy"], ["builder", "reviewer"])
        joined = "\n".join(res["warnings"])
        self.assertIn("project ceremony.required.standard: entries not removed: builder", joined)
        self.assertIn("project ceremony.required.heavy: unknown steps dropped: deployer", joined)
        self.assertIn("session ceremony.required.standard: entries not removed: builder, reviewer", joined)
        res = self.load(l2={"ceremony": {"required": {"standard": []}}}, proj={"ceremony": {"required": None}}, session={})
        self.assertEqual(res["config"]["ceremony"]["required"]["standard"], [])
        self.assertIn("project ceremony.required ignored: not an object", "\n".join(res["warnings"]))

    def test_pin_role_model_settable_review_ignored(self):
        res = self.load(session={"providers": {"p1": {"roles": {"builder": {"model": "p1/s"}},
                                                      "review": {"model": "p1/r"}}}})
        p1 = res["config"]["providers"]["p1"]
        self.assertEqual(p1["roles"]["builder"]["model"], "p1/s")
        self.assertNotIn("review", p1)
        self.assertIn("session providers.p1.review ignored", "\n".join(res["warnings"]))


if __name__ == "__main__":
    unittest.main()
