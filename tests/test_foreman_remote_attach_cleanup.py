"""Attach cleanup checks the recorded terminal name, using only fake terminals."""
from __future__ import annotations

import contextlib
import io
import json
import subprocess
import sys
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_foreman_remote_close_faults import Clock
from test_foreman_remote_reap import ReapBase, fsn

ADDRESS = "t3"
ENTRY = {"machine": "alpha", "child": "fm-demo-abc123", "attach": {"address": ADDRESS}}
NAME = fsn.hc_attach_name(ENTRY["machine"], ENTRY["child"])


class KillAttachTest(unittest.TestCase):
    def test_only_a_live_matching_attach_terminal_is_killed(self):
        for state, name, reason in (("live", NAME, None), ("live", "user-build", "another name"),
                                    ("live", None, "no name"), ("finished", NAME, None),
                                    ("gone", None, None), ("unknown", None, "could not be read")):
            with self.subTest(state=state, name=name):
                def run(cmd, *, state=state, name=name, **kw):
                    if cmd[1] == "kill":
                        return subprocess.CompletedProcess(cmd, 0)
                    if state == "gone":
                        return subprocess.CompletedProcess(cmd, 3, b"", b"not_found")
                    if state == "unknown":
                        raise subprocess.TimeoutExpired(cmd, kw["timeout"])
                    return subprocess.CompletedProcess(cmd, 0, json.dumps({"state": state, "name": name}).encode(), b"")

                err = io.StringIO()
                with mock.patch.object(fsn, "hc_bin", return_value="fake-hc"), \
                        mock.patch.object(fsn.subprocess, "run", side_effect=run) as calls, contextlib.redirect_stderr(err):
                    self.assertIsNone(fsn.kill_attach(ENTRY))
                expected = [["get", ADDRESS, "--json"]]
                if state == "live" and name == NAME:
                    expected.append(["kill", ADDRESS])
                self.assertEqual([call.args[0][1:] for call in calls.call_args_list], expected)
                self.assert_notice(err.getvalue(), reason)

    def test_attach_address_shape_for_direct_cleanup_and_prune_plan(self):
        info = json.dumps({"state": "live", "name": NAME}).encode()
        for address, valid in (("--all", False), ("a/b/c", False), ("x@y", False), ("-a/t3", False),
                               ("a/", False), ("/t3", False), ("a/" + "x" * 65, False),
                               ("t3", True), ("alpha/t3", True)):
            row = dict(ENTRY, attach={"address": address})
            get, kill = ["get", address, "--json"], ["kill", address]
            for plan in (False, True):
                with self.subTest(address=address, plan=plan):
                    preview, err = io.StringIO(), io.StringIO()
                    with mock.patch.object(fsn, "hc_bin", return_value="fake-hc"), \
                            mock.patch.object(fsn.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, info, b"")) as calls, \
                            contextlib.redirect_stderr(err):
                        if plan:
                            actions = fsn.decide_attach_action("fake-hc", row, "alpha/t9", after=None)
                            fsn.run_reap_actions(actions, row, preview)
                            fsn.run_reap_actions(actions, row)
                        else:
                            fsn.kill_attach(row)
                    expected = ([get, get, kill] if plan else [get, kill]) if valid else []
                    self.assertEqual([call.args[0][1:] for call in calls.call_args_list], expected)
                    if valid:
                        self.assertEqual(err.getvalue(), "")
                        if plan:
                            self.assertIn("would kill attach terminal", preview.getvalue())
                    else:
                        note = "attach terminal %s stays: invalid address" % address
                        self.assertIn(note, err.getvalue())
                        if plan:
                            self.assertIn("would keep: " + note, preview.getvalue())

    def assert_notice(self, text, reason):
        if reason is None:
            self.assertEqual(text, "")
        else:
            (line,) = text.splitlines()
            self.assertIn("attach terminal " + ADDRESS, line)
            self.assertIn(reason, line)

    def test_missing_or_non_text_machine_or_child_does_not_authorize_a_kill(self):
        for field in ("machine", "child"):
            for value in (None, "", 42):
                with self.subTest(field=field, value=value):
                    row = dict(ENTRY, **{field: value})
                    if value is None:
                        del row[field]
                    err = io.StringIO()
                    with mock.patch.object(fsn, "hc_bin", return_value="fake-hc"), \
                            mock.patch.object(fsn.subprocess, "run") as calls, contextlib.redirect_stderr(err):
                        self.assertIsNone(fsn.kill_attach(row))
                    calls.assert_not_called()
                    self.assert_notice(err.getvalue(), "machine or child")

    def test_read_and_kill_share_a_deadline_and_neither_starts_with_less_than_a_second(self):
        for budget, read_time, expected, reason in ((5, 2, [("get", 5), ("kill", 3)], None),
                                                     (0.5, 0, [], "no time left"),
                                                     (5, 4.5, [("get", 5)], "no time left")):
            with self.subTest(budget=budget, read_time=read_time):
                clock = Clock()
                seen = []

                def run(cmd, *, seen=seen, clock=clock, read_time=read_time, **kw):
                    seen.append((cmd[1], kw["timeout"]))
                    if cmd[1] == "get":
                        clock.sleep(read_time)
                        return subprocess.CompletedProcess(cmd, 0, json.dumps({"state": "live", "name": NAME}).encode(), b"")
                    raise subprocess.TimeoutExpired(cmd, kw["timeout"])  # no retry

                err = io.StringIO()
                with mock.patch.object(fsn, "hc_bin", return_value="fake-hc"), \
                        mock.patch.object(fsn.time, "monotonic", clock.monotonic), \
                        mock.patch.object(fsn.subprocess, "run", side_effect=run), contextlib.redirect_stderr(err):
                    self.assertIsNone(fsn.kill_attach(ENTRY, budget))
                self.assertEqual(seen, expected)
                self.assert_notice(err.getvalue(), reason)


class AttachCleanupTest(ReapBase):
    def test_force_close_leaves_the_reused_attach_address_alone(self):
        self.seed("closing", attach=ENTRY["attach"])
        self.set_terminal(ADDRESS, "live", name="user-build")
        code, _, err = self.run_main("close-remote", "demo", "--force")
        self.assertEqual(code, 0, err)
        self.assertEqual(self.hc_calls("get", "kill", "rm"), [["get", "alpha/t9", "--json"], ["get", ADDRESS, "--json"]])
        self.assertEqual(err.count("attach terminal " + ADDRESS), 1)
        self.assertEqual(self.terminals()[ADDRESS]["state"], "live")
        self.assertEqual((self.row()["status"], self.row()["reaped"]), ("closed", True))

    def test_preview_and_real_run_handle_the_same_attach_outcomes(self):
        for expired in (False, True):
            for state, name, outcome in (("live", NAME, "kill"), ("live", "user-build", "keep"),
                                           ("finished", NAME, "quiet"), ("gone", None, "quiet")):
                with self.subTest(expired=expired, state=state, outcome=outcome):
                    self.terminals_path().unlink(missing_ok=True)
                    fields = {"closeTriedAt": 1} if expired else {}
                    self.seed("closing" if expired else "open", attach=ENTRY["attach"], **fields)
                    self.set_terminal("alpha/t9", "finished")
                    if state != "gone":
                        self.set_terminal(ADDRESS, state, name=name)
                    before = self.row()
                    calls = len(self.hc_calls("get", "kill", "rm"))
                    code, preview, err = self.run_main("prune", "--dry-run")
                    self.assertEqual(code, 0, err)
                    self.assertEqual(err, "")
                    self.assertEqual(self.row(), before)
                    self.assertEqual(self.hc_calls("get", "kill", "rm")[calls:], [["get", "alpha/t9", "--json"], ["get", ADDRESS, "--json"]])
                    self.assertEqual("kill attach terminal" in preview, outcome == "kill")
                    self.assertEqual("keep: attach terminal " + ADDRESS in preview, outcome == "keep")

                    calls = len(self.hc_calls("get", "kill", "rm"))
                    code, _, err = self.run_main("prune")
                    self.assertEqual(code, 0, err)
                    attach_calls = [c[0] for c in self.hc_calls("get", "kill", "rm")[calls:] if c[1] == ADDRESS]
                    self.assertEqual(attach_calls, ["get", "get", "kill"] if outcome == "kill" else ["get"])
                    self.assertEqual(err.count("attach terminal " + ADDRESS), int(outcome == "keep"))
                    self.assertEqual((self.row()["status"], self.row()["reaped"]), ("closed", True))

    def test_a_replacement_after_planning_is_not_killed(self):
        for expired in (False, True):
            with self.subTest(expired=expired):
                fields = {"closeTriedAt": 1} if expired else {}
                self.seed("closing" if expired else "open", attach=ENTRY["attach"], **fields)
                self.set_terminal(ADDRESS, "live", name=NAME)
                self.set_terminal("alpha/t9", "finished")
                remove = fsn.rm_remote_terminal

                def replace(*args, remove=remove, **kwargs):
                    self.set_terminal(ADDRESS, "live", name="user-build")
                    return remove(*args, **kwargs)

                with mock.patch.object(fsn, "rm_remote_terminal", side_effect=replace):
                    code, _, err = self.run_main("prune")
                self.assertEqual(code, 0, err)
                self.assertEqual(self.hc_calls("kill"), [])
                self.assertEqual(err.count("attach terminal " + ADDRESS), 1)
                self.assertEqual(self.terminals()[ADDRESS]["name"], "user-build")
                self.assertTrue(self.row()["reaped"])

    def test_expiry_pass_keeps_attach_without_reading_when_its_budget_is_too_small(self):
        self.seed("closing", closeTriedAt=1, attach=ENTRY["attach"])
        entry = self.row()
        for remaining in (0.5, 10):
            with self.subTest(remaining=remaining):
                clock = Clock()
                out, err = io.StringIO(), io.StringIO()
                with mock.patch.object(fsn.time, "monotonic", clock.monotonic), \
                        mock.patch.object(fsn, "hc_terminal_info", return_value={"state": "live", "name": NAME}) as read, \
                        mock.patch.object(fsn, "settle_entry", side_effect=lambda *a, clock=clock, **k: clock.sleep(9.5) or True), \
                        mock.patch.object(fsn.subprocess, "run") as calls, contextlib.redirect_stderr(err):
                    deadline = fsn.Deadline(remaining)
                    actions, _ = fsn.decide_close_attempt(self.padir, entry, {"state": "gone", "notice": None}, time.time(),
                                                          ("fake-hc", "alpha/t9", deadline), False, out)
                    preview = io.StringIO()
                    fsn.run_reap_actions(actions, entry, preview)
                    self.assertIn("keep: attach terminal " + ADDRESS if remaining < 1 else "kill attach terminal", preview.getvalue())
                    self.assertEqual(err.getvalue(), "")
                    self.assertEqual(fsn.run_reap_actions(actions, entry), {})
                self.assertEqual(read.call_count, int(remaining >= 1))
                calls.assert_not_called()
                self.assertEqual(err.getvalue().count("attach terminal " + ADDRESS), 1)
                self.assertIn("no time left", err.getvalue())
