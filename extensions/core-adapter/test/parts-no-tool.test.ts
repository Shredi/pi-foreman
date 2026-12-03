// A builder launch with `parts` whose tool list lacks `work_report` (settings written before the tool existed): the child leaves a fixed marker, the run end
// shows the setup line, and the run is not stuck (docs/ladder.md, "Part reports"). With the tool present, or without `parts`, nothing changes.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { LadderState, onBottomRung } from "../ladder.ts";
import { BINDINGS_ENV, BINDING_NS } from "../usage.ts";
import { checkParts, NO_TOOL_FILE, NO_TOOL_LINE, partsLine, writeNoToolMarker, writePartsFile, writeWork } from "../worktool.ts";
import { r11Rig } from "./_r11rig.ts";
import { tick, world } from "./_r46world.ts";
import { bindingOf } from "./_verdict-rig.ts";

process.env.PI_OFFLINE = "1";
type T = Parameters<typeof r11Rig>[0];
const CACHE = Symbol.for("pi-foreman.launch-binding");
const done = (n: number) => Array.from({ length: n }, (_, i) => ({ n: i + 1, status: "done" as const }));

/** A builder child over a record folder; `withTool`: work_report is among the active tools. Returns the folder and the trace reader. */
async function child(t: T, o: { withTool: boolean; parts?: number }) {
  const saved = process.env[BINDINGS_ENV];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-no-tool-"));
  t.after(() => {
    if (saved === undefined) delete process.env[BINDINGS_ENV];
    else process.env[BINDINGS_ENV] = saved;
    delete (globalThis as unknown as Record<symbol, unknown>)[CACHE];
    fs.rmSync(dir, { recursive: true, force: true });
  });
  delete (globalThis as unknown as Record<symbol, unknown>)[CACHE];
  process.env[BINDINGS_ENV] = JSON.stringify({ [BINDING_NS]: { foremanSession: "parent-session", role: "builder", launchId: "L1", kind: "first", workspace: "", workDir: dir, ...(o.parts ? { parts: o.parts } : {}) } });
  const r = await r11Rig(t, { ledgerHelper: "tool" }, {
    child: true,
    config: { presence: { enabled: false }, providers: { fake: { review: { model: "m" }, roles: { reviewer: { model: "fake/reviewer" } } } } },
    piExtra: { registerTool: () => undefined, registerCommand: () => undefined, getActiveTools: () => (o.withTool ? ["work_report"] : []) },
  });
  return { dir, trace: (e: string) => r.events(e) };
}

test("child start: builder with parts and without work_report leaves the marker and traces no_tool; no work.json", async (t) => {
  const c = await child(t, { withTool: false, parts: 2 });
  assert.equal(JSON.parse(fs.readFileSync(path.join(c.dir, NO_TOOL_FILE), "utf8")).reason, NO_TOOL_LINE);
  assert.equal(fs.existsSync(path.join(c.dir, "work.json")), false);
  assert.deepEqual(c.trace("work_report_call").map((e) => [e.accepted, e.reason]), [[false, "no_tool"]]);
});

test("child start: work_report active, or no parts: no marker", async (t) => {
  const withTool = await child(t, { withTool: true, parts: 2 });
  assert.equal(fs.existsSync(path.join(withTool.dir, NO_TOOL_FILE)), false);
  const noParts = await child(t, { withTool: false });
  assert.equal(fs.existsSync(path.join(noParts.dir, NO_TOOL_FILE)), false);
});

test("checkParts: the marker of this launch gives the setup result; another launch's marker or none keeps 'no part report'", (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "pf-no-tool-chk-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  writePartsFile(d, "l1", 2);
  assert.deepEqual(checkParts(d, "l1", 2, "r1"), { open: "no part report" });
  writeNoToolMarker(d, "other");
  assert.deepEqual(checkParts(d, "l1", 2, "r1"), { open: "no part report" });
  writeNoToolMarker(d, "l1");
  assert.deepEqual(checkParts(d, "l1", 2, "r1"), { setup: NO_TOOL_LINE });
  assert.equal(partsLine(NO_TOOL_LINE), NO_TOOL_LINE);
  assert.equal(partsLine("2"), "parts not done: 2");
});

test("ladder: the setup line is not a climb cause", () => {
  const ROLES = { builder: { model: "p/small", thinking: "medium", strong: { model: "p/big", thinking: "medium" } } };
  const l = new LadderState();
  l.onLaunch("c1", "builder", onBottomRung(ROLES, "builder", "p/small:medium"));
  l.onLaunched("c1", "r1");
  assert.equal(l.onRunEnd({ runId: "r1", status: "completed", role: "builder", summary: "finished", resultPath: "/r/r1" }, NO_TOOL_LINE), null);
});

const endEvent = (runId: string) => ({ runId, agent: "builder", success: true, status: "completed", results: [{ agent: "builder", status: "completed", success: true, output: "finished" }] });

const sent: { message: { customType: string; content: string }; options: unknown }[] = [];
async function start(t: Parameters<typeof world>[0], parts: number | null) {
  const w = world(t, { ceremony: { default: "standard" }, sent });
  const a = await w.adapter("startup");
  const r = await a.agentLaunch("builder", "build the widget", parts === null ? {} : { parts });
  assert.equal(r.blocked, null, String(r.blocked));
  const b = bindingOf(a.inputOf(r.id)) as { launchId: string; workDir?: string } | null;
  return { w, a, r, b };
}
const traces = async (w: Awaited<ReturnType<typeof start>>["w"], event: string) => (await w.traceEvents()).filter((e) => e.event === event);

test("run end: all parts reported done -> no notice; marker present -> setup line in the notice, not stuck", async (t) => {
  const ok = await start(t, 2);
  writeWork(ok.b!.workDir!, ok.b!.launchId, { parts: done(2) });
  await ok.a.endEvent(endEvent(`run-${ok.r.id}`));
  await tick();
  assert.equal((await traces(ok.w, "parts_not_done")).length, 0);

  const no = await start(t, 2);
  writeNoToolMarker(no.b!.workDir!, no.b!.launchId);
  await no.a.endEvent(endEvent(`run-${no.r.id}`));
  await tick();
  assert.match(String((await traces(no.w, "parts_not_done"))[0]?.open), /^work_report is not in this builder's tool list; run .* setup$/); // the trace redacts the path-like /foreman
  const notes = sent.filter((m) => m.message.customType === "pi-foreman-parts-not-done").map((m) => m.message.content);
  assert.equal(notes.length, 1);
  assert.ok(notes[0].endsWith(`(builder) ${NO_TOOL_LINE}`), notes[0]);
});

test("run end without parts: no check, no notice", async (t) => {
  const n = await start(t, null);
  await n.a.endEvent(endEvent(`run-${n.r.id}`));
  await tick();
  assert.equal((await traces(n.w, "parts_not_done")).length, 0);
});

test("child start: work_report active removes a marker left by an earlier run", async (t) => {
  const saved = process.env[BINDINGS_ENV];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-no-tool-stale-"));
  writeNoToolMarker(dir, "L1");
  t.after(() => {
    if (saved === undefined) delete process.env[BINDINGS_ENV];
    else process.env[BINDINGS_ENV] = saved;
    delete (globalThis as unknown as Record<symbol, unknown>)[CACHE];
    fs.rmSync(dir, { recursive: true, force: true });
  });
  delete (globalThis as unknown as Record<symbol, unknown>)[CACHE];
  process.env[BINDINGS_ENV] = JSON.stringify({ [BINDING_NS]: { foremanSession: "parent-session", role: "builder", launchId: "L1", kind: "first", workspace: "", workDir: dir, parts: 2 } });
  await r11Rig(t, { ledgerHelper: "tool" }, {
    child: true,
    config: { presence: { enabled: false }, providers: { fake: { review: { model: "m" }, roles: { reviewer: { model: "fake/reviewer" } } } } },
    piExtra: { registerTool: () => undefined, registerCommand: () => undefined, getActiveTools: () => ["work_report"] },
  });
  assert.equal(fs.existsSync(path.join(dir, NO_TOOL_FILE)), false);
});

test("resume: a marker of the earlier run is removed and the resumed run's report is read", async (t) => {
  const sent: { message: { customType: string; content: string }; options: unknown }[] = [];
  const w = world(t, { ceremony: { default: "standard" }, sent });
  const a = await w.adapter("startup");
  const end = (runId: string) => ({ runId, agent: "builder", success: true, status: "completed", results: [{ agent: "builder", status: "completed", success: true, output: "finished" }] });
  const r = await a.agentLaunch("builder", "build: part 1, part 2", { parts: 2 });
  const b = bindingOf(a.inputOf(r.id)) as { launchId: string; workDir: string };
  writeNoToolMarker(b.workDir, b.launchId);
  await a.endEvent(end(`run-${r.id}`));
  await tick();
  const again = await a.agentLaunch("builder", "go on", { action: "resume", id: `run-${r.id}` });
  assert.equal(again.blocked, null, String(again.blocked));
  assert.equal(fs.existsSync(path.join(b.workDir, NO_TOOL_FILE)), false);
  writeWork(b.workDir, b.launchId, { parts: [{ n: 1, status: "not-done" }, { n: 2, status: "done" }] });
  await a.endEvent(end(`run-${again.id}`));
  await tick();
  const notes = sent.filter((m) => m.message.customType === "pi-foreman-parts-not-done").map((m) => m.message.content);
  assert.match(notes.join("\n"), /parts not done: 1/);
});
