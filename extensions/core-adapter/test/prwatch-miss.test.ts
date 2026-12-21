// The PR watch and the test group measurement (prwatch.ts missStep, WatchState.checks, the miss line of prMessage): a fresh failed run asks the injected `testMiss` for its row
// before the message goes; the stored checks hold the settled runs of the head only. In-process, a fake testMiss dep.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PRWATCH_ENTRY, PrWatches, conclusionOf, latestWatches, prDelta, baselineOf, prMessage } from "../prwatch.ts";
import type { MissLine, Run, StoreRead, Timers, WatchRecord, WatchSnapshot } from "../prwatch.ts";
import type { PrKey } from "../prhost.ts";

const K: PrKey = { host: "github.com", repo: "acme/app", n: 7 };
const A = "a".repeat(40);
const B = "b".repeat(40);
const flush = () => new Promise((r) => setImmediate(r));
const run = (id: string, name: string, bucket: Run["bucket"], extra: Partial<Run> = {}): Run => ({ id, name, bucket, url: `https://h.invalid/${id}`, ...extra });
const snap = (runs: Run[], o: Partial<WatchSnapshot> = {}): WatchSnapshot => ({ state: "open", mergeable: "mergeable", head: A, base: "main", updatedAt: "t1", runs, comments: [], ...o });
const PENDING = [run("1", "unit", "pending")];

function harness(o: { miss?: (job: { runs: Run[]; cwd: string }) => Promise<MissLine[]>; wake?: boolean } = {}) {
  const fns: (() => void)[] = [];
  const timers: Timers = { set: (fn) => (fns.push(fn), fns.length), clear: () => {} };
  const log: string[] = [];
  const sent: string[] = [];
  const persisted: WatchRecord[][] = [];
  const jobs: { runs: Run[]; cwd: string }[] = [];
  const h = { read: { kind: "entry", snap: snap(PENDING), okAt: 1000 } as StoreRead, okAt: 1000 };
  const watches = new PrWatches({
    storeEntry: () => h.read,
    githubHosts: () => ({ hosts: ["github.com"] }),
    ...(o.wake === false ? { wakeRules: () => [{ source: "*", repos: null, events: ["check_failed"], authors: "any", checks: null, wake: false }] } : {}),
    testMiss: async (job) => {
      jobs.push({ runs: job.runs, cwd: job.cwd });
      log.push("miss-start");
      const out = o.miss ? await o.miss(job) : [];
      log.push("miss-end");
      return out;
    },
    persist: (w) => void (log.push("persist"), persisted.push(JSON.parse(JSON.stringify(w)))),
    cwd: () => "/work",
    send: (m) => void (log.push("send"), sent.push(m.content)),
    idle: () => true,
    trace: () => {},
    intervalMs: () => 60_000,
    settleMs: () => 0,
    now: () => 0,
    timers,
  });
  const tick = async () => {
    fns.shift()?.();
    for (let i = 0; i < 6; i++) await flush();
  };
  const set = (s: WatchSnapshot) => {
    h.okAt += 1000;
    h.read = { kind: "entry", snap: { ...s, updatedAt: `t${h.okAt}` }, okAt: h.okAt };
  };
  watches.start(K, snap(PENDING), null, false, false, undefined, false);
  return { watches, sent, log, jobs, persisted, h, tick, set, last: () => sent.at(-1) ?? "" };
}

const line = (check: string, over: Partial<MissLine> = {}): MissLine => ({ run: "2", id: "0123456789ab", check, head: A, wouldSelect: ["unit"], ...over });

test("a fresh failed run asks for its row; the message names it; the row is written before the message and the state is persisted after the wait", async () => {
  const x = harness({ miss: async () => [line("lint", { run: "2" })] });
  x.set(snap([run("1", "unit", "passed"), run("2", "lint", "failed")]));
  await x.tick();
  assert.equal(x.jobs.length, 1);
  assert.deepEqual(x.jobs[0]!.runs.map((r) => r.id), ["2"]);
  assert.equal(x.jobs[0]!.cwd, "/work");
  assert.match(x.last(), /- failed lint /);
  assert.ok(x.last().includes(`- miss record 0123456789ab: lint on ${A.slice(0, 7)}; would select unit; set the cause with foreman_test_miss`), x.last());
  const order = x.log.slice(x.log.indexOf("miss-start"));
  assert.deepEqual(order.slice(0, 4), ["miss-start", "miss-end", "persist", "send"]);
  // the state written after the wait holds the failed id and the settled checks
  const st = x.persisted.at(-1)![0]!.state;
  assert.deepEqual(st.failedIds, ["2"]);
  assert.deepEqual(st.checks, { head: A, items: [{ name: "unit", conclusion: "pass", runId: "1" }, { name: "lint", conclusion: "fail", runId: "2" }] });
});

test("only the runs that are new: a failed run reported before gets no second row; a cancelled run gets one", async () => {
  const x = harness();
  x.set(snap([run("2", "lint", "failed")]));
  await x.tick();
  x.set(snap([run("2", "lint", "failed"), run("3", "e2e", "failed", { cancelled: "yes" })]));
  await x.tick();
  assert.deepEqual(x.jobs.map((j) => j.runs.map((r) => r.id)), [["2"], ["3"]]);
  assert.equal(conclusionOf(run("3", "e2e", "failed", { cancelled: "yes" })), "cancelled");
});

test("a check cancelled before start is named without asking for a miss row", async () => {
  const x = harness({ miss: async () => [line("build")] });
  x.set(snap([run("2", "build", "failed", { cancelled: "before start" })]));
  await x.tick();
  assert.deepEqual(x.jobs, []);
  assert.match(x.last(), /- cancelled before start build /);
  assert.doesNotMatch(x.last(), /miss record/);
});

test("a mixed failure records only the checks that started", async () => {
  const x = harness();
  x.set(snap([
    run("2", "build", "failed", { cancelled: "before start" }),
    run("3", "e2e", "failed", { cancelled: "yes" }),
    run("4", "lint", "failed"),
  ]));
  await x.tick();
  assert.deepEqual(x.jobs.map((j) => j.runs.map((r) => r.id)), [["3", "4"]]);
});

test("a miss line names no map, every group, no paths and the groups", () => {
  const d = (m: MissLine) => prMessage(7, { events: ["x"], head: A, base: "main", mergeable: "mergeable", counts: null, failed: [], missing: [], newComments: [], moreComments: 0, misses: [m] }).content;
  assert.match(d(line("a", { wouldSelect: null })), /would select nothing \(no map\); set the cause/);
  assert.match(d(line("a", { wouldSelect: ["x", "y"], all: true })), /would select every group;/);
  assert.match(d(line("a", { wouldSelect: ["x", "y"] })), /would select x, y;/);
  assert.match(d(line("a", { wouldSelect: ["x"], unknown: true })), /would select unknown \(changed paths not available\);/);
  assert.match(d(line("a", { wouldSelect: [] })), /would select nothing \(no changed files\);/);
});

test("a run the wake rules keep silent still gets its row, and no miss line is sent", async () => {
  const x = harness({ wake: false, miss: async () => [line("lint")] });
  x.set(snap([run("2", "lint", "failed")]));
  await x.tick();
  assert.equal(x.jobs.length, 1);
  assert.ok(!x.sent.some((m) => m.includes("miss record")));
});

test("a throwing testMiss does not stop the message", async () => {
  const x = harness({
    miss: async () => {
      throw new Error("disk full");
    },
  });
  x.set(snap([run("2", "lint", "failed")]));
  await x.tick();
  assert.match(x.last(), /- failed lint /);
  assert.ok(!x.last().includes("miss record"));
});

test("a w.state change made by another step during the miss wait survives: persist writes the current state", async () => {
  let w: { state: { label?: unknown; draftSeen?: boolean } } | undefined;
  const x = harness({
    miss: async () => {
      // what a labelStep or reconcile of an earlier tick does while the row is being written
      const watch = [...(x.watches as unknown as { watches: Map<string, NonNullable<typeof w>> }).watches.values()][0]!;
      watch.state = { ...watch.state, draftSeen: true };
      w = watch;
      return [];
    },
  });
  x.set(snap([run("2", "lint", "failed")]));
  await x.tick();
  assert.equal(w?.state.draftSeen, true);
  const st = x.persisted.at(-1)![0]!.state;
  assert.equal(st.draftSeen, true, "the later assignment is persisted, not overwritten by the state prDelta returned");
  assert.deepEqual(st.failedIds, ["2"]);
});

test("WatchState.checks holds the settled runs only: a pending flip does not change the state; a new head replaces the list", () => {
  const prev = baselineOf(snap([]));
  const a = prDelta(prev, snap([run("1", "unit", "passed"), run("2", "lint", "pending")]), false).state;
  assert.deepEqual(a.checks, { head: A, items: [{ name: "unit", conclusion: "pass", runId: "1" }] });
  // the unit run flips to pending (a rerun): the stored item stays; the state is the same object content
  const b = prDelta(a, snap([run("1", "unit", "pending"), run("2", "lint", "pending")]), false).state;
  assert.equal(JSON.stringify(b.checks), JSON.stringify(a.checks));
  // lint fails: added
  const c = prDelta(b, snap([run("1", "unit", "pending"), run("2", "lint", "failed")]), false).state;
  assert.deepEqual(c.checks?.items.map((i) => `${i.name}:${i.conclusion}`), ["unit:pass", "lint:fail"]);
  // a new head: replaced
  const d = prDelta(c, snap([run("9", "unit", "passed")], { head: B }), false).state;
  assert.deepEqual(d.checks, { head: B, items: [{ name: "unit", conclusion: "pass", runId: "9" }] });
  // a new head with nothing settled: dropped
  const e = prDelta(d, snap([run("10", "unit", "pending")], { head: A }), false).state;
  assert.equal(e.checks, undefined);
  // at most 100
  const many = Array.from({ length: 130 }, (_, i) => run(String(i), `c${i}`, "passed"));
  assert.equal(prDelta(prev, snap(many), false).state.checks?.items.length, 100);
});

test("checks round-trips through the stored record; an older record without it loads unchanged; a wrong shape is dropped", () => {
  const st = prDelta(baselineOf(snap([])), snap([run("1", "unit", "passed")]), false).state;
  const rec = (state: unknown) => latestWatches([{ type: "custom", customType: PRWATCH_ENTRY, data: { v: 2, piSessionId: "s", watches: [{ key: K, cwd: "/w", startedAt: 1, state }] } }], "s");
  const ok = rec(JSON.parse(JSON.stringify(st)));
  assert.equal(ok.status, "ok");
  assert.deepEqual(ok.status === "ok" ? ok.watches[0]!.state.checks : null, st.checks);
  const { checks: _gone, ...old } = JSON.parse(JSON.stringify(st));
  const older = rec(old);
  assert.equal(older.status, "ok");
  assert.equal(older.status === "ok" ? older.watches[0]!.state.checks : "x", undefined);
  for (const bad of [{ head: A, items: [{ name: "x", conclusion: "weird", runId: "1" }] }, { head: A, items: "no" }, { head: 3, items: [] }, { head: A, items: [{ name: 1, conclusion: "pass", runId: "1" }] }]) {
    const r = rec({ ...old, checks: bad });
    assert.equal(r.status, "ok");
    assert.equal(r.status === "ok" ? r.watches[0]!.state.checks : "x", undefined);
  }
});

test("a watch armed over a head that already has a miss row writes no second row and still sends the message with the miss line", async () => {
  const { recordMisses } = await import("../testmiss.ts");
  const { readRows } = await import("../../../scripts/foreman_test_groups.mjs");
  const { trackedTmp } = await import("./_tmpbase.ts");
  const dir = trackedTmp("prw-miss-");
  const real = (job: Parameters<typeof recordMisses>[0]) => recordMisses(job, { dir });
  const failed = snap([run("2", "lint", "failed")]);
  const x1 = harness({ miss: (job) => real({ key: K, snap: failed, ...job }) });
  x1.set(failed);
  await x1.tick();
  assert.equal(readRows(dir, "misses").length, 1);
  const id = readRows(dir, "misses")[0]!.id as string;
  // a second watch of the same PR (last === "arming"): the same failed run is fresh to it again
  const x2 = harness({ miss: (job) => real({ key: K, snap: failed, ...job }) });
  x2.set(failed);
  await x2.tick();
  assert.equal(readRows(dir, "misses").filter((r) => r.row === "miss").length, 1);
  assert.equal(x2.jobs.length, 1);
  assert.match(x2.last(), /- failed lint /);
  assert.ok(x2.last().includes(`- miss record ${id}: lint on`), x2.last());
});

test("a miss line with a budget selectError says the selection ran out of time", () => {
  const c = prMessage(7, { events: ["x"], head: A, base: "main", mergeable: "mergeable", counts: null, failed: [], missing: [], newComments: [], moreComments: 0, misses: [line("a", { wouldSelect: [], unknown: true, selectError: "budget" })] }).content;
  assert.match(c, /would select unknown \(group selection ran out of its time budget\);/);
});

// the settled-check list is capped at 100 runs; an unchanged snapshot leaves it byte-equal (no rotation, no change)
for (const n of [100, 101, 150]) {
  test(`${n} settled runs, the same snapshot three times: checks stay equal from the second poll on`, () => {
    const s = snap(Array.from({ length: n }, (_, i) => run(String(i + 1), `c${i + 1}`, "passed")));
    const a = prDelta(baselineOf(s), s, false).state;
    const b = prDelta(a, s, false).state;
    const c = prDelta(b, s, false).state;
    assert.equal(a.checks?.items.length, Math.min(n, 100));
    assert.equal(JSON.stringify(b.checks), JSON.stringify(a.checks));
    assert.equal(JSON.stringify(c), JSON.stringify(b));
  });
}

test("a kept run that moves to another bucket still updates a full checks list", () => {
  const runs = Array.from({ length: 150 }, (_, i) => run(String(i + 1), `c${i + 1}`, "passed"));
  const a = prDelta(baselineOf(snap(runs)), snap(runs), false).state;
  const moved = runs.map((r) => (r.id === "5" ? { ...r, bucket: "failed" as const } : r));
  const b = prDelta(a, snap(moved), false).state;
  assert.equal(b.checks?.items.length, 100);
  assert.notEqual(JSON.stringify(b.checks), JSON.stringify(a.checks));
  assert.equal(b.checks?.items.find((i) => i.runId.endsWith("5") && i.name === "c5")?.conclusion, "fail");
});
