import unittest

from test_foreman_config import ConfigTest as _ConfigTest, fc


def roles(role, model):
    return {"providers": {"p": {"roles": {role: {"model": model}}}}}


class ReviewerConfigTest(unittest.TestCase):
    setUp = _ConfigTest.setUp
    _restore_env = _ConfigTest._restore_env
    l2 = _ConfigTest.l2
    proj = _ConfigTest.proj
    load = _ConfigTest.load

    def test_string_and_list_resolve_and_generate_a_scalar_default(self):
        for model in ("p/a", ["p/a", "p/b"]):
            with self.subTest(model=model):
                self.l2(roles("reviewer", model))
                result = self.load()
                self.assertEqual(result["errors"], [])
                cfg = result["config"]
                self.assertEqual(fc.resolve_role(cfg, "reviewer", "p")["model"], model)
                self.assertEqual(fc.generate_subagents(cfg)["subagents"]["agentOverridesByProvider"]["p"]["reviewer"]["model"], "p/a")

    def test_entry_forms_agree_in_resolution_settings_and_preset(self):
        forms = fc.read_json(fc.ROOT / "tests/fixtures/reviewer-entry-forms.json")
        preset = fc.read_json(fc.PRESETS_DIR / "inexpensive.json")
        for form in forms:
            ref, base = form["ref"], form["base"]
            rung = f"{base}:{form['level']}" if "level" in form else base
            for model, expected in ((ref, rung), ([ref], [rung]), (["p/control", ref], ["p/control", rung])):
                self.l2(roles("reviewer", model))
                result = self.load()
                self.assertEqual(result["errors"], [])
                cfg = result["config"]
                with self.subTest(model=model, reader="resolve role and all"):
                    self.assertEqual(fc.resolve_role(cfg, "reviewer", "p")["model"], expected)
                    self.assertEqual(fc.resolve_all(cfg, "p")["reviewer"]["model"], expected)
                    self.assertEqual(cfg["providers"]["p"]["roles"]["reviewer"]["model"], model)
                with self.subTest(model=model, reader="static default"):
                    override = fc.generate_subagents(cfg)["subagents"]["agentOverridesByProvider"]["p"]["reviewer"]
                    self.assertEqual(override["model"], expected[0] if isinstance(expected, list) else expected)
                with self.subTest(model=model, reader="inexpensive preset"):
                    cfg["providers"]["p"]["ranks"] = [{"match": "main", "tier": 0}, {"match": "fast", "tier": 1}, {"match": "id*", "tier": 2}]
                    rendered, _ = fc.expand_rank_tiers(preset, cfg, "p/main")
                    self.assertEqual(rendered["providers"]["p"]["review"]["model"], base)

    def test_generated_reviewer_default_uses_the_fallback_map_provider(self):
        self.l2({"providers": {"p": {"fallback": {"provider": "q"}}, "q": {"roles": {"reviewer": {"model": ["id:high"]}}}}})
        cfg = self.load()["config"]
        override = fc.generate_subagents(cfg)["subagents"]["agentOverridesByProvider"]["p"]["reviewer"]
        self.assertEqual(override["model"], "q/id:high")

    def test_invalid_models_in_both_owner_layers(self):
        import json

        for role, model in (("reviewer", []), ("reviewer", ["a", ""]), ("reviewer", ["a", 1]), ("foreman", ["a"]), ("session-foreman", ["a"])):
            for session in (False, True):
                with self.subTest(role=role, model=model, session=session):
                    self.l2(roles("reviewer", "p/initial") if session else roles(role, model))
                    result = self.load(**({"session_json": json.dumps(roles(role, model))} if session else {}))
                    self.assertIn(f"providers.p.roles.{role}.model", "\n".join(result["errors"]))

    def test_owner_reviewer_fallback_ignores_project_override(self):
        self.l2({"providers": {"p": {"fallback": {"provider": "q"}}, "q": {"roles": {"reviewer": {"model": ["q/a", "q/b"]}, "builder": {"model": "q/build"}}}, "r": {"roles": {"reviewer": {"model": "r/c"}, "builder": {"model": "r/b"}}}}})
        self.proj({"providers": {"p": {"fallback": {"provider": "r"}, "roles": {"reviewer": {"model": "p/project"}}}}})
        result = self.load(trusted_project=True)
        self.assertIn("project providers.p.roles.reviewer.model ignored", "\n".join(result["warnings"]))
        self.assertEqual(fc.resolve_role(result["config"], "reviewer", "p")["model"], ["q/a", "q/b"])
        self.assertEqual(fc.resolve_role(result["config"], "builder", "p")["model"], "q/build")

    def test_wildcard_rank_preset_candidates_include_every_reviewer_reference(self):
        entry = {"roles": {"reviewer": {"model": ["p/a", "alternate/vendor/b:high"]}}}
        self.assertEqual(fc._candidate_models(entry, "p"), ["p/a", "alternate/vendor/b"])

    def test_removed_settings_warn_once_by_key(self):
        self.l2({"providers": {"p": {"roles": {"reviewer": {"strong": {"model": "p/a"}}}}}, "ladder": {"reviewerClimb": {"securityRung": "p/a"}}, "ceremony": {"reviewModel": "p/a", "highStakes": {"model": "p/a"}, "reviewByOccasion": {"item": {"model": "p/a", "thinking": "high"}}}})
        result = self.load()
        for key in ("providers.p.roles.reviewer.strong", "ladder.reviewerClimb", "ladder.reviewerClimb.securityRung", "ceremony.reviewModel", "ceremony.highStakes.model", "ceremony.reviewByOccasion.item.model"):
            self.assertEqual(sum(key in w.replace(":", " ").split() for w in result["warnings"]), 1, key)
        self.assertEqual(result["errors"], [])


del _ConfigTest
