// The add-on API object and its pure parts (addon.ts): the key and its features, the hook list, the launch view, the builder risk file, the review-state copy.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ADDON_FEATURES, ADDON_KEY, BeforeLaunchHooks, HOOK_DEADLINE_MS, addBuilderRisk, builderRiskFile, createAddonApi, installAddon, launchView, prRiskOf, readBuilderRisk, reviewStateOf } from "../addon.ts";
import { CORE_KEY, claimCore } from "../registry.ts";
import type { ReviewRecord } from "../reviews.ts";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-addon-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const info = { sessionId: "s1", agent: "builder", tasks: [{ agent: "builder", task: "t" }], cwd: "/w" };

test("the add-on key is its own symbol: api stays 1, the four features are listed, the core claim is untouched", () => {
  const g: Record<symbol, unknown> = {};
  const claim = claimCore(tmp, g);
  assert.ok(claim.active);
  const before = JSON.stringify(g[CORE_KEY]);
  const api = createAddonApi({ hooks: new BeforeLaunchHooks(), prLabel: async () => ({ ok: true }), reviewState: async () => null });
  const release = installAddon(api, g);
  assert.equal(ADDON_KEY, Symbol.for("pi-foreman.addon.v1"));
  assert.notEqual(ADDON_KEY, CORE_KEY);
  const held = g[ADDON_KEY] as typeof api;
  assert.equal(held.api, 1);
  assert.deepEqual(held.features, ["beforeLaunch", "prHeadChanged", "prLabel", "reviewState"]);
  assert.deepEqual([...ADDON_FEATURES], held.features.slice());
  assert.equal(typeof held.onBeforeLaunch, "function");
  assert.equal(JSON.stringify(g[CORE_KEY]), before, "the core claim is byte-identical");
  assert.deepEqual(Object.keys(g[CORE_KEY] as object), ["version", "pkgRoot", "api"]);
  release();
  assert.equal(g[ADDON_KEY], undefined);
});

test("a stale release does not drop a newer add-on object", () => {
  const g: Record<symbol, unknown> = {};
  const mk = () => createAddonApi({ hooks: new BeforeLaunchHooks(), prLabel: async () => ({ ok: true }), reviewState: async () => null });
  const first = installAddon(mk(), g);
  const second = mk();
  installAddon(second, g);
  first();
  assert.equal(g[ADDON_KEY], second);
});

test("onBeforeLaunch: a hook sees a copy, a block wins in order, unsubscribe removes the hook", async () => {
  const hooks = new BeforeLaunchHooks();
  const seen: unknown[] = [];
  const off = hooks.on((i) => {
    seen.push(i);
    i.tasks[0].task = "changed";
    return undefined;
  });
  assert.equal(await hooks.check(info), undefined);
  assert.equal(info.tasks[0].task, "t", "the hook changed its own copy only");
  const off2 = hooks.on(() => ({ block: "not now" }));
  const refusal = await hooks.check(info);
  assert.match(refusal ?? "", /launch blocked by an add-on: not now/);
  off2();
  assert.equal(await hooks.check(info), undefined);
  off();
  assert.equal(hooks.size, 0);
  assert.equal(await hooks.check(info), undefined);
  assert.equal(seen.length, 3, "the first hook ran on the first three checks and not after its unsubscribe");
});

test("onBeforeLaunch: a hook that throws, rejects or answers a malformed block never lets the launch pass silently", async () => {
  for (const fn of [() => { throw new Error("boom"); }, async () => { throw new Error("later"); }]) {
    const hooks = new BeforeLaunchHooks();
    hooks.on(fn);
    const r = await hooks.check(info);
    assert.match(r ?? "", /\[addon_error\].*(boom|later)/);
  }
  const hooks = new BeforeLaunchHooks();
  hooks.on(() => ({ block: true as unknown as string }));
  assert.match((await hooks.check(info)) ?? "", /launch blocked by an add-on/);
});

test("launch view: misplaced options fields are read at the top level and the call is not changed", () => {
  const input = { agent: "reviewer", task: "check it", options: { occasion: "pre-pr", risk: ["security"], items: ["1", "2"] } };
  const copy = JSON.parse(JSON.stringify(input));
  const v = launchView(input, "s1", "/w");
  assert.deepEqual(input, copy, "nothing is written to the call");
  assert.equal(v?.agent, "reviewer");
  assert.equal(v?.occasion, "pre-pr");
  assert.deepEqual(v?.risk, ["security"]);
  assert.deepEqual(v?.items, ["1", "2"]);
  assert.deepEqual(v?.tasks, [{ agent: "reviewer", task: "check it" }]);
  assert.equal(v?.sessionId, "s1");
});

test("launch view: a composite launch lists every entry; a call with no agent has no view", () => {
  const v = launchView({ tasks: [{ agent: "builder", task: "a" }, { agent: "explorer", task: "b" }] }, "s1", "/w");
  assert.equal(v?.agent, "builder");
  assert.deepEqual(v?.tasks.map((t) => t.agent), ["builder", "explorer"]);
  assert.equal(launchView({ action: "list" }, "s1", "/w"), null);
});

test("launch view: a [pre-pr] task head is the occasion; a builder has none", () => {
  assert.equal(launchView({ agent: "reviewer", task: "[pre-pr] go" }, "s", "/w")?.occasion, "pre-pr");
  assert.equal(launchView({ agent: "reviewer", task: "look" }, "s", "/w")?.occasion, "item");
  assert.equal(launchView({ agent: "builder", task: "[pre-pr] go" }, "s", "/w")?.occasion, undefined);
});

test("builder risk file: per checkout, valid tags only, atomic, survives a re-read", () => {
  const file = builderRiskFile(path.join(tmp, "state"), "sid");
  assert.equal(file, path.join(tmp, "state", "sessions", "sid", "builder-risk.json"));
  assert.deepEqual(readBuilderRisk(file), {});
  addBuilderRisk(file, "/repo/a", ["security", "guard"]);
  addBuilderRisk(file, "/repo/b", ["design"]);
  addBuilderRisk(file, "/repo/a", ["guard", "parser"]);
  assert.deepEqual(readBuilderRisk(file), { "/repo/a": ["security", "guard", "parser"], "/repo/b": ["design"] });
  fs.writeFileSync(file, JSON.stringify({ "/x": ["bogus", "security"], "/y": "no" }));
  assert.deepEqual(readBuilderRisk(file), { "/x": ["security"] });
  fs.writeFileSync(file, "{not json");
  assert.deepEqual(readBuilderRisk(file), {});
});

test("pre-pr risk is the union of that checkout's builder tags and the explicit field, in the RISKS order, without another checkout's tags", () => {
  const file = builderRiskFile(path.join(tmp, "state2"), "sid");
  addBuilderRisk(file, "/repo/a", ["design", "guard"]);
  addBuilderRisk(file, "/repo/b", ["security"]);
  assert.deepEqual(prRiskOf(file, "/repo/a", ["concurrency"]), ["guard", "concurrency", "design"]);
  assert.deepEqual(prRiskOf(file, "/repo/a", []), ["guard", "design"]);
  assert.deepEqual(prRiskOf(file, "/repo/c", ["parser"]), ["parser"]);
});

test("review state is a copy of the newest code review of the checkout; plan reviews and other checkouts do not count", () => {
  const rec = (o: Partial<ReviewRecord>): ReviewRecord => ({ role: "reviewer", verdict: "pass", head: "a".repeat(40), cwd: "/repo/a", ...o });
  const records = [rec({ verdict: "fail", at: 1 }), rec({ at: 2, occasion: "pre-pr", risk: ["security"] }), rec({ kind: "plan", verdict: "fail", at: 3 }), rec({ cwd: "/repo/b", at: 4 })];
  const v = reviewStateOf(records, "/repo/a");
  assert.deepEqual(v, { verdict: "pass", head: "a".repeat(40), checkout: "/repo/a", at: 2, risk: ["security"] });
  v!.risk.push("x");
  assert.deepEqual(records[1].risk, ["security"], "the live record is not exposed");
  assert.equal(reviewStateOf(records, "/repo/z"), null);
  assert.equal(reviewStateOf([], "/repo/a"), null);
});

test("onBeforeLaunch: any present block key refuses; an empty or non-string reason becomes the default text", async () => {
  for (const block of ["", "   ", 0, null, false, {}]) {
    const hooks = new BeforeLaunchHooks();
    hooks.on(() => ({ block } as unknown as { block: string }));
    assert.match((await hooks.check(info)) ?? "", /launch blocked by an add-on: addon refused the launch$/, JSON.stringify(block));
  }
  const hooks = new BeforeLaunchHooks();
  hooks.on(() => ({}) as unknown as { block: string });
  assert.equal(await hooks.check(info), undefined, "no block key: the launch goes");
});

test("onBeforeLaunch: a hook that never settles blocks the launch with addon_error: hook timed out after the deadline", async () => {
  const hooks = new BeforeLaunchHooks(30);
  hooks.on(() => new Promise<never>(() => undefined));
  const at = Date.now();
  const r = await hooks.check(info);
  assert.match(r ?? "", /\[addon_error\].*hook timed out/);
  assert.ok(Date.now() - at < 5000);
  assert.equal(HOOK_DEADLINE_MS, 10_000);
});

test("launch view: a resume is seen with the stored role, resume and runId; an unknown role is still seen; management actions are not", () => {
  const v = launchView({ action: "resume", id: "run-1", message: "go on" }, "s1", "/w", "builder");
  assert.deepEqual(v, { sessionId: "s1", action: "resume", agent: "builder", resume: true, runId: "run-1", tasks: [{ agent: "builder", task: "" }], cwd: "/w" });
  const unknown = launchView({ action: "resume", runId: "run-2" }, "s1", "/w");
  assert.deepEqual(unknown, { sessionId: "s1", action: "resume", resume: true, runId: "run-2", tasks: [], cwd: "/w" });
  assert.equal(launchView({ action: "schedule.run", agent: "builder" }, "s1", "/w")?.agent, "builder");
  for (const action of ["status", "list", "guide", "steer", "stop", "interrupt"]) assert.equal(launchView({ action, agent: "builder", id: "x" }, "s1", "/w"), null, action);
});

test("launch view fails closed: workflow and schedule.create/resume are hooked, an unknown action is hooked, read-only actions are not", () => {
  const w = launchView({ workflow: "x", workflowScript: "run()" }, "s1", "/w");
  assert.deepEqual(w, { sessionId: "s1", workflow: true, tasks: [], cwd: "/w" });
  assert.equal(launchView({ workflowScript: "run()", agent: "builder", task: "t" }, "s1", "/w")?.workflow, true);
  for (const action of ["schedule.create", "schedule.resume"]) assert.equal(launchView({ action }, "s1", "/w")?.schedule, action, action);
  assert.equal(launchView({ action: "future.start" }, "s1", "/w")?.action, "future.start");
  assert.equal(launchView({ action: "RESUME" }, "s1", "/w")?.action, "RESUME");
  for (const action of ["status", "list", "guide", "validate", "interrupt", "stop", "schedule.list"]) assert.equal(launchView({ action }, "s1", "/w"), null, action);
});

test("a blocked workflow call is refused by the hooks before any record", async () => {
  const hooks = new BeforeLaunchHooks();
  const seen: unknown[] = [];
  hooks.on((i) => { seen.push(i); return { block: "no" }; });
  const view = launchView({ workflow: "x" }, "s1", "/w");
  assert.ok(view);
  assert.match((await hooks.check(view)) ?? "", /blocked by an add-on: no/);
  assert.equal(seen.length, 1);
});
