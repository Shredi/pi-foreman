import json
import os
import stat
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tests"))
sys.path.insert(0, str(ROOT / "bench"))
import test_foreman_bench  # noqa: E402,F401  (stubs the harbor modules)
import wait_session as ws  # noqa: E402
from bench import harbor_agent as ha  # noqa: E402


class DeadPi:
    """A Pi that exits at startup with an error on stderr."""

    def __init__(self, *a, **k):
        self.stderr = ["Error: extension failed to load", "  at startup"]

    def send(self, msg):
        pass

    def _next(self, deadline):
        raise EOFError("pi exited")

    def close(self):
        pass


class BenchStartupTest(unittest.TestCase):
    def test_pi_stderr_is_kept_next_to_rpc_jsonl(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            (tmp / "i.md").write_text("go")
            args = types.SimpleNamespace(out=str(tmp), work=str(tmp), cwd=str(tmp), instruction_file=str(tmp / "i.md"),
                                         cap_seconds=5, quiet_seconds=0)
            status = {}
            with mock.patch.object(ws, "PiRpc", DeadPi):
                ws.drive_rpc(args, {"model": "p/m"}, {"PI_SUBAGENTS_TEMP_ROOT": str(tmp / "s"), "PI_CODING_AGENT_DIR": str(tmp)}, status)
            self.assertEqual(status["status"], "pi_exited")
            self.assertIn("extension failed to load", (tmp / "pi-stderr.log").read_text("utf-8"))

    def test_repo_package_does_not_bring_its_own_subagents_or_intercom(self):
        pkgs = ha._BenchPi.packages(types.SimpleNamespace(KIND="foreman", fake=True))
        repo = [p for p in pkgs if isinstance(p, dict)][0]
        self.assertEqual(repo["source"], ha.R_REPO)
        self.assertEqual(sorted(repo["extensions"]), ["!node_modules/pi-background-tasks/**", "!node_modules/pi-intercom/**", "!node_modules/pi-subagents/**"])
        json.dumps(pkgs)  # lands in settings.json
        self.assertFalse(any("permission" in str(p) for p in pkgs))


class BridgeGateTest(unittest.TestCase):
    """pi-claude-bridge, the Agent SDK and the native binary are installed only for rows that name claude-bridge."""

    def agent(self, row, fake=False, kind="foreman"):
        return types.SimpleNamespace(KIND=kind, fake=fake, row=row)

    def test_copilot_row_installs_no_bridge(self):
        a = self.agent({"provider": "github-copilot", "model": "github-copilot/claude-opus-5.5"})
        self.assertEqual(ha._BenchPi.npm_packages(a), [ha.SUBAGENTS])
        self.assertIsNone(ha._BenchPi.bridge_binary_check(a))
        self.assertFalse(any("claude-bridge" in str(p) for p in ha._BenchPi.packages(a)))
        self.assertEqual(ha._BenchPi.npm_packages(self.agent({"provider": "github-copilot"}, kind="plain")), [])

    def test_bridge_row_installs_bridge_sdk_and_binary_check(self):
        a = self.agent({"provider": "claude-bridge", "model": "claude-bridge/claude-opus-5-5"})
        self.assertEqual(ha._BenchPi.npm_packages(a), [ha.SUBAGENTS, ha.BRIDGE, ha.AGENT_SDK])
        self.assertIn("test -x", ha._BenchPi.bridge_binary_check(a))
        self.assertIn(ha.R_NPM + "/node_modules/pi-claude-bridge", ha._BenchPi.packages(a))

    def test_a_bridge_model_in_a_role_counts(self):
        row = {"provider": "github-copilot", "model": "github-copilot/x", "roles": {"builder": {"model": "github-copilot/y", "strong": {"model": "claude-bridge/z"}}}}
        self.assertEqual(ha._BenchPi.npm_packages(self.agent(row))[-2:], [ha.BRIDGE, ha.AGENT_SDK])
        self.assertTrue(ha.bridge_row(dict(row, roles={}, review_model="claude-bridge/r")))

    def test_fake_row_installs_no_bridge(self):
        a = self.agent({"provider": "foreman-fake"}, fake=True)
        self.assertEqual(ha._BenchPi.npm_packages(a), [ha.SUBAGENTS])
        self.assertIsNone(ha._BenchPi.bridge_binary_check(a))


class BuildWorldAuthTest(unittest.TestCase):
    def test_auth_file_lands_in_the_agent_dir_with_mode_0600_and_the_upload_is_removed(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            src = tmp / "upload-auth.json"
            src.write_text(json.dumps({"p": {"type": "api_key", "key": "k-value-123456"}}), "utf-8")
            os.chmod(src, 0o644)
            args = types.SimpleNamespace(work=str(tmp / "work"), cwd=str(tmp), auth_file=str(src))
            agent = ws.build_world(args, {"agent": "plain", "_packages": []})
            self.assertEqual(json.loads((agent / "auth.json").read_text("utf-8")), {"p": {"type": "api_key", "key": "k-value-123456"}})
            self.assertFalse(src.exists())
            self.assertEqual(ws.auth_names(agent), ["p"])
            if os.name != "nt":
                self.assertEqual(stat.S_IMODE(os.stat(agent / "auth.json").st_mode), 0o600)

    def test_no_auth_file_writes_none(self):
        with tempfile.TemporaryDirectory() as tmp:
            args = types.SimpleNamespace(work=tmp, cwd=tmp)
            agent = ws.build_world(args, {"agent": "plain", "_packages": []})
            self.assertFalse((agent / "auth.json").exists())
            self.assertEqual(ws.auth_names(agent), [])


if __name__ == "__main__":
    unittest.main()
