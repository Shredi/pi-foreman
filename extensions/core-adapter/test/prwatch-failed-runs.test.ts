// The watch keeps the failed workflow run ids of its head for the judge's session facts (prwatch.ts failedRuns): set per tick of an open
// snapshot before settle, replaced each tick, bound to the head, gone when the watch ends or a fresh watcher starts (a reload).
import { test } from "node:test";
import assert from "node:assert/strict";
import { PrWatches } from "../prwatch.ts";
import type { Run, StoreRead, Timers, WatchSnapshot } from "../prwatch.ts";
import type { PrKey } from "../prhost.ts";

const K: PrKey = { host: "github.com", repo: "acme/app", n: 7 };
const A = "a".repeat(40);
const B = "b".repeat(40);
const flush = () => new Promise((r) => setImmediate(r));
const run = (id: string, bucket: Run["bucket"], runId?: string): Run => ({ id, name: `c${id}`, bucket, url: `https://h.invalid/${id}`, ...(runId ? { workflowRunId: runId } : {}) });
const snap = (runs: Run[], o: Partial<WatchSnapshot> = {}): WatchSnapshot => ({ state: "open", mergeable: "mergeable", head: A, base: "main", updatedAt: "t1", runs, comments: [], ...o });

function rig() {
  const fns: (() => void)[] = [];
  const timers: Timers = { set: (fn) => (fns.push(fn), fns.length), clear: () => {} };
  const h = { read: { kind: "entry", snap: snap([run("1", "pending")]), okAt: 1000 } as StoreRead, n: 0 };
  const watches = new PrWatches({
    storeEntry: () => h.read,
    githubHosts: () => ({ hosts: ["github.com"] }),
    persist: () => {},
    cwd: () => "/work",
    send: () => {},
    idle: () => true,
    trace: () => {},
    intervalMs: () => 60_000,
    settleMs: () => 0,
    now: () => 0,
    timers,
  });
  const tick = async () => {
    fns.shift()?.();
    await flush();
    await flush();
  };
  const set = (s: WatchSnapshot, kind: "entry" = "entry") => {
    h.n += 1000;
    h.read = { kind, snap: { ...s, updatedAt: `t${h.n}` }, okAt: 1000 + h.n };
  };
  watches.start(K, snap([run("1", "pending")]), null, false, true, undefined, false);
  return { watches, tick, set, h };
}

test("failed workflow run ids: deduplicated, only failed with an id, replaced per tick", async () => {
  const r = rig();
  assert.deepEqual(r.watches.failedRuns(K, A), [], "no tick yet");
  r.set(snap([run("1", "failed", "900"), run("2", "failed", "900"), run("3", "failed"), run("4", "passed", "901"), run("5", "failed", "902")]));
  await r.tick();
  assert.deepEqual(r.watches.failedRuns(K, A), ["900", "902"]);
  r.set(snap([run("1", "failed", "903")]));
  await r.tick();
  assert.deepEqual(r.watches.failedRuns(K, A), ["903"], "replaced, not merged");
});

test("failed workflow run ids: at most 8", async () => {
  const r = rig();
  r.set(snap(Array.from({ length: 12 }, (_, i) => run(String(i), "failed", String(100 + i)))));
  await r.tick();
  assert.equal(r.watches.failedRuns(K, A).length, 8);
});

test("failed workflow run ids: a different head gives none", async () => {
  const r = rig();
  r.set(snap([run("1", "failed", "900")]));
  await r.tick();
  assert.deepEqual(r.watches.failedRuns(K, B), []);
  assert.deepEqual(r.watches.failedRuns(K, ""), []);
});

test("failed workflow run ids: a non-entry read leaves the map as it was; a merged snapshot ends the watch and clears it", async () => {
  const r = rig();
  r.set(snap([run("1", "failed", "900")]));
  await r.tick();
  r.h.read = { kind: "down" };
  await r.tick();
  assert.deepEqual(r.watches.failedRuns(K, A), ["900"]);
  r.set(snap([run("1", "failed", "900")], { state: "merged" }));
  await r.tick();
  assert.deepEqual(r.watches.failedRuns(K, A), [], "ended watch is gone");
  assert.equal(r.watches.records().length, 0);
});

test("failed workflow run ids: a fresh watcher (reload) knows none until its first tick", async () => {
  const r = rig();
  r.set(snap([run("1", "failed", "900")]));
  await r.tick();
  const fresh = rig();
  assert.deepEqual(fresh.watches.failedRuns(K, A), []);
});
