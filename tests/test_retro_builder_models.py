"""Builder model stats from the on-disk inputs of the retro command."""
import contextlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import _isolation  # noqa: F401
import foreman_findings as findings
import foreman_retro as retro

TS = "2026-03-16T00:00:00Z"


def sized(call=None, model="mock/builder:high", risk=None, role="builder", ts=TS):
    return dict(event="launch_sizing", role=role, model=model, callId=call, risk=risk, ts=ts)


def bound(call, run):
    return dict(event="launch_bound", callId=call, runId=run)


def review(run, decision, kind=None):
    return dict(event="review_done", runId="reviewer-run", builderRunId=run, decision=decision, kind=kind)


class BuilderModels(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.agent = Path(tmp.name)
        self.state = self.agent / "pi-foreman" / "state"
        self.state.mkdir(parents=True)

    def write(self, name, *rows):
        trace = self.state / f"trace-{name}.jsonl"
        trace.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")
        return trace

    def cli(self, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(retro.main(["models", "--agent-dir", str(self.agent), *args]), 0)
        return out.getvalue()

    def test_exact_session_local_join_and_first_review_cost_and_risk(self):
        self.write("a", sized("a", risk="design,permission"), sized("b", risk="design"), sized("c", "mock/builder:low"),
                   sized("d"), sized("e", risk="security"), bound("d", "not-reviewed"),
                   review("first", "fail", "shadow"), review("first", "no-verdict"), review("first", "pass"),
                   review("first", "fail"), review("second", "fail"), review("second", "pass"),
                   dict(event="role_result", runId="first", role="builder", cost=0.25),
                   dict(event="role_result", runId="other", role="builder", cost=5),
                   dict(event="role_result", runId="second", role="reviewer", cost=8),
                   dict(event="rung_up", runId="second", role="builder", reason="stuck"),
                   bound("b", "second"), bound("c", "third"), bound("a", "first"), bound("e", "risk-unknown"))
        self.write("b", review("third", "fail"), dict(event="role_result", runId="second", role="builder", cost=9),
                   dict(event="role_result", runId="own", role="builder", cost=0),
                   sized("a", "mock/builder:low"), bound("a", "own"), review("own", "pass"))
        report = json.loads(self.cli("--json", "--since", "2026-03-01", "--source", "panel"))
        self.assertEqual(set(report), {"rows", "timeToClean", "shadows", "builders"})
        self.assertEqual(report["rows"], [])
        self.assertEqual(report["builders"]["rows"], [
            dict(model="mock/builder:high", strongRisk=False, launches=2, stuck=0, ended=0, firstReviewed=1, firstReviewFail=1, usd=None, costed=0),
            dict(model="mock/builder:high", strongRisk=True, launches=2, stuck=0, ended=1, firstReviewed=1, firstReviewFail=0, usd=0.25, costed=1),
            dict(model="mock/builder:low", strongRisk=False, launches=2, stuck=0, ended=1, firstReviewed=1, firstReviewFail=0, usd=0, costed=1),
        ])
        text = self.cli("--since", "2026-03-01")
        self.assertIn("model  rung  reviews", text)
        self.assertIn("builders (since 2026-03-01)", text)
        self.assertIn("mock/builder:high  yes  2  0/1  0/1  $0.2500 (1/2)", text)

    def test_stuck_uses_only_matching_builder_results_and_reports_coverage(self):
        def result(run, **fields):
            return dict(event="role_result", runId=run, **{"role": "builder", **fields})

        self.write("a", sized("a"), sized("b"), sized("c"), sized("d"), sized("e", "mock/other"),
                   bound("a", "stuck"), bound("b", "clean"), bound("c", "missing"), bound("d", "checks"),
                   bound("e", "no-result"), result("checks", cause="checks_failed"), result("stuck", cause="stuck"),
                   result("clean", cost=0), result("missing", role="reviewer", cause="turns"),
                   result("unbound", cause="context"), dict(event="rung_up", runId="missing", reason="stuck"))
        self.write("b", result("missing", cause="turns"))
        report = json.loads(self.cli("--json", "--since", "2026-03-01"))["builders"]
        self.assertEqual([(r["launches"], r["stuck"], r["ended"], r["costed"]) for r in report["rows"]],
                         [(4, 2, 3, 1), (1, 0, 0, 0)])
        text = self.cli("--since", "2026-03-01")
        self.assertIn("mock/builder:high  no  4  2/3  unknown  $0.0000 (1/4)", text)
        self.assertIn("mock/other  no  1  unknown  unknown  unknown", text)

    def test_group_legacy_unbound_and_ambiguous_ids_are_not_joined(self):
        self.write("a", sized(model=None), sized("group"), sized("group"), sized("failed"), sized("orphan"),
                   sized("ambiguous"), sized("ambiguous", role="explorer"), bound("ambiguous", "run"),
                   sized("two-bindings"), bound("two-bindings", "r1"), bound("two-bindings", "r2"),
                   sized("same-run-a"), sized("same-run-b"), bound("same-run-a", "same"), bound("same-run-b", "same"),
                   review("run", "fail"))
        self.write("b", bound("orphan", "elsewhere"))
        report = json.loads(self.cli("--json", "--since", "2026-03-01"))["builders"]
        self.assertEqual(report["rows"], [])
        self.assertEqual(report["notJoined"], 9)
        self.assertIn("not joined: 9", self.cli("--since", "2026-03-01"))

    def test_window_filters_files_before_open_and_skips_noise_before_parsing(self):
        noise = dict(event="tool_pack", reason="do not parse me")
        recent = self.write("recent", noise, sized("recent", ts="2026-03-16T00:00:00Z"), bound("recent", "r"),
                            sized("stale", ts="2026-01-01T00:00:00Z"), bound("stale", "s"))
        with recent.open("a", encoding="utf-8") as fh:
            fh.write('{"event":"role_result",\n')
        old = self.write("old", sized("not opened"))
        os.utime(old, (10, 10))
        read = []
        opened = []
        real_open, real_loads = open, json.loads

        def open_file(file, *args, **kwargs):
            if str(file).endswith(".jsonl"):
                opened.append(Path(file).name)
            return real_open(file, *args, **kwargs)

        def loads(line, *args, **kwargs):
            read.append(line)
            return real_loads(line, *args, **kwargs)

        with mock.patch("builtins.open", side_effect=open_file), mock.patch.object(retro.json, "loads", side_effect=loads):
            text = self.cli("--json", "--since", "2026-03-01")
        report = json.loads(text)["builders"]
        self.assertEqual(report["rows"][0]["launches"], 1)
        self.assertEqual(opened, ["trace-recent.jsonl"])
        self.assertEqual(len(read), 5)
        self.assertFalse(any("do not parse me" in line for line in read))
        self.assertIn("last 30 days (default)", self.cli())

    def test_missing_git_heads_are_batched_without_skipping_available_diffs(self):
        missing, before, after = "a" * 40, "b" * 40, "c" * 40
        heads = [dict(head=h) for h in (missing, before, after)]
        statuses = f"{missing} missing\n{before} commit\n{after} commit\n".encode()
        batch = mock.Mock(returncode=0, stdout=statuses)
        with mock.patch.object(findings.subprocess, "run", return_value=batch) as git_batch, mock.patch.object(findings, "_git", return_value=(0, b"", "")) as git_diff:
            hunks = findings.git_hunks(self.agent, heads)
            self.assertIsNone(hunks(missing, after))
            self.assertEqual(hunks(before, after), {})
        git_batch.assert_called_once()
        self.assertIn("--batch-check", git_batch.call_args.args[0])
        git_diff.assert_called_once_with(self.agent, "-c", "core.quotepath=off", "diff", "-U0", "--no-color", before, after)

    def test_review_table_skips_git_for_filtered_findings_without_losing_context(self):
        old = dict(type="finding", model="mock/a", session="s", runId="old", id="old", head="1", source="live", ts="2026-01-01", file="f.py", line=1)
        current = dict(old, model="mock/b", runId="current", id="current", head="2", ts=TS)
        later = dict(type="review", model="mock/b", session="s", runId="later", head="3", primary=True, verdict="PASS", source="live", ts=TS)
        hunks = mock.Mock(return_value={"f.py": [(1, 1)]})
        rows = findings.models_table([old, current, later], since=findings.parse_since("2026-03-01"), hunks=hunks)["rows"]
        self.assertEqual([(r["model"], r["findings"], r["accepted"]) for r in rows], [("mock/b", 1, 1)])
        hunks.assert_called_once_with("2", "3")


class ReviewerUsageWindows(unittest.TestCase):
    def test_usage_parse_count_is_independent_of_review_count(self):
        timestamps = [f"2026-03-16T00:00:{i:02d}Z" for i in range(60)]
        lines = [dict(ts=ts, role="reviewer", model="mock/reviewer") for ts in timestamps]
        one = dict(type="review", session="s", model="mock/reviewer", ts="2026-03-17", secs=86400)
        for count in (1, 75):
            with mock.patch.object(findings, "parse_ts", wraps=findings.parse_ts) as parse:
                findings.models_table([one] * count, usage=lambda _s: lines)
            usage_parses = [c.args[0] for c in parse.call_args_list if c.args[0] in timestamps]
            self.assertEqual(len(usage_parses), len(timestamps))
            self.assertCountEqual(usage_parses, timestamps)

    def test_usage_window_keeps_original_order_and_review_priority(self):
        def call(ts, charge, **fields):
            return dict(ts=ts, cost={"total": charge}, **{"role": "reviewer", "model": "p/reviewer", **fields})

        def review(start, end, rung, **fields):
            return dict(type="review", session="s", model="p/reviewer:high", rung=rung, startedTs=start, ts=end, **fields)

        a, b, c, d = (f"2026-03-16T00:00:0{i}Z" for i in range(1, 5))
        lines = [call(c, 0.1), call(None, 1), call(a, 0.2), call(b, 0.3), call(c, 0.4), call(d, 0.5),
                 call(b, 1, kind="tool-usage"), call(b, 1, role="builder"), call(b, 1, model="p/other")]
        # The first review claims b and both c lines. The second may take a and d but cannot reclaim b or c.
        cost = findings._reviewer_cost
        with mock.patch.object(findings, "_reviewer_cost", wraps=cost) as priced:
            table = findings.models_table([review(b, c, 0), review(None, d, 1, secs=3), review(d, None, 2)], usage=lambda _s: lines)
        self.assertEqual([c.args[0] for c in priced.call_args_list], [[lines[0], lines[3], lines[4]], [lines[2], lines[5]], []])
        self.assertEqual([row["usd"] for row in table["rows"]], [0.8, 0.7, 0])


if __name__ == "__main__":
    unittest.main()
