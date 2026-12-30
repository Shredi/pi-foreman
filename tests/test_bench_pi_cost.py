"""Pi-reported cost fallback of the bench cost block (foreman_bench.cost_of, harbor_agent.usage_by_role_model,
foreman_review_bench.pi_cost). Offline."""
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import _isolation  # noqa: E402,F401  (agent dir -> temp)
import foreman_bench as fb  # noqa: E402
import foreman_review_bench as frb  # noqa: E402

for _m, _n in (("harbor", None), ("harbor.agents", None), ("harbor.agents.installed", None), ("harbor.agents.installed.base", ("ApiUsageLimitError", "BaseInstalledAgent")),
               ("harbor.environments", None), ("harbor.environments.base", ("BaseEnvironment",)),
               ("harbor.models", None), ("harbor.models.agent", None), ("harbor.models.agent.context", ("AgentContext",))):
    if _m not in sys.modules:
        _mod = types.ModuleType(_m)
        for _a in _n or ():
            setattr(_mod, _a, type(_a, (object,), {}))
        sys.modules[_m] = _mod
sys.path.insert(0, str(ROOT))
from bench import harbor_agent as ha  # noqa: E402

PRICES = {"models": {"priced": {"input": 1.0, "output": 0.0, "cache_read": 0.0, "cache_write_5m": 0.0, "cache_write_1h": 0.0}}}
TOK = {"input": 1_000_000, "cacheRead": 0, "cacheWrite": 0, "output": 0}


def bucket(**extra):
    return dict(TOK, n=1, **extra)


def rec(models, by_role=None, **extra):
    return dict({"usage_by_model": {m: dict(TOK) for m in models}, "usage_by_role_model": by_role or {}}, **extra)


class PiCostFallback(unittest.TestCase):
    def test_trace_counts_model_picks_and_keeps_old_cells_unknown(self):
        with tempfile.TemporaryDirectory() as t:
            state = Path(t) / "state"
            state.mkdir()
            trace = state / "trace-session.jsonl"
            old = {"event": "launch_sizing", "role": "builder", "rung": "default"}
            rows = [old, {**old, "picked": "harness", "floor": "risk"}, {**old, "picked": "foreman"},
                    {**old, "role": "explorer", "picked": "foreman"}]
            trace.write_text("\n".join(json.dumps(r) for r in rows), encoding="utf-8")
            new = ha.summarize_logs(t)["triage"]
            self.assertEqual(new["builder_model_picks"], {"foreman": 1, "harness": 1})
            trace.write_text(json.dumps(old), encoding="utf-8")
            legacy = ha.summarize_logs(t)["triage"]
            self.assertNotIn("builder_model_picks", legacy)
        stats = fb._triage_stats([{"triage": new}, {"triage": legacy}])
        self.assertEqual(stats["builder_model_picks"], {"foreman": 1, "harness": 1})
        self.assertNotIn("builder_model_picks", fb._triage_stats([{"triage": legacy}]))

    def test_usage_by_role_model_keeps_pi_cost_per_role_and_model(self):
        with tempfile.TemporaryDirectory() as t:
            d = Path(t) / "state" / "usage"
            d.mkdir(parents=True)
            line = lambda role, model, cost, **x: {"role": role, "model": model, "input": 1, "cacheRead": 0, "cacheWrite": 0, "output": 0, "cost": {"total": cost}, **x}  # noqa: E731
            lines = [line("foreman", "m1", 0.5), line("foreman", "m1", 0.25), line("builder", "m2", 2.0), line("builder", "m3", 0.0)]
            (d / "s.jsonl").write_text("\n".join(json.dumps(x) for x in lines) + "\n")
            out = ha.usage_by_role_model(t)
        self.assertAlmostEqual(out["foreman"]["m1"]["cost"], 0.75)
        self.assertAlmostEqual(out["builder"]["m2"]["cost"], 2.0)
        self.assertNotIn("cost", out["builder"]["m3"])  # a provider reporting zero is not a recorded cost

    def test_cost_estimated_lines_never_count_as_pi_reported(self):
        with tempfile.TemporaryDirectory() as t:
            d = Path(t) / "state" / "usage"
            d.mkdir(parents=True)
            line = {"role": "foreman", "model": "m1", "input": 1, "cacheRead": 0, "cacheWrite": 0, "output": 0, "cost": {"total": 3.0}, "costEstimated": True}
            (d / "s.jsonl").write_text(json.dumps(line) + "\n")
            by = ha.usage_by_role_model(t)
        self.assertNotIn("cost", by["foreman"]["m1"])
        self.assertTrue(by["foreman"]["m1"]["costEstimated"])
        c = fb.cost_of(rec(["m1"], by, pi_cost_usd=3.0), PRICES)
        self.assertEqual(c["unpriced"], ["m1"])
        self.assertIsNone(c["cost_source"])
        self.assertEqual(c["usd"], 0.0)
        # a flagged bucket that still carries a cost key is left out too
        c = fb.cost_of(rec(["m1"], {"foreman": {"m1": bucket(cost=3.0, costEstimated=True)}}), PRICES)
        self.assertEqual(c["unpriced"], ["m1"])

    def test_unpriced_model_uses_recorded_pi_cost(self):
        c = fb.cost_of(rec(["free"], {"builder": {"free": bucket(cost=4.0)}}), PRICES)
        self.assertAlmostEqual(c["usd"], 4.0)
        self.assertEqual(c["unpriced"], [])
        self.assertEqual(c["cost_source"], "pi")
        self.assertAlmostEqual(c["by_role"]["builder"], 4.0)

    def test_price_row_wins_over_recorded_cost(self):
        c = fb.cost_of(rec(["priced"], {"builder": {"priced": bucket(cost=99.0)}}), PRICES)
        self.assertAlmostEqual(c["usd"], 1.0)
        self.assertIsNone(c["cost_source"])

    def test_mixed_is_partly_pi_reported(self):
        c = fb.cost_of(rec(["priced", "free"], {"builder": {"priced": bucket(cost=99.0), "free": bucket(cost=4.0)}}), PRICES)
        self.assertAlmostEqual(c["usd"], 5.0)
        self.assertEqual(c["cost_source"], "partly")
        s = fb.cost_stats([rec(["priced", "free"], {"builder": {"free": bucket(cost=4.0)}})], PRICES)
        self.assertEqual(s["cost_source"], "partly")

    def test_slash_model_ids_use_pi_cost(self):
        for raw, short in (("deepseek-ai/DeepSeek-V4.1-Flash", "DeepSeek-V4.1-Flash"), ("~anthropic/claude-x", "claude-x")):
            c = fb.cost_of(rec([short], {"builder": {raw: bucket(cost=4.0)}}), PRICES)
            self.assertAlmostEqual(c["usd"], 4.0)
            self.assertEqual(c["unpriced"], [])
            self.assertEqual(c["cost_source"], "pi")

    def test_role_bucket_without_pi_cost_stays_unpriced(self):
        by = {"builder": {"free": bucket(cost=4.0)}, "foreman": {"free": bucket(costEstimated=True)}}
        c = fb.cost_of(rec(["free"], by), PRICES)
        self.assertAlmostEqual(c["usd"], 4.0)
        self.assertEqual(c["unpriced"], ["free"])
        self.assertEqual(c["cost_source"], "partly")

    def test_format_cost_prints_pi_lines(self):
        def row(name, models):
            return {"row": name, "task": "t", "cost": fb.cost_stats([rec(models, {"builder": {m: bucket(cost=4.0) for m in models}})], PRICES)}
        summary = [row("a", ["free"]), row("b", ["free", "priced"])]
        out = fb.format_cost(summary, [], PRICES)
        self.assertIn("Pi-reported cost: rows a use the cost Pi recorded", out)
        self.assertIn("partly Pi-reported: rows b use the cost Pi recorded", out)

    def test_old_record_one_unpriced_model_uses_run_total(self):
        c = fb.cost_of(rec(["free"], pi_cost_usd=7.5), PRICES)
        self.assertAlmostEqual(c["usd"], 7.5)
        self.assertEqual(c["unpriced"], [])
        self.assertEqual(c["cost_source"], "pi")

    def test_old_record_one_priced_model_uses_table(self):
        c = fb.cost_of(rec(["priced"], pi_cost_usd=7.5), PRICES)
        self.assertAlmostEqual(c["usd"], 1.0)
        self.assertIsNone(c["cost_source"])

    def test_old_record_two_models_is_not_priced(self):
        c = fb.cost_of(rec(["free", "other"], pi_cost_usd=7.5), PRICES)
        self.assertEqual(c["usd"], 0.0)
        self.assertEqual(c["unpriced"], ["free", "other"])
        self.assertIsNone(c["cost_source"])

    def test_review_bench_pi_cost_sums_assistant_messages(self):
        ev = [{"type": "message_end", "message": {"role": "assistant", "usage": {"cost": {"total": 0.5}}}},
              {"type": "message_end", "message": {"role": "user", "usage": {"cost": {"total": 9}}}},
              {"type": "message_end", "message": {"role": "assistant", "usage": {"cost": {"total": 0.25}}}}]
        self.assertAlmostEqual(frb.pi_cost("\n".join(json.dumps(e) for e in ev) + "\nnot json"), 0.75)
        c = fb.cost_of({"usage_requests": [["reviewer", "free", 1000000, 0, 0, 0]],
                        "usage_by_role_model": {"reviewer": {"free": {"cost": 0.75}}}}, PRICES)
        self.assertAlmostEqual(c["usd"], 0.75)
        self.assertEqual(c["cost_source"], "pi")


if __name__ == "__main__":
    unittest.main()
