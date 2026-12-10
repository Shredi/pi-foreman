// Twins of tests/test_config_gate_layers.py (GateLayerTest: load_config only) against the TypeScript port.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";
import { J, plain, sandbox } from "./_configtwin.ts";

const joined = (a: string[]): string => a.join("\n");

function gl() {
  const sb = sandbox("cfggate-");
  fs.mkdirSync(path.join(sb.project, ".git"), { recursive: true });
  const load = (o: { proj?: unknown; l2?: unknown; session?: unknown } = {}) => {
    if (o.l2 !== undefined) sb.write(path.join(sb.agent, "foreman.json"), J(o.l2));
    if (o.proj !== undefined) sb.write(path.join(sb.project, ".pi", "foreman.json"), J(o.proj));
    const res = sb.load({ agentDir: sb.agent, trustedProject: true, sessionJson: o.session !== undefined ? J(o.session) : null });
    return { res, cfg: plain(res.config) as any };
  };
  const warned = (res: { warnings: string[] }, text: string) => assert.ok(joined(res.warnings).includes(text), text);
  return { load, warned };
}

describe("test_config_gate_layers.GateLayerTest", () => {
  test("test_tmp_access_project_cannot_set_true_over_user_false", () => {
    const { load, warned } = gl();
    const { res, cfg } = load({ l2: { gate: { tmpAccess: false } }, proj: { gate: { tmpAccess: true } } });
    assert.equal(cfg.gate.tmpAccess, false);
    warned(res, "project gate.tmpAccess ignored");
    assert.deepEqual(res.errors, []);
  });
  test("test_tmp_access_project_may_set_false", () => {
    assert.equal(gl().load({ proj: { gate: { tmpAccess: false } } }).cfg.gate.tmpAccess, false);
  });
  test("test_judge_reads_project_cannot_set_true_over_user_false", () => {
    const { load, warned } = gl();
    const { res, cfg } = load({ l2: { gate: { judgeReads: false } }, proj: { gate: { judgeReads: true } } });
    assert.equal(cfg.gate.judgeReads, false);
    warned(res, "project gate.judgeReads ignored");
    assert.deepEqual(res.errors, []);
  });
  test("test_judge_reads_project_may_set_false", () => {
    const { res, cfg } = gl().load({ proj: { gate: { judgeReads: false } } });
    assert.equal(cfg.gate.judgeReads, false);
    assert.deepEqual(res.errors, []);
  });
  test("test_timeouts_project_may_only_lower", () => {
    const { load, warned } = gl();
    let { res, cfg } = load({ l2: { gate: { reviewTimeoutMs: 5000 } }, proj: { gate: { reviewTimeoutMs: 9000 } } });
    assert.equal(cfg.gate.reviewTimeoutMs, 5000);
    warned(res, "project gate.reviewTimeoutMs ignored");
    ({ cfg } = load({ l2: { gate: { reviewTimeoutMs: 5000 } }, proj: { gate: { reviewTimeoutMs: 2000 } } }));
    assert.equal(cfg.gate.reviewTimeoutMs, 2000);
  });
  test("test_ask_timeout_no_longer_tightens", () => {
    const { res, cfg } = gl().load({ l2: { gate: { askTimeoutMs: 60000 } }, proj: { gate: { askTimeoutMs: 120000 } } });
    assert.equal(cfg.gate.askTimeoutMs, 120000);
    assert.deepEqual(res.warnings, []);
  });
  test("test_review_timeout_below_schema_minimum_is_dropped", () => {
    const { res, cfg } = gl().load({ proj: { gate: { reviewTimeoutMs: 10 } } });
    assert.equal(cfg.gate.reviewTimeoutMs, 60000);
    assert.deepEqual(res.errors, []);
  });
  test("test_child_ask_project_cannot_loosen_deny_to_parent", () => {
    const { load, warned } = gl();
    const { res, cfg } = load({ l2: { gate: { childAsk: "deny" } }, proj: { gate: { childAsk: "parent" } } });
    assert.equal(cfg.gate.childAsk, "deny");
    warned(res, "project gate.childAsk ignored");
  });
  test("test_child_ask_project_may_set_deny", () => {
    assert.equal(gl().load({ proj: { gate: { childAsk: "deny" } } }).cfg.gate.childAsk, "deny");
  });
  test("test_protected_check_project_cannot_loosen_user_value", () => {
    const { load, warned } = gl();
    const { res, cfg } = load({ l2: { gate: { protected: { check: "ask" } } }, proj: { gate: { protected: { check: "model" } } } });
    assert.equal(cfg.gate.protected.check, "ask");
    warned(res, "project gate.protected.check ignored");
  });
  test("test_protected_check_project_may_tighten", () => {
    const { cfg } = gl().load({ l2: { gate: { protected: { check: "model" } } }, proj: { gate: { protected: { check: "read-only" } } } });
    assert.equal(cfg.gate.protected.check, "read-only");
  });
  test("test_child_ask_invalid_value_ignored", () => {
    const { res, cfg } = gl().load({ proj: { gate: { childAsk: "anyone" } } });
    assert.equal(cfg.gate.childAsk, "parent");
    assert.deepEqual(res.errors, []);
  });
  test("test_log_size_is_user_layer_only", () => {
    const { load, warned } = gl();
    const { res, cfg } = load({ l2: { gate: { logMaxBytes: 4096 } }, proj: { gate: { logMaxBytes: 2048 } } });
    assert.equal(cfg.gate.logMaxBytes, 4096);
    warned(res, "project gate.logMaxBytes ignored");
    assert.deepEqual(res.errors, []);
  });
  test("test_removed_policy_keys_are_unknown_keys_now", () => {
    for (const [section, l2] of [["gate", { gate: { policy: { userFile: "mine.md" } } }], ["safety", { safety: { policy: { files: ["a.md"] } } }]] as const) {
      const { load, warned } = gl();
      warned(load({ l2 }).res, `unknown key ${section}.policy`);
    }
  });
  test("test_permissions_profile_is_honoured_in_the_user_layer_only", () => {
    const { load, warned } = gl();
    let { res, cfg } = load({ l2: { permissions: { profile: "steward" } }, proj: { permissions: { profile: "mine" } } });
    assert.equal(cfg.permissions.profile, "steward");
    warned(res, "project permissions.profile ignored");
    assert.deepEqual(res.errors, []);
    assert.ok(!joined(res.warnings).includes("unknown key permissions"));
    ({ res, cfg } = load({ l2: { permissions: { profile: "steward" } }, session: { permissions: { profile: "mine" } } }));
    assert.equal(cfg.permissions.profile, "steward");
    warned(res, "session permissions.profile ignored");
  });
  test("test_permissions_profile_alone_in_a_project_leaves_none", () => {
    const { res, cfg } = gl().load({ proj: { permissions: { profile: "steward" } } });
    assert.equal((cfg.permissions ?? {}).profile ?? null, null);
    assert.ok(joined(res.warnings).includes("project permissions.profile ignored"));
  });
  test("test_unknown_project_gate_key_ignored_with_a_warning", () => {
    const { res, cfg } = gl().load({ proj: { gate: { mode: "off" } } });
    assert.ok(!("mode" in cfg.gate));
    assert.ok(joined(res.warnings).includes("project gate.mode ignored"));
    assert.deepEqual(res.errors, []);
  });
  test("test_session_layer_follows_the_same_rules", () => {
    const { cfg } = gl().load({ l2: { gate: { childAsk: "deny", tmpAccess: false } }, session: { gate: { childAsk: "parent", tmpAccess: true, logMaxBytes: 2048 } } });
    assert.equal(cfg.gate.childAsk, "deny");
    assert.equal(cfg.gate.tmpAccess, false);
    assert.equal(cfg.gate.logMaxBytes, 20971520);
  });
  test("test_review_model_is_user_layer_only", () => {
    const l2 = { providers: { p: { roles: { review: { model: "good-model" } } } } };
    const proj = { providers: { p: { roles: { review: { model: "weak-model" } }, review: { model: "weak-model" } } }, roles: { review: { model: "weak-model" } } };
    const { res, cfg } = gl().load({ l2, proj });
    assert.equal(cfg.providers.p.roles.review.model, "good-model");
    assert.ok(!("review" in cfg.providers.p));
    assert.ok(!("review" in (cfg.roles ?? {})));
    assert.ok(joined(res.warnings).includes("project providers.p.roles.review ignored"));
  });
  test("test_pre_bash_is_user_layer_only", () => {
    const { res, cfg } = gl().load({ l2: { safety: { preBash: { hooks: ["h.mjs"], strict: true } } }, proj: { safety: { preBash: { hooks: [], strict: false } } } });
    assert.deepEqual(cfg.safety.preBash, { hooks: ["h.mjs"], strict: true });
    assert.ok(joined(res.warnings).includes("project safety.preBash.strict ignored"));
  });
  test("test_project_cannot_remove_user_deny_entries", () => {
    const l2 = { safety: { git: { protectedBranches: ["main", "release"] }, requiredChildExtensions: ["ext-a"] } };
    const proj = { safety: { git: { protectedBranches: ["dev"] }, requiredChildExtensions: [] } };
    const { cfg } = gl().load({ l2, proj });
    assert.deepEqual(cfg.safety.git.protectedBranches, ["main", "release", "dev"]);
    assert.deepEqual(cfg.safety.requiredChildExtensions, ["ext-a"]);
  });
});
