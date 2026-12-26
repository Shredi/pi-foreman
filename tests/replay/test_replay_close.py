"""Replay: remote close (plan D5, ledger items 9, 42) on the fake provider.

`/foreman close .workflow/result-close.md` over RPC: the close turn (an ordinary user prompt,
cause `close`) writes the result file with `write` through the real permission system and the
triage gate (.workflow/ stays writable); on agent_settled the adapter runs foreman_sync.py (no
repos configured) and shuts the session down, so the process exits by itself.
Same prerequisites and skips as test_replay.py.
"""
from __future__ import annotations

import json
import subprocess
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from driver import load_fixture, shape, tool_results
from test_replay import REASON, ReplayCase

CLOSE_KEYS = ("event", "role", "toolFamily", "guard", "decision", "model", "tier", "exit", "ready", "removed", "handover")


@unittest.skipIf(REASON is not None, "replay prerequisites missing: %s" % REASON)
class TestRemoteClose(ReplayCase):
    def test_foreman_close_writes_result_and_exits(self):
        rig = self.rig("close", load_fixture("close"), config={"sync": {"runRetro": False}})
        pi = rig.start()
        sid = pi.session_id()
        pi.prompt("[[replay:c1]] hello", timeout=60)
        try:  # the session shuts itself down: the record stream ends with the process
            pi.prompt("/foreman close .workflow/result-close.md", timeout=60)
            pi.drain(30)
        except EOFError:
            pass
        deadline = time.time() + 30
        while pi.proc.poll() is None and time.time() < deadline:
            time.sleep(0.2)
        self.assertEqual(pi.proc.poll(), 0, "\n".join(pi.stderr[-15:]))
        res = tool_results(pi.seen)
        self.assertEqual([(n, e) for n, e, _ in res], [("write", False)], res)
        self.assertIn("replay close", (rig.project / ".workflow" / "result-close.md").read_text(encoding="utf-8"))
        safe = "".join(c for c in sid if c.isalnum() or c in "-_")
        trace = rig.traces()["trace-" + safe]
        self.assertEqual([r["decision"] for r in trace if r.get("event") == "close"], ["accepted", "turn", "synced", "report", "shutdown"])
        self.assertEqual([r["cause"] for r in trace if r.get("event") == "turn"], ["user", "close"])

    def test_close_removes_the_worktree_the_session_added(self):
        """A bash `git worktree add` is recorded silently in the manifest; the close report removes it."""
        rig = self.rig("closewt", load_fixture("close"), config={"sync": {"runRetro": False}})
        git = ["git", "-c", "user.name=replay", "-c", "user.email=replay@example.invalid"]
        subprocess.run(git + ["commit", "-q", "--allow-empty", "-m", "base"], cwd=str(rig.project), check=True)
        pi = rig.start()
        sid = pi.session_id()
        res = tool_results(pi.prompt("[[replay:c2]] add a worktree", timeout=60))
        self.assertEqual([(n, e) for n, e, _ in res], [("bash", False)], res)
        wt = rig.root / "project.worktrees" / "wt-replay"
        self.assertTrue(wt.is_dir())
        safe = "".join(c for c in sid if c.isalnum() or c in "-_")
        manifest_file = rig.state_dir / "sessions" / sid / "manifest.json"
        if not manifest_file.exists():  # name the failed record calls the adapter traced (manifest_record_failed), if any
            failed = [r for r in rig.traces().get("trace-" + safe, []) if r.get("event") == "manifest_record_failed"]
            self.fail("no manifest.json; manifest_record_failed trace records: %s" % (failed if failed else "none traced"))
        manifest = json.loads(manifest_file.read_text("utf-8"))
        self.assertEqual([(e["kind"], e.get("branch")) for e in manifest["entries"] if e["kind"] == "worktree"], [("worktree", "wt-replay")])
        pi.prompt("[[replay:c1]] hello", timeout=60)
        try:
            pi.prompt("/foreman close .workflow/result-close.md", timeout=60)
            pi.drain(30)
        except EOFError:
            pass
        deadline = time.time() + 60
        while pi.proc.poll() is None and time.time() < deadline:
            time.sleep(0.2)
        self.assertEqual(pi.proc.poll(), 0, "\n".join(pi.stderr[-15:]))
        self.assertFalse(wt.exists(), "the merged, clean worktree is removed at close")
        self.assertIn("## Close", (rig.project / ".workflow" / "result-close.md").read_text("utf-8"))
        trace = rig.traces()["trace-" + safe]
        closes = [r for r in trace if r.get("event") == "close"]
        self.assertNotIn("wt-replay", json.dumps(closes))
        self.golden("close_report", {"session": shape(closes, CLOSE_KEYS)})

    def test_intercom_close_from_the_parent_on_an_idle_foreman(self):
        """Review S1: the idle case (no extension message_end; pi-intercom's wake prompt only)."""
        script = load_fixture("close")
        script["foreman"]["p1"] = [{"text": "Parent ready."}]
        rig = self.rig("icclose", script, config={"sync": {"runRetro": False}}, intercom=True)
        a = rig.start(env={"PI_FOREMAN_PARENT_INTERCOM": "parent-x"})
        sid = a.session_id()
        a.prompt("[[replay:c1]] hello", timeout=90)
        script["foreman"]["p2"] = [{"tools": [{"name": "intercom", "arguments": {"action": "send", "to": sid, "message": "foreman:close .workflow/result-close.md"}}]}, {"text": "sent"}]
        rig.script.write_text(json.dumps(script), "utf-8")
        parent = rig.start(env={"PI_INTERCOM_STABLE_ID": "parent-x"})
        parent.prompt("[[replay:p1]] hi", timeout=90)
        sent = tool_results(parent.prompt("[[replay:p2]] send", timeout=90))
        self.assertEqual([(n, e) for n, e, _ in sent], [("intercom", False)], sent)
        try:
            a.drain(30)
        except EOFError:
            pass
        deadline = time.time() + 30
        while a.proc.poll() is None and time.time() < deadline:
            time.sleep(0.2)
        self.assertEqual(a.proc.poll(), 0, "\n".join(a.stderr[-15:]))
        self.assertIn("replay close", (rig.project / ".workflow" / "result-close.md").read_text(encoding="utf-8"))
        safe = "".join(c for c in sid if c.isalnum() or c in "-_")
        trace = rig.traces()["trace-" + safe]
        self.assertEqual([r["decision"] for r in trace if r.get("event") == "close"], ["accepted", "turn", "synced", "report", "shutdown"])
        self.assertEqual([r["cause"] for r in trace if r.get("event") == "turn"], ["user", "close"])

    def test_intercom_close_from_the_parent_while_a_tool_runs(self):
        """The busy case: pi-intercom 0.20 holds the message until the turn ends, without an extension message_end."""
        script = load_fixture("close")
        script["foreman"]["p1"] = [{"text": "Parent ready."}]
        script["foreman"]["b1"] = [
            {"tools": [{"name": "bash", "arguments": {"command": "for i in $(seq 1 300); do test -e go.txt && break; sleep 0.1; done"}}]},
            {"text": "Tool done."},
            *script["foreman"]["c1"][1:],  # the close turn: writes the result file
        ]
        rig = self.rig("icbusy", script, config={"sync": {"runRetro": False}}, intercom=True)
        a = rig.start(env={"PI_FOREMAN_PARENT_INTERCOM": "parent-x"})
        sid = a.session_id()
        a.prompt("[[replay:c1]] hello", timeout=90)
        script["foreman"]["p2"] = [{"tools": [{"name": "intercom", "arguments": {"action": "send", "to": sid, "message": "foreman:close .workflow/result-close.md"}}]}, {"text": "sent"}]
        rig.script.write_text(json.dumps(script), "utf-8")
        parent = rig.start(env={"PI_INTERCOM_STABLE_ID": "parent-x"})
        parent.prompt("[[replay:p1]] hi", timeout=90)
        a.send({"id": a.next_id(), "type": "prompt", "message": "[[replay:b1]] work"})
        deadline = time.time() + 60
        while a._next(deadline).get("type") != "tool_execution_start":
            pass
        sent = tool_results(parent.prompt("[[replay:p2]] send", timeout=90))
        self.assertEqual([(n, e) for n, e, _ in sent], [("intercom", False)], sent)
        time.sleep(1)  # the message is in the session's process before its tool ends
        (rig.project / "go.txt").write_text("go\n", "utf-8")
        try:
            a.drain(30)
        except EOFError:
            pass
        deadline = time.time() + 30
        while a.proc.poll() is None and time.time() < deadline:
            time.sleep(0.2)
        safe = "".join(c for c in sid if c.isalnum() or c in "-_")
        trace = rig.traces()["trace-" + safe]
        self.assertEqual([r["decision"] for r in trace if r.get("event") == "close"], ["accepted", "turn", "synced", "report", "shutdown"])
        self.assertEqual([r["cause"] for r in trace if r.get("event") == "turn"], ["user", "intercom", "close"])
        self.assertEqual(a.proc.poll(), 0, "\n".join(a.stderr[-15:]))
        self.assertIn("replay close", (rig.project / ".workflow" / "result-close.md").read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
