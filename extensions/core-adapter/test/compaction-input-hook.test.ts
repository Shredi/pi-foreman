// Fix 2 of compact-size (T6, T8): the session_before_compact hook edits `preparation.previousSummary` in place
// for every compaction reason and session kind, and leaves the old paths (bridge gate, selfWarm, retro.prepare) alone.
// Temp dirs only; synthetic text only.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTestTmp, rmTestTmp, waitQuiet } from "./_tmpbase.ts";
import coreAdapter from "../index.ts";
import { probeSpawner } from "./_probe-memo.ts";
import { SelfWarm } from "../selfwarm.ts";
import { RetroState } from "../retro.ts";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;
const LISTS = "<read-files>\na.ts\n</read-files>\n\n<modified-files>\nb.ts\n</modified-files>";
const BASE = `## Goal\nsynthetic goal\n\n## Next Steps\n- n\n\n${LISTS}`;
const CLEAN = "## Goal\nsynthetic goal\n\n## Next Steps\n- n";
const PI_ENTRY = { type: "compaction", summary: "x", details: { readFiles: ["a.ts"], modifiedFiles: ["b.ts"] } };

// The adapter writes a live-state file about 1.5 s after the session start, so a folder removed earlier is created again:
// every rig folder is removed once, after the last rig is old enough.
const roots: string[] = [];
let lastStart = 0;
after(async () => {
  await new Promise((res) => setTimeout(res, Math.max(0, 2500 - (Date.now() - lastStart))));
  for (const dir of roots) rmTestTmp(dir);
});

async function rig(t: { after(fn: () => unknown): void }, child: boolean) {
  const keys = ["PATH", "Path", "PI_FOREMAN_PYTHON", "PI_FOREMAN_STATE_DIR", "PI_CODING_AGENT_DIR", "PI_SUBAGENT_CHILD", "CLAUDE_CONFIG_DIR"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  });
  let shutdown: (() => Promise<unknown>) | undefined;
  const root = fs.realpathSync.native(mkTestTmp("pf-cih-"));
  roots.push(root);
  lastStart = Date.now();
  t.after(async () => {
    try { await shutdown?.(); } catch { /* best effort */ }
    await waitQuiet(path.join(root, "agent", "pi-foreman", "state"));
  });
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
  if (child) process.env.PI_SUBAGENT_CHILD = "1"; else delete process.env.PI_SUBAGENT_CHILD;
  const handlers = new Map<string, Handler>();
  const pi = { on: (n: string, h: Handler) => void handlers.set(n, h), registerCommand: () => undefined, registerTool: () => undefined, getActiveTools: () => [] as string[], setActiveTools: () => undefined, setModel: async () => true, setThinkingLevel: () => undefined };
  coreAdapter(pi as never, { spawner: probeSpawner() });
  const ctx = (provider: string | undefined) => ({
    sessionManager: { getSessionId: () => "cih", getSessionFile: () => undefined },
    cwd: project,
    model: provider ? { provider, id: "m" } : undefined,
    mode: "tui",
    hasUI: false,
    isProjectTrusted: () => false,
    modelRegistry: { find: () => undefined, getProviderAuthStatus: () => ({ configured: false }) },
    ui: { notify: () => undefined, confirm: async () => false },
  });
  await handlers.get("session_start")!({ reason: "startup" }, ctx(undefined));
  shutdown = async () => handlers.get("session_shutdown")!({}, ctx(undefined));
  const traces = (): Record<string, unknown>[] => {
    const out: Record<string, unknown>[] = [];
    const walk = (d: string): void => {
      for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/trace.*\.jsonl$/.test(e.name)) for (const l of fs.readFileSync(p, "utf8").split("\n")) if (l.trim()) out.push(JSON.parse(l));
      }
    };
    walk(root);
    return out;
  };
  return { compact: handlers.get("session_before_compact")!, ctx, project, root, traces };
}

function spies(t: { after(fn: () => unknown): void }) {
  const calls: string[] = [];
  const wrap = <T extends object>(proto: T, name: string): void => {
    const orig = (proto as Record<string, (...a: unknown[]) => unknown>)[name];
    (proto as Record<string, unknown>)[name] = function (this: unknown, ...a: unknown[]) { calls.push(name); return orig.apply(this, a); };
    t.after(() => { (proto as Record<string, unknown>)[name] = orig; });
  };
  wrap(SelfWarm.prototype, "onCompactStart");
  wrap(SelfWarm.prototype, "onCompactFailed");
  wrap(RetroState.prototype, "prepare");
  return calls;
}

for (const reason of ["threshold", "overflow", "manual"] as const) {
  test(`T6: reason ${reason}: previousSummary edited in place, traced`, async (t) => {
    const calls = spies(t);
    const r = await rig(t, false);
    const preparation = { tokensBefore: 1, previousSummary: BASE };
    assert.equal(await r.compact({ reason, preparation, branchEntries: [PI_ENTRY], signal: new AbortController().signal }, r.ctx(undefined)), undefined);
    assert.equal(preparation.previousSummary, CLEAN);
    assert.deepEqual(calls, ["onCompactStart", "prepare"]);
    await new Promise((res) => setTimeout(res, 100));
    const rec = r.traces().find((x) => x.event === "compaction_input");
    assert.ok(rec, "compaction_input traced");
    assert.equal(rec.before, BASE.length);
    assert.equal(rec.after, CLEAN.length);
    assert.equal(rec.removed, 2);
    assert.equal(rec.reason, reason);
    assert.equal(rec.overBudget, undefined);
  });
}

test("T6: lists kept when the newest compaction entry has no details lists or came from a hook", async (t) => {
  const r = await rig(t, false);
  for (const entry of [{ type: "compaction", summary: "x" }, { ...PI_ENTRY, fromHook: true }, { type: "compaction", details: { readFiles: [] } }]) {
    const preparation = { previousSummary: BASE };
    await r.compact({ reason: "threshold", preparation, branchEntries: [{ type: "message" }, entry, { type: "message" }] }, r.ctx(undefined));
    assert.equal(preparation.previousSummary, BASE);
  }
  // the newest compaction entry decides, not an older one
  const preparation = { previousSummary: BASE };
  await r.compact({ reason: "threshold", preparation, branchEntries: [{ type: "compaction", summary: "old" }, PI_ENTRY] }, r.ctx(undefined));
  assert.equal(preparation.previousSummary, CLEAN);
});

test("T6: a child session is edited too, and gets no retro.prepare", async (t) => {
  const calls = spies(t);
  const r = await rig(t, true);
  const preparation = { previousSummary: BASE };
  await r.compact({ reason: "threshold", preparation, branchEntries: [PI_ENTRY] }, r.ctx(undefined));
  assert.equal(preparation.previousSummary, CLEAN);
  assert.deepEqual(calls, ["onCompactStart"]);
});

test("T6: a missing preparation or a non-string previousSummary is fine", async (t) => {
  const r = await rig(t, false);
  assert.equal(await r.compact({ reason: "threshold" }, r.ctx(undefined)), undefined);
  const preparation: { previousSummary?: string } = {};
  assert.equal(await r.compact({ reason: "threshold", preparation, branchEntries: [] }, r.ctx(undefined)), undefined);
  assert.deepEqual(preparation, {});
});

test("T6/T8: the bridge gate cancels: summary untouched, onCompactFailed, no retro.prepare", async (t) => {
  const calls = spies(t);
  const r = await rig(t, false);
  fs.mkdirSync(path.join(r.project, ".pi"), { recursive: true });
  // a bridge config that appears after the session start is unapproved drift
  fs.writeFileSync(path.join(r.project, ".pi", "claude-bridge.json"), JSON.stringify({ provider: { pathToClaudeCodeExecutable: path.join(r.root, "no-such-cc") } }));
  const preparation = { previousSummary: BASE };
  assert.deepEqual(await r.compact({ reason: "threshold", preparation, branchEntries: [PI_ENTRY] }, r.ctx("claude-bridge")), { cancel: true });
  assert.equal(preparation.previousSummary, BASE);
  assert.deepEqual(calls, ["onCompactStart", "onCompactFailed"]);
});

test("T8: every call reaches selfWarm.onCompactStart, also without a preparation", async (t) => {
  const calls = spies(t);
  const r = await rig(t, false);
  await r.compact({ reason: "manual" }, r.ctx(undefined));
  await r.compact({ reason: "threshold", preparation: { previousSummary: BASE }, branchEntries: [] }, r.ctx(undefined));
  assert.deepEqual(calls, ["onCompactStart", "prepare", "onCompactStart", "prepare"]);
});

test("T6: above the budget the folds and overBudget are traced", async (t) => {
  const r = await rig(t, false);
  const done = Array.from({ length: 400 }, (_, i) => `- [x] item ${i} ${"w".repeat(60)}`).join("\n");
  const big = `## Goal\n${"g".repeat(41_000)}\n\n### Done\n${done}\n\n## Next Steps\n- n`;
  const preparation = { previousSummary: big };
  await r.compact({ reason: "threshold", preparation, branchEntries: [PI_ENTRY] }, r.ctx(undefined));
  assert.match(preparation.previousSummary, /### Done\n- \[x\] \(pi-foreman\) \d+ older entries folded/);
  await new Promise((res) => setTimeout(res, 100));
  const rec = r.traces().find((x) => x.event === "compaction_input");
  assert.ok(rec);
  assert.ok((rec.foldedDone as number) > 0);
  assert.equal(rec.foldedDecisions, 0);
  assert.equal(rec.overBudget, true);
});
