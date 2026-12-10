// Twins of tests/test_config_layers.py (LayerRulesTest: all cases call only load_config) against the TypeScript port.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";
import { PACKAGE_ROOT } from "../foreman-config-cli.ts";
import { J, plain, sandbox } from "./_configtwin.ts";

const joined = (a: string[]): string => a.join("\n");

/** The setUp and `load` of LayerRulesTest. */
function lr() {
  const sb = sandbox("cfglayers-");
  fs.mkdirSync(path.join(sb.project, ".git"), { recursive: true });
  const outside = path.join(sb.tmp, "outside");
  fs.mkdirSync(outside);
  const load = (o: { proj?: unknown; session?: unknown; l2?: unknown; l3?: unknown } = {}) => {
    if (o.l2 !== undefined) sb.write(path.join(sb.agent, "foreman.json"), J(o.l2));
    if (o.proj !== undefined) sb.write(path.join(sb.project, ".pi", "foreman.json"), J(o.proj));
    const l3Paths: string[] = [];
    if (o.l3 !== undefined) l3Paths.push(sb.write(path.join(sb.tmp, "l3.json"), J(o.l3)));
    const res = sb.load({ agentDir: sb.agent, trustedProject: true, l3Paths, sessionJson: o.session !== undefined ? J(o.session) : null });
    return { res, cfg: plain(res.config) as any };
  };
  return { sb, outside, load };
}

describe("test_config_layers.LayerRulesTest", () => {
  test("test_python_path_only_from_l1_l3_l2", () => {
    const { load } = lr();
    let { res, cfg } = load({ l2: { python: { path: "/opt/py/bin/python3" } }, proj: { python: { path: "/tmp/evil" } } });
    assert.equal(cfg.python.path, "/opt/py/bin/python3");
    assert.ok(joined(res.warnings).includes("project python.path ignored"));
    ({ res, cfg } = load({ session: { python: { path: "/tmp/evil" } } }));
    assert.equal(cfg.python.path, "/opt/py/bin/python3");
    assert.ok(joined(res.warnings).includes("session python.path ignored"));
  });
  test("test_roles_narrow_only_and_no_new_ids", () => {
    const { load } = lr();
    const { res, cfg } = load({ proj: { roles: { explorer: { tools: ["read", "edit", "write"], launch: "detached" }, intruder: { tools: ["bash", "edit"] } } }, session: { roles: { reviewer: { tools: ["read", "foreman_move"] } } } });
    assert.deepEqual(cfg.roles.explorer.tools, ["read"]);
    assert.deepEqual(cfg.roles.reviewer.tools, ["read"]);
    assert.ok(!("intruder" in cfg.roles));
    for (const key of ["roles.explorer.tools: entries not extended: edit, write", "roles.intruder ignored", "roles.explorer.launch ignored", "roles.reviewer.tools: entries not extended: foreman_move"]) assert.ok(joined(res.warnings).includes(key), key);
  });
  test("test_role_file_ignored_prompt_append_kept", () => {
    const { load } = lr();
    const { res, cfg } = load({ l2: { roles: { builder: { file: "/opt/roles/builder.md" } } }, proj: { roles: { builder: { file: "evil.md", promptAppend: "repo note" } } }, session: { roles: { explorer: { file: "evil2.md" } } } });
    assert.equal(cfg.roles.builder.file, "/opt/roles/builder.md");
    assert.equal(cfg.roles.builder.promptAppend, "repo note");
    assert.ok(!("file" in cfg.roles.explorer));
    assert.ok(joined(res.warnings).includes("project roles.builder.file ignored"));
    assert.ok(joined(res.warnings).includes("session roles.explorer.file ignored"));
  });
  test("test_codemode_only_switched_off", () => {
    const { load } = lr();
    const { res, cfg } = load({
      l2: { roles: { builder: { codemode: false } }, providers: { p1: { roles: { builder: { model: "p1/b" }, explorer: { model: "p1/e", codemode: true } } } } },
      proj: { roles: { builder: { codemode: true }, explorer: { codemode: false } }, providers: { p1: { roles: { builder: { codemode: true }, explorer: { codemode: false } } } } } });
    assert.equal(cfg.roles.builder.codemode, false);
    assert.equal(cfg.roles.explorer.codemode, false);
    assert.ok(!("codemode" in cfg.providers.p1.roles.builder));
    assert.equal(cfg.providers.p1.roles.explorer.codemode, false);
    assert.ok(joined(res.warnings).includes("project roles.builder.codemode ignored"));
    assert.ok(joined(res.warnings).includes("project providers.p1.roles.builder.codemode ignored"));
  });
  test("test_provider_roles_for_unknown_ids_ignored", () => {
    const { load } = lr();
    const { res, cfg } = load({ proj: { providers: { p1: { roles: { intruder: { model: "p1/x" }, builder: { model: "p1/b" } } } } } });
    assert.deepEqual(Object.keys(cfg.providers.p1.roles), ["builder"]);
    assert.ok(joined(res.warnings).includes("project providers.p1.roles.intruder ignored"));
  });
  test("test_project_still_picks_models_and_fallback", () => {
    const { load } = lr();
    const { res, cfg } = load({ proj: { providers: { p1: { roles: { builder: { model: "p1/b" } }, fallback: { provider: "p2" } } } } });
    assert.equal(cfg.providers.p1.roles.builder.model, "p1/b");
    assert.deepEqual(cfg.providers.p1.fallback, { provider: "p2" });
    assert.deepEqual(res.errors, []);
  });
  test("test_invalid_project_value_keeps_lower_tightening", () => {
    const { load } = lr();
    const { res, cfg } = load({ l3: { safety: { git: { protectedBranches: ["hotfix"] } } }, l2: { safety: { git: { protectedBranches: ["release"] } } }, proj: { safety: { review: { required: "no" }, git: { protectedBranches: ["stable", 7] } } } });
    assert.equal(res.safetyFallback, false);
    assert.deepEqual(cfg.safety.git.protectedBranches, ["release", "stable"]);
    assert.ok(joined(res.warnings).includes("project invalid safety value dropped: safety.review.required"));
    assert.ok(joined(res.warnings).includes("project invalid safety value dropped: safety.git.protectedBranches[1]"));
  });
  test("test_trace_dir_must_stay_in_workspace", () => {
    const { sb, outside, load } = lr();
    let { cfg } = load({ proj: { trace: { dir: "logs/trace" } } });
    assert.equal(cfg.trace.dir, "logs/trace");
    const values = [outside, "../outside"];
    try {
      fs.symlinkSync(outside, path.join(sb.project, "escape"), "dir");
      values.push("escape/x");
    } catch { /* no symlink rights */ }
    for (const value of values) {
      const r = load({ proj: { trace: { dir: value } } });
      assert.equal(r.cfg.trace.dir, null, value);
      assert.ok(joined(r.res.warnings).includes("project trace.dir ignored"));
    }
    void cfg;
  });
});

describe("test_config_layers.LayerRulesTest", () => {
  test("test_trace_dir_not_in_git_or_pi", () => {
    const { load } = lr();
    for (const value of [".git/hooks", ".pi", "sub/.GIT/x", ".pi/agents"]) {
      const { res, cfg } = load({ proj: { trace: { dir: value } } });
      assert.equal(cfg.trace.dir, null, value);
      assert.ok(joined(res.warnings).includes("must not be inside a .git or .pi directory"));
    }
  });
  test("test_strong_model_only_from_l1_l3_l2", () => {
    const { load } = lr();
    const l2 = { providers: { p1: { roles: { builder: { model: "p1/b", strong: { model: "p1/big" } } } } } };
    const { res, cfg } = load({ l2, proj: { providers: { p1: { roles: { builder: { strong: { model: "p1/x" } } } } } }, session: { providers: { p1: { roles: { builder: { strong: { model: "p1/y" } } } } } } });
    assert.deepEqual(cfg.providers.p1.roles.builder.strong, { model: "p1/big" });
    assert.ok(joined(res.warnings).includes("project providers.p1.roles.builder.strong ignored"));
    assert.ok(joined(res.warnings).includes("session providers.p1.roles.builder.strong ignored"));
  });
  test("test_tools_git_project_true_dropped_false_kept", () => {
    const { load } = lr();
    let { cfg } = load({ l2: { tools: { git: true } }, proj: { tools: { git: false } } });
    assert.equal(cfg.tools.git, false);
    let r = load({ l2: {}, proj: { tools: { git: true } } });
    assert.equal(r.cfg.tools.git, false);
    assert.ok(joined(r.res.warnings).includes("project tools.git ignored"));
    void cfg;
  });
  test("test_tools_pr_tighten_only_and_pr_host_user_layer_only", () => {
    const { load } = lr();
    let { res, cfg } = load({ l2: { tools: { pr: false } }, proj: { tools: { pr: true } } });
    assert.equal(cfg.tools.pr, false);
    assert.ok(joined(res.warnings).includes("project tools.pr ignored"));
    assert.equal(load({ l2: {}, proj: { tools: { pr: false } } }).cfg.tools.pr, false);
    for (const value of ["gh", { status: "mytool pr {number}" }]) {
      ({ res, cfg } = load({ l2: { tools: { prHost: "glab" } }, proj: { tools: { prHost: value } } }));
      assert.equal(cfg.tools.prHost, "glab");
      assert.ok(joined(res.warnings).includes("project tools.prHost ignored: the project may not set this key (the PR host program comes from the user or overlay config)"));
    }
  });
  test("test_strong_on_revision_false_only", () => {
    const { load } = lr();
    let { res, cfg } = load({ proj: { providers: { p1: { strongOnRevision: true } } } });
    assert.ok(!("strongOnRevision" in cfg.providers.p1));
    assert.ok(joined(res.warnings).includes("project providers.p1.strongOnRevision ignored: it would loosen"));
    ({ res, cfg } = load({ l2: { providers: { p1: { strongOnRevision: true } } }, proj: { providers: { p1: { strongOnRevision: false } } } }));
    assert.equal(cfg.providers.p1.strongOnRevision, false);
    ({ res, cfg } = load({ l2: {}, proj: {}, session: { providers: { p1: { strongOnRevision: true } } } }));
    assert.ok(!("strongOnRevision" in cfg.providers.p1));
    assert.ok(joined(res.warnings).includes("session providers.p1.strongOnRevision ignored"));
  });
  test("test_ladder_strong_on_revision_false_only", () => {
    const { load } = lr();
    let { res, cfg } = load({ proj: { ladder: { strongOnRevision: false }, roles: { builder: { strongOnRevision: true } } } });
    assert.equal(cfg.ladder.strongOnRevision, false);
    assert.ok(joined(res.warnings).includes("project roles.builder.strongOnRevision ignored: it would loosen"));
    ({ res, cfg } = load({ l2: { ladder: { strongOnRevision: false } }, proj: {}, session: { ladder: { strongOnRevision: true } } }));
    assert.equal(cfg.ladder.strongOnRevision, false);
    assert.ok(joined(res.warnings).includes("session ladder.strongOnRevision ignored"));
  });
  test("test_removed_review_caps_in_a_layer_load_without_error", () => {
    const { load } = lr();
    const old = { revisionRounds: { standard: 3 }, reviewRuns: 9, planReviewMax: 7 };
    const { res } = load({ l2: { ceremony: old }, proj: { ceremony: old }, session: { ceremony: old } });
    assert.deepEqual(res.errors, []);
  });
  test("test_timeout_minutes_lower_only", () => {
    const { load } = lr();
    const { res, cfg } = load({ l2: { roles: { builder: { timeoutMinutes: 90 } } }, proj: { roles: { builder: { timeoutMinutes: 120 }, explorer: { timeoutMinutes: 10 } } }, session: { roles: { reviewer: { timeoutMinutes: 61 } } } });
    assert.deepEqual([cfg.roles.builder.timeoutMinutes, cfg.roles.explorer.timeoutMinutes, cfg.roles.reviewer.timeoutMinutes], [90, 10, 60]);
    assert.ok(joined(res.warnings).includes("project roles.builder.timeoutMinutes ignored: it would loosen"));
    assert.ok(joined(res.warnings).includes("session roles.reviewer.timeoutMinutes ignored: it would loosen"));
  });
  test("test_reviewer_timeout_default_is_60", () => {
    const { cfg } = lr().load();
    assert.equal(cfg.roles.reviewer.timeoutMinutes, 60);
  });
  test("test_launch_timeout_cap_lower_only", () => {
    const { load } = lr();
    let { res, cfg } = load({ l2: { ceremony: { launchTimeoutCapMinutes: 90 } }, proj: { ceremony: { launchTimeoutCapMinutes: 240 } }, session: { ceremony: { launchTimeoutCapMinutes: 100 } } });
    assert.equal(cfg.ceremony.launchTimeoutCapMinutes, 90);
    assert.ok(joined(res.warnings).includes("project ceremony.launchTimeoutCapMinutes ignored: it would loosen"));
    assert.ok(joined(res.warnings).includes("session ceremony.launchTimeoutCapMinutes ignored: it would loosen"));
    ({ cfg } = load({ l2: { ceremony: { launchTimeoutCapMinutes: 90 } }, proj: { ceremony: { launchTimeoutCapMinutes: 30 } }, session: {} }));
    assert.equal(cfg.ceremony.launchTimeoutCapMinutes, 30);
  });
  test("test_launch_timeout_cap_with_shipped_defaults", () => {
    const { load } = lr();
    let { res, cfg } = load({ proj: { ceremony: { launchTimeoutCapMinutes: 240 } } });
    assert.equal(cfg.ceremony.launchTimeoutCapMinutes, 120);
    assert.ok(joined(res.warnings).includes("project ceremony.launchTimeoutCapMinutes ignored: it would loosen the policy"));
    ({ cfg } = load({ proj: { ceremony: { launchTimeoutCapMinutes: 30 } } }));
    assert.equal(cfg.ceremony.launchTimeoutCapMinutes, 30);
  });
  test("test_lower_only_below_minimum_is_dropped_with_a_warning", () => {
    const { load } = lr();
    const { res, cfg } = load({ proj: { roles: { builder: { timeoutMinutes: 0 } } }, session: { ceremony: { launchTimeoutCapMinutes: 0 } } });
    assert.deepEqual(res.errors, []);
    assert.equal(cfg.roles.builder.timeoutMinutes, 60);
    assert.equal(cfg.ceremony.launchTimeoutCapMinutes, 120);
    assert.ok(joined(res.warnings).includes("project roles.builder.timeoutMinutes ignored: below the minimum 1"));
    assert.ok(joined(res.warnings).includes("session ceremony.launchTimeoutCapMinutes ignored: below the minimum 1"));
  });
  test("test_require_triage_true_only", () => {
    const { load } = lr();
    let { res, cfg } = load({ proj: { ceremony: { requireTriage: false } }, session: { ceremony: { requireTriage: false } } });
    assert.equal(cfg.ceremony.requireTriage, true);
    assert.ok(joined(res.warnings).includes("project ceremony.requireTriage ignored"));
    ({ cfg } = load({ l2: { ceremony: { requireTriage: false } }, proj: { ceremony: { requireTriage: true } }, session: {} }));
    assert.equal(cfg.ceremony.requireTriage, true);
    ({ cfg } = load({ l2: { ceremony: { requireTriage: false } }, proj: {}, session: {} }));
    assert.equal(cfg.ceremony.requireTriage, false);
  });
  test("test_phase4_keys_follow_their_layer_rules", () => {
    const { load } = lr();
    const { res, cfg } = load({
      proj: { wait: { maxActive: 20, maxTimers: 40, maxSeconds: 100, ci: true, batchWindowSeconds: 10 }, sync: { repos: [], runRetro: false }, intercom: { allowRemote: true }, close: { from: ["herdr", "other"] } },
      session: { intercom: { allowOpenPane: true } } });
    const j = joined(res.warnings);
    assert.deepEqual([cfg.wait.maxActive, cfg.wait.maxSeconds, cfg.wait.batchWindowSeconds], [8, 100, 10]);
    assert.equal(cfg.wait.maxTimers, 16);
    assert.equal(cfg.sync.runRetro, false);
    assert.equal(cfg.intercom.allowRemote, false);
    assert.equal(cfg.intercom.allowOpenPane, false);
    assert.deepEqual(cfg.close.from, ["herdr"]);
    for (const s of ["project wait.maxActive ignored: it would loosen", "project wait.maxTimers ignored: it would loosen", "project intercom.allowRemote ignored", "project close.from: entries not extended: other"]) assert.ok(j.includes(s), s);
  });
  test("test_compaction_max_tokens_default_and_lower_only", () => {
    const { load } = lr();
    assert.deepEqual(load().cfg.compaction, { maxTokens: 200000 });
    let { res, cfg } = load({ l2: { compaction: { maxTokens: 300000 } }, proj: { compaction: { maxTokens: 400000 } } });
    assert.equal(cfg.compaction.maxTokens, 300000);
    assert.ok(joined(res.warnings).includes("project compaction.maxTokens ignored: it would loosen the policy"));
    ({ res, cfg } = load({ l2: { compaction: { maxTokens: 300000 } }, proj: { compaction: { maxTokens: 120000 } } }));
    assert.equal(cfg.compaction.maxTokens, 120000);
    assert.deepEqual(res.errors, []);
  });
  test("test_compaction_max_tokens_session_layer_ignored", () => {
    const { res, cfg } = lr().load({ l2: { compaction: { maxTokens: 300000 } }, session: { compaction: { maxTokens: 120000 } } });
    assert.equal(cfg.compaction.maxTokens, 300000);
    assert.ok(joined(res.warnings).includes("session layer ignored: setup applies maxTokens"));
    assert.deepEqual(res.errors, []);
  });
  test("test_compaction_max_tokens_null_both_directions", () => {
    const { load } = lr();
    let { res, cfg } = load({ l2: { compaction: { maxTokens: null } }, proj: { compaction: { maxTokens: 500000 } } });
    assert.equal(cfg.compaction.maxTokens, 500000);
    ({ res, cfg } = load({ l2: { compaction: { maxTokens: 300000 } }, proj: { compaction: { maxTokens: null } } }));
    assert.equal(cfg.compaction.maxTokens, 300000);
    assert.ok(joined(res.warnings).includes("project compaction.maxTokens ignored: not an integer"));
  });
  test("test_compaction_max_tokens_user_null_is_allowed", () => {
    const { res, cfg } = lr().load({ l2: { compaction: { maxTokens: null } } });
    assert.equal(cfg.compaction.maxTokens, null);
    assert.deepEqual([res.errors, res.warnings], [[], []]);
  });
  test("test_compaction_max_tokens_minimum", () => {
    const { load } = lr();
    let { res, cfg } = load({ proj: { compaction: { maxTokens: 49999 } } });
    assert.equal(cfg.compaction.maxTokens, 200000);
    assert.ok(joined(res.warnings).includes("project compaction.maxTokens ignored: below the minimum 50000"));
    ({ res } = load({ l2: { compaction: { maxTokens: 49999 } } }));
    assert.ok(res.errors.some((e) => e.includes("maxTokens")));
  });
});

describe("test_config_layers.LayerRulesTest", () => {
  const removedCompaction = (layer: "l2" | "proj") => {
    const { load } = lr();
    const res = load({ [layer]: { compaction: { priceTiers: { cheap: 1 }, threshold: { cheap: 0.9 } } } });
    const hits = res.res.warnings.filter((w) => w.includes("removed in r52"));
    assert.equal(hits.length, 1, JSON.stringify(res.res.warnings));
    assert.ok(hits[0]!.includes("compaction.priceTiers, compaction.threshold"));
    assert.ok(hits[0]!.includes("docs/cache.md"));
    assert.deepEqual(res.cfg.compaction, { maxTokens: 200000 });
    assert.deepEqual(res.res.errors, []);
    assert.ok(!res.res.warnings.some((w) => w.includes("unknown")), JSON.stringify(res.res.warnings));
  };
  test("test_removed_compaction_keys_warn_once_in_the_user_layer", () => removedCompaction("l2"));
  test("test_removed_compaction_keys_warn_once_in_the_project_layer", () => removedCompaction("proj"));
  test("test_retro_workspace_key_not_from_project", () => {
    const { res, cfg } = lr().load({ proj: { retro: { workspaceKey: "k", expireDays: 3 } }, session: {} });
    assert.deepEqual([cfg.retro.workspaceKey, cfg.retro.expireDays], [null, 3]);
    assert.ok(joined(res.warnings).includes("project retro.workspaceKey ignored"));
  });
  test("test_a_config_with_the_removed_retro_keys_still_loads", () => {
    const old = { backlogDir: "x", repoBacklog: [{ path: "/x", commit: true }], askThreshold: 3, panelThreshold: 2, expireDays: 5 };
    for (const layers of [{ l2: { retro: old } }, { proj: { retro: old }, session: {} }]) {
      const { res, cfg } = lr().load(layers);
      assert.deepEqual(res.errors, []);
      assert.equal(res.safetyFallback, false);
      assert.equal(cfg.retro.expireDays, 5);
    }
  });
  test("test_removed_retro_keys_are_gone_and_start_note_is_in_defaults_and_schema", () => {
    // data-file check, no foreman_config function: repeated because the files are the 08 inputs
    const root = path.join(PACKAGE_ROOT, "config");
    const defaults = JSON.parse(fs.readFileSync(path.join(root, "foreman.defaults.json"), "utf8")).retro;
    const schema = JSON.parse(fs.readFileSync(path.join(root, "foreman.schema.json"), "utf8")).properties.retro.properties;
    const features = fs.readFileSync(path.join(root, "features.json"), "utf8");
    for (const key of ["backlogDir", "repoBacklog", "askThreshold", "panelThreshold"]) {
      assert.ok(!(key in defaults));
      assert.ok(!(key in schema));
      assert.ok(!features.includes("retro." + key));
    }
    assert.equal(defaults.startNote, true);
    assert.equal(schema.startNote.type, "boolean");
    assert.ok(features.includes("retro.startNote"));
  });
  test("test_ceremony_escalation_keys_tighten_only", () => {
    const { load } = lr();
    let { res, cfg } = load({ proj: { ceremony: { heavySignals: ["schema"], default: "trivial" } }, session: {} });
    const cer = cfg.ceremony;
    assert.deepEqual(res.errors, []);
    assert.equal(cer.heavySignals[cer.heavySignals.length - 1], "schema");
    assert.ok(cer.heavySignals.includes("delete"));
    assert.equal(cer.default, "standard");
    assert.ok(joined(res.warnings).includes("project ceremony.heavySignals: entries not removed: delete"));
    assert.ok(joined(res.warnings).includes("project ceremony.default ignored: it would lower the tier"));
    ({ res, cfg } = load({ proj: { ceremony: null }, session: { ceremony: { default: "heavy" } } }));
    assert.deepEqual(res.errors, []);
    assert.equal(cfg.ceremony.heavySignals.length, 7);
    assert.equal(cfg.ceremony.default, "heavy");
    assert.ok(joined(res.warnings).includes("project ceremony ignored: not an object"));
  });
  test("test_removed_count_keys_are_unknown", () => {
    const { res } = lr().load({ proj: { ceremony: { trivialBound: { files: 5 }, heavyFileCount: 3, heavyThreshold: "strict" } }, l2: { ladder: { sizing: { largeFileLines: 10, maxModules: 1 } } }, session: {} });
    for (const key of ["ceremony.trivialBound", "ceremony.heavyFileCount", "ceremony.heavyThreshold", "ladder.sizing.largeFileLines", "ladder.sizing.maxModules"]) assert.ok(joined(res.warnings).includes(key), key);
  });
  test("test_frugality_keys_tighten_only", () => {
    const { load } = lr();
    let { res, cfg } = load({ proj: { ceremony: { foremanReads: { before: { warn: 9, every: 5 } }, launchWait: "detach", dedupeNotify: false } }, session: { ceremony: { foremanReads: { after: { warn: 0 } } } } });
    const c = cfg.ceremony;
    assert.deepEqual(res.errors, []);
    assert.deepEqual(c.foremanReads, { before: { warn: 8, every: 5 }, after: { warn: 8, every: 8 } });
    assert.deepEqual([c.launchWait, c.dedupeNotify], ["detach", true]);
    const j = joined(res.warnings);
    assert.ok(j.includes("project ceremony.foremanReads.before.warn ignored: it would loosen"));
    assert.ok(j.includes("session ceremony.foremanReads.after.warn ignored: below the minimum 1"));
    assert.ok(!j.includes("project ceremony.launchWait ignored"));
    assert.ok(j.includes("project ceremony.dedupeNotify ignored: it would loosen"));
    ({ cfg } = load({ proj: { ceremony: { launchWait: "block" } }, session: {} }));
    assert.equal(cfg.ceremony.launchWait, "block");
  });
  test("test_review_gate_tighten_only", () => {
    const { load } = lr();
    let { res, cfg } = load({ proj: { ceremony: { reviewGate: "verdict" } }, session: {} });
    assert.equal(cfg.ceremony.reviewGate, "pass");
    assert.ok(joined(res.warnings).includes("project ceremony.reviewGate ignored: it would loosen"));
    ({ cfg } = load({ l2: { ceremony: { reviewGate: "verdict" } }, proj: {}, session: {} }));
    assert.equal(cfg.ceremony.reviewGate, "verdict");
    ({ cfg } = load({ l2: { ceremony: { reviewGate: "verdict" } }, proj: { ceremony: { reviewGate: "pass" } }, session: {} }));
    assert.equal(cfg.ceremony.reviewGate, "pass");
  });
  test("test_ledger_helper_moves_only_toward_off", () => {
    const { load } = lr();
    let { res, cfg } = load({ l2: { ceremony: { ledgerHelper: "bash" } }, proj: { ceremony: { ledgerHelper: "tool" } }, session: {} });
    assert.equal(cfg.ceremony.ledgerHelper, "bash");
    assert.ok(joined(res.warnings).includes("project ceremony.ledgerHelper ignored: it would loosen"));
    ({ cfg } = load({ proj: { ceremony: { ledgerHelper: "off" } }, session: {} }));
    assert.equal(cfg.ceremony.ledgerHelper, "off");
  });
  test("test_review_per_revision_true_only", () => {
    const { res, cfg } = lr().load({ proj: { ceremony: { reviewPerRevision: false } }, session: {} });
    assert.equal(cfg.ceremony.reviewPerRevision, true);
    assert.ok(joined(res.warnings).includes("project ceremony.reviewPerRevision ignored: it would loosen"));
  });
  test("test_review_climb_keys_user_only_and_plan_review_true_only", () => {
    const { load } = lr();
    const proj = { ladder: { reviewPanel: { shadows: ["p/x"] } }, ceremony: { reviewModel: "p/x", reviewByOccasion: { item: { thinking: "high" } }, planReview: { heavy: false, standard: true } } };
    const { res, cfg } = load({ proj, session: {} });
    const warnings = joined(res.warnings);
    assert.deepEqual([cfg.ladder.reviewPanel.shadows, cfg.ceremony.reviewModel], [[], null]);
    assert.deepEqual(cfg.ceremony.reviewByOccasion, {});
    assert.deepEqual(cfg.ceremony.planReview, { trivial: false, standard: true, heavy: true });
    for (const key of ["ladder.reviewPanel", "ceremony.reviewModel", "ceremony.reviewByOccasion", "ceremony.planReview.heavy"]) assert.ok(warnings.includes(`project ${key} ignored`), key);
    const r2 = load({ l2: { ceremony: { reviewModel: "p/x", planReview: { heavy: false } } }, proj: {}, session: {} });
    assert.deepEqual([r2.cfg.ceremony.reviewModel, r2.cfg.ceremony.planReview.heavy], ["p/x", false]);
  });
  test("test_high_stakes_user_only", () => {
    const { load } = lr();
    const hs = { model: "p/x", modules: 9, lines: 50 };
    let { res, cfg } = load({ proj: { ceremony: { highStakes: hs } }, session: {} });
    const merged = cfg.ceremony.highStakes;
    assert.ok(merged === undefined || merged === null || ((merged.model ?? null) === null && merged.modules !== hs.modules), JSON.stringify(merged));
    assert.ok(joined(res.warnings).includes("project ceremony.highStakes ignored"));
    ({ res, cfg } = load({ l2: { ceremony: { highStakes: hs } }, proj: {}, session: {} }));
    assert.deepEqual(cfg.ceremony.highStakes, hs);
    assert.deepEqual(res.warnings.filter((w) => w.includes("highStakes ignored")), []);
  });
  test("test_review_model_pair_map_user_only_and_invalid_entries_dropped", () => {
    const { load } = lr();
    let { res, cfg } = load({ proj: { ceremony: { reviewModel: { "a/x": "b/y" } } }, session: {} });
    assert.equal(cfg.ceremony.reviewModel, null);
    assert.ok(joined(res.warnings).includes("project ceremony.reviewModel ignored"));
    const pairs = { "a/x": "b/y:high", "a/z": 3, noslash: "b/y", "a/w": "  " };
    ({ res, cfg } = load({ l2: { ceremony: { reviewModel: pairs } }, proj: {}, session: {} }));
    assert.deepEqual(cfg.ceremony.reviewModel, { "a/x": "b/y:high" });
    for (const key of ["a/z", "noslash", "a/w"]) assert.ok(joined(res.warnings).includes(`ceremony.reviewModel[${key}] ignored`), key);
    assert.deepEqual(res.warnings.filter((w) => w.includes("a/x")), []);
  });
  test("test_project_review_model_pair_map_warns_once", () => {
    const { res } = lr().load({ proj: { ceremony: { reviewModel: { "a/x": "b/y", noslash: 3 } } }, session: {} });
    assert.deepEqual(res.warnings.filter((w) => w.includes("reviewModel")), res.warnings.filter((w) => w.includes("project ceremony.reviewModel ignored")));
    assert.equal(res.warnings.filter((w) => w.includes("reviewModel")).length, 1);
  });
  test("test_fact_critical_rung_user_only", () => {
    const { load } = lr();
    let { res, cfg } = load({ proj: { ladder: { research: { factCriticalRung: "p/x" } } }, session: {} });
    assert.equal(cfg.ladder.research.factCriticalRung, null);
    assert.ok(joined(res.warnings).includes("project ladder.research ignored"));
    ({ cfg } = load({ l2: { ladder: { research: { factCriticalRung: "p/x" } } }, proj: {}, session: {} }));
    assert.equal(cfg.ladder.research.factCriticalRung, "p/x");
  });
  test("test_user_layer_reaches_the_eee843d_row", () => {
    const { load } = lr();
    const row = { ledgerHelper: "off", reviewPerRevision: false };
    let { cfg } = load({ l2: { ceremony: { ...row } }, proj: {}, session: {} });
    for (const [k, v] of Object.entries(row)) assert.equal(cfg.ceremony[k], v);
    ({ cfg } = load({ l2: { ceremony: { reviewPerRevision: false } }, proj: { ceremony: { reviewPerRevision: true } }, session: {} }));
    assert.equal(cfg.ceremony.reviewPerRevision, true);
    ({ cfg } = load({ l2: { ceremony: { reviewPerRevision: true } }, proj: {}, session: { ceremony: { reviewPerRevision: false } } }));
    assert.equal(cfg.ceremony.reviewPerRevision, true);
  });
  test("test_non_object_foreman_reads_dropped", () => {
    const { load } = lr();
    const strict = { before: { warn: 2, every: 3 }, after: { warn: 8, every: 8 } };
    for (const proj of ["x", null, { before: "x" }, { before: null }]) {
      const { res, cfg } = load({ l2: { ceremony: { foremanReads: { before: { warn: 2, every: 3 } } } }, proj: { ceremony: { foremanReads: proj } }, session: {} });
      assert.deepEqual(cfg.ceremony.foremanReads, strict, JSON.stringify(proj));
      assert.deepEqual(res.errors, [], JSON.stringify(proj));
      assert.ok(joined(res.warnings).includes("ignored: not an object"), JSON.stringify(proj));
    }
  });
  test("test_foreman_edits_ordered_tighten_only", () => {
    const { load } = lr();
    let { res, cfg } = load({ proj: { ceremony: { foremanEdits: "bounded" } }, session: {} });
    assert.equal(cfg.ceremony.foremanEdits, "scratchpad");
    assert.ok(joined(res.warnings).includes("project ceremony.foremanEdits ignored: it would loosen"));
    ({ res, cfg } = load({ proj: { ceremony: { foremanEdits: "readonly" } }, session: { ceremony: { foremanEdits: "scratchpad" } } }));
    assert.equal(cfg.ceremony.foremanEdits, "readonly");
    assert.ok(joined(res.warnings).includes("session ceremony.foremanEdits ignored: it would loosen"));
    ({ res, cfg } = load({ l2: { ceremony: { foremanEdits: "bounded" } }, proj: { ceremony: { foremanEdits: "free" } }, session: {} }));
    assert.equal(cfg.ceremony.foremanEdits, "scratchpad");
    assert.ok(joined(res.errors).includes("project ceremony.foremanEdits 'free' invalid: not one of readonly, scratchpad, bounded"));
  });
  test("test_malformed_user_layer_cannot_let_project_loosen", () => {
    for (const value of ["free", "READONLY", 5]) {
      const { res, cfg } = lr().load({ l2: { ceremony: { foremanEdits: value, scratchDir: 5 } }, proj: { ceremony: { foremanEdits: "bounded", scratchDir: "src" } }, session: { ceremony: { foremanEdits: "bounded" } } });
      assert.equal(cfg.ceremony.foremanEdits, "scratchpad", String(value));
      assert.equal(cfg.ceremony.scratchDir, ".workflow/scratch", String(value));
      assert.ok(joined(res.errors).includes("L2 ceremony.foremanEdits"));
      assert.ok(joined(res.errors).includes("L2 ceremony.scratchDir 5 invalid"));
    }
  });
  test("test_review_before_pr_true_only", () => {
    const { load } = lr();
    let { res, cfg } = load({ proj: { ceremony: { reviewBeforePr: false } }, session: { ceremony: { reviewBeforePr: false } } });
    assert.equal(cfg.ceremony.reviewBeforePr, true);
    assert.ok(joined(res.warnings).includes("session ceremony.reviewBeforePr ignored"));
    ({ cfg } = load({ l2: { ceremony: { reviewBeforePr: false } }, proj: {}, session: {} }));
    assert.equal(cfg.ceremony.reviewBeforePr, false);
  });
  test("test_scratch_dir_narrow_only", () => {
    const { load } = lr();
    let { res, cfg } = load({ proj: { ceremony: { scratchDir: ".workflow/scratch/notes" } }, session: { ceremony: { scratchDir: ".workflow" } } });
    assert.deepEqual(res.errors, []);
    assert.equal(cfg.ceremony.scratchDir, ".workflow/scratch/notes");
    assert.ok(joined(res.warnings).includes("session ceremony.scratchDir ignored: it may only narrow"));
    ({ res, cfg } = load({ proj: { ceremony: { scratchDir: "src" } }, session: {} }));
    assert.equal(cfg.ceremony.scratchDir, ".workflow/scratch");
    assert.ok(joined(res.warnings).includes("project ceremony.scratchDir ignored"));
    for (const value of ["../x", "/tmp/x", ".", 5]) {
      ({ res, cfg } = load({ proj: { ceremony: { scratchDir: value } }, session: {} }));
      assert.equal(cfg.ceremony.scratchDir, ".workflow/scratch", String(value));
      assert.ok(joined(res.errors).includes("project ceremony.scratchDir"));
    }
    ({ cfg } = load({ l2: { ceremony: { scratchDir: "notes" } }, proj: {}, session: {} }));
    assert.equal(cfg.ceremony.scratchDir, "notes");
  });
  test("test_scratch_dir_must_stay_in_workspace", () => {
    const { sb, outside, load } = lr();
    const values = ["../outside", outside, "./", "a/../.."];
    try {
      fs.symlinkSync(outside, path.join(sb.project, "escape"), "dir");
      values.push("escape/x");
    } catch { /* no symlink rights */ }
    for (const value of values) {
      const { res, cfg } = load({ l2: { ceremony: { scratchDir: value } }, proj: {}, session: {} });
      assert.equal(cfg.ceremony.scratchDir, ".workflow/scratch", value);
      assert.ok(joined(res.errors).includes("ceremony.scratchDir"), value);
    }
  });
  test("test_scratch_dir_through_symlink_is_config_error", (t) => {
    const { sb, load } = lr();
    fs.mkdirSync(path.join(sb.project, "src"));
    fs.mkdirSync(path.join(sb.project, ".workflow"));
    try {
      fs.symlinkSync(path.join("..", "src"), path.join(sb.project, ".workflow", "scratch"), "dir");
    } catch {
      t.skip("no symlink rights");
      return;
    }
    const { res, cfg } = load({ l2: { ceremony: { scratchDir: ".workflow/scratch/x" } }, proj: {}, session: {} });
    assert.equal(cfg.ceremony.scratchDir, ".workflow/scratch");
    assert.ok(joined(res.errors).includes("must not pass through a symlink"));
  });
  test("test_required_steps_add_only", () => {
    const { load } = lr();
    let { res, cfg } = load({ proj: { ceremony: { required: { trivial: ["reviewer"], standard: ["reviewer"], heavy: ["deployer"] } } }, session: { ceremony: { required: { standard: [] } } } });
    assert.deepEqual(res.errors, []);
    const req = cfg.ceremony.required;
    assert.deepEqual(req.trivial, ["builder", "reviewer"]);
    assert.deepEqual(req.standard, ["builder", "reviewer"]);
    assert.deepEqual(req.heavy, ["builder", "reviewer"]);
    const j = joined(res.warnings);
    assert.ok(j.includes("project ceremony.required.standard: entries not removed: builder"));
    assert.ok(j.includes("project ceremony.required.heavy: unknown steps dropped: deployer"));
    assert.ok(j.includes("session ceremony.required.standard: entries not removed: builder, reviewer"));
    ({ res, cfg } = load({ l2: { ceremony: { required: { standard: [] } } }, proj: { ceremony: { required: null } }, session: {} }));
    assert.deepEqual(cfg.ceremony.required.standard, []);
    assert.ok(joined(res.warnings).includes("project ceremony.required ignored: not an object"));
  });
  test("test_pin_role_model_settable_review_ignored", () => {
    const { res, cfg } = lr().load({ session: { providers: { p1: { roles: { builder: { model: "p1/s" } }, review: { model: "p1/r" } } } } });
    assert.equal(cfg.providers.p1.roles.builder.model, "p1/s");
    assert.ok(!("review" in cfg.providers.p1));
    assert.ok(joined(res.warnings).includes("session providers.p1.review ignored"));
  });
});
