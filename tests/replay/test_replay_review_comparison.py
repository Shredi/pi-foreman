"""Capture real outgoing Pi requests with a fake provider and isolated recording barrier."""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from driver import wait_until
from test_replay import ReplayCase
from test_replay_ceremony_gate import events
from test_replay_diff_facts import git

LAG = Path(__file__).with_name("review_comparison_lag.ts")
FIRST = "synthetic first fault"
SECOND = "synthetic distinct fault"
COMPARISON = "Review comparison — checkout"


def tool(name, **args):
    return {"tools": [{"name": name, "arguments": args}]}


def reviewer(n):
    return tool("subagent", agent="reviewer", task=f"[[replay:cmp-child-{n}]] review variation {n}")


def fixture(held):
    return {
        "foreman": {
            "cmp-prepare": [tool("foreman_triage", tier="standard", reason="synthetic review evidence"),
                            tool("write", path=".workflow/LEDGER-compare.md", content="# Review comparison\n\n- [ ] 1. Sample review\n"),
                            {"text": "Prepared."}],
            "cmp-start": [reviewer(1), reviewer(2), {"text": "Both reviews complete."}] if held else [reviewer(1), {"text": "First review detached."}],
            "cmp-notice-1": [reviewer(2), {"text": "Second review detached."}],
            "cmp-notice-2": [{"text": "Second verdict seen."}],
            "cmp-reliable": [{"text": "Next prompt."}],
        },
        "*": {
            f"cmp-child-{n}": [tool("review_verdict", verdict="fail", findings=[{"kind": "defect", "file": "a.ts", "line": n, "class": "race", "text": text}]),
                               {"text": f"[[replay:cmp-notice-{n}]] comparison-result-{n}"}]
            for n, text in ((1, FIRST), (2, SECOND))
        },
    }


def requests(log):
    if not log.is_file():
        return []
    # The writer may be appending the last line while we poll.
    return [json.loads(line) for line in log.read_bytes().split(b"\n")[:-1]]


def contains(req, word):
    return any(word in json.dumps(message.get("content", ""), ensure_ascii=False) for message in req)


class TestReviewComparison(ReplayCase):
    def test_direct_and_detached_verdict_requests_with_delayed_ordinary_recording(self):
        for mode in ("block", "detach"):
            with self.subTest(mode=mode):
                rig = self.rig(f"comparison-{mode}", fixture(mode == "block"), config={"ceremony": {
                    "launchWait": mode, "reviewPerRevision": False,
                }})
                git(rig.project, "commit", "-q", "--allow-empty", "-m", "comparison seed")
                git(rig.project, "checkout", "-q", "-b", "comparison")
                log = rig.root / "requests.jsonl"
                turns = rig.root / "turns.jsonl"
                release = rig.root / "release-recording"
                pi = rig.start(extra_args=("-e", str(LAG)), env={
                    "FOREMAN_FAKE_REQUESTS": str(log),
                    "FOREMAN_REPLAY_COMPARISON_RELEASE": str(release),
                    "FOREMAN_REPLAY_TURN_LOG": str(turns),
                })
                sid = pi.session_id()
                pi.prompt("[[replay:cmp-prepare]] prepare review", timeout=60)
                pi.send({"id": pi.next_id(), "type": "prompt", "message": "[[replay:cmp-start]] take two reviews", "streamingBehavior": "followUp"})

                def first_verdict():
                    for i, req in enumerate(requests(log)):
                        if contains(req, "comparison-result-2"):
                            return i, req
                    return None

                try:
                    wait_until(lambda: release.with_suffix(".held").is_file(), timeout=120)
                    index, earlier = wait_until(first_verdict, timeout=15)
                    self.assertFalse(contains(earlier, COMPARISON), "the verdict request preceded recording")
                    carriers = [m for m in earlier if contains([m], "comparison-result-2")]
                    self.assertTrue(any(m.get("role") == "toolResult" for m in carriers) if mode == "block"
                                    else any(m.get("role") in ("custom", "user") for m in carriers), carriers)
                finally:
                    release.write_text("1", "utf-8")
                wait_until(lambda: len(events(rig, sid, "review_recorded")) == 2, timeout=60)
                pi.drain(1)
                pi.prompt("[[replay:cmp-reliable]] next reliable request", timeout=60)
                captured = requests(log)
                # Count requests from right after `earlier` (captured before `release` was written) through `cmp-reliable`:
                # if sendMessage used triggerTurn:true, either steer (if still streaming) or _startRun (if idle) emits an
                # extra request here before `cmp-reliable`.
                after_verdict = captured[index + 1:]
                self.assertEqual(len(after_verdict), 1, f"expected only cmp-reliable after recording, got {len(after_verdict)} requests")
                [reliable] = after_verdict
                self.assertTrue(contains(reliable, "next reliable request"), reliable)
                turn_starts = requests(turns)
                self.assertTrue(any(t.get("messageType") == "user" for t in turn_starts), turn_starts)
                self.assertFalse(any(t.get("customType") == "pi-foreman-review-comparison" for t in turn_starts), turn_starts)
                hint = [m for m in reliable if contains([m], COMPARISON)]
                self.assertEqual(len(hint), 1)
                self.assertTrue(contains(hint, FIRST) and contains(hint, SECOND), hint)
                self.assertEqual(reliable[:len(earlier)], earlier, "the comparison must append, not mutate the verdict request prefix")
                pi.close()
