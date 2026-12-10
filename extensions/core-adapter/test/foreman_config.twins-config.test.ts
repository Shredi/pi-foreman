// Twins of the step-08 cases of tests/test_foreman_config.py (load_config, resolve_role, resolve_all, tool-pack helpers, semantic_issues, display_name, constants)
// against the TypeScript port. The cases that call generate_subagents / apply_preset / resolve_session_foreman are step 10 (see .workflow/scratch/config-twins.md);
// of a mixed case only the step-08 calls are repeated here. Each test carries the Python test name.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";
import { PACKAGE_ROOT, runConfigWith } from "../foreman-config-cli.ts";
import { childRoles, displayName, resolveAll, resolveRole } from "../configload.ts";
import {
  CHILD_DENIED_TOOLS, CHILD_ROLES, ConfigError, GIT_PACK_TOOLS, PR_HOST_KEYS, PR_PLACEHOLDERS, PR_READ_TOOLS, PR_ROLE_TOOLS, REQUIRED_STEPS, SESSION_FOREMAN,
  semanticIssues, withPrPack,
} from "../configcore.ts";
import { pyJsonParse } from "../pyjson.ts";
import { at, fx, J, mk, plain, sandbox, type D, type V } from "./_configtwin.ts";

const PROV = { p1: { roles: Object.fromEntries(["foreman", ...CHILD_ROLES].map((r) => [r, { model: "p1/m-" + r, thinking: "low" }])) } };
const joined = (a: string[]): string => a.join("\n");
const P = (v: V): any => plain(v);
const PRESETS = path.join(PACKAGE_ROOT, "config", "presets");

describe("test_foreman_config.ConfigTest", () => {
  test("test_layer_order_last_wins", () => {
    const f = fx();
    const l3 = f.write(path.join(f.tmp, "l3.json"), J({ fanout: { max: 5 }, maxThinking: "low" }));
    f.l2({ fanout: { max: 2 } });
    f.proj({ maxThinking: "medium" });
    const res = f.load({ l3Paths: [l3], trustedProject: true, sessionJson: '{"maxThinking": "xhigh"}' });
    assert.deepEqual(res.layers, ["L1", "L3:l3.json", "L2", "project", "session"]);
    assert.equal(P(res.config).fanout.max, 2);
    assert.equal(P(res.config).maxThinking, "xhigh");
    assert.deepEqual(res.errors, []);
  });
  test("test_l3_discovery", () => {
    const f = fx();
    for (const pkg of ["org-pkg", "@scope/other"]) {
      const d = path.join(f.agent, "npm", "node_modules", pkg);
      f.write(path.join(d, "foreman.json"), J({ fanout: { max: 4 } }));
      f.write(path.join(d, "package.json"), J({ name: pkg, pi: { foreman: { config: "foreman.json" } } }));
    }
    f.write(path.join(f.agent, "npm", "node_modules", "plain", "package.json"), '{"name": "plain"}');
    const res = f.load();
    assert.deepEqual(res.layers, ["L1", "L3:@scope/other", "L3:org-pkg"]);
    assert.equal(P(res.config).fanout.max, 4);
  });
  test("test_read_roots_user_only", () => {
    const f = fx();
    f.l2({ gate: { policy: { userFile: "~/my-policy.md" } } });
    f.proj({ gate: { policy: { userFile: "/etc/passwd" } } });
    const res = f.load({ trustedProject: true });
    assert.deepEqual(res.errors, []);
    assert.equal(P(res.config).gate.policy.userFile, "~/my-policy.md");
    assert.ok(joined(res.warnings).includes("gate.policy ignored"));
    f.l2({});
    assert.ok(!("policy" in P(f.cfg({ trustedProject: true })).gate));
  });
  test("test_ladder_context_cap_is_user_or_overlay_only", () => {
    const f = fx();
    f.l2({ ladder: { contextCap: { builder: 300000, reviewer: 0 } } });
    f.proj({ ladder: { contextCap: { builder: 1000 } } });
    const res = f.load({ trustedProject: true });
    assert.deepEqual(res.errors, []);
    assert.deepEqual(P(res.config).ladder.contextCap, { builder: 300000, reviewer: 0 });
    assert.ok(joined(res.warnings).includes("project ladder.contextCap ignored"));
    f.l2({ ladder: { contextCap: { builder: -1 } } });
    assert.ok(f.load().errors.length > 0);
  });
  test("test_ladder_keys_user_only_and_presets_valid", () => {
    const f = fx();
    const ladderDefault = { strongAbove: 100000, childMaxTurns: 60, maxTurns: { builder: 100 }, contextCap: { builder: 250000 }, strongOnRevision: true, sizing: { enabled: true, strongRisks: ["guard", "permission", "parser", "concurrency", "security"], topRisks: ["design"], topRung: null }, reviewerClimb: { enabled: false }, idleDownshift: { enabled: true, causes: ["child", "wake", "intercom", "other"] }, research: { factCriticalRung: null }, reviewPanel: { shadows: [], gates: ["pre-pr"], visible: true, waitSeconds: 600 } };
    const p1 = { ...PROV.p1, strongAbove: 6000, childMaxTurns: 5, ranks: [{ match: "m-*", tier: 2 }] };
    f.l2({ ladder: { childPolicy: "at-or-below", strongAbove: 5000, childMaxTurns: 9 }, roles: { builder: { strongAbove: 7000, childMaxTurns: 4 } }, providers: { p1 } });
    f.proj({ ladder: { childPolicy: "any", reviewerClimb: { enabled: true } }, providers: { p1: { ranks: [], strongAbove: 1 } }, roles: { builder: { childMaxTurns: 999 } } });
    let res = f.load({ trustedProject: true });
    assert.deepEqual(res.errors, []);
    let cfg = P(res.config);
    assert.deepEqual(cfg.ladder, { ...ladderDefault, childPolicy: "at-or-below", strongAbove: 5000, childMaxTurns: 9 });
    assert.deepEqual([cfg.providers.p1.ranks, cfg.providers.p1.strongAbove], [p1.ranks, 6000]);
    assert.equal(cfg.roles.builder.childMaxTurns, 4);
    assert.ok(joined(res.warnings).includes("project ladder.childPolicy ignored"));
    f.l2({ childMaxThinking: "medium" });
    f.proj({ childMaxThinking: "max" });
    assert.equal(P(f.cfg({ trustedProject: true })).childMaxThinking, "medium");
    f.proj({ childMaxThinking: "low" });
    assert.equal(P(f.cfg({ trustedProject: true })).childMaxThinking, "low");
    f.l2({});
    assert.ok(!("childMaxThinking" in P(f.cfg())));
    assert.deepEqual(P(f.cfg()).ladder, ladderDefault);
    f.l2({ ladder: { childPolicy: "sometimes" } });
    assert.ok(f.load().errors.length > 0);
    const presets = fs.readdirSync(PRESETS).filter((n) => n.endsWith(".json")).sort();
    assert.ok(presets.length > 0);
    for (const name of presets) {
      fs.writeFileSync(path.join(f.agent, "foreman.json"), fs.readFileSync(path.join(PRESETS, name)));
      assert.deepEqual(f.load().errors, [], name);
    }
  });
  test("test_deny_tools_union_across_layers", () => {
    const f = fx();
    f.l2({ roles: { explorer: { denyTools: ["fake_*"] } } });
    f.proj({ roles: { explorer: { denyTools: [] }, reviewer: { denyTools: ["x"] } } });
    const res = f.load({ trustedProject: true });
    const roles = P(res.config).roles;
    assert.deepEqual(roles.explorer.denyTools, ["mcp__*", "fake_*"]);
    assert.deepEqual(roles.reviewer.denyTools, ["mcp__*", "x"]);
    assert.equal(roles.builder.denyTools ?? null, null);
    assert.deepEqual(res.errors, []);
  });
  test("test_resources_defaults_and_project_loosening_dropped", () => {
    const f = fx();
    const want = { maxLoadPerCore: 1.5, minFreeMemMB: 1024, minFreeDiskGB: 5, sampleSeconds: 30 };
    const res0 = f.load();
    assert.deepEqual(P(res0.config).resources, want);
    assert.deepEqual(res0.errors, []);
    f.proj({ resources: { maxLoadPerCore: 3.0, minFreeMemMB: 100, minFreeDiskGB: 1, sampleSeconds: 10 } });
    const res = f.load({ trustedProject: true });
    assert.deepEqual(P(res.config).resources, want);
    for (const key of ["maxLoadPerCore", "minFreeMemMB", "minFreeDiskGB", "sampleSeconds"]) assert.ok(joined(res.warnings).includes("resources." + key), key);
  });
  test("test_resources_project_tightening_kept", () => {
    const f = fx();
    f.l2({ resources: { maxLoadPerCore: 2.0, sampleSeconds: 60 } });
    f.proj({ resources: { maxLoadPerCore: 1.0, minFreeMemMB: 2048, minFreeDiskGB: 10.5 } });
    const res = f.load({ trustedProject: true });
    assert.deepEqual(P(res.config).resources, { maxLoadPerCore: 1.0, minFreeMemMB: 2048, minFreeDiskGB: 10.5, sampleSeconds: 60 });
    assert.deepEqual(res.warnings, []);
    assert.deepEqual(res.errors, []);
  });
  test("test_resources_schema_rejects_bad_user_values", () => {
    const f = fx();
    f.l2({ resources: { maxLoadPerCore: 0, sampleSeconds: 1 } });
    const res = f.load();
    const msgs = [...res.errors, ...res.warnings];
    assert.ok(msgs.some((e) => e.includes("maxLoadPerCore")));
    assert.ok(msgs.some((e) => e.includes("sampleSeconds")));
  });
  test("test_project_ignored_without_trust", () => {
    const f = fx();
    f.proj({ fanout: { max: 9 } });
    assert.equal(P(f.cfg()).fanout.max, 3);
    assert.equal(P(f.cfg({ trustedProject: true })).fanout.max, 9);
  });
  test("test_project_tightens_but_never_loosens", () => {
    const f = fx();
    f.l2({ safety: { review: { required: true }, permissions: { deny: ["a"], allow: ["x", "y"] } } });
    f.proj({ safety: { review: { required: false }, permissions: { deny: ["b"], ask: ["c"], allow: ["y", "z"] }, git: { protectedBranches: ["release"] }, requiredChildExtensions: ["ext"], preconditionOps: { x: 1 } } });
    const res = f.load({ trustedProject: true });
    const s = P(res.config).safety;
    assert.equal(s.review.required, true);
    assert.deepEqual(s.permissions.deny, ["a"]);
    assert.ok(!("ask" in s.permissions));
    assert.deepEqual(s.permissions.allow, ["x", "y"]);
    assert.deepEqual(s.git.protectedBranches, ["main", "master", "release"]);
    assert.deepEqual(s.requiredChildExtensions, ["ext"]);
    assert.ok(!("preconditionOps" in s));
    for (const key of ["safety.review.required", "safety.preconditionOps"]) assert.ok(joined(res.warnings).includes(key), key);
  });
  test("test_project_can_tighten_booleans", () => {
    const f = fx();
    f.proj({ safety: { review: { required: true } } });
    assert.equal(P(f.cfg({ trustedProject: true })).safety.review.required, true);
  });
  test("test_children_may_push_is_an_accepted_no_op", () => {
    for (const value of [true, false]) {
      const f = fx();
      f.l2({ safety: { children: { mayPush: value } } });
      f.proj({ safety: { children: { mayPush: value } } });
      const res = f.load({ trustedProject: true });
      assert.ok(!joined(res.warnings).includes("mayPush"));
      assert.deepEqual(res.errors, []);
    }
  });
  test("test_bridge_isolation_default_and_project_cannot_switch_off", () => {
    const f = fx();
    assert.equal(P(f.cfg()).bridge.isolateClaudeConfig, "auto");
    f.l2({ bridge: { isolateClaudeConfig: false } });
    f.proj({ bridge: { isolateClaudeConfig: true } });
    const res = f.load({ trustedProject: true });
    assert.equal(P(res.config).bridge.isolateClaudeConfig, false);
    assert.ok(joined(res.warnings).includes("bridge.isolateClaudeConfig"));
  });
  test("test_review_model_only_from_user_or_overlay", () => {
    const f = fx();
    f.l2({ providers: { p1: { review: { model: "p1/small", timeoutMs: 5000 } } } });
    f.proj({ providers: { p1: { review: { model: "p1/other" } }, p2: { review: { model: "p2/x" } } } });
    const res = f.load({ trustedProject: true });
    const provs = P(res.config).providers;
    assert.deepEqual(provs.p1.review, { model: "p1/small", timeoutMs: 5000 });
    assert.ok(!("review" in (provs.p2 ?? {})));
    assert.ok(joined(res.warnings).includes("providers.p2.review"));
  });
  test("test_project_cannot_add_allow", () => {
    const f = fx();
    f.l2({ gate: { tmpAccess: false } });
    f.proj({ gate: { tmpAccess: true, allow: ["rm *"], logMaxBytes: 5000 } });
    const res = f.load({ trustedProject: true });
    const gate = P(res.config).gate;
    assert.equal(gate.tmpAccess, false);
    assert.ok(!("allow" in gate));
    assert.equal(gate.logMaxBytes, 20971520);
    assert.ok(joined(res.warnings).includes("gate.allow ignored"));
  });
  test("test_unknown_key_warns", () => {
    const f = fx();
    f.l2({ bogus: 1, fanout: { wide: 2 } });
    const res = f.load();
    assert.ok(res.warnings.includes("unknown key bogus"));
    assert.ok(res.warnings.includes("unknown key fanout.wide"));
    assert.deepEqual(res.errors, []);
  });
  test("test_review_by_occasion_schema", () => {
    const f = fx();
    f.l2({ ceremony: { reviewByOccasion: { "pre-pr": { thinking: "high" }, bogus: { thinking: "low" } } } });
    const res = f.load();
    assert.ok(res.warnings.includes("unknown key ceremony.reviewByOccasion.bogus"));
    assert.deepEqual(res.errors, []);
    f.l2({ ceremony: { reviewByOccasion: { item: { thinking: "max" } } } });
    assert.ok(f.load().errors.length > 0);
  });
  test("test_removed_ui_spinner_is_an_unknown_key", () => {
    const f = fx();
    f.l2({ ui: { symbols: "nerd", spinner: false } });
    const res = f.load();
    assert.deepEqual(res.errors, []);
    assert.ok(res.warnings.includes("unknown key ui.spinner"));
    assert.equal(P(res.config).ui.symbols, "nerd");
  });
  test("test_removed_sidebar_status_keys_are_unknown_keys", () => {
    const f = fx();
    f.l2({ sidebar: { statusCommand: "/usr/bin/true", statusSeconds: 30, strip: { enabled: false } } });
    const res = f.load();
    assert.deepEqual(res.errors, []);
    assert.ok(res.warnings.includes("unknown key sidebar.statusCommand"));
    assert.ok(res.warnings.includes("unknown key sidebar.statusSeconds"));
    assert.equal(P(res.config).sidebar.strip.enabled, false);
  });
  test("test_invalid_safety_drops_only_that_entry", () => {
    const f = fx();
    f.l2({ safety: { review: { required: "yes" }, git: { protectedBranches: ["dev"] } } });
    const res = f.load();
    assert.equal(res.safetyFallback, false);
    assert.equal(P(res.config).safety.review.required, false);
    assert.deepEqual(P(res.config).safety.git.protectedBranches, ["dev"]);
    assert.deepEqual(res.errors, []);
    assert.ok(res.warnings.some((w) => w.includes("L2 invalid safety value dropped: safety.review.required")));
  });
  test("test_invalid_other_value_is_error", () => {
    const f = fx();
    f.l2({ fanout: { max: 0 } });
    const res = f.load();
    assert.equal(res.safetyFallback, false);
    assert.ok(res.errors.length > 0);
  });
  test("test_role_without_model_and_no_fallback_errors", () => {
    const f = fx();
    f.l2({ providers: { p1: { roles: { builder: { model: "p1/b" } } } } });
    const cfg = f.cfg();
    assert.throws(() => resolveRole(cfg, "explorer", "p1"), (e: unknown) => e instanceof ConfigError && e.message === "role explorer has no model for provider p1 and no fallback");
    assert.ok(resolveAll(cfg, "p1").get("explorer") instanceof Map && (resolveAll(cfg, "p1").get("explorer") as D).has("error"));
  });
  test("test_fallback_resolves", () => {
    const f = fx();
    f.l2({ providers: { p1: { roles: { builder: { model: "p1/b" } }, fallback: { provider: "p2" } }, p2: { roles: { explorer: { model: "p2/e", thinking: "low" } } } } });
    const cfg = f.cfg();
    assert.equal(resolveRole(cfg, "explorer", "p1").get("model"), "p2/e");
    assert.equal(resolveRole(cfg, "builder", "p1").get("model"), "p1/b");
  });
  test("test_strong_resolves_capped_and_via_fallback", () => {
    const f = fx();
    f.l2({ maxThinking: "high", providers: {
      p1: { roles: { builder: { model: "p1/b", strong: { model: "p1/big", thinking: "max" } } }, fallback: { provider: "p2" } },
      p2: { roles: { explorer: { model: "p2/e", strong: { model: "p2/E" } }, reviewer: { model: "p2/r" } } } } });
    const cfg = f.cfg();
    assert.deepEqual(P(resolveRole(cfg, "builder", "p1")).strong, { model: "p1/big", thinking: "high" });
    assert.deepEqual(P(resolveRole(cfg, "explorer", "p1")).strong, { model: "p2/E", thinking: null });
    assert.ok(!resolveRole(cfg, "reviewer", "p1").has("strong"));
  });
  test("test_strong_only_from_the_provider_model_came_from", () => {
    const f = fx();
    f.l2({ providers: { p: { roles: { builder: { model: "p/b" } }, fallback: { provider: "q" } }, q: { roles: { builder: { model: "q/b", strong: { model: "q/STRONG" } } } } } });
    const cfg = f.cfg();
    assert.equal(resolveRole(cfg, "builder", "p").get("model"), "p/b");
    assert.ok(!resolveRole(cfg, "builder", "p").has("strong"));
  });
  test("test_resolve_all_includes_overlay_roles", () => {
    const f = fx();
    f.l2({ roles: { auditor: { tools: ["read"] } }, providers: { p1: { roles: { auditor: { model: "p1/a" } } } } });
    const roles = resolveAll(f.cfg(), "p1");
    assert.equal((roles.get("auditor") as D).get("model"), "p1/a");
    assert.deepEqual([...roles.keys()], ["foreman", ...CHILD_ROLES, "auditor"]);
  });
  test("test_max_thinking_caps", () => {
    const f = fx();
    f.l2({ maxThinking: "medium", providers: { p1: { roles: { builder: { model: "p1/b", thinking: "xhigh" }, explorer: { model: "p1/e", thinking: "low" } } } } });
    const cfg = f.cfg();
    assert.equal(resolveRole(cfg, "builder", "p1").get("thinking"), "medium");
    assert.equal(resolveRole(cfg, "explorer", "p1").get("thinking"), "low");
  });
  // mixed with step 10 (generate_subagents): the resolve_role part
  test("test_children_never_get_the_intercom_tool", () => {
    const f = fx();
    f.l2({ providers: PROV });
    const cfg = f.cfg();
    (at(cfg, "roles", "builder", "tools") as V[]).push("intercom");
    (at(cfg, "roles") as D).get("foreman")!;
    (at(cfg, "roles", "foreman") as D).set("tools", ["read", "intercom"]);
    assert.ok(!(resolveRole(cfg, "builder", "p1").get("tools") as V[]).includes("intercom"));
    assert.ok((resolveRole(cfg, "foreman", "p1").get("tools") as V[]).includes("intercom"));
  });
  test("test_ledger_helper_reviewer_has_review_verdict_and_no_ledger_tool_in_every_mode", () => {
    const f = fx();
    f.l2({ providers: PROV });
    const cfg = f.cfg();
    assert.equal(P(cfg).ceremony.ledgerHelper, "tool");
    for (const mode of ["tool", "bash", "off"]) {
      (at(cfg, "ceremony") as D).set("ledgerHelper", mode);
      const tools = resolveRole(cfg, "reviewer", "p1").get("tools") as V[];
      assert.ok(tools.includes("review_verdict"), mode);
      assert.ok(!tools.includes("foreman_ledger"), mode);
    }
  });
  test("test_builder_has_work_report_and_no_other_role_does", () => {
    const f = fx();
    f.l2({ providers: PROV });
    const cfg = f.cfg();
    for (const role of CHILD_ROLES) assert.equal((resolveRole(cfg, role, "p1").get("tools") as V[]).includes("work_report"), role === "builder", role);
  });
  test("test_git_pack_tools_for_bash_roles_only_when_on", () => {
    const f = fx();
    f.l2({ providers: PROV, tools: { git: true } });
    const cfg = f.cfg();
    for (const role of CHILD_ROLES) {
      const has = (at(cfg, "roles", role, "tools") as V[]).includes("bash");
      const tools = resolveRole(cfg, role, "p1").get("tools") as V[];
      assert.equal(GIT_PACK_TOOLS.every((t) => tools.includes(t)), has, role);
      assert.equal(tools.includes("git_log"), has, role);
    }
    assert.ok(!(resolveRole(cfg, "foreman", "p1").get("tools") as V[]).includes("git_status"));
    (at(cfg, "tools") as D).set("git", false);
    assert.ok(!(resolveRole(cfg, "builder", "p1").get("tools") as V[]).includes("git_status"));
  });
  test("test_pr_pack_role_sets", () => {
    const f = fx();
    f.l2({ providers: PROV });
    const cfg = f.cfg();
    for (const role of CHILD_ROLES) {
      const hasBash = (at(cfg, "roles", role, "tools") as V[]).includes("bash");
      const want = hasBash ? (PR_ROLE_TOOLS[role] ?? PR_READ_TOOLS) : [];
      assert.deepEqual((resolveRole(cfg, role, "p1").get("tools") as string[]).filter((t) => t.startsWith("pr_")), want, role);
    }
    assert.deepEqual(PR_ROLE_TOOLS.reviewer, ["pr_status", "pr_comments"]);
    assert.deepEqual(withPrPack(cfg, "no-bash", ["read"]), ["read"]);
    (at(cfg, "roles") as D).set("extra", mk({ tools: ["read", "bash"] }));
    assert.deepEqual(withPrPack(cfg, "extra", ["bash"]), ["bash", ...PR_READ_TOOLS]);
    (at(cfg, "roles", "builder", "tools") as V[]).push("pr_create", "pr_watch");
    for (const t of ["pr_create", "pr_watch", "pr_unwatch"]) {
      assert.ok(CHILD_DENIED_TOOLS.includes(t));
      assert.ok(!(resolveRole(cfg, "builder", "p1").get("tools") as V[]).includes(t));
    }
    (at(cfg, "tools") as D).set("pr", false);
    for (const role of CHILD_ROLES) assert.deepEqual((resolveRole(cfg, role, "p1").get("tools") as string[]).filter((t) => t.startsWith("pr_")), []);
  });
  test("test_pr_host_semantic_issues", () => {
    const errors = (host: unknown): string[] => semanticIssues(mk({ tools: { prHost: host } }) as D).map((i) => i[2]);
    for (const ok of ["auto", "gh", "glab", { status: "gh pr view {number} --json x", create: "my-tool --t {title} {draft}" }]) assert.deepEqual(errors(ok), [], JSON.stringify(ok));
    for (const bad of ["hub", { merge: "gh x" }, { status: "" }, { status: "x".repeat(1025) }, { status: "gh 'unclosed" }, { status: "gh pr view {numbre}" }, { status: "gh pr view --pr={number}" }, { status: "{number} view" }]) {
      assert.ok(errors(bad).length > 0, JSON.stringify(bad).slice(0, 60));
    }
    assert.deepEqual(errors(null), []);
  });
  test("test_cli_contract", async () => {
    const f = fx();
    f.l2({ providers: PROV });
    const run = (argv: string[]) => runConfigWith(argv, { fs: f.ctx.fs, cwd: f.tmp, env: f.env, stdin: "", now: () => 0, fetch: globalThis.fetch, spawn: async () => { throw new Error("no spawn"); } } as never, { root: fs.realpathSync(PACKAGE_ROOT), platform: process.platform });
    let r = await run(["resolve", "--role", "explorer", "--provider", "p1", "--json", "--project-dir", f.project]);
    assert.equal(r.exit, 0, r.stderr);
    const tools = JSON.parse(r.stdout).tools as string[];
    assert.equal(tools[tools.length - 1], "codemode");
    r = await run(["resolve", "--role", "explorer", "--provider", "nope"]);
    assert.equal(r.exit, 3);
    r = await run(["merged", "--json", "--provider", "p1"]);
    const out = JSON.parse(r.stdout);
    assert.equal(r.exit, 0);
    assert.deepEqual(out.layers, ["L1", "L2"]);
    assert.ok("model" in out.roles.builder);
  });
  test("test_display_names", () => {
    const f = fx();
    let cfg = f.cfg();
    assert.equal(displayName(cfg, "foreman"), "Picard");
    assert.equal(displayName(cfg, "reviewer"), "Watson");
    f.l2({ displayNames: "plain" });
    cfg = f.cfg();
    assert.equal(displayName(cfg, "builder"), "builder");
    f.l2({ displayNames: "nonexistent" });
    assert.ok(f.load().errors.length > 0);
  });
});

describe("test_foreman_config.PrConfigTest", () => {
  test("test_template_keys_find_and_search_and_the_new_placeholders", () => {
    const errors = (host: unknown): string[] => semanticIssues(mk({ tools: { prHost: host } }) as D).map((i) => i[2]);
    assert.deepEqual(errors({ find: "my-tool find {mode} {head} {author} --state {state} -R {repo} --host {host}", search: "my-tool search {author} --host {host}" }), []);
    assert.ok(errors({ search: "my-tool {reviewer}" }).length > 0);
    assert.ok(errors({ find: "my-tool --kind={mode}" }).length > 0);
    assert.ok(errors({ batch: "my-tool" }).length > 0);
    assert.ok(errors({ search: "{host} x" }).length > 0);
    for (const ph of ["{host}", "{mode}", "{author}", "{state}"]) assert.ok(PR_PLACEHOLDERS.includes(ph));
    assert.deepEqual(PR_HOST_KEYS.slice(-2), ["find", "search"]);
  });
});

describe("test_foreman_config.PackageFilesTest", () => {
  test("test_role_files", () => {
    // the constant part: the agent file names are the CHILD_ROLES (the file reads have no foreman_config function)
    assert.deepEqual(fs.readdirSync(path.join(PACKAGE_ROOT, "agents")).sort(), CHILD_ROLES.map((r) => r + ".md").sort());
  });
  test("test_defaults_validate", () => {
    const sb = sandbox();
    const res = sb.load({ agentDir: path.join(sb.tmp, "pf-no-such-agent-dir") });
    assert.deepEqual([res.warnings, res.errors], [[], []]);
  });
});

describe("test_foreman_config.SlimRolesTest", () => {
  test("test_default_roles_are_foreman_session_foreman_explorer_builder_reviewer", () => {
    const defaults = pyJsonParse(fs.readFileSync(path.join(PACKAGE_ROOT, "config", "foreman.defaults.json"), "utf8")) as D;
    assert.deepEqual([...(defaults.get("roles") as D).keys()].sort(), ["builder", "explorer", "foreman", "reviewer", "session-foreman"]);
    assert.deepEqual(CHILD_ROLES, ["explorer", "builder", "reviewer"]);
    assert.deepEqual(P(at(defaults, "ceremony", "required", "heavy")), ["builder", "reviewer"]);
    assert.deepEqual(REQUIRED_STEPS, ["builder", "reviewer"]);
  });
  test("test_reviewer_default_skills_name_security_review_and_finding_logic_bugs", () => {
    const defaults = pyJsonParse(fs.readFileSync(path.join(PACKAGE_ROOT, "config", "foreman.defaults.json"), "utf8")) as D;
    assert.deepEqual(P(at(defaults, "roles", "reviewer", "skills")), ["security-review", "finding-logic-bugs"]);
    const sb = sandbox();
    const res = sb.load({ agentDir: path.join(sb.tmp, "pf-no-such-agent-dir") });
    assert.deepEqual([res.warnings, res.errors], [[], []]);
    assert.deepEqual(P(at(res.config, "roles", "reviewer", "skills")), ["security-review", "finding-logic-bugs"]);
  });
});

describe("test_foreman_config.SessionForemanRoleTest", () => {
  test("test_excluded_from_child_roles_and_subagents", () => {
    // child_roles part (generate_subagents part is step 10)
    const sb = sandbox();
    const cfg = sb.load({ agentDir: sb.agent }).config;
    cfg.set("providers", mk(PROV));
    assert.ok((at(cfg, "roles") as D).has(SESSION_FOREMAN));
    assert.ok(!childRoles(cfg).includes(SESSION_FOREMAN));
    (at(cfg, "roles") as D).set("extra-role", structuredClone(at(cfg, "roles", "builder")));
    assert.ok(childRoles(cfg).includes("extra-role"));
    assert.ok(!childRoles(cfg).includes(SESSION_FOREMAN));
  });
});

describe("test_foreman_config.PrFollowTest", () => {
  test("test_pr_follow_is_child_denied", () => assert.ok(CHILD_DENIED_TOOLS.includes("pr_follow")));
  test("test_pr_follow_is_not_a_child_pr_pack_tool", () => {
    assert.ok(!PR_READ_TOOLS.includes("pr_follow"));
    for (const tools of Object.values(PR_ROLE_TOOLS)) assert.ok(!tools.includes("pr_follow"));
  });
});

describe("test_foreman_config.PrAttachChildDeniedTest", () => {
  test("test_pr_attach_is_child_denied", () => assert.ok(CHILD_DENIED_TOOLS.includes("pr_attach")));
  test("test_pr_attach_is_filtered_from_child_tools", () => {
    assert.ok(!PR_READ_TOOLS.includes("pr_attach"));
    for (const tools of Object.values(PR_ROLE_TOOLS)) assert.ok(!tools.includes("pr_attach"));
  });
});
