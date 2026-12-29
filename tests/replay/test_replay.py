"""Golden replay scenarios on the fake provider (design section 10, ledger items 43, 60, 69).

Run:  python -m unittest discover -s tests/replay -v
Needs node, Pi 1.11.x (global npm install, Pi's managed install under ~/.pi/agent/install, or
FOREMAN_PI_CLI) and the repo's node_modules (npm install: pi-subagents, permission system, intercom).
A missing Pi CLI is always an error naming the paths tried (driver.resolve_pi_cli), never a skip of
every scenario. Other missing prerequisites skip, unless FOREMAN_REPLAY_REQUIRED=1 (CI).
FOREMAN_REPLAY_UPDATE_GOLDEN=1 rewrites the golden files from the current run.
"""
from __future__ import annotations

import json
import os
import shutil
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import driver
from driver import PROVIDER_A, PROVIDER_B, Rig, load_fixture, marker, notifications, shape, tool_results, trace_of


def _unavailable():
    if not shutil.which("node"):
        return "node not on PATH"
    driver.pi_cli()  # raises: no Pi CLI fails the run loudly instead of skipping every scenario
    try:
        driver.bundled_check()
    except Exception as exc:  # noqa: BLE001 - any setup failure means "cannot replay here"
        return str(exc)
    return None


REASON = _unavailable()
if REASON and os.environ.get("FOREMAN_REPLAY_REQUIRED") == "1":
    raise RuntimeError("replay prerequisites missing: %s" % REASON)

GOLDEN = Path(__file__).resolve().parent / "golden"


@unittest.skipIf(REASON is not None, "replay prerequisites missing: %s" % REASON)
class ReplayCase(unittest.TestCase):
    maxDiff = None

    def setUp(self):
        self.t0 = time.time()
        self.rigs = []

    def tearDown(self):
        sys.stderr.write("[replay] %s: %.1fs\n" % (self.id().rsplit(".", 1)[-1], time.time() - self.t0))

    def rig(self, name, script, **kw):
        r = Rig(name, script, **kw)
        self.rigs.append(r)
        self.addCleanup(r.close)  # runs after errors and failures too
        return r

    def user_permissions(self, rig, body):
        """Write the user permissions file (`<agent>/pi-foreman/permissions.json`) before the rig starts: pattern rules (`allow`, `ask`, `deny`)
        and the classifier whitelist (`classifier.allow` / `classifier.deny`). Without a whitelist the classifier makes no model call."""
        d = rig.agent / "pi-foreman"
        d.mkdir(parents=True, exist_ok=True)
        (d / "permissions.json").write_text(json.dumps(body), "utf-8")

    def assert_default_role_launch(self, records):
        """Ledger item 26: a gate record names `default-role-launch` for the owner's role launch (no review call stands in for it)."""
        rules = [r.get("rule") for r in records if r.get("event") == "guard" and r.get("guard") == "gate" and r.get("toolFamily") == "subagent"]
        self.assertIn("default-role-launch", rules, rules)

    def golden(self, name, actual):
        """Compare {key: shaped trace} with golden/<name>.json (or rewrite it on request)."""
        path = GOLDEN / (name + ".json")
        if os.environ.get("FOREMAN_REPLAY_UPDATE_GOLDEN") == "1":
            GOLDEN.mkdir(exist_ok=True)
            path.write_text(json.dumps(actual, indent=1) + "\n", "utf-8")
        self.assertEqual(actual, json.loads(path.read_text("utf-8")))


class TestLedgerFlow(ReplayCase):
    """Item 60: session marker written at session_start (decision C2) and session-scoped ledgers."""

    def test_marker_spawn_stop_and_second_session(self):
        rig = self.rig("ledger", load_fixture("ledger_flow"))
        a = rig.start()
        sid_a = a.session_id()
        # C2: the adapter wrote the marker at session_start, before any ledger exists.
        m = marker(rig, sid_a)
        self.assertIsNotNone(m, "no session marker after session_start")
        self.assertEqual(m.get("session_id"), sid_a)
        self.assertNotIn("ledger", m)

        recs = a.prompt("[[replay:a1]] start", timeout=60)
        [(_, err, text)] = tool_results(recs, "subagent")
        self.assertTrue(err)
        self.assertIn("LEDGER GUARD", text)
        self.assertIn("no ledger of its own", text)

        recs = a.prompt("[[replay:a2]] continue", timeout=60)
        res = tool_results(recs)
        self.assertEqual([(n, e) for n, e, _ in res], [("write", False), ("bash", False), ("subagent", False)])
        ledger = rig.project / ".workflow" / "LEDGER-replay.md"
        self.assertIn("LEDGER-replay.md: 2 open item(s)", res[1][2])  # `ledger` shim on PATH, same session
        self.assertEqual(Path(marker(rig, sid_a)["ledger"]).resolve(), ledger.resolve())
        def stop_holds(records):
            return [r["entry"] for r in records if r.get("type") == "entry_appended" and (r.get("entry") or {}).get("customType") == "pi-foreman-stop-gate"]
        # The launching run ends with the child still running: a pause, the stop gate is not spent yet.
        self.assertEqual(stop_holds(recs), [])
        notice, more = a.wait_child_notify(timeout=90)
        self.assertIn("child result", notice)
        holds = stop_holds(more)  # the run the child's notice starts ends with the items still open
        self.assertEqual(len(holds), 1, "stop gate did not hold exactly once while items are open")
        self.assertIn("still has 2 open item(s)", holds[0]["content"])
        a.close()

        b = rig.start()
        sid_b = b.session_id()
        self.assertNotEqual(sid_a, sid_b)
        recs = b.prompt("[[replay:b1]] start", timeout=60)
        res = tool_results(recs)
        self.assertEqual([(n, e) for n, e, _ in res], [("subagent", True), ("bash", True)])  # ledger exits 1: unbound
        self.assertIn("no ledger of its own", res[0][2])
        self.assertIn("this session has no ledger of its own", res[1][2])
        self.assertNotIn("ledger", marker(rig, sid_b))
        b.close()

        t = rig.traces()
        self.assert_default_role_launch(t["trace-" + sid_a])  # ledger item 26: the launch no longer shows as a review 'allow' in the golden
        self.assert_default_role_launch(t["trace-" + sid_b])
        self.golden("ledger_flow", {"sessionA": shape(t["trace-" + sid_a]), "sessionB": shape(t["trace-" + sid_b])})


class TestWriteGate(ReplayCase):
    def test_new_ledger_without_tier_is_not_written(self):
        ledger = ".workflow/LEDGER-new.md"
        script = {"foreman": {"no_tier": [
            {"tools": [{"name": "write", "arguments": {"path": ledger, "content": "# Ledger\n\n- [ ] 1. Complete the work\n"}}]},
            {"text": "Done."},
        ]}}
        rig = self.rig("no-tier", script)
        pi = rig.start()
        [(name, err, text)] = tool_results(pi.prompt("[[replay:no_tier]] start", timeout=60))
        self.assertEqual((name, err), ("write", True))
        self.assertIn("ledger_tier_required", text)
        self.assertIn("Tier: <tier>", text)
        self.assertFalse((rig.project / ledger).exists())

    def test_write_over_foreign_ledger_blocked(self):
        rig = self.rig("write", load_fixture("write_gate"))
        a = rig.start()
        sid_a = a.session_id()
        res = tool_results(a.prompt("[[replay:w1]] start", timeout=60))
        self.assertEqual([(n, e) for n, e, _ in res], [("write", False)])
        a.close()
        ledger = rig.project / ".workflow" / "LEDGER-other.md"
        before = ledger.read_text("utf-8")

        b = rig.start()
        sid_b = b.session_id()
        [(name, err, text)] = tool_results(b.prompt("[[replay:w2]] start", timeout=60))
        self.assertEqual((name, err), ("write", True))
        self.assertIn("LEDGER", text)
        self.assertEqual(ledger.read_text("utf-8"), before)
        b.close()
        t = rig.traces()
        self.golden("write_gate", {"sessionA": shape(t["trace-" + sid_a]), "sessionB": shape(t["trace-" + sid_b])})


class TestDestructiveGuard(ReplayCase):
    """A floor deny (`rm -rf /`, `floor-rm-system`) on `bash`, and on the same call made from inside `codemode`.
    Pi no longer runs the legacy destructive guard; the gate's floors refuse the call."""

    def test_bash_and_codemode_denied(self):
        rig = self.rig("destructive", load_fixture("destructive"))
        pi = rig.start()
        sid = pi.session_id()
        res = tool_results(pi.prompt("[[replay:c1]] start", timeout=60))
        # The nested call made by the codemode script is hooked and reported as its own bash call.
        # then a heredoc that only mentions `.pi` in prose: the gate walks a heredoc body as data (item 23: the old
        # overlay scanned bodies and stopped it), so the read-only `cat` runs
        self.assertEqual([(n, e) for n, e, _ in res], [("bash", True), ("bash", True), ("codemode", True), ("bash", False)])
        self.assertTrue(res[0][2].startswith("pi-foreman: denied by the permission floor (rm-system)"), res[0][2])
        self.assertTrue(res[1][2].startswith("pi-foreman: denied by the permission floor (rm-system)"), res[1][2])
        self.assertIn("Script failed", res[2][2])
        self.assertIn("denied by the permission floor (rm-system)", res[2][2])
        self.assertIn("the .pi dir and $x are prose", res[3][2])
        pi.close()
        self.golden("destructive", {"session": shape(rig.traces()["trace-" + sid])})


class TestAskHandling(ReplayCase):
    """A judge-first ask: RPC answers it through extension_ui_request; print/JSON mode blocks it.
    The command is `git branch -D old-topic`: on the judge-first list, and the fake judge (`review-owner`) answers `owner` with a class, so the owner is asked (an unsure judge refuses and asks nobody: test_replay_review.py)."""

    def test_ask_rpc_approve_deny_and_no_ui(self):
        rig = self.rig("ask", load_fixture("ask"), config={"providers": {PROVIDER_A: {"review": {"model": "%s/review-owner" % PROVIDER_A}}}})
        pi = rig.start()
        sid = pi.session_id()
        recs = pi.prompt("[[replay:d1]] approve", answers=[{"value": "allow once"}], timeout=60)
        asks = [r for r in recs if r.get("type") == "extension_ui_request" and r.get("method") == "select"]
        self.assertEqual(len(asks), 1)
        self.assertIn("git branch -D", asks[0].get("title", "") + asks[0].get("message", ""))
        [(_, err, _)] = tool_results(recs, "bash")
        self.assertFalse(err)
        recs = pi.prompt("[[replay:d1]] deny", answers=[{"value": "deny and stop"}], timeout=60)
        [(_, err, text)] = tool_results(recs, "bash")
        self.assertTrue(err)
        self.assertIn("denied by the user", text)
        pi.close()

        code, recs, _ = rig.run_print("[[replay:d1]] json", mode="json")
        [(_, err, text)] = tool_results(recs, "bash")
        self.assertTrue(err)
        self.assertIn("nobody is at this session", text)
        code, out, err = rig.run_print("[[replay:d1]] print", mode="text")
        self.assertEqual(code, 0)
        self.assertIn("Asked.", out)  # print mode: the blocked call shows only in the trace below

        t = rig.traces()
        rpc = shape(t.pop("trace-" + sid))
        others = sorted((shape(v) for v in t.values()), key=json.dumps)
        no_ui = [r for v in others for r in v if r.get("event") == "ask"]
        self.assertEqual(len(no_ui), 0, no_ui)  # the gate decides without a legacy ask record
        self.golden("ask", {"rpc": rpc, "printAndJson": others})


class TestProviderSwitch(ReplayCase):
    """The same role launch under two parent providers gets each provider's mapped child model."""

    def test_child_model_follows_parent_provider(self):
        rig = self.rig("provider", load_fixture("provider_switch"), providers=(PROVIDER_A, PROVIDER_B))
        seen = {}
        for provider in (PROVIDER_A, PROVIDER_B):
            pi = rig.start(provider=provider)
            res = tool_results(pi.prompt("[[replay:p1]] start", timeout=60))
            self.assertEqual([(n, e) for n, e, _ in res], [("subagent", False)])
            notice, _ = pi.wait_child_notify(timeout=90)
            self.assertIn("child result", notice)
            pi.close()
            child = trace_of(rig.traces(), "child", provider + "/")
            self.assertIsNotNone(child, "no child trace on %s" % provider)
            seen[provider] = [r["model"] for r in child if r.get("event") in ("session_start", "llm")]
        self.assertEqual(seen, {PROVIDER_A: ["foreman-fake/explorer"] * 2, PROVIDER_B: ["foreman-fake-b/explorer"] * 2})
        t = rig.traces()
        for p in (PROVIDER_A, PROVIDER_B):
            self.assert_default_role_launch(trace_of(t, "foreman", p + "/"))  # ledger item 26: no review 'allow' for the launch in the golden
        self.golden("provider_switch", {p: shape(trace_of(t, "foreman", p + "/")) for p in (PROVIDER_A, PROVIDER_B)})


class TestRequiredChildExtension(ReplayCase):
    """R3: a detached child carries the adapter as a required child extension (its guard blocks
    in the child), and /foreman doctor names the registration path that is active."""

    def test_child_guarded_and_doctor_names_path(self):
        rig = self.rig("childext", load_fixture("child_extension"))
        pi = rig.start()
        res = tool_results(pi.prompt("[[replay:f1]] start", timeout=60))
        self.assertEqual([(n, e) for n, e, _ in res], [("subagent", False)])
        notice, _ = pi.wait_child_notify(timeout=90)
        self.assertIn("child: the guard refused", notice)
        doctor = "\n".join(notifications(pi.prompt("/foreman doctor", timeout=30)))
        pi.close()
        self.assertIn("required child extension pi-foreman-core-adapter:", doctor)
        expected = os.environ.get("FOREMAN_REPLAY_REGISTRATION", "package import (pi-subagents/required-child-extensions)")  # pi-subagents is bundled, so it resolves from the repo
        self.assertIn("INFO required child extension registration path: " + expected, doctor)
        child = trace_of(rig.traces(), "child")
        self.assertIsNotNone(child, "adapter did not load in the child")
        self.golden("child_extension", {"child": shape(child)})

    def test_missing_required_extension_blocks_launch(self):
        """Fail closed: a required child extension that cannot be resolved blocks every launch,
        so no child ever runs without the guards (hands-on item 51)."""
        missing = str(driver.FAKE_PROVIDER.parent / "does-not-exist" / "missing-ext.ts")
        rig = self.rig("childext-missing", load_fixture("child_extension"),
                       config={"safety": {"requiredChildExtensions": [str(driver.FAKE_PROVIDER), missing]}})
        pi = rig.start()
        res = tool_results(pi.prompt("[[replay:f1]] start", timeout=60))
        pi.close()
        self.assertEqual([(n, e) for n, e, _ in res], [("subagent", True)])
        self.assertIn("the launch is blocked", res[0][2])


class TestDetachedLaunch(ReplayCase):
    """Item 73: a foreman call with `async: false` or `foregroundOnly: true` still launches
    detached. forceTopLevelAsync is switched off here so the adapter rewrite alone is tested."""

    def test_foreground_requests_run_detached(self):
        rig = self.rig("detach", load_fixture("detach"), settings={"subagents": {"forceTopLevelAsync": False}})
        pi = rig.start()
        sid = pi.session_id()
        for tag, child_text in (("g1", "child result one"), ("g2", "child result two")):
            recs = pi.prompt("[[replay:%s]] start" % tag, timeout=60)
            [(_, err, text)] = tool_results(recs, "subagent")
            self.assertFalse(err, text)
            self.assertNotIn(child_text, text)  # a foreground run would return the child's output here
            notice, _ = pi.wait_child_notify(timeout=90)
            self.assertIn(child_text, notice)
            if tag == "g1":
                self.assertEqual(len([n for n in notifications(recs) if "always detached" in n]), 1)
        pi.close()
        t = rig.traces()
        raw = t.pop("trace-" + sid)
        self.assert_default_role_launch(raw)  # ledger item 26: the launches no longer show as review 'allow' in the golden
        foreman = shape(raw)
        self.assertEqual([r for r in foreman if r["event"] == "detach_override"], [{"event": "detach_override"}] * 2)
        children = sorted((shape(v) for v in t.values() if v and v[0].get("role") == "child"), key=json.dumps)
        self.assertEqual(len(children), 2, "adapter did not load in both children")
        self.golden("detach", {"foreman": foreman, "children": children})


class TestRoleAllowlist(ReplayCase):
    """A launch of a pi-subagents builtin (`worker`) is refused with the allowlist reason; a
    configured role (`builder`) launches detached."""

    def test_builtin_refused_role_launched(self):
        rig = self.rig("roles", load_fixture("role_allowlist"))
        pi = rig.start()
        sid = pi.session_id()
        [(_, err, text)] = tool_results(pi.prompt("[[replay:r1]] start", timeout=60), "subagent")
        self.assertTrue(err)
        self.assertIn("pi-foreman: agent 'worker' is not a pi-foreman role; launch one of: explorer, builder, reviewer", text)
        [(_, err, text)] = tool_results(pi.prompt("[[replay:r2]] start", timeout=60), "subagent")
        self.assertFalse(err, text)
        self.assertNotIn("builder child result", text)  # detached: the result arrives as a notice
        notice, _ = pi.wait_child_notify(timeout=90)
        self.assertIn("builder child result", notice)
        pi.close()
        t = rig.traces()
        raw = t.pop("trace-" + sid)
        # ledger item 26: the builder launch is allowed by the gate default `default-role-launch` with no review call; the unknown `worker` launch still reaches the review (golden keeps its one review record)
        rules = [r.get("rule") for r in raw if r.get("event") == "guard" and r.get("guard") == "gate" and r.get("toolFamily") == "subagent"]
        self.assertEqual(rules[-1:], ["default-role-launch"], rules)
        foreman = shape(raw)
        self.assertEqual([r["role"] for r in foreman if r["event"] == "role_launch"], ["builder"])
        self.assertFalse([r for r in raw if r.get("event") == "friction"])  # the Friction: line is no longer parsed
        self.golden("role_allowlist", {"foreman": foreman})


class TestRoleModel(ReplayCase):
    """Design §3: a role without a model for the active provider is a launch error, never a
    silent default. `builder` is unmapped under the fake provider; `explorer` still launches."""

    def test_unmapped_role_refused_mapped_role_launched(self):
        rig = self.rig("rolemodel", load_fixture("role_model"), unmapped=("builder",))
        pi = rig.start()
        sid = pi.session_id()
        [(_, err, text)] = tool_results(pi.prompt("[[replay:m1]] start", timeout=60), "subagent")
        self.assertTrue(err)
        self.assertIn("pi-foreman: role 'builder' has no model for provider '%s' and no fallback; add providers.%s.roles.builder.model to foreman.json" % (PROVIDER_A, PROVIDER_A), text)
        [(_, err, text)] = tool_results(pi.prompt("[[replay:m2]] start", timeout=60), "subagent")
        self.assertFalse(err, text)
        notice, _ = pi.wait_child_notify(timeout=90)
        self.assertIn("explorer child result", notice)
        pi.close()
        t = rig.traces()
        raw = t.pop("trace-" + sid)
        self.assert_default_role_launch(raw)  # ledger item 26: the launches no longer show as review 'allow' in the golden
        foreman = shape(raw)
        self.assertEqual([r["role"] for r in foreman if r["event"] == "role_launch"], ["explorer"])
        self.golden("role_model", {"foreman": foreman})


def _owner_map():
    """Owner role map: explorer on a model id other than the parent's, per provider."""
    m = driver.provider_map((PROVIDER_A, PROVIDER_B))
    m[PROVIDER_A]["roles"]["explorer"] = {"model": PROVIDER_A + "/builder"}
    m[PROVIDER_B]["roles"]["explorer"] = {"model": PROVIDER_B + "/reviewer"}
    return {"providers": m}


class TestLaunchModel(ReplayCase):
    """The adapter rewrites the child model even when the generated block maps nothing.
    D11: the owner map wins over the trusted project's model."""

    def _rig(self, name):
        rig = self.rig(name, load_fixture("project_map"), providers=(PROVIDER_A, PROVIDER_B),
                       l2_providers=False, project_config={"providers": driver.provider_map((PROVIDER_A, PROVIDER_B))})
        block = json.loads((rig.agent / "settings.json").read_text("utf-8"))["subagents"]
        self.assertEqual({k: v for k, v in (block.get("agentOverridesByProvider") or {}).items() if v}, {})
        # Write the owner map after generation so only the adapter can apply it at launch.
        path = rig.agent / "foreman.json"
        cfg = json.loads(path.read_text("utf-8"))
        for provider, entry in _owner_map()["providers"].items():
            cfg["providers"][provider].update(entry)
        path.write_text(json.dumps(cfg), "utf-8")
        return rig

    def _launch(self, rig, pi, tag, expect_model, *, refused=None):
        res = tool_results(pi.prompt("[[replay:%s]] start" % tag, timeout=60))
        expected = [("subagent", True)] if refused else []
        self.assertEqual([(n, e) for n, e, _ in res], expected + [("subagent", False)], res)
        if refused:
            self.assertIn(refused, res[0][2])
            self.assertIn(f"Current list for explorer: {expect_model}.", res[0][2])
        notice, _ = pi.wait_child_notify(timeout=90)
        self.assertIn("child result", notice)
        child = trace_of(rig.traces(), "child", expect_model)
        self.assertIsNotNone(child, "no child on %s: %s" % (expect_model, json.dumps(rig.traces())[:1500]))
        self.assertEqual([r["model"] for r in child if r.get("event") in ("session_start", "llm")], [expect_model] * 2)

    def test_owner_map_decides_child_model(self):
        rig = self._rig("launchmodel")
        pi = rig.start()
        self._launch(rig, pi, "q1", PROVIDER_A + "/builder")
        notes = notifications(pi.seen)
        self.assertIn(f"pi-foreman config: project providers.{PROVIDER_A}.roles.explorer.model ignored: "
                      "the child-role model and thinking come from the owner config", notes)
        pi.close()
        self.assertIsNone(trace_of(rig.traces(), "child", PROVIDER_A + "/foreman"))

    def test_provider_switch_mid_session_uses_new_map(self):
        rig = self._rig("launchmodel-switch")
        pi = rig.start()
        sid = pi.session_id()
        self._launch(rig, pi, "q1", PROVIDER_A + "/builder")
        pi.request({"type": "set_model", "provider": PROVIDER_B, "modelId": "foreman"})
        # D9: B's list refuses the off-list pick and supplies the model for the retry.
        self._launch(rig, pi, "q2", PROVIDER_B + "/reviewer", refused="[model_off_list]")
        pi.close()
        raw = rig.traces()["trace-" + sid]
        self.assert_default_role_launch(raw)  # ledger item 26: the launches no longer show as review 'allow' in the golden
        foreman = shape(raw)
        self.assertEqual([r["reason"] for r in raw if r["event"] == "launch_refused"], ["model_off_list"])
        self.assertEqual([r["model"] for r in foreman if r["event"] == "role_launch"],
                         [PROVIDER_A + "/builder", PROVIDER_B + "/reviewer"])
        self.golden("launch_model_switch", {"foreman": foreman})


if __name__ == "__main__":
    unittest.main()
