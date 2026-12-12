"""PiRpc.prompt waits for an idle session and queues its prompt as a follow-up.

The child is a plain Python process that answers get_state and prompt from a canned scenario, so no Pi CLI is needed.
"""
from __future__ import annotations

import os
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from driver import PiRpc

CODE = r"""
import json, sys, threading
scen = sys.argv[1]
lock = threading.Lock()
settled = threading.Event()
def emit(r):
    with lock:
        sys.stdout.write(json.dumps(r) + "\n")
        sys.stdout.flush()
def run_ends():
    # the busy run ends on its own, 0.3 s after its first get_state: a record, then the settle
    emit({"type": "message_end"})
    emit({"type": "agent_settled"})
    settled.set()
states = 0
for line in sys.stdin:
    c = json.loads(line)
    emit({"type": "echo", "cmd": c})
    if c["type"] == "get_state":
        states += 1
        busy = scen == "busy" and (states == 1 or not settled.is_set())
        compacting = scen == "compact" and states == 1
        emit({"type": "response", "id": c["id"], "success": True, "data": {"isStreaming": busy, "isCompacting": compacting}})
        if scen == "busy" and states == 1:
            timer = threading.Timer(0.3, run_ends)
            timer.daemon = True
            timer.start()
    elif c["type"] == "prompt":
        if scen == "early_settle":
            emit({"type": "agent_settled"})
        disposition = "queued" if scen == "queued" else "started"
        emit({"type": "response", "id": c["id"], "success": True, "data": {"disposition": disposition}})
        emit({"type": "agent_settled"})
"""


def run(scenario):
    p = PiRpc([sys.executable, "-c", CODE, scenario], cwd=Path.cwd(), env=dict(os.environ))
    try:
        t0 = time.time()
        out = p.prompt("hello", timeout=20)
        return out, time.time() - t0
    finally:
        p.close(timeout=20)


def cmds(out):
    return [r["cmd"]["type"] for r in out if r.get("type") == "echo"]


class TestIdlePrompt(unittest.TestCase):
    def test_a_busy_session_is_waited_for_then_asked_again_before_the_prompt(self):
        out, _ = run("busy")
        self.assertEqual(cmds(out), ["get_state", "get_state", "prompt"])
        types = [r["type"] for r in out]
        settle = types.index("agent_settled")
        # a record of the busy run arrives before its settle, so the driver reads more than one record while it waits
        self.assertIn("message_end", types[:settle])
        # the settle of the busy run comes before the second get_state, and the prompt is sent only after it
        second_state = [i for i, r in enumerate(out) if r.get("cmd", {}).get("type") == "get_state"][1]
        self.assertLess(settle, second_state)
        prompt_at = [i for i, r in enumerate(out) if r.get("cmd", {}).get("type") == "prompt"][0]
        self.assertGreater(prompt_at, settle)
        # the prompt's own settle is last
        self.assertEqual(types[-1], "agent_settled")

    def test_b_the_prompt_is_a_follow_up(self):
        out, _ = run("idle")
        prompt = [r["cmd"] for r in out if r.get("type") == "echo" and r["cmd"]["type"] == "prompt"][0]
        self.assertEqual(prompt["streamingBehavior"], "followUp")
        self.assertEqual(prompt["message"], "hello")

    def test_c_disposition_queued_ends_at_the_following_settle(self):
        out, _ = run("queued")
        self.assertEqual([r["type"] for r in out][-2:], ["response", "agent_settled"])
        self.assertEqual(out[-2]["data"]["disposition"], "queued")

    def test_d_a_settle_before_the_prompt_response_is_not_the_end(self):
        out, _ = run("early_settle")
        types = [r["type"] for r in out]
        self.assertEqual(types.count("agent_settled"), 2)
        self.assertEqual(types[-2:], ["response", "agent_settled"])

    def test_compacting_only_asks_again_after_half_a_second(self):
        out, took = run("compact")
        self.assertEqual(cmds(out), ["get_state", "get_state", "prompt"])
        self.assertGreaterEqual(took, 0.45)
        self.assertNotIn("agent_settled", [r["type"] for r in out][:-1])


if __name__ == "__main__":
    unittest.main()
