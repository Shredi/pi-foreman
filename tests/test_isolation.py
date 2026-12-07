"""tests/_isolation.py scrubs the running-session variables only; test switches survive."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PROBE = "import os, tests._isolation; print(sorted(k for k in os.environ if k.startswith(('PI_FOREMAN_', 'PI_SUBAGENT_', 'GIT_CONFIG_'))))"


class TestIsolationScrub(unittest.TestCase):
    def test_session_vars_gone_switches_survive(self):
        env = {k: v for k, v in os.environ.items() if not k.startswith(("PI_FOREMAN_", "PI_SUBAGENT_", "GIT_CONFIG_"))}
        env.update({
            "PI_FOREMAN_LIVE_SMOKE": "1", "PI_FOREMAN_DOCS_ROOT": "/x",
            "PI_FOREMAN_STATE_DIR": "/s", "PI_FOREMAN_HANDOFF_DIR": "/h", "PI_FOREMAN_PARENT_INTERCOM": "p",
            "PI_FOREMAN_PARENT_LABEL": "l", "PI_FOREMAN_SESSION_MODEL": "m",
            "PI_SUBAGENT_CHILD": "1", "PI_SUBAGENT_PARENT_SESSION": "s",
            "GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "k", "GIT_CONFIG_VALUE_0": "v",
        })
        out = subprocess.run([sys.executable, "-c", PROBE], cwd=str(ROOT), env=env, capture_output=True, text=True, check=True).stdout
        left = eval(out)  # a printed list of variable names
        self.assertIn("PI_FOREMAN_LIVE_SMOKE", left)
        self.assertIn("PI_FOREMAN_DOCS_ROOT", left)
        for gone in ("PI_FOREMAN_STATE_DIR", "PI_FOREMAN_HANDOFF_DIR", "PI_FOREMAN_PARENT_INTERCOM", "PI_FOREMAN_PARENT_LABEL",
                     "PI_FOREMAN_SESSION_MODEL", "PI_SUBAGENT_CHILD", "PI_SUBAGENT_PARENT_SESSION",
                     "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"):
            self.assertNotIn(gone, left)


# A child that imports the file under both of its names, then starts one `python -c` child from code whose file name sits under tests/ (the caller frame).
COVER_PROBE = (
    "import sys; sys.path.insert(0, 'tests'); import _isolation, tests._isolation, subprocess; "
    "exec(compile('subprocess.run([sys.executable, \"-c\", \"pass\"], check=True)', str(__import__('pathlib').Path('tests') / '_probe_caller.py'), 'exec'))"
)


class TestIsolationCoverSwitch(unittest.TestCase):
    def run_probe(self, code, key, run_root=None):
        env = {k: v for k, v in os.environ.items() if k != "PI_FOREMAN_PARITY_COVER"}
        if run_root is not None:
            env["FOREMAN_TEST_TMP_ROOT"] = run_root  # the probe's own temp root: where a switch that fell back to a default would write
        if key is not None:
            env["PI_FOREMAN_PARITY_COVER"] = key
        return subprocess.run([sys.executable, "-c", code], cwd=str(ROOT), env=env, capture_output=True, text=True, check=True).stdout

    def notes(self, d):
        out = []
        for name in sorted(os.listdir(d)):
            if name.startswith("not-followed-") and name.endswith(".jsonl"):
                out += [json.loads(line) for line in (Path(d) / name).read_text("utf-8").splitlines()]
        return out

    def test_key_unset_installs_nothing_and_writes_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            probe = COVER_PROBE + "; print(hasattr(sys, '_pi_foreman_cover_audit'))"
            out = self.run_probe(probe, None, run_root=tmp)
            self.assertEqual(out.strip(), "False")
            self.assertEqual(os.listdir(tmp), [], "the key-unset run wrote nothing under its temp root")
            # control: the same probe with the key set does write there, so the empty directory above proves something
            key = os.path.join(tmp, "cover")
            self.run_probe(COVER_PROBE, key, run_root=tmp)
            self.assertEqual(len(self.notes(key)), 1)

    def test_key_set_notes_a_python_c_child_once_with_its_caller(self):
        with tempfile.TemporaryDirectory() as tmp:
            key = os.path.join(tmp, "cover")
            self.run_probe(COVER_PROBE, key)
            notes = self.notes(key)
            self.assertEqual(len(notes), 1, notes)
            self.assertEqual(notes[0]["argv"][1:], ["-c", "pass"])
            self.assertEqual(notes[0]["caller"], "tests/_probe_caller.py:1")

    def test_a_child_that_runs_through_the_hook_is_not_noted(self):
        probe = ("import sys, subprocess; sys.path.insert(0, 'tests'); import _isolation; "
                 "subprocess.run([sys.executable, '-X', 'utf8', 'scripts/parity_hook.py', 'nonsense'], capture_output=True)")
        with tempfile.TemporaryDirectory() as tmp:
            key = os.path.join(tmp, "cover")
            self.run_probe(probe, key)
            self.assertFalse(os.path.isdir(key) and self.notes(key))

    def test_a_child_with_an_unrelated_argument_named_parity_hook_is_noted(self):
        probe = ("import sys, subprocess; sys.path.insert(0, 'tests'); import _isolation; "
                 "subprocess.run([sys.executable, '-c', 'pass', 'elsewhere/parity_hook.py'], capture_output=True)")
        with tempfile.TemporaryDirectory() as tmp:
            key = os.path.join(tmp, "cover")
            self.run_probe(probe, key)
            notes = self.notes(key)
            self.assertEqual(len(notes), 1, notes)
            self.assertEqual(notes[0]["argv"][-1], "elsewhere/parity_hook.py")

    def test_a_child_that_is_not_python_is_not_noted(self):
        probe = "import sys, subprocess; sys.path.insert(0, 'tests'); import _isolation; subprocess.run(['git', '--version'], capture_output=True)"
        with tempfile.TemporaryDirectory() as tmp:
            key = os.path.join(tmp, "cover")
            self.run_probe(probe, key)
            self.assertFalse(os.path.isdir(key) and self.notes(key))

    def test_an_unwritable_key_does_not_break_the_test_process(self):
        with tempfile.TemporaryDirectory() as tmp:
            blocker = os.path.join(tmp, "file")
            Path(blocker).write_text("x", "utf-8")
            self.run_probe(COVER_PROBE, os.path.join(blocker, "cover"))


if __name__ == "__main__":
    unittest.main()
