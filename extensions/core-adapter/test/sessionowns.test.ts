// sessionowns.ts: the judge's facts about what the session itself owns, one test per source and per fail-closed path.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { trackedTmp } from "./_tmpbase.ts";
import { hcTerminals, hasOwnFacts, noOwnFacts, resetHcCache, runHcLs, sessionOwns } from "../sessionowns.ts";
import type { OwnInput } from "../sessionowns.ts";
import { roundWorktreeEntries, roundWorktrees } from "../roundsurface.ts";
import type { WatchRecord } from "../prwatch.ts";
import { posix } from "./_platform.ts";

beforeEach(() => resetHcCache());

const NOW = Date.parse("2026-12-08T12:00:00Z");
let n = 0;
function rig(o: Partial<OwnInput> = {}) {
  const root = trackedTmp("pf-owns-");
  const agentDir = path.join(root, "agent");
  const state = path.join(agentDir, "pi-foreman", "state");
  fs.mkdirSync(state, { recursive: true });
  n += 1;
  const input: OwnInput = {
    piSessionId: `pi-${n}`,
    foremanSession: "FS1",
    intercomId: "ic-1",
    cwd: path.join(root, "work"),
    agentDir,
    env: { PI_CODING_AGENT_DIR: agentDir },
    watches: [],
    failedRuns: () => [],
    hcList: async () => undefined,
    pidAlive: () => true,
    uptime: () => 1_000_000,
    now: () => NOW,
    ...o,
  };
  return { root, agentDir, state, input };
}
const registry = (state: string, sessions: unknown[]): void => fs.writeFileSync(path.join(state, "sessions.json"), JSON.stringify({ version: 1, sessions }));
const watch = (o: Partial<WatchRecord> & { n?: number }): WatchRecord =>
  ({ key: { host: "github.com", repo: "acme/app", n: o.n ?? 7 }, cwd: "/work", startedAt: 1, state: { head: "a".repeat(40) } as WatchRecord["state"], ...o }) as WatchRecord;

// ------------------------------------------------------------------ prs
test("prs: own, created or opened watches count, a bare watch does not; head is short; failed runs come from the map", async () => {
  const { input } = rig({
    watches: [watch({ n: 1, own: true }), watch({ n: 2, created: true }), watch({ n: 3, opened: true }), watch({ n: 4 })],
    failedRuns: (k, head) => (k.n === 1 && head === "a".repeat(40) ? ["900", "901"] : []),
  });
  const f = await sessionOwns(input);
  assert.deepEqual(f.prs.map((p) => p.pr), ["github.com acme/app#1", "github.com acme/app#2", "github.com acme/app#3"]);
  assert.equal(f.prs[0]!.head, "a".repeat(12));
  assert.deepEqual(f.prs[0]!.failedRuns, ["900", "901"]);
  assert.deepEqual(f.prs[1]!.failedRuns, []);
});

test("prs: a watch with no head or a throwing run map gives the PR without run ids; non-numeric run ids are dropped", async () => {
  const { input } = rig({
    watches: [watch({ n: 1, own: true, state: { head: "" } as WatchRecord["state"] }), watch({ n: 2, own: true })],
    failedRuns: () => {
      throw new Error("boom");
    },
  });
  const f = await sessionOwns(input);
  assert.deepEqual(f.prs.map((p) => [p.pr, p.failedRuns]), [["github.com acme/app#2", []]]);
  const g = await sessionOwns({ ...input, failedRuns: () => ["12", "x y", "1;rm"] });
  assert.deepEqual(g.prs[0]!.failedRuns, ["12"]);
});

test("prs: capped at 8", async () => {
  const { input } = rig({ watches: Array.from({ length: 12 }, (_, i) => watch({ n: i + 1, own: true })) });
  assert.equal((await sessionOwns(input)).prs.length, 8);
});

// ------------------------------------------------------------------ children
test("children: open, pending and closing entries of this opener only; closed and foreign ones are left out", async () => {
  const { input, state } = rig();
  registry(state, [
    { label: "a", child: "c1", parent: "ic-1", status: "open" },
    { label: "b", child: "c2", parent: "ic-1", status: "pending" },
    { label: "c", child: "c3", parent: "ic-1", status: "closing" },
    { label: "d", child: "c4", parent: "ic-1", status: "closed" },
    { label: "e", child: "c5", parent: "ic-2", status: "open" },
  ]);
  assert.deepEqual((await sessionOwns(input)).children.map((c) => c.label), ["c", "b", "a"]);
});

test("children: the hc terminal shows only when hc ls lists that exact address with state live", async () => {
  const kid = (label: string, child: string, address: unknown, backend = "hc") => ({ label, child, parent: "ic-1", status: "open", backend, hc: { address } });
  const { input, state } = rig({
    hcList: async () => ({ terminals: [{ address: "t5", state: "live" }, { address: "t6", state: "finished" }, { address: "alpha/t7", state: "live" }] }),
  });
  registry(state, [kid("live", "c1", "t5"), kid("dead", "c2", "t6"), kid("gone", "c3", "t9"), kid("prefix", "c4", "t7"), kid("nonstr", "c5", 5), { label: "herdr", child: "c6", parent: "ic-1", status: "open", backend: "herdr", pane: "p1" }]);
  const f = await sessionOwns(input);
  assert.deepEqual(f.children, [{ label: "herdr" }, { label: "nonstr" }, { label: "prefix" }, { label: "gone" }, { label: "dead" }, { label: "live", terminal: "t5" }]);
});

test("children: without a working hc ls no child terminal is shown", async () => {
  const { input, state } = rig({ hcList: async () => undefined });
  registry(state, [{ label: "x", child: "c1", parent: "ic-1", status: "open", backend: "hc", hc: { address: "t5" } }]);
  assert.deepEqual((await sessionOwns(input)).children, [{ label: "x" }]);
});

for (const count of [9, 25]) {
  test(`children: ${count} open entries show the newest first, with remote addresses and the child cap`, async () => {
    const { input, state } = rig();
    const kids = Array.from({ length: count }, (_, i) => ({ label: `kid-${i}`, child: `c${i}`, status: "open", parent: "ic-1" }));
    registry(state, [...kids.slice(0, -1), { ...kids[count - 1], machine: "vm1", originMachine: "vm2" }]);
    const facts = await sessionOwns(input);
    assert.deepEqual(facts.children.map((c) => c.label), [`kid-${count - 1}@vm1`, ...kids.slice(-24, -1).reverse().map((c) => c.label)]);
    assert.equal(facts.childrenOmitted ?? 0, Math.max(0, count - 24));
  });
}

// ------------------------------------------------------------------ terminals
test("terminals: HERDR_PANE_ID wins over HC_TERMINAL_ID as the own terminal", async () => {
  const { input } = rig({ env: { HERDR_PANE_ID: "pane-1", HC_TERMINAL_ID: "t1" } });
  assert.deepEqual((await sessionOwns(input)).terminals, ["pane-1"]);
  const r = rig({ env: { HC_TERMINAL_ID: "t1" } });
  assert.deepEqual((await sessionOwns(r.input)).terminals, ["t1"]);
  const none = rig({ env: {} });
  assert.deepEqual((await sessionOwns(none.input)).terminals, []);
});

test("terminals: hc children by exact parent; a prefixed parent is another machine's terminal", async () => {
  const list = { terminals: [{ address: "t2", parent: "t1", state: "live" }, { address: "t3", parent: "alpha/t1", state: "live" }, { address: "t4", parent: "t10", state: "live" }, { address: "t1", parent: "", state: "live" }, { address: "t5", state: "live" }] };
  const { input } = rig({ env: { HC_TERMINAL_ID: "t1" }, hcList: async () => list });
  assert.deepEqual((await sessionOwns(input)).terminals, ["t1", "t2"]);
});

test("terminals: capped at 8", async () => {
  const list = Array.from({ length: 20 }, (_, i) => ({ address: `k${i}`, parent: "t1", state: "live" }));
  const { input } = rig({ env: { HC_TERMINAL_ID: "t1" }, hcList: async () => list });
  assert.equal((await sessionOwns(input)).terminals.length, 8);
});

test("hc ls: a bare array and the terminals wrapper are both read; any other shape gives nothing", async () => {
  const t = [{ address: "t2", parent: "t1", state: "live" }];
  for (const shape of [t, { terminals: t }]) {
    const { input } = rig({ env: { HC_TERMINAL_ID: "t1" }, hcList: async () => shape });
    assert.deepEqual((await sessionOwns(input)).terminals, ["t1", "t2"]);
  }
  for (const bad of [{ list: t }, "x", 5, null, { terminals: "no" }, [1, null, "a"]]) {
    const { input } = rig({ env: { HC_TERMINAL_ID: "t1" }, hcList: async () => bad });
    assert.deepEqual((await sessionOwns(input)).terminals, ["t1"], JSON.stringify(bad));
  }
  assert.equal(hcTerminals({ terminals: t })?.length, 1);
  assert.equal(hcTerminals({ x: 1 }), null);
});

test("hc ls: a throwing, rejecting or hanging hcList gives no child terminals and does not throw", async () => {
  for (const hcList of [(): Promise<unknown> => Promise.reject(new Error("x")), (): Promise<unknown> => {
    throw new Error("sync");
  }]) {
    resetHcCache();
    const { input } = rig({ env: { HC_TERMINAL_ID: "t1" }, hcList });
    assert.deepEqual((await sessionOwns(input)).terminals, ["t1"]);
  }
});

test("hc ls: the answer is cached 15 s per session", async () => {
  let calls = 0;
  let now = NOW;
  const { input } = rig({ env: { HC_TERMINAL_ID: "t1" }, now: () => now, hcList: async () => (calls++, []) });
  await sessionOwns(input);
  await sessionOwns(input);
  assert.equal(calls, 1);
  now += 16_000;
  await sessionOwns(input);
  assert.equal(calls, 2);
});

test("runHcLs: a missing binary, a failing exit, bad JSON and a timeout give undefined", async () => {
  assert.equal(await runHcLs({ HC_BIN: "/nonexistent/hc-xyz" }), undefined);
  if (!posix) return;
  const root = trackedTmp("pf-owns-bin-");
  const mk = (name: string, body: string): string => {
    const f = path.join(root, name);
    fs.writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return f;
  };
  assert.equal(await runHcLs({ HC_BIN: mk("fail", "exit 3") }), undefined);
  assert.equal(await runHcLs({ HC_BIN: mk("bad", "echo not-json") }), undefined);
  assert.equal(await runHcLs({ HC_BIN: mk("slow", "sleep 5") }, 150), undefined);
  assert.deepEqual(await runHcLs({ HC_BIN: mk("ok", 'echo \'{"terminals":[]}\'') }), { terminals: [] });
});

// ------------------------------------------------------------------ worktrees
test("worktrees: unremoved own manifest entries with their branch; roundWorktrees keeps its result", async () => {
  const { input, state } = rig();
  fs.mkdirSync(path.join(state, "sessions", "FS1"), { recursive: true });
  const abs = (p: string): string => path.resolve(path.sep, p);
  const entries = [
    { path: abs("r/one"), kind: "worktree", owner: "FS1", branch: "round/one" },
    { path: abs("r/two"), kind: "worktree", owner: "FS1" },
    { path: abs("r/gone"), kind: "worktree", owner: "FS1", removed: 1, branch: "x" },
    { path: abs("r/kid"), kind: "worktree", owner: "other" },
    { path: abs("r/scratch"), kind: "scratch", owner: "FS1" },
  ];
  fs.writeFileSync(path.join(state, "sessions", "FS1", "manifest.json"), JSON.stringify({ v: 1, entries }));
  assert.deepEqual((await sessionOwns(input)).worktrees, [{ path: abs("r/one"), branch: "round/one" }, { path: abs("r/two") }]);
  assert.deepEqual(roundWorktrees(state, "FS1"), [abs("r/one"), abs("r/two")]);
  assert.deepEqual(roundWorktreeEntries(state, "../FS1"), []);
});

test("worktrees: a missing, malformed or entry-less manifest gives none", async () => {
  const { input, state } = rig();
  assert.deepEqual((await sessionOwns(input)).worktrees, []);
  fs.mkdirSync(path.join(state, "sessions", "FS1"), { recursive: true });
  fs.writeFileSync(path.join(state, "sessions", "FS1", "manifest.json"), "{not json");
  assert.deepEqual((await sessionOwns(input)).worktrees, []);
  fs.writeFileSync(path.join(state, "sessions", "FS1", "manifest.json"), JSON.stringify({ entries: "x" }));
  assert.deepEqual((await sessionOwns(input)).worktrees, []);
});

// ------------------------------------------------------------------ tests
const record = (state: string, id: string, o: Record<string, unknown>): void => {
  const dir = path.join(state, "test-runs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, pid: 4242, cwd: "/nowhere", started: new Date(NOW - 60_000).toISOString(), state: "running", command: "node SECRET", ...o }));
};

test("tests: running and waiting runs of the own cwd and of a listed child's cwd; id and pid only, never the command", async () => {
  const { input, state, root } = rig();
  const kidCwd = path.join(root, "kid");
  registry(state, [{ label: "k", child: "c1", parent: "ic-1", status: "open", cwd: kidCwd }]);
  record(state, "own-1", { cwd: input.cwd, pid: 11 });
  record(state, "own-2", { cwd: input.cwd, pid: 12, state: "waiting" });
  record(state, "kid-1", { cwd: kidCwd, pid: 13 });
  record(state, "alien", { cwd: path.join(root, "else"), pid: 14 });
  record(state, "done-1", { cwd: input.cwd, pid: 15, state: "done" });
  const f = await sessionOwns(input);
  assert.deepEqual(f.tests.map((t) => `${t.id}:${t.pid}`).sort((a, b) => a.localeCompare(b)), ["kid-1:13", "own-1:11", "own-2:12"]);
  assert.ok(!JSON.stringify(f.tests).includes("SECRET"));
});

test("tests: a local child outside the display cap still contributes its cwd", async () => {
  const { input, state, root } = rig();
  const cwd = path.join(root, "kid");
  registry(state, [{ label: "oldest", child: "old", parent: "ic-1", status: "open", cwd }, ...Array.from({ length: 24 }, (_, i) => ({ label: `kid-${i}`, child: `c${i}`, parent: "ic-1", status: "open" }))]);
  record(state, "oldest-run", { cwd });
  const f = await sessionOwns(input);
  assert.ok(!f.children.some((c) => c.label === "oldest"));
  assert.deepEqual(f.tests.map((r) => r.id), ["oldest-run"]);
});

test("tests: a dead pid, a pre-boot start, a bad id, a malformed record and a remote child's cwd give no fact", async () => {
  const { input, state, root } = rig({ pidAlive: (p) => p !== 21 });
  registry(state, [{ label: "r", child: "c1", parent: "ic-1", status: "open", cwd: path.join(root, "remote"), machine: "alpha" }]);
  record(state, "dead", { cwd: input.cwd, pid: 21 });
  record(state, "preboot", { cwd: input.cwd, pid: 22, started: new Date(NOW - 2_000_000_000).toISOString() });
  record(state, "nostart", { cwd: input.cwd, pid: 23, started: "garbage" });
  record(state, "badpid", { cwd: input.cwd, pid: "7" });
  record(state, "mismatch", { cwd: input.cwd, pid: 24, id: "other" });
  record(state, "remote", { cwd: path.join(root, "remote"), pid: 25 });
  fs.writeFileSync(path.join(state, "test-runs", "broken.json"), "{nope");
  const f = await sessionOwns(input);
  assert.deepEqual(f.tests, []);
});

test("tests: a pre-boot start is excluded by the uptime rule", async () => {
  const { input, state } = rig({ uptime: () => 30 });
  record(state, "old", { cwd: input.cwd, pid: 31 });
  assert.deepEqual((await sessionOwns(input)).tests, []);
});

test("tests: records outside the guarded state dir (lock dir setting, tmpdir fallback) give no facts", async () => {
  const a = rig();
  const elsewhere = path.join(a.root, "elsewhere");
  fs.mkdirSync(path.join(elsewhere, "test-runs"), { recursive: true });
  fs.writeFileSync(path.join(elsewhere, "test-runs", "x-1.json"), JSON.stringify({ id: "x-1", pid: 5, cwd: a.input.cwd, started: new Date(NOW - 1000).toISOString(), state: "running" }));
  assert.deepEqual((await sessionOwns({ ...a.input, env: { PI_CODING_AGENT_DIR: a.agentDir, FOREMAN_TEST_LOCK_DIR: elsewhere } })).tests, []);
  // the lock dir setting pointing into the guarded dir is fine
  record(a.state, "in-1", { cwd: a.input.cwd, pid: 6 });
  assert.deepEqual((await sessionOwns({ ...a.input, env: { PI_CODING_AGENT_DIR: a.agentDir, FOREMAN_TEST_LOCK_DIR: a.state } })).tests.map((t) => t.id), ["in-1"]);
  // an agent dir that does not exist: the wrapper uses the temp dir, so no facts
  const missing = path.join(a.root, "no-agent");
  assert.deepEqual((await sessionOwns({ ...a.input, agentDir: missing, env: { PI_CODING_AGENT_DIR: missing } })).tests, []);
});

test("tests: the wrapper's agent dir is the PI_CODING_AGENT_DIR it was started with; one that differs from the adapter's gives no facts", async () => {
  const a = rig();
  record(a.state, "z-1", { cwd: a.input.cwd, pid: 8 });
  const other = path.join(a.root, "other-agent");
  fs.mkdirSync(other, { recursive: true });
  assert.deepEqual((await sessionOwns({ ...a.input, env: { PI_CODING_AGENT_DIR: other } })).tests, []);
});

// ------------------------------------------------------------------ whole
test("nothing recorded: empty facts and hasOwnFacts false; a throwing source never throws out", async () => {
  const { input } = rig({ env: {} });
  const f = await sessionOwns(input);
  assert.deepEqual(f, noOwnFacts());
  assert.equal(hasOwnFacts(f), false);
  assert.equal(hasOwnFacts(undefined), false);
  assert.equal(hasOwnFacts({ ...noOwnFacts(), terminals: ["t1"] }), true);
  const bad = await sessionOwns({ ...input, watches: undefined as unknown as WatchRecord[], agentDir: "\0bad" });
  assert.deepEqual(bad, noOwnFacts());
});

test("a missing or malformed registry gives no children", async () => {
  const { input, state } = rig();
  assert.deepEqual((await sessionOwns(input)).children, []);
  fs.writeFileSync(path.join(state, "sessions.json"), "[[[");
  assert.deepEqual((await sessionOwns(input)).children, []);
});
