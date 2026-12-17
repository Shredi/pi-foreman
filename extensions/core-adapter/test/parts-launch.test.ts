// Part reports at the launch and the run end (docs/ladder.md, "Part reports"): the launch field, the record folder, the route entry that survives a reload,
// the refusal on tasks/chain, the run-end check, and the ladder cause.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { normalizePublicSubagentExecution } from "../../../node_modules/pi-subagents/src/extension/public-execution.js";
import { flattenSubagentToolOptions } from "../../../node_modules/pi-subagents/src/extension/subagent-options.js";
import { createSubagentExecutor } from "../../../node_modules/pi-subagents/src/runs/foreground/subagent-executor.js";
import { LadderState, onBottomRung } from "../ladder.ts";
import { writeWork } from "../worktool.ts";
import { tick, world } from "./_r46world.ts";
import { bindingOf } from "./_verdict-rig.ts";

type W = ReturnType<typeof world>;
const done = (n: number) => Array.from({ length: n }, (_, i) => ({ n: i + 1, status: "done" as const }));
const traces = async (w: W, event: string) => (await w.traceEvents()).filter((e) => e.event === event);
const endEvent = (runId: string) => ({ runId, agent: "builder", success: true, status: "completed", results: [{ agent: "builder", status: "completed", success: true, output: "finished" }] });

async function start(t: Parameters<typeof world>[0], parts: unknown = 3) {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  const r = await a.agentLaunch("builder", "build the widget: part 1, part 2, part 3", parts === null ? {} : { parts });
  assert.equal(r.blocked, null, String(r.blocked));
  const b = bindingOf(a.inputOf(r.id)) as { launchId: string; workDir?: string; parts?: number } | null;
  return { w, a, r, b };
}

test("a builder launch with parts gets workDir, parts and parts.json; the field is removed from the input", async (t) => {
  const { a, r, b } = await start(t);
  assert.equal(b?.parts, 3);
  assert.ok(b?.workDir && fs.existsSync(path.join(b.workDir, "parts.json")));
  assert.equal(JSON.parse(fs.readFileSync(path.join(b!.workDir!, "parts.json"), "utf8")).parts, 3);
  assert.equal("parts" in (a.inputOf(r.id) ?? {}), false);
});

test("no parts: no record folder, no check", async (t) => {
  const { w, a, r, b } = await start(t, null);
  assert.equal(b?.workDir, undefined);
  await a.endEvent(endEvent(`run-${r.id}`));
  await tick();
  assert.equal((await traces(w, "parts_not_done")).length, 0);
});

test("parts on a tasks entry or a chain entry is refused; a bad value is not accepted as a count", async (t) => {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  for (const key of ["tasks", "chain"]) {
    const r = await a.agentLaunch("builder", "x", { [key]: [{ agent: "builder", task: "a", parts: 2 }, { agent: "builder", task: "b" }] });
    assert.match(r.blocked ?? "", /parts_single_only/, key);
  }
  const top = await a.agentLaunch("builder", "x", { tasks: [{ agent: "builder", task: "a" }], parts: 2 });
  assert.match(top.blocked ?? "", /parts_single_only/);
});

test("all parts done: no cause; a missing part and a not-done part mark the run stuck and name the numbers", async (t) => {
  const ok = await start(t);
  writeWork(ok.b!.workDir!, ok.b!.launchId, { parts: done(3) });
  await ok.a.endEvent(endEvent(`run-${ok.r.id}`));
  await tick();
  assert.equal((await traces(ok.w, "parts_not_done")).length, 0);

  const bad = await start(t);
  writeWork(bad.b!.workDir!, bad.b!.launchId, { parts: [{ n: 1, status: "done" }, { n: 2, status: "not-done" }] });
  await bad.a.endEvent(endEvent(`run-${bad.r.id}`));
  await tick();
  assert.equal((await traces(bad.w, "parts_not_done"))[0]?.open, "2, 3");
});

test("no report with parts: stuck 'no part report'; an unreadable folder: 'part check lost'", async (t) => {
  const none = await start(t);
  await none.a.endEvent(endEvent(`run-${none.r.id}`));
  await tick();
  assert.equal((await traces(none.w, "parts_not_done"))[0]?.open, "no part report");

  const lost = await start(t);
  fs.rmSync(lost.b!.workDir!, { recursive: true, force: true });
  await lost.a.endEvent(endEvent(`run-${lost.r.id}`));
  await tick();
  assert.equal((await traces(lost.w, "parts_not_done"))[0]?.open, "part check lost");
});

test("the route entry is written at the tool result and a reload between launch and run end is still checked", async (t) => {
  const { w, a, r, b } = await start(t);
  const route = w.entries.filter((e) => e.customType === "pi-foreman-ledger-route").map((e) => e.data as { run: string; parts?: { launch: string; count: number } }).find((x) => x.run === `run-${r.id}`);
  assert.deepEqual(route?.parts, { launch: b!.launchId, count: 3 });
  const reloaded = await w.adapter("reload");
  writeWork(b!.workDir!, b!.launchId, { parts: [{ n: 1, status: "done" }] });
  await reloaded.endEvent(endEvent(`run-${r.id}`));
  await tick();
  assert.equal((await traces(w, "parts_not_done"))[0]?.open, "2, 3");
  assert.ok(a);
});

test("ladder: an open part check makes a bottom-rung run climb-eligible as stuck; a top-rung run climbs nowhere", () => {
  const ROLES = { builder: { model: "p/small", thinking: "medium", strong: { model: "p/big", thinking: "medium" } } };
  const run = (runId: string) => ({ runId, status: "completed", role: "builder", summary: "finished", resultPath: `/r/${runId}` });
  const l = new LadderState();
  l.onLaunch("c1", "builder", onBottomRung(ROLES, "builder", "p/small:medium"));
  l.onLaunched("c1", "r1");
  assert.equal(l.onRunEnd(run("r1"), "2, 3")?.cause, "stuck");
  const m = new LadderState();
  m.onLaunch("c2", "builder", onBottomRung(ROLES, "builder", "p/small:medium"));
  m.onLaunched("c2", "r2");
  assert.equal(m.onRunEnd(run("r2"), null), null);
  const top = new LadderState();
  top.onLaunch("c3", "builder", false);
  top.onLaunched("c3", "r3");
  assert.equal(top.onRunEnd(run("r3"), "2"), null);
});

const partsMessages = (sent: { message: { customType: string; content: string } }[]) => sent.filter((m) => m.message.customType === "pi-foreman-parts-not-done").map((m) => m.message.content);

test("the foreman gets a `parts not done` message at the run end: detach and block mode, at the top rung (no strong rung)", async (t) => {
  for (const launchWait of ["detach", "block"]) {
    const sent: { message: { customType: string; content: string }; options: unknown }[] = [];
    const w = world(t, { ceremony: { default: "standard", launchWait }, sent });
    const a = await w.adapter("startup");
    // a block launch holds at the tool result until the run ends: start it, end the run, then let it finish
    const launched = a.agentLaunch("builder", "build: part 1, part 2, part 3", { parts: 3 });
    const id = "c1";
    for (let i = 0; i < 60 && !bindingOf(a.inputOf(id)); i++) await tick(50);
    const b = bindingOf(a.inputOf(id)) as { launchId: string; workDir: string };
    writeWork(b.workDir, b.launchId, { parts: [{ n: 1, status: "done" }, { n: 2, status: "not-done" }] });
    await a.endEvent(endEvent(`run-${id}`));
    await launched;
    await tick();
    const got = partsMessages(sent);
    assert.equal(got.length, 1, launchWait);
    assert.match(got[0]!, /parts not done: 2, 3/, launchWait);
  }
});

test("a complete part report sends no message", async (t) => {
  const sent: { message: { customType: string; content: string }; options: unknown }[] = [];
  const w = world(t, { ceremony: { default: "standard" }, sent });
  const a = await w.adapter("startup");
  const r = await a.agentLaunch("builder", "build: part 1, part 2", { parts: 2 });
  const b = bindingOf(a.inputOf(r.id)) as { launchId: string; workDir: string };
  writeWork(b.workDir, b.launchId, { parts: done(2) });
  await a.endEvent(endEvent(`run-${r.id}`));
  await tick();
  assert.deepEqual(partsMessages(sent), []);
});

test("a run launched before a reload and ended in the new session is part-checked and the foreman is told", async (t) => {
  const sent: { message: { customType: string; content: string }; options: unknown }[] = [];
  const w = world(t, { ceremony: { default: "standard" }, sent });
  const a = await w.adapter("startup");
  const r = await a.agentLaunch("builder", "build: part 1, part 2, part 3", { parts: 3 });
  assert.ok(a);
  const reloaded = await w.adapter("reload");
  await reloaded.endEvent(endEvent(`run-${r.id}`));
  await tick();
  assert.match(partsMessages(sent).join("\n"), /parts not done: no part report/);
});

test("a resumed run is checked again: the earlier report is consumed, so a resume without a new report is stuck", async (t) => {
  const sent: { message: { customType: string; content: string }; options: unknown }[] = [];
  const w = world(t, { ceremony: { default: "standard" }, sent });
  const a = await w.adapter("startup");
  const r = await a.agentLaunch("builder", "build: part 1, part 2", { parts: 2 });
  const b = bindingOf(a.inputOf(r.id)) as { launchId: string; workDir: string };
  writeWork(b.workDir, b.launchId, { parts: done(2) });
  await a.endEvent(endEvent(`run-${r.id}`));
  await tick();
  assert.deepEqual(partsMessages(sent), []);
  const again = await a.agentLaunch("builder", "go on", { action: "resume", id: `run-${r.id}` });
  assert.equal(again.blocked, null, String(again.blocked));
  await a.endEvent(endEvent(`run-${again.id}`));
  await tick();
  assert.match(partsMessages(sent).join("\n"), /parts not done: no part report/);
});

test("a builder launch with parts carries the [pi-foreman parts] task line with the count; without parts there is none", async (t) => {
  const withParts = await start(t, 4);
  const task = String((withParts.a.inputOf(withParts.r.id) as { task?: unknown }).task);
  assert.match(task, /(^|\n)\[pi-foreman parts\] this brief has 4 numbered parts: call the work_report tool with every part number before you finish; never write the part report as text or a fenced JSON block, which does not count\n\n/);
  const without = await start(t, null);
  assert.doesNotMatch(String((without.a.inputOf(without.r.id) as { task?: unknown }).task), /\[pi-foreman parts\]/);
});

test("a resume of a parts launch carries the [pi-foreman parts] line in the delivered message; a resume without parts does not", async (t) => {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  const r = await a.agentLaunch("builder", "build: part 1, part 2, part 3", { parts: 3 });
  await a.endEvent(endEvent(`run-${r.id}`));
  await tick();

  const launchTask = String(a.inputOf(r.id)?.task);
  const line = launchTask.slice(0, launchTask.indexOf("\n\n") + 2);
  assert.match(line, /^\[pi-foreman parts\] this brief has 3 numbered parts: call the work_report tool [^\n]+\n\n$/);
  for (const [extra, field, expected] of [
    [{ message: "go on" }, "message", "go on"],
    [{ task: "use the task fallback" }, "task", "use the task fallback"],
  ] as const) {
    const res = await a.agentLaunch("builder", "", { action: "resume", id: `run-${r.id}`, ...extra });
    assert.equal(res.blocked, null, String(res.blocked));
    const params = flattenSubagentToolOptions(a.inputOf(res.id)!);
    assert.equal(params[field], line + expected);
  }

  // resume of a launch without parts carries no [pi-foreman parts] line
  const plain = await a.agentLaunch("builder", "build plain widget");
  await a.endEvent(endEvent(`run-${plain.id}`));
  await tick();
  const resPlain = await a.agentLaunch("builder", "ignored", { action: "resume", id: `run-${plain.id}`, message: "keep going" });
  assert.equal(resPlain.blocked, null, String(resPlain.blocked));
  assert.equal((a.inputOf(resPlain.id) as { message?: unknown }).message, "keep going");
});

test("a parts resume leaves misplaced options.message for pi-subagents to reject", async (t) => {
  const { a, r } = await start(t);
  await a.endEvent(endEvent(`run-${r.id}`));
  await tick();
  for (const guidance of [{}, { message: "use this instead" }]) {
    const raw = { action: "resume", id: `run-${r.id}`, ...guidance, options: { message: "check part 2", index: 0 } };
    const input = structuredClone(raw);
    assert.throws(() => flattenSubagentToolOptions(raw), /'message' is a top-level field, not an option/);
    assert.equal(await a.checkCall("subagent", input), undefined);
    assert.deepEqual(input.options, raw.options);
    assert.throws(() => flattenSubagentToolOptions(input), /'message' is a top-level field, not an option/);
  }
});

test("a parts resume treats unset message placeholders as absent and prefixes the task fallback", async (t) => {
  const { a, r } = await start(t);
  await a.endEvent(endEvent(`run-${r.id}`));
  await tick();
  const line = String(a.inputOf(r.id)?.task).split("\n\n")[0] + "\n\n";
  for (const [message, task] of [["null", "check part 2"], [null, " \tcheck part 2 \n"]] as const) {
    const input = { action: "resume", id: `run-${r.id}`, message, task };
    const before = normalizePublicSubagentExecution(flattenSubagentToolOptions(input));
    assert.equal(await a.checkCall("subagent", input), undefined);
    assert.equal(input.message, message);
    const params = flattenSubagentToolOptions(input);
    assert.equal((params.message ?? params.task ?? "").trim(), line + "check part 2");
    // The pinned public tool refuses task on management calls, even though the executor accepts it as fallback.
    assert.equal(before.ok, false);
    assert.deepEqual(normalizePublicSubagentExecution(params), before);
  }
});

test("a parts resume with missing or blank guidance still requires message", async (t) => {
  const { a, r } = await start(t);
  await a.endEvent(endEvent(`run-${r.id}`));
  await tick();
  // The executor rejects empty guidance before it needs a real run or a child runner.
  const executor = createSubagentExecutor({ config: {}, state: {} } as unknown as Parameters<typeof createSubagentExecutor>[0]);
  const ctx = a.ctx as unknown as Parameters<typeof executor.executePublic>[4];
  for (const guidance of [{}, { message: " \t" }, { message: "null", task: "null" }]) {
    const raw = { action: "resume", id: `run-${r.id}`, ...guidance };
    const input = structuredClone(raw);
    assert.equal(await a.checkCall("subagent", input), undefined);
    assert.equal(input.message, raw.message);
    assert.equal(input.task, raw.task);
    const result = await executor.executePublic("resume", flattenSubagentToolOptions(input), new AbortController().signal, undefined, ctx);
    assert.equal(result.isError, true);
    assert.deepEqual(result.content, [{ type: "text", text: "action='resume' requires message." }]);
  }
});
