// D12 (resume path): a child run a machine restart left `running` (its pid dead, its start before the boot) is marked failed on the
// restart's resume through pi-subagents' own reconciler; a live pid's run stays running; other starts leave the runs alone.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";
import { posixOnly } from "./_platform.ts";

type Mod = typeof import("../paneresume.ts");
const SID = "11111111-2222-3333-4444-555555555555";
let importN = 0;
const fresh = (): Promise<Mod> => import(`../paneresume.ts?v=${++importN}`) as Promise<Mod>;

async function until(pred: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function status(runsDir: string, id: string, o: Record<string, unknown>): string {
  fs.mkdirSync(path.join(runsDir, id), { recursive: true });
  const file = path.join(runsDir, id, "status.json");
  fs.writeFileSync(file, JSON.stringify({ runId: id, mode: "single", steps: [{ agent: "builder", status: "running" }], ...o }));
  return file;
}

function rig(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(mkTestTmp("pf-d12-resume-"));
  t.after(() => rmTestTmp(root));
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "project");
  fs.mkdirSync(cwd, { recursive: true });
  const runs = path.join(root, "runs");
  const results = path.join(root, "results");
  fs.mkdirSync(runs);
  const sent: string[] = [];
  const traces: Record<string, unknown>[] = [];
  const env: Record<string, string | undefined> = { PI_FOREMAN_RESUMED: String(Date.now() - 60_000) };
  const init = (mod: Mod, o: Record<string, unknown> = {}) => ({
    agentDir, sessionId: SID, sessionFile: undefined, cwd, mode: "tui", platform: "linux", env, reason: "resume", hcTerminal: null, setting: "auto",
    send: (x: string) => void sent.push(x), trace: (r: Record<string, unknown>) => void traces.push(r), delayMs: 5, hcGet: async () => "error" as const,
    uptimeS: () => 3600, runsDir: runs, resultsDir: results, ...o,
  }) as Parameters<typeof mod.PaneResume.start>[0];
  return { root, runs, results, sent, traces, env, init };
}

/** Its pid exited: a dead pid. */
const deadPid = (): number => spawnSync(process.execPath, ["-e", ""]).pid as number;

test("D12 resume: a dead pid's run that started before the boot is marked failed by the package reconciler; the restart message still names it", { skip: posixOnly }, async (t) => {
  const mod = await fresh();
  const r = rig(t);
  const boot = Date.now() - 3_600_000;
  const file = status(r.runs, "run-dead", { sessionId: SID, state: "running", pid: deadPid(), startedAt: boot - 60_000, lastUpdate: boot - 60_000 });
  const p = mod.PaneResume.start(r.init(mod));
  try {
    await until(() => r.traces.some((x) => x.event === "pane_dead_runs_repaired"));
    const st = JSON.parse(fs.readFileSync(file, "utf8")) as { state: string; endedAt?: number; steps: { status: string; error?: string }[] };
    assert.equal(st.state, "failed");
    assert.equal(st.steps[0].status, "failed");
    assert.equal(typeof st.endedAt, "number");
    assert.equal(r.traces.find((x) => x.event === "pane_dead_runs_repaired")?.repaired, 1);
    assert.equal(r.sent.length, 1, "one restart message");
    assert.match(r.sent[0], /Child runs that a restart of the machine left unfinished .*run-dead/);
  } finally {
    p?.stop("reload");
  }
});

test("D12 resume: a run whose pid is alive stays running; only the dead one is failed", { skip: posixOnly }, async (t) => {
  const mod = await fresh();
  const r = rig(t);
  const boot = Date.now() - 3_600_000;
  const live = status(r.runs, "run-live", { sessionId: SID, state: "running", pid: process.pid, startedAt: boot - 60_000, lastUpdate: boot - 60_000 });
  const dead = status(r.runs, "run-gone", { sessionId: SID, state: "running", pid: deadPid(), startedAt: boot - 60_000, lastUpdate: boot - 60_000 });
  const before = fs.readFileSync(live, "utf8");
  const p = mod.PaneResume.start(r.init(mod));
  try {
    await until(() => r.traces.some((x) => x.event === "pane_dead_runs_repaired"));
    assert.equal(r.traces.find((x) => x.event === "pane_dead_runs_repaired")?.repaired, 1, "one of the two dead-listed runs repaired");
    assert.equal(JSON.parse(fs.readFileSync(dead, "utf8")).state, "failed");
    assert.equal(fs.readFileSync(live, "utf8"), before, "the live run's status file is untouched");
    assert.equal(JSON.parse(fs.readFileSync(live, "utf8")).state, "running");
  } finally {
    p?.stop("reload");
  }
});

test("D12 resume: a reload start leaves a dead run running (only startup and resume repair)", { skip: posixOnly }, async (t) => {
  const mod = await fresh();
  const r = rig(t);
  const boot = Date.now() - 3_600_000;
  const file = status(r.runs, "run-reload", { sessionId: SID, state: "running", pid: deadPid(), startedAt: boot - 60_000, lastUpdate: boot - 60_000 });
  const p = mod.PaneResume.start(r.init(mod, { reason: "reload", env: { PI_FOREMAN_RESUMED: undefined } }));
  try {
    await new Promise((res) => setTimeout(res, 150));
    assert.equal(r.traces.filter((x) => x.event === "pane_dead_runs_repaired").length, 0);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).state, "running");
  } finally {
    p?.stop("reload");
  }
});

test("D12 resume: the reconciler loads from this checkout's node_modules; a missing file loads as null (the runs are then left alone)", async (t) => {
  const mod = await fresh();
  const r = rig(t);
  assert.equal(await mod.loadStaleRunReconciler(path.join(r.root, "missing", "stale-run-reconciler.js")), null);
  const loaded = await mod.loadStaleRunReconciler();
  assert.equal(typeof loaded?.reconcileAsyncRun, "function", "the package's reconciler resolves from this checkout");
});
