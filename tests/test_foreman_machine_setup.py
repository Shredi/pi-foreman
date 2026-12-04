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


class MachineSetupPeerTest(unittest.TestCase):
    """`--peer <parentName>` and the remote's relay command written as crossMachine.machines.<name>.remoteArgv here."""

    WORDS = ["C:/Program Files/nodejs/node.exe", "C:/Users/me/.pi/agent/intercom/relay.mjs"]
    REMOTE = ["C:/Program Files/nodejs/node.exe", "C:\\Users\\me\\.pi\\agent\\intercom\\relay.mjs"]

    def setUp(self):
        self.adir = Path(tempfile.mkdtemp(prefix="machine_setup_peer_")).resolve()
        self.addCleanup(shutil.rmtree, str(self.adir), True)
        (self.adir / "settings.json").write_text(json.dumps({"packages": []}), "utf-8")
        (self.adir / "intercom").mkdir()
        (self.adir / "intercom" / "relay-argv.json").write_text(json.dumps({"remoteArgv": self.WORDS}), "utf-8")
        self.cfg = self.adir / "intercom" / "config.json"
        self.cfg.write_text(json.dumps({"inboundTrigger": "always", "crossMachine": {"transport": "hc", "remoteArgv": ["x"],
                                                                                      "machines": {"other": {"remoteArgv": ["y"]}}}}), "utf-8")

    def line(self, argv_json, eol="\n"):
        return ("intercom relay: writing x\nOther machines reach this machine with: \"remoteArgv\": %s%s" % (argv_json, eol)).encode()

    def run_setup(self, side_effect, dry_run=False, entry=None):
        calls = []

        def fake_call(cmd, stdout=None, stderr=None, **_):
            calls.append(list(cmd))
            return side_effect(len(calls), stdout, stderr)

        args = mock.Mock(agent_dir=str(self.adir), dry_run=dry_run)
        args.name = "alpha"
        err = io.StringIO()
        with mock.patch.object(fsn, "machine_entry", return_value=(entry if entry is not None else {}, ["foreman"])), \
                mock.patch.object(fsn, "hc_required", return_value="/bin/hc"), \
                mock.patch.object(fsn, "check_hc_machine"), \
                mock.patch.object(fsn, "short_hostname", return_value="myhost"), \
                mock.patch.object(fsn.subprocess, "call", side_effect=fake_call), \
                mock.patch.object(fsn.sys, "stderr", err), redirect_stdout(io.StringIO()) as out:
            rc = fsn.cmd_machine_setup(args)
        return rc, calls, out.getvalue(), err.getvalue()

    def stored(self):
        return json.loads(self.cfg.read_text("utf-8"))

    def ok(self, payload):
        def effect(n, out, err):
            out.write(payload)
            return 0
        return effect

    def test_peer_flag_uses_parent_name_and_words_follow(self):
        rc, calls, out, err = self.run_setup(self.ok(b""), entry={"parentName": "mac-1"})
        self.assertEqual(rc, 0)
        self.assertEqual(calls[0][-6:], ["--peer", "mac-1", "--remote-argv-word", self.WORDS[0], "--remote-argv-word", self.WORDS[1]])

    def test_peer_defaults_to_the_short_hostname(self):
        rc, calls, out, err = self.run_setup(self.ok(b""))
        self.assertEqual(calls[0][calls[0].index("--peer") + 1], "myhost")

    def test_bad_parent_name_falls_back_to_the_short_hostname(self):
        rc, calls, out, err = self.run_setup(self.ok(b""), entry={"parentName": "a@b"})
        self.assertEqual(calls[0][calls[0].index("--peer") + 1], "myhost")

    def test_reserved_remote_name_is_refused_and_nothing_is_written(self):
        before = self.cfg.read_text("utf-8")
        for name in ("__proto__", "constructor", "prototype"):
            for dry in (False, True):
                args = mock.Mock(agent_dir=str(self.adir), dry_run=dry)
                args.name = name
                with mock.patch.object(fsn.subprocess, "call") as call, self.assertRaises(fsn.Refused) as cm:
                    fsn.cmd_machine_setup(args)
                self.assertIn("reserved", str(cm.exception))
                call.assert_not_called()
        self.assertEqual(self.cfg.read_text("utf-8"), before)

    def test_reserved_parent_name_falls_back_to_the_short_hostname(self):
        rc, calls, out, err = self.run_setup(self.ok(b""), entry={"parentName": "constructor"})
        self.assertEqual(calls[0][calls[0].index("--peer") + 1], "myhost")

    def test_no_words_no_peer(self):
        (self.adir / "intercom" / "relay-argv.json").unlink()
        rc, calls, out, err = self.run_setup(self.ok(b""))
        self.assertNotIn("--peer", calls[0])

    def test_stdout_line_is_parsed_shown_and_written_keeping_other_keys(self):
        rc, calls, out, err = self.run_setup(self.ok(self.line(json.dumps(self.WORDS))))
        self.assertEqual(rc, 0)
        cm = self.stored()["crossMachine"]
        self.assertEqual(cm["machines"]["alpha"], {"remoteArgv": self.WORDS})
        self.assertEqual(cm["machines"]["other"], {"remoteArgv": ["y"]})
        self.assertEqual(cm["remoteArgv"], ["x"])
        self.assertEqual(cm["transport"], "hc")
        self.assertEqual(self.stored()["inboundTrigger"], "always")
        self.assertIn("Other machines reach this machine with", out)  # the remote's stdout is still shown
        self.assertIn("wrote crossMachine.machines.alpha.remoteArgv", out)
        self.assertEqual([p.name for p in (self.adir / "intercom").iterdir() if p.name.startswith(".config-")], [])

    def test_crlf_windows_line_with_escaped_backslashes(self):
        self.assertEqual(self.REMOTE[1], "C:\\Users\\me\\.pi\\agent\\intercom\\relay.mjs")
        rc, calls, out, err = self.run_setup(self.ok(self.line(json.dumps(self.REMOTE), eol="\r\n")))
        self.assertEqual(rc, 0)
        self.assertEqual(self.stored()["crossMachine"]["machines"]["alpha"]["remoteArgv"], self.REMOTE)

    def test_old_remote_without_peer_falls_back_to_the_call_with_words(self):
        def effect(n, out, err):
            if n == 1:
                err.write(b"Unknown argument: --peer\nUsage: node setup.mjs [--remote-argv-word <word>]...\n")
                return 2
            out.write(self.line(json.dumps(self.WORDS)))
            return 0

        rc, calls, out, err = self.run_setup(effect)
        self.assertEqual(rc, 0)
        self.assertEqual(len(calls), 2)
        self.assertIn("--peer", calls[0])
        self.assertNotIn("--peer", calls[1])
        self.assertEqual(calls[1][-4:], ["--remote-argv-word", self.WORDS[0], "--remote-argv-word", self.WORDS[1]])
        self.assertIn("older pi-foreman without --peer", err)
        self.assertNotIn("setup failed on alpha", err)
        self.assertEqual(self.stored()["crossMachine"]["machines"]["alpha"]["remoteArgv"], self.WORDS)

    def test_remote_older_than_both_flags_ends_without_words(self):
        def effect(n, out, err):
            if n == 1:
                err.write(b"Unknown argument: --peer\nUsage: ... --remote-argv-word\n")
                return 2
            if n == 2:
                err.write(b"Unknown argument: --remote-argv-word\nUsage: x\n")
                return 2
            return 0

        rc, calls, out, err = self.run_setup(effect)
        self.assertEqual(rc, 0)
        self.assertEqual(len(calls), 3)
        self.assertNotIn("--remote-argv-word", calls[2])
        self.assertNotIn("--peer", calls[2])

    def test_local_config_without_a_line_gets_the_hint_only(self):
        before = self.cfg.read_text("utf-8")
        rc, calls, out, err = self.run_setup(self.ok(b"nothing useful\n"))
        self.assertEqual(rc, 0)
        self.assertEqual(self.cfg.read_text("utf-8"), before)
        self.assertIn("crossMachine.machines.alpha.remoteArgv", out)

    def test_bad_parsed_value_is_not_written(self):
        for bad in ('["-x", "y"]', '["a;b"]', '[]', json.dumps(["w"] * 9), '["a", ', '"str"', '[1]'):
            before = self.cfg.read_text("utf-8")
            rc, calls, out, err = self.run_setup(self.ok(self.line(bad)))
            self.assertEqual(rc, 0, bad)
            self.assertEqual(self.cfg.read_text("utf-8"), before, bad)
            self.assertIn("crossMachine.machines.alpha.remoteArgv", out, bad)

    def test_dry_run_prints_only(self):
        before = self.cfg.read_text("utf-8")
        rc, calls, out, err = self.run_setup(self.ok(self.line(json.dumps(self.WORDS))), dry_run=True)
        self.assertEqual(rc, 0)
        self.assertEqual(calls[-1][-1], "--dry-run")
        self.assertEqual(self.cfg.read_text("utf-8"), before)
        self.assertIn("would write crossMachine.machines.alpha.remoteArgv", out)

    def test_missing_local_config_is_not_created(self):
        self.cfg.unlink()
        rc, calls, out, err = self.run_setup(self.ok(self.line(json.dumps(self.WORDS))))
        self.assertEqual(rc, 0)
        self.assertFalse(self.cfg.exists())
        self.assertIn("could not write", err)
        self.assertIn("crossMachine.machines.alpha.remoteArgv", out)

    def test_failed_remote_writes_nothing(self):
        before = self.cfg.read_text("utf-8")

        def effect(n, out, err):
            out.write(self.line(json.dumps(self.WORDS)))
            err.write(b"boom\n")
            return 3

        rc, calls, out, err = self.run_setup(effect)
        self.assertEqual(rc, 3)
        self.assertEqual(self.cfg.read_text("utf-8"), before)


class _Cp1252Out:
    """A stdout whose codec cannot hold non-ASCII text, like a piped Windows console (cp1252 without the character)."""
    encoding = "ascii"

    def __init__(self):
        self.parts = []

    def write(self, text):
        text.encode(self.encoding)  # raises UnicodeEncodeError for non-ASCII
        self.parts.append(text)

    def flush(self):
        pass


class RunSetupCommandEncodingTest(unittest.TestCase):
    def test_unencodable_line_is_kept_and_the_pipe_keeps_draining(self):
        out = _Cp1252Out()
        script = "import sys; sys.stdout.buffer.write(('caf\\u00e9 \\u4e2d\\nremoteArgv\\n').encode('utf-8'))"
        with mock.patch.object(fsn.sys, "stdout", out):
            rc, err, text = fsn.run_setup_command([sys.executable, "-c", script])
        self.assertEqual(rc, 0)
        self.assertIn("remoteArgv", text)
        self.assertIn("caf\u00e9", text)
        self.assertIn("remoteArgv", "".join(out.parts))


if __name__ == "__main__":
    unittest.main()
