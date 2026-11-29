"""`foreman machine setup <name>`, installed_addon_ids and intercom_transport (remote-windows-2 item 7)."""
from __future__ import annotations

import io
import json
import shlex
import shutil
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

TESTS = Path(__file__).resolve().parent
sys.path.insert(0, str(TESTS))
import test_foreman_session_remote as rt  # noqa: E402

fsn = rt.fsn


class MachineSetupTest(unittest.TestCase):
    def setUp(self):
        self.adir = Path(tempfile.mkdtemp(prefix="machine_setup_")).resolve()
        self.addCleanup(shutil.rmtree, str(self.adir), True)

    def settings(self, packages):
        (self.adir / "settings.json").write_text(json.dumps({"packages": packages}), "utf-8")

    def test_installed_addon_ids_match_packages_by_source(self):
        self.settings(["npm:pi-polish@0.1.2", {"source": "git:github.com/x/pi-quiver"}, "npm:pi-polish-extra"])
        ids = fsn.installed_addon_ids(self.adir)
        self.assertIn("polish", ids)
        self.assertIn("quiver", ids)
        self.assertEqual(ids, sorted(ids))
        self.assertEqual(len(ids), 2)

    def test_installed_addon_ids_without_settings(self):
        self.assertEqual(fsn.installed_addon_ids(self.adir), [])

    def test_intercom_transport(self):
        self.assertIsNone(fsn.intercom_transport(self.adir))
        (self.adir / "intercom").mkdir()
        (self.adir / "intercom" / "config.json").write_text(json.dumps({"crossMachine": {"transport": "hc"}}), "utf-8")
        self.assertEqual(fsn.intercom_transport(self.adir), "hc")

    def test_dry_run_prints_the_hc_exec_command(self):
        self.settings(["npm:pi-polish"])
        args = mock.Mock(agent_dir=str(self.adir), name="x", dry_run=True)
        args.name = "alpha"
        with mock.patch.object(fsn, "machine_entry", return_value=({}, ["foreman"])), \
                mock.patch.object(fsn, "hc_required", return_value="/bin/hc"), \
                mock.patch.object(fsn.subprocess, "call") as call, redirect_stdout(io.StringIO()) as out:
            rc = fsn.cmd_machine_setup(args)
        self.assertEqual(rc, 0)
        call.assert_not_called()
        self.assertEqual(shlex.split(out.getvalue()), ["/bin/hc", "exec", "--on", "alpha", "--timeout", "600", "--", "foreman", "setup", "--addon", "polish",
                                                       "--intercom-hc", "--machine-name", "alpha"])

    def test_run_calls_hc(self):
        self.settings([])
        args = mock.Mock(agent_dir=str(self.adir), dry_run=False)
        args.name = "alpha"
        with mock.patch.object(fsn, "machine_entry", return_value=({}, ["foreman"])), \
                mock.patch.object(fsn, "hc_required", return_value="/bin/hc"), \
                mock.patch.object(fsn.subprocess, "call", return_value=0) as call:
            self.assertEqual(fsn.cmd_machine_setup(args), 0)
        self.assertEqual(call.call_args.args[0][-3:], ["--intercom-hc", "--machine-name", "alpha"])


class MachineSetupRelayArgvTest(unittest.TestCase):
    """The remote learns how to reach this machine: one --remote-argv-word per word of relay-argv.json."""

    WORDS = ["C:/Program Files/nodejs/node.exe", "C:/Users/me/.pi/agent/intercom/relay.mjs"]

    def setUp(self):
        self.adir = Path(tempfile.mkdtemp(prefix="machine_setup_relay_")).resolve()
        self.addCleanup(shutil.rmtree, str(self.adir), True)
        (self.adir / "settings.json").write_text(json.dumps({"packages": []}), "utf-8")

    def write_argv(self, value):
        (self.adir / "intercom").mkdir(exist_ok=True)
        (self.adir / "intercom" / "relay-argv.json").write_text(json.dumps({"remoteArgv": value}), "utf-8")

    def args(self, dry_run=False):
        args = mock.Mock(agent_dir=str(self.adir), dry_run=dry_run)
        args.name = "alpha"
        return args

    def run_setup(self, dry_run, side_effect):
        calls = []

        def fake_call(cmd, stderr=None, **_):
            calls.append(list(cmd))
            return side_effect(len(calls), stderr)

        err = io.StringIO()
        with mock.patch.object(fsn, "machine_entry", return_value=({}, ["foreman"])), \
                mock.patch.object(fsn, "hc_required", return_value="/bin/hc"), \
                mock.patch.object(fsn, "check_hc_machine"), \
                mock.patch.object(fsn.subprocess, "call", side_effect=fake_call), \
                mock.patch.object(fsn.sys, "stderr", err), redirect_stdout(io.StringIO()) as out:
            rc = fsn.cmd_machine_setup(self.args(dry_run))
        return rc, calls, out.getvalue(), err.getvalue()

    def test_words_are_passed_one_per_flag_including_a_word_with_a_space(self):
        self.write_argv(self.WORDS)
        rc, calls, out, err = self.run_setup(False, lambda n, e: 0)
        self.assertEqual(rc, 0)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][-4:], ["--remote-argv-word", self.WORDS[0], "--remote-argv-word", self.WORDS[1]])
        self.assertIn("crossMachine.remoteArgv", out)
        self.assertNotIn("crossMachine.remoteArgv", err)

    def test_dry_run_prints_the_words_in_the_command(self):
        self.write_argv(self.WORDS)
        rc, calls, out, err = self.run_setup(True, lambda n, e: 0)
        self.assertEqual(rc, 0)
        self.assertEqual(shlex.split(out.splitlines()[0])[-4:], ["--remote-argv-word", self.WORDS[0], "--remote-argv-word", self.WORDS[1]])

    def test_missing_file_gives_a_hint_and_no_flag(self):
        rc, calls, out, err = self.run_setup(False, lambda n, e: 0)
        self.assertEqual(rc, 0)
        self.assertNotIn("--remote-argv-word", calls[0])
        self.assertIn("run foreman setup --intercom-hc here first so alpha learns how to reach this machine", err)

    def test_invalid_file_is_ignored(self):
        self.write_argv(["-x"])
        rc, calls, out, err = self.run_setup(False, lambda n, e: 0)
        self.assertNotIn("--remote-argv-word", calls[0])

    def older_peer(self, n, stderr):
        if n == 1:
            stderr.write(b"Unknown argument: --remote-argv-word\nUsage: node setup.mjs\n")
            return 2
        return 0

    def test_older_peer_is_rerun_once_without_the_words(self):
        self.write_argv(self.WORDS)
        rc, calls, out, err = self.run_setup(False, self.older_peer)
        self.assertEqual(rc, 0)
        self.assertEqual(len(calls), 2)
        self.assertIn("--remote-argv-word", calls[0])
        self.assertNotIn("--remote-argv-word", calls[1])
        self.assertIn("update pi-foreman on alpha (pi update there), then run foreman machine setup alpha again", err)
        self.assertIn("Unknown argument: --remote-argv-word", err)  # the refusal still shows
        self.assertNotIn("setup failed on alpha", err)

    def test_older_peer_dry_run_is_rerun_once_without_the_words(self):
        self.write_argv(self.WORDS)
        rc, calls, out, err = self.run_setup(True, self.older_peer)
        self.assertEqual(rc, 0)
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0][-1], "--dry-run")
        self.assertIn("--remote-argv-word", calls[0])
        self.assertNotIn("--remote-argv-word", calls[1])
        self.assertEqual(calls[1][-1], "--dry-run")
        self.assertIn("update pi-foreman on alpha", err)
        self.assertIn("Unknown argument: --remote-argv-word", err)

    def test_other_failures_are_not_rerun(self):
        self.write_argv(self.WORDS)
        rc, calls, out, err = self.run_setup(False, lambda n, e: (e.write(b"boom\n"), 3)[1])
        self.assertEqual(rc, 3)
        self.assertEqual(len(calls), 1)
        self.assertIn("setup failed on alpha", err)


if __name__ == "__main__":
    unittest.main()
