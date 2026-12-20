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

    def test_invalid_models_in_both_owner_layers(self):
        import json

        for role, model in (("reviewer", []), ("reviewer", ["a", ""]), ("reviewer", ["a", 1]), ("builder", ["a"]), ("explorer", ["a"])):
            for session in (False, True):
                with self.subTest(role=role, model=model, session=session):
                    self.l2(roles("reviewer", "p/initial") if session else roles(role, model))
                    result = self.load(**({"session_json": json.dumps(roles(role, model))} if session else {}))
                    self.assertIn(f"providers.p.roles.{role}.model", "\n".join(result["errors"]))

    def test_owner_reviewer_fallback_ignores_project_override(self):
        self.l2({"providers": {"p": {"fallback": {"provider": "q"}}, "q": {"roles": {"reviewer": {"model": ["q/a", "q/b"]}}}, "r": {"roles": {"reviewer": {"model": "r/c"}, "builder": {"model": "r/b"}}}}})
        self.proj({"providers": {"p": {"fallback": {"provider": "r"}, "roles": {"reviewer": {"model": "p/project"}}}}})
        result = self.load(trusted_project=True)
        self.assertIn("project providers.p.roles.reviewer.model ignored", "\n".join(result["warnings"]))
        self.assertEqual(fc.resolve_role(result["config"], "reviewer", "p")["model"], ["q/a", "q/b"])
        self.assertEqual(fc.resolve_role(result["config"], "builder", "p")["model"], "r/b")

    def test_wildcard_rank_preset_candidates_include_every_reviewer_id(self):
        entry = {"roles": {"reviewer": {"model": ["p/a", "alternate/vendor/b:high"]}}}
        self.assertEqual(fc._candidate_models(entry), ["a", "vendor/b"])

    def test_removed_settings_warn_once_by_key(self):
        self.l2({"providers": {"p": {"roles": {"reviewer": {"strong": {"model": "p/a"}}}}}, "ladder": {"reviewerClimb": {"securityRung": "p/a"}}, "ceremony": {"reviewModel": "p/a", "highStakes": {"model": "p/a"}, "reviewByOccasion": {"item": {"model": "p/a", "thinking": "high"}}}})
        result = self.load()
        for key in ("providers.p.roles.reviewer.strong", "ladder.reviewerClimb", "ladder.reviewerClimb.securityRung", "ceremony.reviewModel", "ceremony.highStakes.model", "ceremony.reviewByOccasion.item.model"):
            self.assertEqual(sum(key in w.replace(":", " ").split() for w in result["warnings"]), 1, key)
        self.assertEqual(result["errors"], [])


del _ConfigTest
