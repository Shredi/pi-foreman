import asyncio
import contextlib
import io
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from argparse import Namespace
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import _isolation  # noqa: E402,F401  (agent dir -> temp)
sys.path.insert(0, str(ROOT / "bench"))
import foreman_bench as fb  # noqa: E402
import types  # noqa: E402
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
import wait_session as ws  # noqa: E402

PRESET = {"bench": {"tasks_dir": "tasks", "repeats": 2},
          "rows": [{"id": "R1", "agent": "plain", "provider": "p", "model": "p/main"},
                   {"id": "R2", "agent": "foreman", "provider": "foreman-fake"}]}


def trial(reward=1.0, exc=None, infra=None, tokens=100, calls=3):
    bench = {"counters": {"tokens": {"total": tokens}, "tool_calls": calls, "approvals": 1, "guard_blocks": 0},
             "infra_error": infra, "pi_foreman_commit": "abc", "versions": {"pi": "1.0.0"}}
    return {"trial_name": "t", "verifier_result": None if reward is None else {"rewards": {"reward": reward}},
            "exception_info": {"exception_type": exc} if exc else None,
            "agent_result": {"metadata": {"bench": bench}},
            "agent_execution": {"started_at": "2026-10-04T06:00:00.000000Z", "finished_at": "2026-10-04T06:00:10.000000Z"}}


class BenchTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        for t in ("alpha", "beta"):
            (self.root / "tasks" / t).mkdir(parents=True)
            (self.root / "tasks" / t / "task.toml").write_text("")
        (self.root / "tasks" / "notes").mkdir()  # no task.toml: not a task
        self.preset = self.root / "preset.json"
        self.preset.write_text(json.dumps(PRESET))
        self.jobs = self.root / "jobs"

    def job(self, name, rec):
        d = self.jobs / name / "trial-1"
        d.mkdir(parents=True)
        (d / "result.json").write_text(json.dumps(rec))

    def args(self, **kw):
        base = dict(preset=str(self.preset), tasks=None, jobs_dir=str(self.jobs), rows=None, task=None, repeats=None,
                    harbor="harbor", dry_run=False, token_cap=None, setup_only=False)
        base.update(kw)
        return Namespace(**base)

    def test_command_and_env(self):
        cmd = fb.harbor_command(PRESET["rows"][1], Path("/t/alpha"), "/p.json", Path("/j"), "R2__alpha__r1__x")
        self.assertEqual(cmd[:6], ["harbor", "run", "-p", str(Path("/t/alpha")), "-a", "bench.harbor_agent:ForemanPi"])
        self.assertIn("foreman-fake/foreman", cmd)
        self.assertIn("row=R2", cmd)
        self.assertNotIn("--upload", cmd)
        self.assertNotIn("--launch", cmd)
        self.assertEqual(fb.harbor_env({"HARBOR_TELEMETRY": "on"})["HARBOR_TELEMETRY"], "off")

    def test_tasks_dir_from_config_or_flag(self):
        preset = fb.load_preset(self.preset)
        self.assertEqual(fb.tasks_dir(preset), (self.root / "tasks").resolve())
        self.assertEqual(fb.tasks_dir(preset, str(self.root)), self.root.resolve())
        self.assertEqual(len(fb.cells(preset, fb.tasks_dir(preset))), 2 * 2 * 2)

    def test_resume_skips_finished_and_reruns_infra(self):
        self.job("R1__alpha__r1__a", trial())
        self.job("R1__alpha__r2__a", trial(reward=None, exc="ApiOverloadedError"))
        calls = []

        def runner(cmd, env, cwd):
            calls.append(cmd[cmd.index("--job-name") + 1])
            self.job(calls[-1], trial(reward=0.0))

        with contextlib.redirect_stdout(io.StringIO()):
            rc = fb.run(self.args(rows=["R1"], task=["alpha"]), runner=runner)
        self.assertEqual(rc, 0)
        self.assertEqual(len(calls), 1)
        self.assertTrue(calls[0].startswith("R1__alpha__r2__"))
        self.assertEqual(fb.counted(fb.cell_results(self.jobs, "R1__alpha__r2"))["reward"], 0.0)

    def test_usage_limit_stops_run(self):
        calls = []

        def runner(cmd, env, cwd):
            calls.append(cmd[cmd.index("--job-name") + 1])
            self.job(calls[-1], trial(reward=None, exc="ApiUsageLimitError", infra="usage_limit"))

        with contextlib.redirect_stdout(io.StringIO()):
            rc = fb.run(self.args(), runner=runner)
        self.assertEqual(rc, fb.EXIT_USAGE_LIMIT)
        self.assertEqual(len(calls), 1)
        self.assertIsNone(fb.counted(fb.cell_results(self.jobs, calls[0].rsplit("__", 1)[0])))

    def test_table_median_range_and_infra(self):
        self.job("R2__beta__r1__a", trial(tokens=100, calls=2))
        self.job("R2__beta__r2__a", trial(reward=0.0, tokens=300, calls=4))
        self.job("R2__alpha__r1__a", trial(reward=None, exc="ApiUsageLimitError"))
        preset = fb.load_preset(self.preset)
        rows = {(r["row"], r["task"]): r for r in fb.table(preset, fb.tasks_dir(preset), self.jobs)}
        beta = rows[("R2", "beta")]
        self.assertEqual((beta["success"], beta["counted"]), (1, 2))
        self.assertEqual(beta["tokens"], {"median": 200, "min": 100, "max": 300})
        self.assertEqual(beta["wall_seconds"]["median"], 10.0)
        self.assertEqual(beta["meta"]["pi_foreman_commit"], "abc")
        self.assertEqual((rows[("R2", "alpha")]["counted"], rows[("R2", "alpha")]["infra_errors"]), (0, 1))
        self.assertIn("200 [100-300]", fb.format_table(list(rows.values())))

    def write_preset(self, **bench):
        data = json.loads(json.dumps(PRESET))
        data["rows"].append({"id": "RS", "agent": "foreman", "provider": "foreman-fake"})
        data["bench"].update(bench)
        self.preset.write_text(json.dumps(data))
        return fb.load_preset(self.preset)

    def test_repeats_by_task_overrides_the_global_value(self):
        preset = self.write_preset(tasks=["alpha", "beta"], repeats=2, repeats_by_task={"beta": 3})
        ids = [(t, k) for _, t, k, _ in fb.cells(preset, fb.tasks_dir(preset))]
        self.assertEqual(sorted({k for t, k in ids if t == "alpha"}), [1, 2])
        self.assertEqual(sorted({k for t, k in ids if t == "beta"}), [1, 2, 3])
        self.assertEqual({k for t, k in [(t, k) for _, t, k, _ in fb.cells(preset, fb.tasks_dir(preset), repeats=1)]}, {1})

    def test_order_first_then_repeat_task_row(self):
        preset = self.write_preset(tasks=["beta", "alpha"], first={"row": "R2", "task": "alpha"})
        order = [fb.cell_id(r["id"], t, k) for r, t, k, _ in fb.cells(preset, fb.tasks_dir(preset))]
        self.assertEqual(order[:4], ["R2__alpha__r1", "R1__beta__r1", "R2__beta__r1", "RS__beta__r1"])
        self.assertEqual(order[4:7], ["R1__alpha__r1", "R2__alpha__r1", "RS__alpha__r1"])
        self.assertEqual(order[7], "R1__beta__r2")
        self.assertEqual(len(order), 1 + 3 * 2 * 2)
        self.assertEqual(fb.first_summary(preset, fb.tasks_dir(preset), self.jobs)["finished"], False)
        with self.assertRaises(SystemExit):
            fb.cells(self.write_preset(tasks=["gamma"]), self.root / "tasks")

    def test_token_cap_stops_before_next_cell(self):
        self.write_preset(token_cap=250)
        calls = []

        def runner(cmd, env, cwd):
            calls.append(cmd[cmd.index("--job-name") + 1])
            self.job(calls[-1], trial(tokens=100))

        with contextlib.redirect_stdout(io.StringIO()) as out:
            rc = fb.run(self.args(), runner=runner)
        self.assertEqual(rc, fb.EXIT_TOKEN_CAP)
        self.assertEqual(len(calls), 3)  # 100, 200 < 250 -> run; 300 >= 250 -> stop
        self.assertIn("token cap reached (300 of 250", out.getvalue())
        with contextlib.redirect_stdout(io.StringIO()):  # resume: finished cells still count; flag overrides
            self.assertEqual(fb.run(self.args(token_cap=300), runner=runner), fb.EXIT_TOKEN_CAP)
            self.assertEqual(fb.run(self.args(token_cap=10 ** 9, rows=["R1"]), runner=runner), 0)
        self.assertEqual(len(calls), 3 + 3)  # R1 alpha r1 was done; beta r1, alpha r2, beta r2 ran

    def test_two_consecutive_infra_cells_stop(self):
        outcomes = iter([trial(reward=None, exc="AgentAuthenticationError"), trial(), None,
                         trial(reward=None, exc="ApiOverloadedError")])
        calls = []

        def runner(cmd, env, cwd):
            calls.append(cmd[cmd.index("--job-name") + 1])
            rec = next(outcomes)
            if rec is not None:  # None: the job left no trial result
                self.job(calls[-1], rec)

        with contextlib.redirect_stdout(io.StringIO()) as out:
            rc = fb.run(self.args(), runner=runner)
        self.assertEqual(rc, fb.EXIT_INFRA_STREAK)
        self.assertEqual(len(calls), 4)  # infra, ok (resets), no result, infra -> stop
        self.assertIn("2 consecutive infrastructure-error cells", out.getvalue())

    def rpc(self, name, assistant):
        """rpc.jsonl shaped like the waiter's log of a real cell (made-up content)."""
        d = self.jobs / name / "trial-1" / "agent"
        d.mkdir(parents=True, exist_ok=True)
        recs = [{"type": "response", "id": "bench-prompt", "command": "prompt", "success": True}, {"type": "agent_start"},
                {"type": "turn_start"},
                {"type": "message_start", "message": {"role": "user", "content": [{"type": "text", "text": "task"}],
                                                      "timestamp": 1}},
                {"type": "message_end", "message": {"role": "user", "content": [{"type": "text", "text": "task"}],
                                                    "timestamp": 1}}]
        if assistant:
            recs += [{"type": t, "message": dict(assistant, role="assistant", timestamp=2)}
                     for t in ("message_start", "message_end", "turn_end")]
        recs += [{"type": "agent_end", "messages": []}, {"type": "agent_settled"}]
        (d / "rpc.jsonl").write_text("".join(json.dumps(r) + "\n" for r in recs))

    def test_failed_first_turn_and_zero_tokens_are_infra_and_stop(self):
        bridge_err = {"content": [], "provider": "claude-bridge", "model": "claude-x", "stopReason": "error",
                      "errorMessage": "Claude Code process exited with code 1. stderr: refused",
                      "usage": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0}}
        ok = {"content": [{"type": "text", "text": "done"}], "stopReason": "stop", "usage": {"input": 10, "output": 5}}
        self.job("R1__alpha__r1__a", trial(reward=0.0, tokens=0))
        self.rpc("R1__alpha__r1__a", bridge_err)
        self.job("R1__alpha__r2__a", trial(reward=0.0, tokens=15))
        self.rpc("R1__alpha__r2__a", None)
        self.job("R1__beta__r1__a", trial(reward=0.0, tokens=0))  # no rpc.jsonl: zero tokens alone
        self.job("R1__beta__r2__a", trial(reward=0.0, tokens=15))
        self.rpc("R1__beta__r2__a", ok)
        infra = {c: fb.cell_results(self.jobs, c)[0]["infra"] for c in
                 ("R1__alpha__r1", "R1__alpha__r2", "R1__beta__r1", "R1__beta__r2")}
        self.assertEqual(infra, {"R1__alpha__r1": "assistant_error", "R1__alpha__r2": "no_model_turn",
                                 "R1__beta__r1": "zero_tokens", "R1__beta__r2": None})
        calls = []

        def runner(cmd, env, cwd):
            calls.append(cmd[cmd.index("--job-name") + 1])
            self.job(calls[-1], trial(reward=0.0, tokens=0))
            self.rpc(calls[-1], bridge_err)

        with contextlib.redirect_stdout(io.StringIO()) as out:
            rc = fb.run(self.args(rows=["R2"]), runner=runner)
        self.assertEqual(rc, fb.EXIT_INFRA_STREAK)
        self.assertEqual(len(calls), 2)
        self.assertIn("assistant_error", out.getvalue())

    def test_signal_interrupts_cell_and_resume_reruns_it(self):
        calls = []
        clock = iter(range(1000, 2000, 10))

        def runner(cmd, env, cwd):
            calls.append(cmd[cmd.index("--job-name") + 1])
            if len(calls) == 2:
                fb._on_signal(fb.signal.SIGINT, None)  # owner stops the run mid-cell (no child: nothing to forward)
            self.job(calls[-1], trial(reward=1.0))

        with contextlib.redirect_stdout(io.StringIO()) as out:
            rc = fb.run(self.args(rows=["R1"]), runner=runner, now=lambda: next(clock))
        self.assertEqual(rc, fb.EXIT_INTERRUPTED)
        self.assertEqual(len(calls), 2)
        self.assertIn("interrupted", out.getvalue())
        self.assertIn("Resume with the same `run` command", out.getvalue())
        interrupted = calls[1].rsplit("__", 1)[0]
        self.assertTrue((self.jobs / calls[1] / fb.INTERRUPTED_MARK).is_file())
        self.assertIsNone(fb.counted(fb.cell_results(self.jobs, interrupted)))
        with contextlib.redirect_stdout(io.StringIO()):  # resume: the interrupted cell runs again
            self.assertEqual(fb.run(self.args(rows=["R1"]), runner=runner, now=lambda: next(clock)), 0)
        self.assertTrue(calls[2].startswith(interrupted + "__"))

    def test_row_summary_per_tier_and_first_cell_roles(self):
        preset = self.write_preset(first={"row": "R2", "task": "alpha"})

        def rec(reward, opus, sonnet):
            r = trial(reward=reward, tokens=opus + sonnet)
            r["agent_result"]["metadata"]["bench"]["counters"].update(
                tokens_by_model={"b/claude-opus-5-5": {"input": opus, "output": 0},
                                 "b/claude-sonnet-5-5": {"input": sonnet, "output": 0}},
                tokens_by_role={"foreman": {"total": opus}, "builder": {"total": sonnet}})
            return r

        self.job("R2__alpha__r1__a", rec(1.0, 1000, 50))  # the first cell, excluded from the row summary
        self.job("R2__beta__r1__a", rec(1.0, 100, 10))
        self.job("R2__beta__r2__a", rec(0.0, 300, 30))
        tdir = fb.tasks_dir(preset)
        r2 = {r["row"]: r for r in fb.row_summary(preset, tdir, self.jobs)}["R2"]
        self.assertEqual((r2["success"], r2["counted"]), (1, 2))
        self.assertEqual(r2["tokens_by_tier"]["opus"], {"median": 200, "min": 100, "max": 300})
        self.assertEqual(r2["tokens_by_tier"]["sonnet"], {"median": 20, "min": 10, "max": 30})
        first = fb.first_summary(preset, tdir, self.jobs)
        self.assertEqual((first["cell"], first["reward"]), ("R2__alpha__r1", 1.0))
        self.assertEqual(first["tokens_by_role"]["foreman"]["total"], 1000)
        text = fb.format_summary(fb.row_summary(preset, tdir, self.jobs), first)
        self.assertIn("tokens opus", text)
        self.assertIn("200 [100-300]", text)
        self.assertEqual(fb.tier("claude-bridge/claude-fable-5-1"), "fable")
        self.assertEqual(fb.tier("foreman-fake/builder"), "builder")

    def test_cost_view_list_prices_and_warm_share(self):
        preset = self.write_preset()

        def rec(opus, fable, other=None):
            r = trial()
            tbm = {"b/claude-opus-5-5": opus, "b/claude-fable-5-1": fable}
            tbm.update(other or {})
            r["agent_result"]["metadata"]["bench"]["counters"]["tokens_by_model"] = tbm
            return r

        # opus: 1M in, 1M out, 2M read, 1M write -> 4 + 20 + 0.40 + 5 = 29.40 (1h write: 32.40)
        # fable: 1M read only -> 0.25
        self.job("R2__beta__r1__a", rec({"input": 10**6, "output": 10**6, "cacheRead": 2 * 10**6, "cacheWrite": 10**6},
                                        {"cacheRead": 10**6}))
        self.job("R2__beta__r2__a", rec({"cacheWrite": 10**6}, {}, {"b/mystery-1": {"input": 5}}))
        tdir = fb.tasks_dir(preset)
        prices = fb.load_prices()
        self.assertEqual(prices["retrieved"], "2026-10-09")
        c = fb.cost_of(fb.counted(fb.cell_results(self.jobs, "R2__beta__r1")), prices)
        self.assertAlmostEqual(c["usd"], 29.65)
        self.assertAlmostEqual(c["usd_1h"], 32.65)
        self.assertAlmostEqual(c["by_tier"]["opus"], 29.40)
        self.assertAlmostEqual(c["by_tier"]["fable"], 0.25)
        self.assertAlmostEqual(c["read_usd"], 0.65)
        rows = {(r["row"], r["task"]): r for r in fb.table(preset, tdir, self.jobs, prices)}
        cell = rows[("R2", "beta")]["cost"]
        self.assertAlmostEqual(cell["usd"]["max"], 29.65)
        self.assertAlmostEqual(cell["usd"]["min"], 5.0)
        self.assertEqual(cell["warm_share_tokens"]["max"], 0.75)  # 3M read / (3M read + 1M write)
        self.assertEqual(cell["warm_share_tokens"]["min"], 0.0)
        self.assertEqual(cell["unpriced"], ["mystery-1"])
        row = fb.row_summary(preset, tdir, self.jobs, prices)[1]
        self.assertEqual(row["row"], "R2")
        self.assertAlmostEqual(row["cost"]["by_tier"]["fable"]["max"], 0.25)
        self.assertNotIn("cost", fb.table(preset, tdir, self.jobs)[0])  # off unless prices are passed
        text = fb.format_cost(fb.row_summary(preset, tdir, self.jobs, prices), list(rows.values()), prices)
        self.assertIn("list-price equivalent from the price table", text)
        self.assertIn("5-minute rate", text)
        self.assertIn("Not priced", text)
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(fb.main(["table", "--preset", str(self.preset), "--jobs-dir", str(self.jobs), "--cost"]), 0)
        self.assertIn("usd opus", out.getvalue())
        with contextlib.redirect_stdout(io.StringIO()) as out:
            fb.main(["table", "--preset", str(self.preset), "--jobs-dir", str(self.jobs)])
        self.assertNotIn("list-price", out.getvalue())

    def test_waiter_usage_limit_and_active_runs(self):
        err = {"message": {"role": "assistant", "stopReason": "error", "errorMessage": "Claude usage limit reached; resets at 5pm"}}
        self.assertTrue(ws.usage_limit_error(err))
        self.assertIsNone(ws.usage_limit_error({"message": {"role": "assistant", "stopReason": "stop", "errorMessage": "usage limit"}}))
        runs = self.root / "sub" / "async-subagent-runs"
        for name, state in (("a", "complete"), ("b", "running"), ("c", None)):
            (runs / name).mkdir(parents=True)
            if state:
                (runs / name / "status.json").write_text(json.dumps({"state": state}))
        (runs / ".active-runs").mkdir()
        self.assertEqual(sorted(r["runId"] for r in ws.active(ws.async_runs(self.root / "sub"))), ["b", "c"])


    # ---- P3: infra shape, usage log, triage evidence ----
    def logs(self, **files):
        self.nlogs = getattr(self, "nlogs", 0) + 1
        d = self.root / ("agentlogs%d" % self.nlogs)
        for rel, lines in files.items():
            f = d / rel.replace("__", "/")
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_text("\n".join(json.dumps(x) for x in lines) + "\n")
        return d

    def test_cap_seconds_by_task_in_command(self):
        row = PRESET["rows"][1]
        cmd = fb.harbor_command(row, Path("/t/alpha"), "/p.json", Path("/j"), "x", cap_by_task={"alpha": 2400})
        self.assertEqual(cmd[cmd.index("cap_seconds=2400") - 1], "--ak")
        self.assertFalse([c for c in fb.harbor_command(row, Path("/t/beta"), "/p.json", Path("/j"), "x",
                                                        cap_by_task={"alpha": 2400}) if c.startswith("cap_seconds")])

    def test_infra_flag_shape_and_refusal_classification(self):
        err = lambda text: {"type": "message_end", "message": {"role": "assistant", "stopReason": "error", "errorMessage": text}}  # noqa: E731
        ok = {"type": "message_end", "message": {"role": "assistant", "stopReason": "stop", "content": []}}
        clean = ha.classify_infra(self.logs(**{"rpc.jsonl": [ok]}), {}, 10)
        self.assertEqual(clean, {"flag": False, "reason": None, "detail": ""})
        # a refusal after a good first turn is still infra, even though the waiter missed it
        r = ha.classify_infra(self.logs(**{"rpc.jsonl": [ok, err("Safeguards flagged this message")]}), {}, 10)
        self.assertEqual((r["flag"], r["reason"]), (True, "provider_refusal"))
        self.assertIn("Safeguards", r["detail"])
        # the same text on a non-error message is not a refusal
        text = {"type": "message_end", "message": {"role": "assistant", "stopReason": "stop", "content": "flagged this message"}}
        self.assertFalse(ha.classify_infra(self.logs(**{"rpc.jsonl": [text]}), {}, 10)["flag"])
        self.assertEqual(ha.classify_infra(self.logs(**{"rpc.jsonl": [err("boom")]}), {}, 10)["reason"], "assistant_error")
        self.assertEqual(ha.classify_infra(self.logs(), {"infra_error": "usage_limit", "error": "x"}, 0)["reason"], "usage_limit")
        self.assertEqual(ha.classify_infra(self.logs(), {}, 0)["reason"], "zero_tokens")

    def infra_trial(self, reason, detail="d"):
        rec = trial(reward=None)
        rec["agent_result"]["metadata"]["bench"]["infra"] = {"flag": True, "reason": reason, "detail": detail}
        return rec

    def test_refusal_cell_is_rerun_and_listed_without_stopping(self):
        self.job("R1__alpha__r1__a", self.infra_trial("provider_refusal", "x" * 200))
        self.job("R1__alpha__r2__a", trial())
        self.assertEqual(fb.cell_results(self.jobs, "R1__alpha__r1")[0]["infra"], "provider_refusal")
        text = fb.format_infra(fb.infra_cells(fb.load_preset(self.preset), self.root / "tasks", self.jobs))
        self.assertIn("provider_refusal", text)
        self.assertIn("x" * 80, text)
        self.assertNotIn("x" * 81, text)
        calls = []

        def runner(cmd, env, cwd):
            calls.append(cmd[cmd.index("--job-name") + 1])
            self.job(calls[-1], self.infra_trial("provider_refusal") if len(calls) == 1 else trial())

        with contextlib.redirect_stdout(io.StringIO()):
            rc = fb.run(self.args(rows=["R1"], task=["alpha"]), runner=runner)
        self.assertEqual(rc, 0)  # refusal does not stop the run
        self.assertEqual(len(calls), 1)
        self.assertTrue(calls[0].startswith("R1__alpha__r1__"))

    def test_table_lists_infra_cells_and_new_columns(self):
        self.job("R2__beta__r1__a", self.infra_trial("zero_tokens", "none"))
        self.job("R2__beta__r2__a", trial())
        preset = fb.load_preset(self.preset)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            fb.main(["table", "--preset", str(self.preset), "--jobs-dir", str(self.jobs)])
        text = out.getvalue()
        self.assertIn("Infra cells", text)
        self.assertIn("R2__beta__r1  zero_tokens  none", text)
        self.assertIn("guard blocks  tier  launches  revisions  asks_denied  gate_blocks", text)
        rows = fb.table(preset, fb.tasks_dir(preset), self.jobs)
        self.assertEqual([r for r in rows if r["row"] == "R2" and r["task"] == "beta"][0]["counted"], 1)

    def test_usage_log_parse_and_delta(self):
        line = lambda role, model, i: {"role": role, "model": model, "input": i, "cacheRead": 10, "cacheWrite": 1, "output": 2}  # noqa: E731
        d = self.logs(**{"state__usage__s1.jsonl": [line("foreman", "m1", 5), line("child", "m1", 5), line("builder", "m2", 1)]})
        c = ha.summarize_logs(d)
        self.assertEqual(c["usage_by_role_model"]["child"]["m1"], {"input": 5, "cacheRead": 10, "cacheWrite": 1, "output": 2, "n": 1})
        self.assertEqual(c["usage_log_delta"], 3 * 13 + 11 - 0)
        rec = trial()
        rec["agent_result"]["metadata"]["bench"]["counters"] = c
        self.job("R2__beta__r1__a", rec)
        self.assertEqual(fb.cell_results(self.jobs, "R2__beta__r1")[0]["usage_by_role_model"]["builder"]["m2"]["n"], 1)

    def test_cost_per_role_block(self):
        r = trial()
        r["agent_result"]["metadata"]["bench"]["counters"].update(
            tokens_by_model={"b/claude-opus-5-5": {"input": 10**6, "cacheRead": 0, "cacheWrite": 0, "output": 0}},
            usage_by_role_model={"builder": {"claude-opus-5-5": {"input": 10**6, "cacheRead": 0, "cacheWrite": 0, "output": 0, "n": 1}},
                                 "child": {"mystery": {"input": 1, "cacheRead": 0, "cacheWrite": 0, "output": 0, "n": 1}}})
        self.job("R2__beta__r1__a", r)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            fb.main(["table", "--preset", str(self.preset), "--jobs-dir", str(self.jobs), "--cost"])
        self.assertIn("cost per role", out.getvalue())
        self.assertIn("$4.00", out.getvalue())
        self.assertIn("mystery", out.getvalue())

    def test_triage_counters_from_trace(self):
        ev = lambda **k: k  # noqa: E731
        d = self.logs(**{"state__trace-s1.jsonl": [
            ev(event="tier", tier="light"), ev(event="triage", tier="standard", decision="refused"),
            ev(event="triage", tier="deep", decision="recorded"), ev(event="role_launch", role="explorer"),
            ev(event="role_launch", role="explorer"), ev(event="role_launch", role="builder"),
            ev(event="revision", role="builder", decision="revision"), ev(event="revision", role="builder", decision="strong-relaunch"),
            ev(event="revision", role="builder", decision="blocked"), ev(event="triage_gate", decision="blocked"),
            ev(event="review", decision="allow"), ev(event="review", decision="allow"), ev(event="review", decision="deny")]})
        t = ha.summarize_logs(d)["triage"]
        self.assertEqual((t["tier"], t["revisions"], t["gate_blocks"]), ("deep", 2, 1))
        self.assertEqual(t["launches"], {"explorer": 2, "builder": 1})
        self.assertEqual(t["asks_reviewed"], {"allow": 2, "deny": 1})
        self.assertEqual(ha.summarize_logs(self.logs(**{"state__trace-s2.jsonl": [ev(event="ask")]}))["triage"]["tier"], "untriaged")
        rec = trial()
        rec["agent_result"]["metadata"]["bench"].update(counters=dict(ha.summarize_logs(d), tokens={"total": 100}), asks_denied=[{"method": "confirm"}])
        self.job("R2__beta__r1__a", rec)
        row = [r for r in fb.table(fb.load_preset(self.preset), self.root / "tasks", self.jobs) if r["row"] == "R2" and r["task"] == "beta"][0]
        self.assertEqual((row["tier"], row["launches"]["median"], row["asks_denied"]["median"]), ("deep", 3, 1))

    def test_poll_bash_and_ceremony_incomplete_from_trace(self):
        d = self.logs(**{"state__trace-s1.jsonl": [
            {"event": "role_result", "role": "builder", "pollBash": 2}, {"event": "turn", "pollBash": 3},
            {"event": "ceremony_incomplete", "missing": "review"}, {"event": "ceremony_incomplete", "missing": "tests"}]})
        t = ha.summarize_logs(d)["triage"]
        self.assertEqual((t["pollBash"], t["ceremony_incomplete"]), (5, 2))

    def test_rereviews_and_orient_lines_from_trace(self):
        d = self.logs(**{"state__trace-s1.jsonl": [
            {"event": "rereview", "role": "reviewer", "after": "fail"}, {"event": "rereview", "role": "senior-reviewer", "after": "revision"},
            {"event": "orientation", "lines": 42}]})
        t = ha.summarize_logs(d)["triage"]
        self.assertEqual((t["rereviews"], t["orient_lines"]), (2, 42))
        t = ha.summarize_logs(self.logs(**{"state__trace-s1.jsonl": [{"event": "turn"}]}))["triage"]
        self.assertEqual((t["rereviews"], t["orient_lines"]), (0, 0))

    def test_ledger_calls_denies_counted_foreman_only(self):
        d = self.logs(**{"state__trace-f1.jsonl": [
            {"event": "session_start", "role": "foreman", "tier": "standard"},
            {"event": "ledger_call", "kind": "bash", "allowed": True}, {"event": "ledger_call", "kind": "bash", "allowed": False},
            {"event": "ask", "decision": "deny"}],
            "state__trace-c1.jsonl": [{"event": "session_start", "role": "child"}, {"event": "ledger_call", "kind": "bash", "allowed": False}]})
        t = ha.summarize_logs(d)["triage"]
        self.assertEqual((t["ledger_calls"], t["ledger_denies"]), (2, 1))

    def test_dup_reviews_second_opinions_stop_hold_counted(self):
        d = self.logs(**{"state__trace-s1.jsonl": [
            {"event": "review_dup_refused", "agent": "reviewer"}, {"event": "review_dup_refused", "agent": "reviewer"},
            {"event": "review_second_opinion", "agent": "senior-reviewer"}, {"event": "stop_hold", "decision": "continue"}]})
        t = ha.summarize_logs(d)["triage"]
        self.assertEqual((t["dup_reviews"], t["second_opinions"], t["stop_hold"]), (2, 1, 1))

    def test_tier_from_foreman_trace_only(self):
        d = self.logs(**{"state__trace-f1.jsonl": [{"event": "session_start", "role": "foreman"}, {"event": "tier", "tier": "heavy"}],
                         "state__trace-g1.jsonl": [{"event": "session_start", "role": "child"}, {"event": "tier", "tier": "trivial"},
                                                   {"event": "triage", "decision": "recorded", "tier": "trivial"}]})
        self.assertEqual(ha.summarize_logs(d)["triage"]["tier"], "heavy")
        d = self.logs(**{"state__trace-g1.jsonl": [{"event": "session_start", "role": "child"}, {"event": "tier", "tier": "trivial"}]})
        self.assertEqual(ha.summarize_logs(d)["triage"]["tier"], "untriaged")

    def test_new_columns_aggregated(self):
        for name in ("ledger_denies", "ledger_calls", "dup_reviews", "second_opinions", "stop_hold"):
            self.assertEqual(fb._triage_stats([{"triage": {"tier": "x", name: 3}}])[name]["median"], 3)

    def test_edit_and_pr_refusals_counted_and_foreman_edits_config(self):
        d = self.logs(**{"state__trace-s1.jsonl": [
            {"event": "foreman_edit_refused", "mode": "scratchpad", "kind": "write"},
            {"event": "foreman_edit_refused", "mode": "scratchpad", "kind": "shell"}, {"event": "pr_refused", "reason": "no_review"}]})
        t = ha.summarize_logs(d)["triage"]
        self.assertEqual((t["foreman_edit_refused"], t["pr_refused"]), (2, 1))
        row = {"provider": "p", "roles": {}, "foreman_edits": "scratchpad"}
        self.assertEqual(ws.foreman_config(row)["ceremony"], {"foremanEdits": "scratchpad"})
        self.assertNotIn("ceremony", ws.foreman_config(dict(row, foreman_edits=None)))

    def test_checkpoint_auto_counts_only_rig_approvals(self):
        d = self.logs(**{"state__trace-s1.jsonl": [
            {"event": "checkpoint", "decision": "approve", "by": "rig", "tier": "heavy"},
            {"event": "checkpoint", "decision": "approve", "by": "user", "tier": "heavy"},
            {"event": "checkpoint", "decision": "pending", "by": "rig", "tier": "heavy"},
            {"event": "checkpoint", "decision": "reject", "by": "rig", "tier": "heavy"}]})
        self.assertEqual(ha.summarize_logs(d)["triage"]["checkpoint_auto"], 1)

    def test_frugality_counters_from_trace_and_foreman_session(self):
        msg = lambda calls, usage=True: {"type": "message", "message": dict(  # noqa: E731
            {"role": "assistant", "content": [{"type": "toolCall", "name": n, "arguments": a} for n, a in calls]},
            **({"usage": {"input": 1}} if usage else {}))}
        foreman = [msg([]), msg([("bg_wait", {})]), msg([("subagent", {"action": "status"}), ("bg_wait", {})]),
                   msg([("subagent", {"action": "launch"})]), msg([("bash", {}), ("codemode", {})]), msg([], usage=False)]
        child = [{"type": "session_info", "name": "subagent-builder-%s-0001-x" % ("a" * 8)}, msg([]), msg([("bg_wait", {})])]
        d = self.logs(**{"sessions__w__f.jsonl": foreman, "sessions__w__c.jsonl": child, "state__trace-s1.jsonl": [
            {"event": "read_budget", "phase": "pre", "count": 4, "action": "deny"}, {"event": "read_budget", "action": "warn"},
            {"event": "read_budget", "action": "remind"},
            {"event": "recheck_budget", "count": 2, "action": "deny"}, {"event": "finish_refused"},
            {"event": "launch_wait", "runId": "r", "outcome": "done", "ms": 5}, {"event": "launch_wait", "outcome": "timeout"}]})
        t = ha.summarize_logs(d)["triage"]
        self.assertEqual((t["wait_turns"], t["text_only_turns"], t["codemode_turns"]), (2, 1, 1))
        self.assertEqual((t["read_blocks"], t["recheck_blocks"], t["finish_refused"], t["launch_waits"]), (2, 1, 1, 2))
        rec = trial()
        rec["agent_result"]["metadata"]["bench"]["counters"] = dict(ha.summarize_logs(d), tokens={"total": 1})
        self.job("R2__beta__r1__a", rec)
        row = [r for r in fb.table(fb.load_preset(self.preset), self.root / "tasks", self.jobs) if r["row"] == "R2" and r["task"] == "beta"][0]
        self.assertEqual((row["read_blocks"]["median"], row["wait_turns"]["median"]), (2, 2))
        self.assertIn("read_blocks", fb.format_table([row]))

    def test_frugality_row_keys_forwarded_to_ceremony(self):
        row = {"provider": "p", "roles": {}, "foreman_reads": {"a": 1}, "recheck_budget": 2, "launch_wait": {"b": 3}, "dedupe_notify": True}
        self.assertEqual(ws.foreman_config(row)["ceremony"],
                         {"foremanReads": {"a": 1}, "recheckBudget": 2, "launchWait": {"b": 3}, "dedupeNotify": True})

    def test_user_config_deep_merged_with_row_keys(self):
        row = {"provider": "p", "roles": {}, "foreman_reads": {"a": 1},
               "user_config": {"ceremony": {"ledgerHelper": "off", "reviewPerRevision": False}}}
        self.assertEqual(ws.foreman_config(row)["ceremony"],
                         {"foremanReads": {"a": 1}, "ledgerHelper": "off", "reviewPerRevision": False})

    def test_settled_cost_sums_usage_log_else_prices_tokens(self):
        line = lambda c: {"role": "foreman", "model": "p/claude-opus-5-5", "input": 1000000, "cacheRead": 0, "cacheWrite": 0, "output": 0, "cost": {"total": c}}  # noqa: E731
        d = self.logs(**{"state__usage__s1.jsonl": [line(0.5), line(0.25)]})
        self.assertAlmostEqual(ha.settled_cost(d, ha.summarize_logs(d)), 0.75)
        d = self.logs(**{"state__usage__s1.jsonl": [line(0)]})
        c = dict(ha.summarize_logs(d), tokens={"total": 1000000}, tokens_by_model={"p/claude-opus-5-5": {"input": 1000000}})
        self.assertAlmostEqual(ha.settled_cost(d, c), 4.0)  # 1 MTok input at the opus list price

    def test_2a_style_job_without_new_files_still_tabulates(self):
        self.job("R2__beta__r1__a", trial())
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(fb.main(["table", "--preset", str(self.preset), "--jobs-dir", str(self.jobs), "--cost"]), 0)
        self.assertNotIn("Infra cells", out.getvalue())


    def test_old_job_dir_with_refusal_in_logs_is_infra(self):
        d = self.jobs / "R1__alpha__r1__a"
        self.job("R1__alpha__r1__a", trial())
        agent = d / "trial-1" / "agent"
        agent.mkdir()
        (agent / "rpc.jsonl").write_text("\n".join(json.dumps(x) for x in (
            {"type": "message_end", "message": {"role": "assistant", "stopReason": "stop", "content": []}},
            {"type": "message_end", "message": {"role": "assistant", "stopReason": "error",
                                                "errorMessage": "Safeguards flagged this message"}})) + "\n")
        self.assertEqual(fb.cell_results(self.jobs, "R1__alpha__r1")[0]["infra"], "provider_refusal")

    def test_per_row_summary_has_triage_columns(self):
        rec = trial()
        rec["agent_result"]["metadata"]["bench"]["counters"]["triage"] = {
            "tier": "deep", "launches": {"builder": 2}, "revisions": 1, "gate_blocks": 0, "asks_reviewed": {}}
        self.job("R2__beta__r1__a", rec)
        preset = fb.load_preset(self.preset)
        summ = fb.row_summary(preset, fb.tasks_dir(preset), self.jobs)
        text = fb.format_summary(summ)
        self.assertIn("guard blocks  tier  launches  revisions  asks_denied  gate_blocks", text)
        self.assertEqual([r for r in summ if r["row"] == "R2"][0]["tier"], "deep")


    # ---- frugal-roles bench: long-context tier, post steps, autoreview, retro findings ----
    def test_long_context_tier_is_applied_per_request_else_flat_with_tier_approx(self):
        prices = fb.load_prices()
        hk = "claude-haiku-5-5"
        small, big = ["main", hk, 50000, 0, 0, 1000000], ["main", hk, 90000, 20000, 0, 0]  # big: 110k prompt
        rec = {"usage_by_model": {hk: {"input": 140000, "cacheRead": 20000, "cacheWrite": 0, "output": 1000000}},
               "usage_requests": [small, big]}
        c = fb.cost_of(rec, prices)
        # small: 50k*0.10 + 1M*0.50 = 0.505; big (long tier): 90k*0.50 + 20k*0.05 = 0.046
        self.assertAlmostEqual(c["usd"], 0.505 + 0.046)
        self.assertFalse(c["tier_approx"])
        flat = fb.cost_of({"usage_by_model": rec["usage_by_model"]}, prices)
        self.assertTrue(flat["tier_approx"])
        self.assertAlmostEqual(flat["usd"], 140000 * 0.10 / 1e6 + 20000 * 0.01 / 1e6 + 0.5)
        self.assertFalse(fb.cost_of({"usage_by_model": {"claude-sonnet-5-5": {"input": 1, "cacheRead": 0, "cacheWrite": 0, "output": 0}}},
                                    prices)["tier_approx"])  # no long-context tier on Sonnet 5.5

    def test_post_steps_usage_is_excluded_from_tokens_and_summed_as_retro(self):
        line = lambda ts, n: {"ts": ts, "role": "foreman", "model": "claude-haiku-5-5", "kind": "foreman", "foremanSession": "s",  # noqa: E731
                              "input": n, "cacheRead": 0, "cacheWrite": 7, "output": 0, "cost": {"total": 1.0}}
        d = self.logs(**{"state__usage__s.jsonl": [line("2026-10-09T09:59:00.000Z", 100), line("2026-10-09T10:05:00.000Z", 40)],
                         "state__bench-post-marker.json": [{"ms": 1791540000000}]})
        self.assertEqual(ha.post_marker_ms(d), 1791540000000.0)  # 2026-10-09T10:00:00Z
        c = ha.summarize_logs(d)
        self.assertEqual(c["usage_by_role_model"]["foreman"]["claude-haiku-5-5"]["input"], 100)
        self.assertEqual(c["retro"]["tokens"], 47)
        self.assertAlmostEqual(ha.usage_log_cost(d), 1.0)
        self.assertEqual(c["cache_write_per_launch"], 7)
        rec = {"usage_by_model": {"claude-haiku-5-5": {"input": 100, "cacheRead": 0, "cacheWrite": 7, "output": 0}},
               "usage_requests": c["usage_requests"], "retro": c["retro"]}
        cost = fb.cost_of(rec, fb.load_prices())
        self.assertAlmostEqual(cost["retro_usd"], 40 * 0.10 / 1e6 + 7 * 0.125 / 1e6)
        self.assertAlmostEqual(cost["usd"], 100 * 0.10 / 1e6 + 7 * 0.125 / 1e6)

    def test_kind_retro_usage_lines_change_no_column(self):
        line = {"ts": "2026-10-09T09:59:00.000Z", "role": "foreman", "model": "claude-haiku-5-5", "kind": "foreman", "foremanSession": "s",
                "input": 100, "cacheRead": 0, "cacheWrite": 7, "output": 3, "cost": {"total": 1.0}}
        extra = dict(line, kind="retro", input=9000, output=900, cost={"total": 5.0}, ts="2026-10-09T10:05:00.000Z")
        marker = {"state__bench-post-marker.json": [{"ms": 1791540000000}]}
        base = self.logs(**dict(marker, **{"state__usage__s.jsonl": [line]}))
        both = self.logs(**dict(marker, **{"state__usage__s.jsonl": [line, extra, dict(extra, ts="2026-10-09T09:58:00.000Z")]}))
        self.assertEqual(ha.usage_by_role_model(both), ha.usage_by_role_model(base))
        self.assertEqual(ha.usage_requests(both), ha.usage_requests(base))
        self.assertEqual(ha.usage_log_cost(both), ha.usage_log_cost(base))
        cb, cx = ha.summarize_logs(base), ha.summarize_logs(both)
        self.assertEqual(ha.settled_cost(both, cx), ha.settled_cost(base, cb))
        self.assertEqual(cx["usage_by_role_model"], cb["usage_by_role_model"])
        self.assertNotIn("retro", cx)

    def test_wall_split_comes_from_the_waiter_times_and_the_post_marker(self):
        rec = trial()
        rec["agent_result"]["metadata"]["bench"].update({"waiter_start_ms": 1_000_000, "waiter_end_ms": 1_090_000})
        self.job("R2__alpha__r1__x", rec)
        marker = self.jobs / "R2__alpha__r1__x" / "trial-1" / "agent" / "state"
        marker.mkdir(parents=True)
        (marker / "bench-post-marker.json").write_text(json.dumps({"ms": 1_060_000}))
        self.job("R2__alpha__r2__x", trial())  # no marker: no split
        preset = fb.load_preset(self.preset)
        row = [r for r in fb.table(preset, fb.tasks_dir(preset), self.jobs) if r["row"] == "R2" and r["task"] == "alpha"][0]
        self.assertEqual((row["wall_task_s"]["median"], row["wall_post_s"]["median"]), (60.0, 30.0))
        self.assertIn("wall post s", fb.format_table([row]))

    def test_autoreview_and_frugal_counters_reach_the_table(self):
        c = {"tokens": {"total": 10}, "tokens_by_model": {}, "tool_calls": 1,
             "usage_by_role_model": {"foreman": {"claude-haiku-5-5": {"input": 5, "cacheRead": 0, "cacheWrite": 0, "output": 0, "n": 1}},
                                     "autoreview": {"claude-haiku-5-5": {"input": 20, "cacheRead": 0, "cacheWrite": 0, "output": 4, "n": 3}}},
             "retro": {"tokens": 99, "requests": []}, "cache_write_per_launch": 5000,
             "triage": {"tier": "standard", "launches": {}, "asks_reviewed": {"allow": 2, "defer": 1, "error": 1, "sed-read": 5, "child": 3}, "rung_up": 2,
                        "child_read_warn": 1, "child_read_deny": 3, "review_defer_headless": 4, "child_turn_cap": 2, "launch_refused": 1},
             "thinking_by_role": {"builder": ["low"]}}
        rec = trial()
        rec["agent_result"]["metadata"]["bench"]["counters"] = c
        self.job("R2__alpha__r1__x", rec)
        preset = fb.load_preset(self.preset)
        row = [r for r in fb.table(preset, fb.tasks_dir(preset), self.jobs) if r["row"] == "R2" and r["task"] == "alpha"][0]
        self.assertEqual((row["autoreview_tokens"]["median"], row["autoreview_calls"]["median"]), (24, 3))
        self.assertEqual((row["autoreview_defer_share"]["median"], row["retro_tokens"]["median"]), (0.25, 99))  # deterministic labels excluded
        self.assertEqual((row["rung_up"]["median"], row["child_read_deny"]["median"], row["review_defer_headless"]["median"]), (2, 3, 4))
        self.assertEqual((row["tier_dist"], row["cache_write_per_launch"]["median"]), ({"standard": 1}, 5000))
        self.assertEqual((row["child_turn_cap"]["median"], row["launch_refused"]["median"], row["thinking_by_role"]), (2, 1, {"builder": ["low"]}))
        text = fb.format_table([row])
        self.assertIn("builder:low", text)
        for col in ("child_turn_cap", "autoreview_tokens", "autoreview_defer_share", "retro_tokens", "rung_up", "child_read_deny", "tier_dist"):
            self.assertIn(col, text)

    def test_retro_findings_aggregated_per_cell_and_bounded(self):
        preset = dict(PRESET, rows=[dict(PRESET["rows"][1], bench={"post_steps": ["retro"]})], bench={"tasks_dir": "tasks", "repeats": 1})
        self.preset.write_text(json.dumps(preset))
        self.job("R2__alpha__r1__x", trial())
        out = self.jobs / "R2__alpha__r1__x" / "trial-1" / "agent" / "state" / "post-steps"
        out.mkdir(parents=True)
        (out / "retro.txt").write_text("A" * 100)
        found = fb.write_retro_findings(fb.load_preset(self.preset), self.root / "tasks", self.jobs)
        text = found.read_text("utf-8")
        self.assertEqual(found, self.jobs / "retro-findings.md")
        self.assertIn("## R2__alpha__r1", text)
        self.assertIn("A" * 100, text)
        self.assertIn("## R2__beta__r1\n(cell not finished)", text)
        self.assertIn("cut at 50", fb.retro_output(self.jobs / "R2__alpha__r1__x", limit=50))
        self.assertIsNone(fb.write_retro_findings(dict(PRESET), self.root / "tasks", self.jobs))  # no post steps: no file


@unittest.skipIf(sys.platform == "win32", "POSIX sh loop")
class RetryAndPrebakedTests(unittest.TestCase):
    def run_retry(self, fail_times, prefix=""):
        d = tempfile.mkdtemp()
        try:
            counter = Path(d, "n")
            fake = ('n=$(cat "%s" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "%s"; [ $n -gt %d ]'
                    % (counter.as_posix(), counter.as_posix(), fail_times))
            code = subprocess.run(["sh", "-c", prefix + ha.retry_sh(fake, pause=0)]).returncode
            return code, int(counter.read_text(encoding="utf-8"))
        finally:
            shutil.rmtree(d, ignore_errors=True)

    def test_retry_sh_succeeds_after_two_failures(self):
        self.assertEqual(self.run_retry(2), (0, 3))
        self.assertEqual(self.run_retry(2, "set -e; "), (0, 3))

    def test_retry_sh_gives_up_after_three_attempts(self):
        code, n = self.run_retry(99)
        self.assertEqual((code != 0, n), (True, 3))
        code, n = self.run_retry(99, "set -e; ")
        self.assertEqual((code != 0, n), (True, 3))

    def test_pi_lock_matches_version_and_prebaked_is_default(self):
        pkg = json.loads((ROOT / "bench" / "pi-lock" / "package.json").read_text("utf-8"))
        lock = json.loads((ROOT / "bench" / "pi-lock" / "package-lock.json").read_text("utf-8"))
        self.assertEqual(pkg["dependencies"], {ha.PI_PACKAGE: ha.PI_VERSION})
        self.assertEqual(lock["packages"]["node_modules/" + ha.PI_PACKAGE]["version"], ha.PI_VERSION)
        self.assertTrue(ha.pi_prebaked({"bench": {}}) and ha.pi_prebaked({}))
        self.assertTrue(ha.pi_prebaked({"bench": {"pi_prebaked": True}}))
        live, baked = ha.pi_install_command(False), ha.pi_install_command(True)
        self.assertIn("npm install -g", live)
        self.assertNotIn("npm ci", live)
        self.assertIn("npm ci", baked)
        self.assertNotIn("npm install -g", baked)
        self.assertTrue(live.endswith("pi --version") and baked.endswith("pi --version"))

    def test_pi_prebaked_false_opts_out_of_the_lock(self):
        self.assertFalse(ha.pi_prebaked({"bench": {"pi_prebaked": False}}))

    def test_smoke_preset_rows_install_pi_from_the_lock(self):
        # A live `npm install -g` resolves pi's caret dependencies at run time: pi 1.1.0 with a later
        # pi-codemode broke every subagent runner's startup (CI bench-smoke, reward 0 at the cap).
        rows = json.loads((ROOT / "bench" / "presets" / "smoke.json").read_text("utf-8"))["rows"]
        self.assertTrue(rows)
        self.assertEqual([r["id"] for r in rows if not ha.pi_prebaked(r)], [])


class FoldPresetTests(unittest.TestCase):
    FOLD = ROOT / "bench" / "presets" / "fold.json"

    def preset(self):
        return fb.load_preset(self.FOLD)

    def test_fold_preset_parses_and_names_existing_tasks(self):
        preset = self.preset()
        tdir = fb.tasks_dir(preset)
        self.assertEqual(preset["bench"]["tasks"], ["m1-recheck", "t1-trivial"])
        self.assertEqual(fb.ordered_tasks(preset, tdir), ["m1-recheck", "t1-trivial"])
        for name in preset["bench"]["tasks"]:
            self.assertTrue((tdir / name / "task.toml").is_file(), name)
        self.assertEqual([r["id"] for r in preset["rows"]], ["fold-a-default", "fold-b-reads24", "fold-c-trivial-bounded", "fold-d-both"])

    def test_fold_row_knobs_map_to_ceremony_keys(self):
        defaults = json.loads((ROOT / "config" / "foreman.defaults.json").read_text("utf-8"))["ceremony"]
        reads = {"before": {"warn": 24}, "after": {"warn": 24}}
        expected = {"fold-a-default": None,
                    "fold-b-reads24": {"foremanReads": reads},
                    "fold-c-trivial-bounded": {"foremanEdits": "bounded", "required": {"trivial": []}},
                    "fold-d-both": {"foremanReads": reads, "foremanEdits": "bounded", "required": {"trivial": []}}}
        for row in self.preset()["rows"]:
            cfg = ws.foreman_config(dict(row, roles={}))
            if expected[row["id"]] is None:
                self.assertNotIn("ceremony", cfg, row["id"])
                continue
            self.assertEqual(cfg["ceremony"], expected[row["id"]], row["id"])
            for key in cfg["ceremony"]:
                self.assertIn(key, defaults, "%s: ceremony.%s is not a known key" % (row["id"], key))
        self.assertIn("trivial", defaults["required"])

    def test_fold_dry_run_lists_eight_cells(self):
        jobs = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, jobs, True)
        args = Namespace(preset=str(self.FOLD), tasks=None, jobs_dir=jobs, rows=None, task=None, repeats=None,
                         harbor="harbor", dry_run=True, token_cap=None, setup_only=False)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(fb.run(args), 0)
        cells = [l for l in out.getvalue().splitlines() if l.startswith("bench: [")]
        self.assertEqual(len(cells), 8, out.getvalue())
        self.assertIn("8 cell(s) in order", out.getvalue())


class TaskImagePythonTests(unittest.TestCase):
    UV_PIN = r"ghcr\.io/astral-sh/uv:(\S+)"

    def test_every_task_image_installs_foreman_python_with_shared_uv_pin(self):
        files = sorted((ROOT / "bench" / "tasks").glob("*/environment/Dockerfile"))
        self.assertTrue(files, "no task Dockerfiles found")
        ref = ROOT / "bench" / "tasks" / "m1-recheck" / "environment" / "Dockerfile"
        ref_pin = re.findall(self.UV_PIN, ref.read_text("utf-8"))
        self.assertTrue(ref_pin, "m1-recheck has no uv image pin")
        for path in files:
            name = path.parents[1].name
            with self.subTest(task=name):
                text = path.read_text("utf-8")
                self.assertIn("ENV PI_FOREMAN_PYTHON=", text)
                self.assertEqual(re.findall(self.UV_PIN, text), ref_pin)


class FakeUploadEnv:
    def __init__(self):
        self.modes = []

    async def upload_file(self, src, remote):
        self.modes.append(stat.S_IMODE(os.stat(src).st_mode))


@unittest.skipIf(os.name == "nt", "POSIX file modes")
class UploadModeTests(unittest.TestCase):
    def test_uploaded_json_and_instruction_are_0644_under_umask_0077(self):
        old = os.umask(0o077)
        self.addCleanup(os.umask, old)
        agent = ha.ForemanPi.__new__(ha.ForemanPi)  # _upload_json uses no instance state
        env = FakeUploadEnv()
        asyncio.run(agent._upload_json(env, {"id": "r1"}, "/tmp/pf-bench/row.json"))
        asyncio.run(agent._upload_json(env, "# task\n", "/tmp/pf-bench/instruction.md"))
        self.assertEqual(env.modes, [0o644, 0o644])



AUTH_ENTRIES = {"a": {"type": "api_key", "key": "sk-aaaa-secret-value-1"},
                "b": {"type": "api_key", "key": "sk-bbbb-secret-value-2"},
                "c": {"type": "api_key", "key": "!op read secret-c"},
                "github-copilot": {"type": "oauth", "refresh": "ghu_refreshtoken_value", "access": "tid=accesstoken_value", "expires": 1},
                "other-oauth": {"type": "oauth", "refresh": "other_refresh_value", "access": "other_access_value", "expires": 1}}


class AnyProviderTest(unittest.TestCase):
    """Bench on any Pi provider: user preset, auth entry copy, prices. Fake provider only, no network."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.auth = self.root / "auth.json"
        self.auth.write_text(json.dumps(AUTH_ENTRIES), "utf-8")
        patch = mock.patch.dict(os.environ, {"FOREMAN_BENCH_AUTH_FILE": str(self.auth)})
        patch.start()
        self.addCleanup(patch.stop)
        for k in ("FOREMAN_BENCH_OAUTH_TOKEN_FILE", "FOREMAN_BENCH_OAUTH_TOKEN"):
            os.environ.pop(k, None)

    def preset_file(self, rows):
        for t in ("alpha",):
            (self.root / "tasks" / t).mkdir(parents=True, exist_ok=True)
            (self.root / "tasks" / t / "task.toml").write_text("")
        path = self.root / "my-preset.json"
        path.write_text(json.dumps({"bench": {"tasks_dir": "tasks", "repeats": 1}, "rows": rows}))
        return path

    def run_main(self, argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = fb.main(argv)
        return code, out.getvalue(), err.getvalue()

    # ---- user configuration
    def test_user_preset_outside_presets_dir_names_the_model_and_roles(self):
        roles = {"foreman": {"model": "github-copilot/claude-opus-5.5", "thinking": "high"}}
        path = self.preset_file([{"id": "U1", "agent": "foreman", "provider": "github-copilot",
                                  "model": "github-copilot/claude-sonnet-5.5", "roles": roles}])
        row = fb.load_preset(path)["rows"][0]
        self.assertEqual(fb.row_model(row), "github-copilot/claude-sonnet-5.5")
        self.assertEqual(row["roles"], roles)
        agent = ha.ForemanPi.__new__(ha.ForemanPi)
        agent.row, agent.fake = dict(row), False
        self.assertFalse(ha.bridge_row(agent.row))

    def test_shipped_copilot_examples_load(self):
        preset = fb.load_preset(ROOT / "bench" / "presets" / "github-copilot-claude.json")
        self.assertTrue(preset["rows"])
        for row in preset["rows"]:
            self.assertEqual(fb.row_providers(row), ["github-copilot"], row["id"])
            self.assertRegex(fb.row_model(row), r"^github-copilot/claude-(opus|sonnet|haiku)-5\.5$")
        cfg = json.loads((ROOT / "bench" / "review-config.github-copilot.json").read_text("utf-8"))
        self.assertEqual(fb.providers_of(cfg["models"]), ["github-copilot"])
        self.assertNotIn("prices", json.dumps(preset))

    # ---- auth entry copy
    @unittest.skipIf(os.name == "nt", "POSIX file modes")
    def test_subset_holds_only_the_named_entry_with_mode_0600(self):
        dest = self.root / "out" / "auth.json"
        copied, missing = fb.write_auth_subset(self.auth, dest, ["a"])
        self.assertEqual((copied, missing), (["a"], []))
        self.assertEqual(json.loads(dest.read_text("utf-8")), {"a": AUTH_ENTRIES["a"]})
        self.assertEqual(stat.S_IMODE(os.stat(dest).st_mode), 0o600)
        old = os.umask(0o000)
        self.addCleanup(os.umask, old)
        dest.unlink()
        fb.write_auth_subset(self.auth, dest, ["a", "b"])
        self.assertEqual(stat.S_IMODE(os.stat(dest).st_mode), 0o600)

    def test_missing_entry_is_reported_without_values_and_writes_nothing(self):
        dest = self.root / "x" / "auth.json"
        self.assertEqual(fb.write_auth_subset(self.auth, dest, ["nope"]), ([], ["nope"]))
        self.assertFalse(dest.exists())
        self.assertEqual(fb.write_auth_subset(self.root / "absent.json", dest, ["a"]), ([], ["a"]))

    def test_command_key_is_refused_unless_allowed_and_never_echoed(self):
        with self.assertRaises(fb.AuthError) as cm:
            fb.pick_auth(self.auth, ["c"], allow_command_keys=False)
        self.assertIn("provider c", str(cm.exception))
        self.assertNotIn("secret-c", str(cm.exception))
        self.assertEqual(list(fb.pick_auth(self.auth, ["c"], allow_command_keys=True)[0]), ["c"])

    def test_oauth_entry_is_copied_for_copilot_and_refused_for_others(self):
        self.assertEqual(list(fb.pick_auth(self.auth, ["github-copilot"])[0]), ["github-copilot"])
        with self.assertRaises(fb.AuthError) as cm:
            fb.pick_auth(self.auth, ["other-oauth"])
        self.assertIn("other-oauth uses an OAuth login that may rotate; use an API key entry", str(cm.exception))
        self.assertNotIn("other_refresh_value", str(cm.exception))

    def test_fake_and_bridge_providers_need_no_entry(self):
        self.assertEqual(fb.auth_providers(["foreman-fake", "foreman-fake-b", "claude-bridge", "a"]), ["a"])

    def test_row_providers_cover_every_model_the_waiter_resolves(self):
        row = {"id": "r", "agent": "foreman", "provider": "p1", "model": "p2/m", "review_model": "p5/rev",
               "roles": {"foreman": {"model": "p3/x"}, "builder": {"model": "p3/y", "strong": {"model": "p4/z"}}}}
        cfg = ws.foreman_config(dict(row, _fake=False))
        block = cfg["providers"]["p1"]
        models = [row["model"], block["review"]["model"]] + [r["model"] for r in block["roles"].values()] + [
            r["strong"]["model"] for r in block["roles"].values() if r.get("strong")]
        self.assertEqual(fb.row_providers(row), sorted({"p1"} | set(fb.providers_of(models))))
        self.assertEqual(fb.row_providers(row), ["p1", "p2", "p3", "p4", "p5"])
        self.assertTrue(fb.uses_bridge(dict(row, review_model="claude-bridge/x")))
        self.assertFalse(fb.uses_bridge(row))

    def test_row_providers_include_every_reviewer_entry(self):
        for model, providers in (("third/r", ["host", "third"]),
                                 (["third/r", "claude-bridge/r"], ["claude-bridge", "host", "third"]),
                                 (["bare", " claude-bridge/r "], ["claude-bridge", "host"])):
            with self.subTest(model=model):
                row = {"provider": "host", "roles": {"reviewer": {"model": model}}}
                self.assertEqual(fb.row_providers(row), providers)

    def test_reviewer_entry_forms_reach_bench_provider_and_config_readers(self):
        forms = json.loads((ROOT / "tests/fixtures/reviewer-entry-forms.json").read_text(encoding="utf-8"))
        for form in forms:
            ref = form["ref"]
            provider = form["base"].split("/", 1)[0]
            for model in (ref, [ref], ["p/control", ref]):
                with self.subTest(model=model):
                    row = {"id": "R1", "agent": "foreman", "provider": "p", "roles": {"reviewer": {"model": model}}}
                    providers = sorted({"p", provider})
                    self.assertEqual(fb.row_providers(row), providers)
                    self.assertEqual(ws.foreman_config(row)["providers"]["p"]["roles"]["reviewer"]["model"], model)
                    self.assertFalse(fb.uses_bridge(row))
                    path = self.preset_file([row])
                    code, _out, err = self.run_main(["run", "--preset", str(path), "--jobs-dir", str(self.root / "jobs"), "--dry-run"])
                    self.assertEqual(code, 2)
                    self.assertIn(f"provider {', '.join(providers)} has no entry", err)

    def test_reviewer_list_preflight_requires_each_non_bridge_provider(self):
        row = {"id": "R1", "agent": "foreman", "provider": "a",
               "roles": {"reviewer": {"model": ["b/m", "later/m", "claude-bridge/r"]}}}
        path = self.preset_file([row])
        args = ["run", "--preset", str(path), "--jobs-dir", str(self.root / "jobs"), "--dry-run"]
        code, out, err = self.run_main(args)
        self.assertEqual(code, 2)
        self.assertIn("bench: provider later has no entry in %s" % self.auth, err)
        self.assertNotIn("bench: [", out)

        self.auth.write_text(json.dumps({**AUTH_ENTRIES, "later": {"type": "api_key", "key": "fixture"}}), "utf-8")
        code, out, err = self.run_main(args)
        self.assertEqual(code, 0, err)
        self.assertIn("bench: [1/1]", out)

    def test_dry_run_with_a_missing_entry_stops_before_any_cell(self):
        path = self.preset_file([{"id": "U1", "agent": "plain", "provider": "nope", "model": "nope/m"}])
        for extra in ([], ["--setup-only"]):
            code, out, err = self.run_main(["run", "--preset", str(path), "--jobs-dir", str(self.root / "jobs"), "--dry-run"] + extra)
            self.assertEqual(code, 2)
            self.assertIn("bench: provider nope has no entry in %s" % self.auth, err)
            self.assertNotIn("bench: [", out)
            self.assertNotIn("sk-aaaa", out + err)

    def test_dry_run_with_the_entry_lists_the_cells(self):
        path = self.preset_file([{"id": "U1", "agent": "plain", "provider": "a", "model": "a/m"}])
        code, out, err = self.run_main(["run", "--preset", str(path), "--jobs-dir", str(self.root / "jobs"), "--dry-run"])
        self.assertEqual(code, 0, err)
        self.assertIn("bench: [1/1]", out)

    def test_fake_rows_need_no_auth_file(self):
        self.auth.unlink()
        path = self.preset_file([{"id": "F1", "agent": "foreman", "provider": "foreman-fake"}])
        code, out, err = self.run_main(["run", "--preset", str(path), "--jobs-dir", str(self.root / "jobs"), "--dry-run"])
        self.assertEqual(code, 0, err)

    # ---- Harbor agent: upload and command line
    def agent(self, row, fake=False):
        logs = self.root / "logs"
        logs.mkdir(exist_ok=True)
        agent = ha.PlainPi.__new__(ha.PlainPi)
        agent.row, agent.fake, agent.driver, agent.setup_only = row, fake, "rpc", False
        agent.environment_logs_dir, agent.logs_dir = logs, logs
        agent.render_instruction = lambda i: i
        agent.cmds, agent.uploads = [], []

        async def exec_as_root(environment, command):
            agent.cmds.append(command)

        async def _exec(environment, cmd, user=None, timeout_sec=None):
            agent.cmds.append(cmd)

        agent.exec_as_root, agent._exec = exec_as_root, _exec
        return agent

    def run_agent(self, agent):
        class Env:
            async def upload_file(env, src, remote):
                agent.uploads.append((remote, Path(src).read_text("utf-8"), stat.S_IMODE(os.stat(src).st_mode)))

        asyncio.run(agent.run("do it", Env(), None))

    def test_run_uploads_only_the_row_providers_and_passes_auth_file(self):
        agent = self.agent({"id": "U1", "provider": "a", "model": "a/m", "agent": "plain"})
        self.run_agent(agent)
        sent = [u for u in agent.uploads if u[0] == ha.R_AUTH]
        self.assertEqual(len(sent), 1)
        self.assertEqual(json.loads(sent[0][1]), {"a": AUTH_ENTRIES["a"]})
        if os.name != "nt":
            self.assertEqual(sent[0][2], 0o600)
        self.assertIn(" --auth-file " + ha.R_AUTH, agent.cmds[-1])
        self.assertNotIn("sk-aaaa", agent.cmds[-1])
        self.assertNotIn(ha.R_SECRET, agent.cmds[-1])  # no bridge token

    def test_token_env_set_uploads_the_bridge_token_only_for_a_bridge_row(self):
        with mock.patch.dict(os.environ, {"FOREMAN_BENCH_OAUTH_TOKEN": "bridge-token-xyz"}):
            other = self.agent({"id": "G1", "provider": "github-copilot", "model": "github-copilot/m", "agent": "plain"})
            self.run_agent(other)
            self.assertEqual([u for u in other.uploads if u[0] == ha.R_SECRET], [])
            self.assertNotIn("--secret-file", other.cmds[-1])
            self.assertNotIn("bridge-token-xyz", json.dumps(other.uploads))
            bridge = self.agent({"id": "B1", "provider": "claude-bridge", "model": "claude-bridge/m", "agent": "plain"})
            self.run_agent(bridge)
            sent = [u for u in bridge.uploads if u[0] == ha.R_SECRET]
            self.assertEqual([u[1] for u in sent], ["bridge-token-xyz"])
            self.assertIn(" --secret-file " + ha.R_SECRET, bridge.cmds[-1])
            self.assertNotIn("bridge-token-xyz", bridge.cmds[-1])

    def test_harbor_uses_bridge_and_auth_from_later_reviewer_entries(self):
        row = {"id": "R1", "agent": "foreman", "provider": "a",
               "roles": {"reviewer": {"model": ["a/m", "b/m", "claude-bridge/r"]}}}
        agent = self.agent(row)
        self.assertTrue(fb.uses_bridge(row))
        self.assertTrue(ha.bridge_row(row))
        self.assertIn(ha.BRIDGE, agent.npm_packages())
        self.run_agent(agent)
        sent = [json.loads(u[1]) for u in agent.uploads if u[0] == ha.R_AUTH]
        self.assertEqual(sent, [{p: AUTH_ENTRIES[p] for p in ("a", "b")}])

    def test_run_without_a_real_provider_passes_no_auth_file(self):
        agent = self.agent({"id": "F1", "provider": "foreman-fake", "model": "foreman-fake/foreman", "agent": "plain"}, fake=True)
        self.run_agent(agent)
        self.assertEqual([u for u in agent.uploads if u[0] == ha.R_AUTH], [])
        self.assertNotIn("--auth-file", agent.cmds[-1])

    def test_run_stops_when_the_entry_is_missing(self):
        agent = self.agent({"id": "U1", "provider": "nope", "model": "nope/m", "agent": "plain"})
        with self.assertRaises(RuntimeError) as cm:
            self.run_agent(agent)
        self.assertIn("provider nope has no entry", str(cm.exception))

    # ---- prices
    def test_user_prices_merge_over_the_shipped_table(self):
        shipped = fb.load_prices()
        known = next(iter(shipped["models"]))
        mine = {"input": 3.0, "output": 15.0, "cache_read": 0.3, "cache_write_5m": 3.75, "cache_write_1h": 6.0}
        user = self.root / "prices.json"
        user.write_text(json.dumps({"models": {"claude-opus-5.5": mine, known: dict(mine, input=999.0)}}), "utf-8")
        merged = fb.load_prices(user)
        self.assertEqual(merged["models"]["claude-opus-5.5"], mine)
        self.assertEqual(merged["models"][known]["input"], 999.0)  # a user entry replaces the shipped entry whole
        self.assertEqual(merged["models"][known]["output"], 15.0)
        for k, v in shipped["models"].items():
            if k != known:
                self.assertEqual(merged["models"][k], v)
        self.assertEqual(fb.load_prices()["models"], shipped["models"])  # the shipped file is not touched
        rec = {"usage_by_model": {"claude-opus-5.5": {"input": 1000000, "output": 0, "cacheRead": 0, "cacheWrite": 0}}}
        self.assertAlmostEqual(fb.cost_of(rec, merged)["usd"], 3.0)
        self.assertEqual(fb.cost_of(rec, merged)["unpriced"], [])

    def test_model_in_neither_table_is_not_priced(self):
        rec = {"usage_by_model": {"mystery-9.9": {"input": 10, "output": 10, "cacheRead": 0, "cacheWrite": 0}}}
        user = self.root / "prices.json"
        user.write_text(json.dumps({"models": {}}), "utf-8")
        prices = fb.load_prices(user)
        self.assertEqual(fb.cost_of(rec, prices)["unpriced"], ["mystery-9.9"])
        summary = [{"row": "R", "cost": fb.cost_stats([rec], prices)}]
        text = fb.format_cost(summary, [], prices)
        self.assertIn("Not priced (left out of the totals): mystery-9.9", text)
        self.assertIn(str(user), text)

    def test_cost_label_does_not_claim_a_subscription(self):
        self.assertNotIn("subscription", fb.COST_LABEL)
        self.assertNotIn("subscription", fb.format_cost([], [], fb.load_prices()))

    def test_price_file_without_models_is_refused(self):
        user = self.root / "bad.json"
        user.write_text("{}", "utf-8")
        with self.assertRaises(SystemExit):
            fb.load_prices(user)


if __name__ == "__main__":
    unittest.main()
