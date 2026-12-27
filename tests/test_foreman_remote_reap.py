"""Remote terminal reaping: close-remote, prune and `close-remote --force` remove the finished `--keep` terminal of a machine
entry; foreman_close.in_use_by ignores machine entries on their way out."""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path
from unittest import mock

TESTS = Path(__file__).resolve().parent
sys.path.insert(0, str(TESTS))
import test_foreman_session_remote as rt  # noqa: E402

fsn = rt.fsn
sys.path.insert(0, str(TESTS.parent / "scripts"))
import foreman_close as fcl  # noqa: E402


class ReapBase(rt.RemoteBase):
    def terminals_path(self):
        return self.tmp / "hcstate" / "terminals.json"

    def terminals(self):
        p = self.terminals_path()
        return json.loads(p.read_text("utf-8")) if p.exists() else {}

    def set_terminal(self, address, state, **terminal):
        t = self.terminals()
        child = next((s.get("child") for s in self.parent_registry() if fsn.entry_terminal_address(s) == address), None)
        name = fsn.hc_name(child) if isinstance(child, str) else None
        t[address] = {"address": address, "state": state, "name": name, "labels": {}, **terminal}
        self.terminals_path().parent.mkdir(parents=True, exist_ok=True)
        self.terminals_path().write_text(json.dumps(t), encoding="utf-8")

    def set_attach(self, address="t3"):
        row = self.row()
        self.set_terminal(address, "live", name=fsn.hc_attach_name(row["machine"], row["child"]))

    def mock_live_attach_read(self, address="t3"):
        """For tests comparing the remote terminal store byte for byte: model the local attach separately."""
        row = self.row()
        name = fsn.hc_attach_name(row["machine"], row["child"])
        probe = fsn.hc_terminal_info

        def read(binary, at, *args, **kwargs):
            if at == address:
                return {"state": "live", "name": name}
            return probe(binary, at, *args, **kwargs)

        return mock.patch.object(fsn, "hc_terminal_info", side_effect=read)

    def seed(self, status, address="alpha/t9", label="demo", **extra):
        entry = {"label": label, "child": "fm-%s-abc123" % label, "status": status, "machine": "alpha",
                 "hc": {"address": address, "space": None, "tab": None}, "handoff": "/h/x"}
        entry.update(extra)
        path = self.padir / "pi-foreman" / "state" / "sessions.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"version": 1, "sessions": [entry]}), "utf-8")

    def row(self):
        return self.parent_registry()[0]


class PruneReapTest(ReapBase):
    def test_prune_treats_an_unrelated_terminal_as_gone_for_every_leftover_status(self):
        for name, state in (("user-build", "finished"), (None, "live")):
            for status in ("open", "closing", "closed"):
                with self.subTest(name=name, state=state, status=status):
                    self.seed(status, attach={"address": "t3"})
                    self.set_terminal("alpha/t9", state, name=name, labels={"fm.notice": "4:closed:-:0"})
                    before = self.terminals()
                    with self.mock_live_attach_read():
                        code, preview, err = self.run_main("prune", "--dry-run")
                        self.assertEqual(code, 0, err)
                        self.assertNotIn("remove terminal", preview)
                        self.assertIn("terminal belongs to something else", preview)
                        self.assertEqual(self.row()["status"], status)
                        calls = len(self.hc_calls("kill"))
                        code, out, err = self.run_main("prune")
                    self.assertEqual(code, 0, err)
                    self.assertEqual(self.terminals(), before)
                    self.assertIn("terminal belongs to something else", out)
                    row = self.row()
                    self.assertEqual(row["status"], "closed")
                    self.assertTrue(row["reaped"])
                    self.assertEqual(row.get("closedBy"), "prune" if status == "open" else None)
                    self.assertEqual(self.hc_calls("kill")[calls:], [["kill", "t3"]] if status == "open" else [])
                    self.assertEqual(self.hc_calls("rm"), [])

    def test_cleanup_does_not_kill_the_replacement_via_a_damaged_attach_address(self):
        for command in ("prune", "list"):
            with self.subTest(command=command):
                fields = {"closeTriedAt": 1} if command == "list" else {}
                self.seed("open", attach={"address": "alpha/t9"}, **fields)
                self.set_terminal("alpha/t9", "finished", name="user-build")
                self.assertEqual(self.run_main(command)[0], 0)
                self.assertEqual(self.row()["closedBy"], "prune")
                self.assertEqual(self.hc_calls("kill", "rm"), [])
                self.assertIn("alpha/t9", self.terminals())

    def test_prune_skips_damaged_remote_child_ids(self):
        for status in ("open", "closing", "closed", "pending"):
            with self.subTest(status=status):
                self.seed(status, child=["damaged"], closeTriedAt=1, parent="mine")
                self.set_terminal("alpha/t9", "finished", name="user-build")
                before = self.row()
                code, out, err = self.run_main("prune", "--parent-id", "mine")
                self.assertEqual(code, 0, err)
                self.assertEqual(self.row(), before)
                self.assertEqual(self.hc_calls("get", "kill", "rm"), [])

    def test_closing_with_a_finished_terminal_is_removed_and_closed(self):
        self.seed("closing")
        self.set_terminal("alpha/t9", "finished")
        code, out, err = self.run_main("prune")
        self.assertEqual(code, 0, err)
        self.assertEqual(self.hc_calls("rm"), [["rm", "alpha/t9"]])
        self.assertEqual(self.row()["status"], "closed")
        self.assertNotIn("alpha/t9", self.terminals())

    def test_closed_with_a_leftover_terminal_is_removed_once(self):
        self.seed("closed")
        self.set_terminal("alpha/t9", "finished")
        self.assertEqual(self.run_main("prune")[0], 0)
        self.assertEqual(self.run_main("prune")[0], 0)
        self.assertEqual(self.hc_calls("rm"), [["rm", "alpha/t9"]])
        self.assertEqual(self.row()["status"], "closed")
        self.assertTrue(self.row()["reaped"])

    def test_closing_with_a_gone_terminal_is_closed_without_rm(self):
        self.seed("closing")
        code, out, err = self.run_main("prune")
        self.assertEqual(code, 0, err)
        self.assertEqual(self.hc_calls("rm"), [])
        self.assertEqual(self.row()["status"], "closed")

    def test_a_live_terminal_is_left_alone(self):
        self.seed("closing")
        self.set_terminal("alpha/t9", "live")
        self.assertEqual(self.run_main("prune")[0], 0)
        self.assertEqual(self.hc_calls("rm"), [])
        self.assertEqual(self.row()["status"], "closing")

    def test_open_finished_or_gone_is_prune_closed_and_ends_the_attach(self):
        for state in ("gone", "finished"):
            with self.subTest(state=state):
                self.seed("open", parent="mine", attach={"address": "t3"}, cwd="/example/worktree")
                self.set_attach()
                if state == "finished":
                    self.set_terminal("alpha/t9", "finished")
                before = len(self.hc_calls("rm"))
                code, out, err = self.run_main("prune", "--parent-id", "mine")
                self.assertEqual(code, 0, err)
                self.assertEqual(self.row()["status"], "closed")
                self.assertEqual(self.row()["closedBy"], "prune")
                self.assertTrue(self.row()["reaped"])
                self.assertEqual(self.hc_calls("rm")[before:], [["rm", "alpha/t9"]] if state == "finished" else [])
                self.assertEqual(self.hc_calls("kill")[-1], ["kill", "t3"])
                self.assertNotIn("alpha/t9", self.terminals())
                self.assertIn("/example/worktree", out)
                self.assertIn("alpha", out)
                self.assertIn("foreman worktree sweep", out)

    def test_prune_reports_where_to_check_for_remote_worktrees(self):
        self.write_config({"vm1": {}})
        for expired in (False, True):
            for cwd in (None, "/example/checkout"):
                for flags in ((), ("--dry-run",)):
                    with self.subTest(expired=expired, cwd=cwd, flags=flags):
                        fields = {"closeTriedAt": 0} if expired else {}
                        if cwd is not None:
                            fields["cwd"] = cwd
                        self.seed("open", "vm1/t9", machine="vm1", **fields)
                        code, out, err = self.run_main("prune", *flags)
                        self.assertEqual(code, 0, err)
                        location = " in /example/checkout" if cwd is not None else ""
                        note = "; no worktree was removed on vm1: run foreman worktree sweep%s there to check" % location
                        self.assertIn(note + (")\n" if flags else "\n"), out)

    def test_open_finished_with_a_closed_label_remains_a_close_flow_closure(self):
        self.seed("open")
        self.set_terminal("alpha/t9", "finished")
        terms = self.terminals()
        terms["alpha/t9"]["labels"]["fm.notice"] = "4:closed:-:0"
        self.terminals_path().write_text(json.dumps(terms), "utf-8")
        code, out, err = self.run_main("prune")
        self.assertEqual(code, 0, err)
        self.assertEqual(self.row()["status"], "closed")
        self.assertNotIn("closedBy", self.row())
        self.assertIn("close flow", fsn.restart_refusal(self.row()))

    def test_open_live_or_unreadable_is_probed_and_kept(self):
        for state in ("live", "unknown"):
            with self.subTest(state=state):
                self.seed("open")
                self.set_terminal("alpha/t9", "live")
                before = len(self.hc_calls("get"))
                code, out, err = self.run_main("prune", FAKE_HC_GET_FAIL="1" if state == "unknown" else "")
                self.assertEqual(code, 0, err)
                self.assertEqual(self.hc_calls("get")[before:], [["get", "alpha/t9", "--json"]])
                self.assertEqual(self.row()["status"], "open")
                self.assertNotIn("closedBy", self.row())
        self.assertEqual(self.hc_calls("kill", "rm"), [])

    def test_open_foreign_or_unconfigured_machine_row_is_kept_without_a_probe(self):
        self.seed("open", parent="other")
        code, out, err = self.run_main("prune", "--parent-id", "mine")
        self.assertEqual(code, 0, err)
        self.assertEqual(self.row()["status"], "open")
        self.assertIn("skipped", out)
        self.write_config({"beta": {}})
        code, out, err = self.run_main("prune", "--all")
        self.assertEqual(code, 0, err)
        self.assertEqual(self.row()["status"], "open")
        self.assertIn("demo", err)
        self.assertEqual(self.hc_calls("get", "kill", "rm"), [])

    def test_open_dry_run_plans_removal_without_writing_even_a_restart_lock(self):
        self.seed("open", attach={"address": "t3"}, cwd="/example/worktree")
        self.set_attach()
        self.set_terminal("alpha/t9", "finished")

        def snapshot():
            return {p.relative_to(self.padir): p.read_bytes() if p.is_file() else None for p in self.padir.rglob("*")}

        before = snapshot()
        code, out, err = self.run_main("prune", "--dry-run")
        self.assertEqual(code, 0, err)
        for text in ("would remove terminal", "then close", "then kill attach terminal", "/example/worktree", "foreman worktree sweep"):
            self.assertIn(text, out)
        self.assertEqual(snapshot(), before)
        self.assertEqual(self.terminals()["alpha/t9"]["state"], "finished")
        self.assertEqual(self.hc_calls("kill", "rm"), [])

    def test_open_with_a_held_restart_lock_is_not_probed(self):
        self.seed("open")
        self.set_terminal("alpha/t9", "finished")
        with fsn.RestartLock(self.padir, self.row()["child"]):
            self.assertEqual(self.run_main("prune")[0], 0)
            self.assertEqual(self.hc_calls("get", "kill", "rm"), [])
            self.assertEqual(self.row()["status"], "open")
        self.assertEqual(self.run_main("prune")[0], 0)
        self.assertEqual(self.row()["status"], "closed")

    def test_open_holds_restart_lock_from_probe_through_removal_and_registry_write(self):
        self.seed("open")
        self.set_terminal("alpha/t9", "finished")
        lock = self.padir / "pi-foreman" / "state" / "restart" / (self.row()["child"] + ".lock")
        steps = []

        def checked(name, run):
            def call(*args, **kwargs):
                with self.assertRaises(fsn.Refused), fsn.FileLock(lock, wait=0):
                    pass
                steps.append(name)
                return run(*args, **kwargs)
            return call

        with mock.patch.object(fsn, "probe_remote_reap", side_effect=checked("get", fsn.probe_remote_reap)), \
                mock.patch.object(fsn, "rm_remote_terminal", side_effect=checked("rm", fsn.rm_remote_terminal)), \
                mock.patch.object(fsn, "write_registry", side_effect=checked("write", fsn.write_registry)):
            self.assertEqual(self.run_main("prune")[0], 0)
        self.assertEqual(steps, ["get", "rm", "write"])

    def test_a_restart_that_finishes_before_prune_acquires_the_lock_wins(self):
        self.seed("open")
        self.set_terminal("alpha/t9", "finished")
        restarted = dict(self.row(), hc={"address": "alpha/t10"}, restartedEpoch=42)
        lock = fsn.RestartLock

        def finish_restart(*args, **kwargs):
            fsn.write_registry(self.padir, {"sessions": [restarted]})
            return lock(*args, **kwargs)

        with mock.patch.object(fsn, "RestartLock", side_effect=finish_restart) as mocked:
            self.assertEqual(self.run_main("prune")[0], 0)
        mocked.assert_called_once()
        self.assertEqual(self.row(), restarted)
        self.assertEqual(self.hc_calls("get", "kill", "rm"), [])

    def test_open_snapshot_does_not_overwrite_a_concurrently_restarted_row(self):
        for fields in ({"status": "closing"}, {"hc": {"address": "alpha/t10"}}, {"restartedEpoch": 42}):
            with self.subTest(fields=fields):
                self.seed("open", attach={"address": "t3"})
                before = self.row()

                def probe(*args, before=before, fields=fields):
                    fsn.write_registry(self.padir, {"sessions": [dict(before, **fields)]})
                    return {"state": "gone", "notice": None}

                with mock.patch.object(fsn, "probe_remote_reap", side_effect=probe) as mocked:
                    self.assertEqual(self.run_main("prune")[0], 0)
                mocked.assert_called_once()
                self.assertEqual(self.row(), dict(before, **fields))
        self.assertEqual(self.hc_calls("kill", "rm"), [])


class ForceTest(ReapBase):
    def test_force_leaves_a_live_foreign_terminal_alone(self):
        self.seed("closing", attach={"address": "t3"})
        self.set_terminal("alpha/t9", "live", name="user-build")
        before = self.terminals()

        with self.mock_live_attach_read():
            code, out, err = self.run_main("close-remote", "demo", "--force")

        self.assertEqual(code, 0, err)
        self.assertEqual(self.hc_calls("kill", "rm"), [["kill", "t3"]])
        self.assertEqual(self.terminals(), before)
        self.assertNotIn("was not removed", err)
        self.assertEqual((self.row()["status"], self.row()["reaped"]), ("closed", True))

    def test_force_ignores_a_finished_foreign_childs_closed_notice(self):
        self.seed("open", closeTriedAt=1)
        self.set_terminal("alpha/t9", "finished", name=fsn.hc_name("fm-other-def456"),
                          labels={"fm.notice": "4:closed:-:0"})
        before = self.terminals()

        code, out, err = self.run_main("close-remote", "demo", "--force")

        self.assertEqual(code, 0, err)
        self.assertEqual(self.hc_calls("kill", "rm"), [])
        self.assertEqual(self.terminals(), before)
        self.assertNotIn("was not removed", err)
        row = self.row()
        self.assertEqual((row["status"], row["reaped"], row["note"]), ("closed", True, "closed by --force"))
        self.assertNotIn("last", row)
        self.assertNotIn("noticeSeq", row)

    def test_force_does_not_send_an_attach_kill_to_the_remote_address(self):
        self.seed("closing", attach={"address": "alpha/t9"})  # no terminal there: only the attach path could send a kill

        code, out, err = self.run_main("close-remote", "demo", "--force")

        self.assertEqual(code, 0, err)
        self.assertEqual(self.hc_calls("kill", "rm"), [])
        self.assertNotIn("was not removed", err)
        self.assertEqual((self.row()["status"], self.row()["reaped"]), ("closed", True))

    def test_force_kills_a_live_terminal_removes_it_and_closes(self):
        self.seed("closing", attach={"address": "t3"})
        self.set_attach()
        self.set_terminal("alpha/t9", "live")
        code, out, err = self.run_main("close-remote", "demo", "--force")
        self.assertEqual(code, 0, err)
        self.assertIn(["kill", "alpha/t9"], self.hc_calls("kill"))
        self.assertIn(["kill", "t3"], self.hc_calls("kill"))
        self.assertEqual(self.hc_calls("rm"), [["rm", "alpha/t9"]])
        self.assertEqual(self.row()["status"], "closed")

    def test_force_on_a_finished_terminal_does_not_kill_it(self):
        self.seed("closing")
        self.set_terminal("alpha/t9", "finished")
        self.assertEqual(self.run_main("close-remote", "demo", "--force")[0], 0)
        self.assertNotIn(["kill", "alpha/t9"], self.hc_calls("kill"))
        self.assertEqual(self.row()["status"], "closed")

    def test_closing_is_not_refused_without_force(self):
        self.seed("closing")
        code, out, err = self.run_main("close-remote", "demo")
        self.assertNotIn("not_open", err)  # it is sent again (this seeded entry has no handoff, so the remote refuses)
        self.assertEqual(self.row()["status"], "closing")

    def test_closing_is_sent_again_and_stays_closing(self):
        self.assertEqual(self.run_main(*self.open_args())[0], 0)
        self.assertEqual(self.run_main("close-remote", "demo")[0], 0)
        calls = len(self.exec_calls())
        code, out, err = self.run_main("close-remote", "demo")
        self.assertEqual(code, 0, err)
        self.assertEqual(len(self.exec_calls()), calls + 1)
        self.assertEqual(self.row()["status"], "closing")


class CloseRemoteReapTest(ReapBase):
    def opened_address(self):
        self.assertEqual(self.run_main(*self.open_args())[0], 0)
        return self.row()["hc"]["address"]

    def test_close_reaps_the_row_without_touching_a_finished_foreign_terminal(self):
        address = self.opened_address()
        self.set_terminal(address, "finished", name="user-build", labels={"fm.notice": "4:closed:-:0"})
        before = self.terminals()
        fsn.mark_entry(self.padir, self.row(), attach={"address": address})

        code, out, err = self.run_main("close-remote", "demo")

        self.assertEqual(code, 0, err)
        self.assertEqual(self.hc_calls("kill", "rm"), [])
        self.assertEqual(self.terminals(), before)
        self.assertNotIn("could not be removed", err)
        row = self.row()
        self.assertEqual((row["status"], row["reaped"]), ("closing", True))
        self.assertNotIn("noticeSeq", row)

    def test_a_finished_terminal_is_removed_after_close(self):
        address = self.opened_address()
        self.set_terminal(address, "finished")
        code, out, err = self.run_main("close-remote", "demo")
        self.assertEqual(code, 0, err)
        self.assertEqual(self.hc_calls("rm"), [["rm", address]])
        self.assertNotIn("still running", err)

    def test_a_running_terminal_is_reported_after_the_bounded_poll(self):
        address = self.opened_address()
        self.set_terminal(address, "live")
        # Only fsn's `time` name is swapped: `fsn.time.sleep` is the global time.sleep, which subprocess._wait also polls with.
        fake_time = mock.Mock(wraps=fsn.time)
        with mock.patch.object(fsn, "time", fake_time), mock.patch.object(fake_time, "sleep") as sleep:
            code, out, err = self.run_main("close-remote", "demo")
        self.assertEqual(code, 0, err)
        self.assertEqual(sleep.call_count, fsn.REAP_POLLS)
        self.assertEqual(self.hc_calls("rm"), [])
        self.assertIn("remote terminal still running; the opening session's watcher removes it while that session runs, when the child reports closed; otherwise foreman session prune once it has finished", err)
        self.assertEqual(self.row()["status"], "closing")


class InUseByTest(unittest.TestCase):
    def test_machine_entries_closing_or_closed_do_not_hold_a_local_dir(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            wt = Path(d) / "wt"
            wt.mkdir()
            state = Path(d) / "state"
            state.mkdir()
            for status in ("closing", "closed"):
                entry = {"label": "r", "child": "c1", "status": status, "machine": "alpha", "cwd": str(wt)}
                (state / "sessions.json").write_text(json.dumps({"sessions": [entry]}), "utf-8")
                self.assertIsNone(fcl.in_use_by(str(state), "caller", str(wt)), status)
            entry = {"label": "r", "child": "c1", "status": "open", "cwd": str(wt)}
            (state / "sessions.json").write_text(json.dumps({"sessions": [entry]}), "utf-8")
            self.assertEqual(fcl.in_use_by(str(state), "caller", str(wt)), "c1")


class UnknownReapReportedTest(ReapBase):
    def test_close_remote_warns_when_hc_fails_but_stays_rc0(self):
        self.assertEqual(self.run_main(*self.open_args())[0], 0)
        with mock.patch.object(fsn, "reap_remote_terminal", return_value="unknown"):
            code, out, err = self.run_main("close-remote", "demo")
        self.assertEqual(code, 0, err)
        self.assertIn("could not be removed (hc get/rm failed)", err)
        self.assertEqual(self.row()["status"], "closing")

    def test_prune_warns_once_for_several_unknown_entries(self):
        self.seed("closed")
        path = self.padir / "pi-foreman" / "state" / "sessions.json"
        reg = json.loads(path.read_text("utf-8"))
        reg["sessions"].append(dict(reg["sessions"][0], label="other", child="fm-other-abc123",
                                    hc={"address": "alpha/t8", "space": None, "tab": None}))
        path.write_text(json.dumps(reg), "utf-8")
        code, out, err = self.run_main("prune", FAKE_HC_FAIL="1")
        self.assertEqual(code, 0, err)
        self.assertEqual(err.count("could not be removed"), 1)
        self.assertIn("demo, other", err)
        self.assertEqual([s["status"] for s in self.parent_registry()], ["closed", "closed"])

    def test_prune_warns_separately_for_an_unconfigured_machine_and_an_hc_failure(self):
        self.write_config({"vm2": {}})
        path = self.padir / "pi-foreman" / "state" / "sessions.json"
        for expired in (False, True):
            with self.subTest(expired=expired):
                fields = {"closeTriedAt": 0} if expired else {}
                self.seed("open", "vm1/t9", label="unconfigured", machine="vm1", **fields)
                reg = json.loads(path.read_text("utf-8"))
                reg["sessions"].append(dict(reg["sessions"][0], label="unreadable", child="fm-unreadable-abc123",
                                            machine="vm2", hc={"address": "vm2/t8"}))
                path.write_text(json.dumps(reg), "utf-8")
                before = len(self.hc_calls("get", "kill", "rm"))
                code, out, err = self.run_main("prune", FAKE_HC_GET_FAIL="1")
                self.assertEqual(code, 0, err)
                self.assertEqual(self.hc_calls("get", "kill", "rm")[before:], [["get", "vm2/t8", "--json"]])
                self.assertEqual([s["status"] for s in self.parent_registry()], ["open", "open"])
                self.assertEqual(self.row(), reg["sessions"][0])
                self.assertCountEqual(err.splitlines(), [
                    "pi-foreman session: unconfigured@vm1: machine is not in sessions.machines; "
                    "its state was not read and the entry stays open",
                    "pi-foreman session: remote terminal could not be removed (hc get/rm failed) for unreadable; "
                    "prune or close-remote --force retries",
                ])

    def test_prune_warns_for_a_closing_entry_too(self):
        self.seed("closing")
        code, out, err = self.run_main("prune", FAKE_HC_FAIL="1")
        self.assertEqual(code, 0, err)
        self.assertIn("could not be removed", err)
        self.assertEqual(self.row()["status"], "closing")


class RmNotFoundTest(unittest.TestCase):
    def run_with(self, rm_rc, rm_err):
        def fake_run(cmd, **kw):
            if cmd[1] == "rm":
                return mock.Mock(returncode=rm_rc, stdout=b"", stderr=rm_err)
            return mock.Mock(returncode=0, stdout=b'{"state": "finished", "name": "fm-demo-abc123"}', stderr=b"")
        entry = {"child": "fm-demo-abc123", "hc": {"address": "alpha/t9"}}
        with mock.patch.object(fsn, "hc_bin", return_value="/x/hc"), \
                mock.patch.object(fsn.subprocess, "run", side_effect=fake_run):
            return fsn.reap_remote_terminal(entry)

    def test_rm_not_found_means_gone(self):
        self.assertEqual(self.run_with(3, b'{"error": {"kind": "not_found"}}'), "gone")

    def test_other_rm_failure_is_unknown(self):
        self.assertEqual(self.run_with(1, b"boom"), "unknown")
        self.assertEqual(self.run_with(3, b"boom"), "unknown")


class ForceDropTest(ReapBase):
    def test_force_drops_with_a_warning_when_hc_fails(self):
        self.seed("closing")
        code, out, err = self.run_main("close-remote", "demo", "--force", FAKE_HC_FAIL="1")
        self.assertEqual(code, 0, err)
        self.assertIn("was not removed", err)
        self.assertIn("marked closed anyway", err)
        self.assertEqual(self.row()["status"], "closed")
        self.assertTrue(self.row()["reaped"])

    def test_force_drops_with_a_warning_when_the_address_is_invalid(self):
        self.seed("closing", address="bad address;")
        code, out, err = self.run_main("close-remote", "demo", "--force")
        self.assertEqual(code, 0, err)
        self.assertIn("no usable remote terminal address", err)
        self.assertEqual(self.row()["status"], "closed")

    def test_a_clean_force_prints_no_warning(self):
        self.seed("closing")
        self.set_terminal("alpha/t9", "finished")
        code, out, err = self.run_main("close-remote", "demo", "--force")
        self.assertEqual(code, 0, err)
        self.assertNotIn("was not removed", err)


if __name__ == "__main__":
    unittest.main()
