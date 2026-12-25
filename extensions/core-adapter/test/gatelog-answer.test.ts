import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { readChildAsk, writeChildRuling } from "../childask.ts";
import { DEFAULT_ASK_TIMEOUT_MS } from "../gatedialog.ts";
import { gateLogFile, openGateLog, type GateRecord } from "../gatelog.ts";
import { BINDINGS_ENV, BINDING_NS } from "../usage.ts";
import { r11Rig } from "./_r11rig.ts";
import { mkTestTmp } from "./_tmpbase.ts";

const cmd = (n = 0) => ({ command: `git branch -D topic-${n}` });
const counts = path.resolve(import.meta.dirname, "../../../skills/reviewing-permissions/scripts/permission-counts.mjs");
const log = (agent: string) => fs.readFileSync(gateLogFile(agent), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);

async function setup(t: TestContext, opts: { choose?: (signal?: AbortSignal) => Promise<string | undefined>; child?: boolean; route?: string; headless?: boolean } = {}) {
  const saved = process.env[BINDINGS_ENV];
  if (opts.child) process.env[BINDINGS_ENV] = JSON.stringify({ [BINDING_NS]: { foremanSession: "fixture-parent", role: "builder", launchId: "fixture-run", workspace: "", kind: "first", askDir: opts.route } });
  t.after(() => { if (saved === undefined) delete process.env[BINDINGS_ENV]; else process.env[BINDINGS_ENV] = saved; });
  const abort = new AbortController();
  t.after(() => abort.abort());
  const judge = { verdict: "owner" };
  const rig = await r11Rig(t, {}, {
    child: opts.child,
    ctx: {
      ...(opts.headless ? { hasUI: false, mode: "print" } : {}), signal: abort.signal,
      ui: {
        select: async (_title: string, _options: string[], o?: { signal?: AbortSignal }) => opts.choose?.(o?.signal),
        input: async () => "fixture comment", notify: () => undefined, setStatus: () => undefined, setWidget: () => undefined,
      },
      modelRegistry: {
        find: () => ({ id: "m" }), getProviderAuthStatus: () => ({ configured: false }),
        complete: async () => ({ content: [{ type: "text", text: JSON.stringify({ verdict: judge.verdict, ...(judge.verdict === "owner" ? { class: "data-loss" } : {}), reason: "fixture reason" }) }], stopReason: "stop", usage: { input: 1, output: 1 } }),
      },
    },
    config: { providers: { fake: { review: { model: "m" }, roles: { builder: { model: "fake/builder" } } } } },
  });
  return { ...rig, abort, judge, log: () => log(rig.agentDir), bash: (n?: number) => rig.call("bash", cmd(n)) };
}

function answer(r: Awaited<ReturnType<typeof setup>>, expected: string, rule = "danger-git") {
  const rows = r.log();
  const dialog = rows.filter((row) => row.layer === "dialog" && row.rule !== "user-stop");
  assert.deepEqual(dialog.map((row) => [row.rule, row.answer]), [[rule, expected]]);
  for (const row of rows.filter((row) => !dialog.includes(row))) assert.equal(Object.hasOwn(row, "answer"), false, String(row.layer));
}

// `cancelled` and `away` are reserved in OwnerAnswer; no current gate path produces them.
for (const [expected, selection] of [["allow-once", "allow once"], ["comment", "deny with comment"], ["stop", "deny and stop"], ["dismissed", undefined]] as const) {
  test(`owner gate writes ${expected}`, async (t) => {
    const r = await setup(t, { choose: async () => selection });
    assert.equal((await r.bash())?.block ?? false, expected !== "allow-once");
    if (expected === "stop") {
      assert.equal((await r.bash(1))?.block, true);
      assert.equal(r.log().at(-1)?.rule, "user-stop");
    }
    answer(r, expected);
  });
}

for (const expected of ["aborted", "no-ui", "no-parent", "parent-gone"] as const) {
  test(`gate writes ${expected} without an owner answer`, async (t) => {
    const dir = mkTestTmp("pf-answer-gone-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const r = await setup(t, {
      child: expected === "no-parent" || expected === "parent-gone", headless: expected === "no-ui",
      route: expected === "parent-gone" ? path.join(dir, "not-there") : undefined,
      choose: async () => { if (expected !== "aborted") assert.fail("unexpected dialog"); r.abort.abort(); return undefined; },
    });
    assert.equal((await r.bash())?.block, true);
    answer(r, expected);
  });
}

async function untilAsk(dir: string, call: Promise<unknown>) {
  let ended = false;
  void call.then(() => { ended = true; }, () => { ended = true; });
  const end = performance.now() + 5000;
  do {
    const ask = readChildAsk(dir);
    if (ask) return ask;
    assert.equal(ended, false, "call settled before the question was written");
    await sleep(10);
  } while (performance.now() < end);
  throw new Error("child did not write the question within 5 seconds");
}

for (const expected of ["parent-allow", "parent-deny", "parent-timeout", "parent-aborted"] as const) {
  test(`child gate writes ${expected} after creating the question`, async (t) => {
    const dir = mkTestTmp("pf-answer-ask-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const r = await setup(t, { child: true, route: dir });
    const call = r.bash();
    try {
      const ask = await untilAsk(dir, call);
      if (expected === "parent-timeout") {
        t.mock.timers.enable({ apis: ["Date"], now: Date.now() + DEFAULT_ASK_TIMEOUT_MS + 1000 });
      } else if (expected === "parent-aborted") r.abort.abort();
      else writeChildRuling(dir, ask.n, { allow: expected === "parent-allow" });
      assert.equal((await call)?.block ?? false, expected !== "parent-allow");
    } finally { r.abort.abort(); t.mock.timers.reset(); }
    answer(r, expected);
  });
}

for (const mode of ["dismissed", "exception"] as const) {
  test(`parent dialog ${mode}: the copy has no answer and the child's parent-deny counts as unknown`, async (t) => {
    const p = await setup(t, { choose: async () => { if (mode === "exception") throw new Error("fixture"); return undefined; } });
    const launch: Record<string, unknown> = { agent: "builder", task: "fixture" };
    assert.equal((await p.launch(launch)).res, undefined);
    const route = (launch.extensionBindings as Record<string, { askDir: string }>)[BINDING_NS].askDir;
    assert.ok(route);
    const r = await setup(t, { child: true, route });
    assert.equal((await r.bash())?.block, true);
    answer(r, "parent-deny");
    const copy = p.log().find((row) => row.layer === "child-ask" && row.verdict === "deny");
    assert.ok(copy, "parent wrote its copy of the reply");
    assert.equal(Object.hasOwn(copy, "answer"), false);
    const result = JSON.parse(execFileSync(process.execPath, [counts, "--json"], { env: { ...process.env, PI_CODING_AGENT_DIR: r.agentDir }, encoding: "utf8" }));
    assert.equal(result.parentDeny, 1);
    assert.deepEqual(result.groups.map((g: { answered: number; unknown: number }) => [g.answered, g.unknown]), [[0, 1]]);
  });
}

test("floor, rule, classifier, cache and gate-error rows carry no answer", async (t) => {
  const r = await setup(t, { choose: async () => { throw new Error("fixture"); } });
  await r.call("write", { path: path.join(r.agentDir, "pi-foreman", "permissions.json"), content: "{}" });
  await r.bash();
  r.judge.verdict = "clear";
  await r.bash(1);
  await r.bash(1);
  const child = await setup(t, { child: true });
  child.judge.verdict = "refuse";
  assert.equal((await child.call("bash", { command: "echo x > $DIR/f" }))?.block, true);
  const rows = [...r.log(), ...child.log()];
  for (const layer of ["floor", "rule", "classifier", "cache"]) assert.ok(rows.some((row) => row.layer === layer), layer);
  assert.ok(rows.some((row) => row.layer === "floor" && row.rule === "gate-error"));
  assert.ok(rows.every((row) => !Object.hasOwn(row, "answer")));
});

for (const limit of ["row", "total"] as const) {
  test(`judge-limit-${limit} uses the regular dialog answer`, async (t) => {
    const r = await setup(t, { choose: async () => "allow once" });
    for (let n = 1; n <= (limit === "row" ? 3 : 20); n++) {
      if (limit === "total" && n > 1) await r.call("bash", { command: "git status" });
      r.judge.verdict = "refuse";
      await r.bash(n);
    }
    answer(r, "allow-once", `judge-limit-${limit}`);
  });
}

test("the writer keeps only closed answer words, only on an actual dialog row", (t) => {
  const agent = mkTestTmp("pf-answer-log-");
  t.after(() => fs.rmSync(agent, { recursive: true, force: true }));
  const writer = openGateLog({ agentDir: agent, kind: "owner", session: "fixture" });
  writer.record({ tool: "bash", layer: "dialog", verdict: "deny", answer: "not-an-answer" } as unknown as GateRecord);
  writer.record({ tool: "bash", layer: "floor", verdict: "deny", answer: "stop" } as GateRecord);
  writer.record({ tool: "bash", layer: "dialog", verdict: "deny", rule: "user-stop", answer: "stop" } as GateRecord);
  writer.record({ tool: "bash", layer: "dialog", verdict: "deny", answer: "stop" } as GateRecord);
  assert.deepEqual(log(agent).map((row) => Object.hasOwn(row, "answer") ? row.answer : null), [null, null, null, "stop"]);
});
