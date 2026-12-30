// R39: launch sizing through the real adapter hooks (index.ts tool_call): the strip, the rung from the measured size and risk,
// the explicit-model rules, pressure, the trivial tier, the probe line and the launch_sizing trace.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { pressurePath } from "../pressure.ts";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

const ROLE_IDS = ["explorer", "reviewer"];
const BIG = "x\n".repeat(1700);
const RANKS = [{ match: "foreman*", tier: 0 }, { match: "huge", tier: 1 }, { match: "strong", tier: 2 }, { match: "*", tier: 3 }];

function providers(o: { strong?: boolean; ranks?: unknown[] } = {}): Record<string, unknown> {
  const roles: Record<string, unknown> = Object.fromEntries(ROLE_IDS.map((r) => [r, { model: `fake/${r}` }]));
  roles.builder = { model: o.strong === false ? "fake/builder" : ["fake/builder", "fake/strong:medium"] };
  return { fake: { review: { model: "m" }, roles, ...(o.ranks ? { ranks: o.ranks } : {}) } };
}

type Rig = Awaited<ReturnType<typeof r11Rig>>;
const big = (a: Rig, rel = "big.py"): void => fs.writeFileSync(path.join(a.project, rel), BIG);
const sizing = (a: Rig): Record<string, unknown>[] => a.events("launch_sizing");
const builder = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ agent: "builder", task: "build it", ...extra });

async function rig(t: Parameters<typeof r11Rig>[0], o: { strong?: boolean; ranks?: unknown[]; ceremony?: Record<string, unknown> } = {}): Promise<Rig> {
  return r11Rig(t, { default: "standard", ...o.ceremony }, { ctx: reviewAllowOpts().ctx, config: { providers: providers(o) } });
}

test("size and risk are stripped on every launch path", async (t) => {
  const a = await rig(t);
  const fields = { size: { files: ["a.py"] }, risk: ["guard"] };
  const plain = builder({ ...fields });
  assert.equal((await a.launch(plain)).res, undefined);
  assert.ok(!("size" in plain) && !("risk" in plain));
  const tasks = { ...fields, tasks: [builder({ ...fields }), { agent: "explorer", task: "look", ...fields }] };
  assert.equal((await a.launch(tasks)).res, undefined);
  const chain = { chain: [{ agent: "explorer", task: "look", ...fields }, { parallel: [{ agent: "explorer", task: "a", ...fields }] }], ...fields };
  await a.launch(chain);
  const everything = [tasks, tasks.tasks[0], tasks.tasks[1], chain, chain.chain[0], (chain.chain[1] as { parallel: Record<string, unknown>[] }).parallel[0]];
  for (const e of everything) assert.ok(!("size" in e) && !("risk" in e), JSON.stringify(e));
  // resume, a panel shadow and a malformed value on a non-launch: stripped whatever the outcome
  const resume = { action: "resume", id: "run-x", task: "go on", ...fields };
  await a.launch(resume);
  assert.ok(!("size" in resume) && !("risk" in resume));
  const shadow = { agent: "reviewer", task: "[panel-shadow:fake/x] review", size: "bad", risk: ["nope"] };
  await a.launch(shadow);
  assert.ok(!("size" in shadow) && !("risk" in shadow));
  const child = await r11Rig(t, { default: "standard" }, { ctx: reviewAllowOpts().ctx, child: true, config: { providers: providers() } });
  const kid = builder({ size: "bad", risk: ["guard"] });
  await child.launch(kid);
  assert.ok(!("size" in kid) && !("risk" in kid));
  assert.equal(sizing(child).length, 0);
});

test("a malformed size or risk refuses the foreman's launch with [sizing_invalid]", async (t) => {
  const a = await rig(t);
  for (const bad of [{ size: "big" }, { size: { files: "a.py" } }, { risk: ["speed"] }, { size: { files: ["a"], modules: -1 } }]) {
    const res = (await a.launch(builder(bad))).res;
    assert.equal(res?.block, true, JSON.stringify(bad));
    assert.match(res?.reason ?? "", /\[sizing_invalid\]/);
  }
  assert.ok(a.events("launch_refused").some((r) => r.reason === "sizing_invalid"));
  fs.mkdirSync(path.join(a.project, "dir"));
  assert.equal((await a.launch(builder({ size: { files: ["dir"] } }))).res, undefined);
});

test("a directory in size.files is measured by its files and counts as one module component; the size alone picks no rung", async (t) => {
  const a = await rig(t);
  fs.mkdirSync(path.join(a.project, "src/pkg"), { recursive: true });
  fs.writeFileSync(path.join(a.project, "src/pkg/big.py"), BIG);
  const input = builder({ size: { files: ["src/pkg"] } });
  assert.equal((await a.launch(input)).res, undefined);
  assert.equal(input.model, "fake/builder");
  const [s] = sizing(a);
  assert.deepEqual([s.rule, s.files, s.lines, s.modules], ["small", 1, 1700, 1]);
});

test("a folder of 50 small files stays on the default rung", async (t) => {
  const a = await rig(t);
  fs.mkdirSync(path.join(a.project, "out"));
  for (let i = 0; i < 50; i++) fs.writeFileSync(path.join(a.project, "out", `f${i}.txt`), "a\nb\n");
  const input = builder({ size: { files: ["out"] } });
  assert.equal((await a.launch(input)).res, undefined);
  assert.equal(input.model, "fake/builder");
  assert.deepEqual(sizing(a).map((r) => [r.rule, r.rung]), [["small", "default"]]);
});

test("the directory walk stops at the file cap: a large file beyond it is not seen", async (t) => {
  const a = await rig(t);
  fs.mkdirSync(path.join(a.project, "out"));
  for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(a.project, "out", `a${String(i).padStart(2, "0")}.txt`), "a\n");
  fs.writeFileSync(path.join(a.project, "out", "z.txt"), BIG);
  const input = builder({ size: { files: ["out"] } });
  assert.equal((await a.launch(input)).res, undefined);
  assert.equal(input.model, "fake/builder");
});

test("the directory walk stops at the entry cap", async (t) => {
  const a = await rig(t);
  fs.mkdirSync(path.join(a.project, "out"));
  for (let i = 0; i < 2000; i++) fs.mkdirSync(path.join(a.project, "out", `d${String(i).padStart(4, "0")}`));
  fs.mkdirSync(path.join(a.project, "out", "zz"));
  fs.writeFileSync(path.join(a.project, "out", "zz", "big.py"), BIG);
  const input = builder({ size: { files: ["out"] } });
  assert.equal((await a.launch(input)).res, undefined);
  assert.equal(input.model, "fake/builder");
});

test("a large file alone keeps the default rung; with a strong risk tag it climbs: rung_up reason sizing and a launch_sizing record", async (t) => {
  const a = await rig(t);
  big(a);
  const plain = builder({ size: { files: ["big.py"] } });
  assert.equal((await a.launch(plain)).res, undefined);
  assert.equal(plain.model, "fake/builder");
  assert.deepEqual(a.events("rung_up"), []);
  const input = builder({ size: { files: ["big.py"] }, risk: ["guard"] });
  assert.equal((await a.launch(input)).res, undefined);
  assert.equal(input.model, "fake/strong:medium");
  assert.deepEqual(a.events("rung_up").map((r) => [r.role, r.reason]), [["builder", "sizing"]]);
  const s = sizing(a).at(-1)!;
  assert.deepEqual([s.role, s.rule, s.rung, s.base, s.floor, s.files, s.lines, s.modules], ["builder", "risk_strong", "strong", "default", "risk", 1, 1700, 0]);
  assert.ok(!("note" in s));
});

test("a small launch stays default; no size and no risk is traced undeclared; a non-builder is traced only when it carried size", async (t) => {
  const a = await rig(t);
  const small = builder({ size: { files: ["new.py"] } });
  await a.launch(small);
  assert.equal(small.model, "fake/builder");
  const bare = builder();
  await a.launch(bare);
  assert.equal(bare.model, "fake/builder");
  await a.launch({ agent: "explorer", task: "look" });
  await a.launch({ agent: "explorer", task: "look", size: { files: ["new.py"] } });
  assert.deepEqual(sizing(a).map((r) => [r.role, r.rule, r.rung]), [["builder", "small", "default"], ["builder", "undeclared", "default"], ["explorer", "not_builder", "strong"]]);
});

test("risk tags: the rule ids and the strong rung; many modules pick no rung", async (t) => {
  const a = await rig(t);
  const cases: [Record<string, unknown>, string][] = [
    [{ risk: ["guard"] }, "risk_strong"],
    [{ risk: ["parser"] }, "risk_strong"],
  ];
  for (const [extra, rule] of cases) {
    const input = builder({ risk: [], ...extra });
    await a.launch(input);
    assert.equal(input.model, "fake/strong:medium", rule);
    assert.equal(sizing(a).at(-1)?.rule, rule);
  }
  for (const extra of [{ risk: [], size: { files: ["a/x/1.py", "b/y/2.py", "c/z/3.py"] } }]) {
    const input = builder(extra);
    await a.launch(input);
    assert.equal(input.model, "fake/builder", JSON.stringify(extra));
    assert.equal(sizing(a).at(-1)?.rule, "small");
  }
});

test("a named weak entry is refused below the risk floor, even with a reason", async (t) => {
  const a = await rig(t);
  big(a);
  for (const reason of [undefined, "one-line fix"]) {
    const res = (await a.launch(builder({ model: "fake/builder", reason, size: { files: ["big.py"] }, risk: ["guard"] }))).res;
    assert.equal(res?.block, true);
    assert.match(res?.reason ?? "", /\[model_below_floor\]/);
  }
  assert.ok(a.events("launch_refused").some((r) => r.reason === "model_below_floor"));
  const strong = builder({ model: "fake/strong:medium", size: { files: ["big.py"] }, risk: ["guard"] });
  assert.equal((await a.launch(strong)).res, undefined);
  assert.equal(strong.model, "fake/strong:medium");
  assert.equal(sizing(a).at(-1)?.picked, "foreman");
});

test("a one-entry list serves both named and proposed risky launches", async (t) => {
  const a = await rig(t, { strong: false });
  for (const model of ["fake/builder", undefined]) {
    const input = builder({ model, risk: ["security"] });
    assert.equal((await a.launch(input)).res, undefined);
    assert.equal(input.model, "fake/builder");
  }
  assert.deepEqual(sizing(a).map((r) => [r.rule, r.rung, r.picked]), [["risk_strong", "strong", "foreman"], ["risk_strong", "strong", "harness"]]);
});

test("ranks: a lower-ranked reasoned off-list pick is below the floor, a stronger one passes", async (t) => {
  const a = await rig(t, { ranks: RANKS });
  assert.match((await a.launch(builder({ model: "fake/explorer", reason: "trial", risk: ["guard"] }))).res?.reason ?? "", /\[model_below_floor\]/);
  const up = builder({ model: "fake/huge:medium", reason: "trial", risk: ["guard"] });
  assert.equal((await a.launch(up)).res, undefined);
  assert.equal(up.model, "fake/huge:medium");
});

test("high pressure keeps the sizing climb: strong rung, rung_up sizing, no climb_suppressed", async (t) => {
  const a = await rig(t);
  big(a);
  const at = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  fs.mkdirSync(path.dirname(pressurePath(a.agentDir)), { recursive: true });
  fs.writeFileSync(pressurePath(a.agentDir), JSON.stringify({ level: "high", reasons: ["load"], at, host: {} }));
  const input = builder({ size: { files: ["big.py"] }, risk: ["guard"] });
  assert.equal((await a.launch(input)).res, undefined);
  assert.equal(input.model, "fake/strong:medium");
  assert.deepEqual(a.events("climb_suppressed"), []);
  assert.ok(!("note" in sizing(a)[0]));
  assert.deepEqual(a.events("rung_up").map((r) => [r.role, r.reason]), [["builder", "sizing"]]);
});

test("high pressure preserves the strong floor for design", async (t) => {
  const a = await rig(t, { ranks: RANKS });
  const at = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  fs.mkdirSync(path.dirname(pressurePath(a.agentDir)), { recursive: true });
  fs.writeFileSync(pressurePath(a.agentDir), JSON.stringify({ level: "high", reasons: ["load"], at, host: {} }));
  const input = builder({ risk: ["design"] });
  assert.equal((await a.launch(input)).res, undefined);
  assert.equal(input.model, "fake/strong:medium");
  assert.deepEqual(a.events("climb_suppressed"), []);
  assert.deepEqual([sizing(a)[0].rule, sizing(a)[0].rung, sizing(a)[0].floor], ["risk_strong", "strong", "risk"]);
});

test("trivial tier follows risk, not explicit model strength or measured size", async (t) => {
  const a = await rig(t, { ceremony: { default: "trivial", required: { trivial: ["builder"] } } });
  big(a);
  const input = builder({ model: "fake/strong:medium", size: { files: ["big.py"] } });
  assert.equal((await a.launch(input)).res, undefined);
  assert.equal(input.model, "fake/strong:medium");
  assert.deepEqual(a.events("triage_escalated"), []);
  await a.launch(builder({ risk: ["design"] }));
  assert.ok(a.events("triage_escalated").some((r) => r.reason === "risk" && r.tags === "design"), JSON.stringify(a.events("triage_escalated")));
});

test("the probe line goes to the next item or pre-pr reviewer and is cleared by their PASS only", async (t) => {
  const a = await rig(t);
  const LINE = "[pi-foreman risk] guard, parser: probe for bypasses";
  const b = builder({ risk: ["guard", "parser"] });
  const bl = await a.launch(b);
  await a.started(bl.id, b, "run-b");
  a.end({ runId: "run-b", agent: "builder", status: "completed", success: true, summary: "built" });
  const plan = { agent: "reviewer", task: "[plan-review] check the plan" };
  const pl = await a.launch(plan);
  assert.ok(!plan.task.includes("[pi-foreman risk]"), "a plan review gets no probe line");
  await a.started(pl.id, plan, "run-plan");
  a.end({ runId: "run-plan", agent: "reviewer", status: "completed", success: true, output: "Overall verdict: PASS\n" });
  const item = { agent: "reviewer", task: "review items 1" };
  const il = await a.launch(item);
  assert.equal(il.res, undefined);
  assert.ok(item.task.includes(LINE), item.task);
  await a.started(il.id, item, "run-item");
  a.end({ runId: "run-item", agent: "reviewer", status: "completed", success: true, output: "Overall verdict: PASS\n1. PASS\n" });
  const next = { agent: "reviewer", task: "[second-opinion] review items 1" };
  await a.launch(next);
  assert.ok(!next.task.includes("[pi-foreman risk]"), "cleared by the item PASS");
});

test("high pressure: a queued builder entry is neither sized, refused nor probed; only the launched one is", async (t) => {
  const a = await rig(t);
  big(a);
  const at = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  fs.mkdirSync(path.dirname(pressurePath(a.agentDir)), { recursive: true });
  fs.writeFileSync(pressurePath(a.agentDir), JSON.stringify({ level: "high", reasons: ["load"], at, host: {} }));
  const first = builder({ size: { files: ["big.py"] }, risk: ["guard"] });
  const queued = builder({ model: "fake/builder", size: { files: ["big.py"] }, risk: ["guard"] });
  assert.equal((await a.launch({ tasks: [first, queued] })).res, undefined);
  assert.equal(first.model, "fake/strong:medium");
  assert.deepEqual(sizing(a).map((r) => r.rule), ["risk_strong"]);
  assert.deepEqual(a.events("launch_refused"), []);
  const next = { agent: "reviewer", task: "[second-opinion] review items 1" };
  await a.launch(next);
  assert.ok(!next.task.includes("[pi-foreman risk]"), "no probe risk for the queued entry");
});

test("a below-floor launch traces no launch_sizing", async (t) => {
  const a = await rig(t, { ranks: [{ match: "foreman*", tier: 0 }, { match: "builder", tier: 0 }, { match: "*", tier: 3 }] });
  const res = (await a.launch(builder({ model: "fake/builder", risk: ["guard"], size: { files: ["new.py"] } }))).res;
  assert.equal(res?.block, true);
  assert.ok(a.events("launch_refused").some((r) => r.reason === "model_below_floor"));
  assert.deepEqual(sizing(a), []);
});
