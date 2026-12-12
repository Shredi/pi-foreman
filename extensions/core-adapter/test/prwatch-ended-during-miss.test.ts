// Unit: PrWatches.settle. A watch ended by pr_unwatch while the miss record is written (up to 10 s) makes no host rerun, no headChanged and no message.
// Input: the settled-failed head of prwatch-rerun.test.ts; `pr_unwatch` arrives while settle awaits testMiss.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PrWatches } from "../prwatch.ts";
import type { MissLine, Run, StoreRead, Timers, WatchSnapshot } from "../prwatch.ts";

const K = { host: "github.com", repo: "acme/app", n: 7 };
const A = "a".repeat(40);
const B = "b".repeat(40);
const flush = () => new Promise((r) => setImmediate(r));
const wf = (id: string, name: string, bucket: Run["bucket"], runId = "900"): Run => ({ id, name, bucket, url: `https://h.invalid/${id}`, workflowRunId: runId });
const snap = (runs: Run[], o: Partial<WatchSnapshot> = {}): WatchSnapshot => ({ state: "open", mergeable: "mergeable", head: A, base: "main", updatedAt: "t1", runs, comments: [], ...o });
const PENDING = [wf("1", "ci", "pending")];
const FAILED = [wf("1", "ci", "failed"), wf("2", "agg", "failed")];

function harness(withMiss: boolean) {
  const fns: (() => void)[] = [];
  const timers: Timers = { set: (fn) => (fns.push(fn), fns.length), clear: () => {} };
  const calls: string[] = [];
  const heads: string[] = [];
  const sent: string[] = [];
  const h = { read: { kind: "entry", snap: snap(PENDING), okAt: 1000 } as StoreRead, okAt: 1000 };
  let watches!: PrWatches;
  watches = new PrWatches({
    storeEntry: () => h.read,
    githubHosts: () => ({ hosts: ["github.com"] }),
    rerun: async (_k, _c, head, runs) => (calls.push(`${head}:${runs.join(",")}`), { kind: "ran", result: { rerun: runs, refused: {} } }),
    rerunOn: () => true,
    headChanged: (i) => void heads.push(i.to),
    ...(withMiss
      ? {
          testMiss: async (): Promise<MissLine[]> => {
            // the model calls pr_unwatch while the miss row is being written (up to 10 s in production)
            await flush();
            watches.unwatch(7);
            return [];
          },
        }
      : {}),
    persist: () => {},
    cwd: () => "/work",
    send: (m) => void sent.push(m.content),
    idle: () => true,
    trace: () => {},
    intervalMs: () => 60_000,
    settleMs: () => 0,
    now: () => 0,
    timers,
  });
  const tick = async () => {
    fns.shift()?.();
    for (let i = 0; i < 10; i++) await flush();
  };
  const set = (s: WatchSnapshot) => {
    h.okAt += 1000;
    h.read = { kind: "entry", snap: { ...s, updatedAt: `t${h.okAt}` }, okAt: h.okAt };
  };
  watches.start(K, snap(PENDING), null, false, true, undefined, false);
  return { watches, calls, heads, sent, tick, set };
}

test("control: without unwatch the rerun call is made (the input does trigger rerunStep)", async () => {
  const x = harness(false);
  x.set(snap(FAILED));
  await x.tick();
  assert.deepEqual(x.calls, [`${A}:900`]);
});

test("I1: a watch ended during the miss wait asks the host for no rerun", async () => {
  const x = harness(true);
  x.set(snap(FAILED));
  await x.tick();
  assert.deepEqual(x.sent.filter((s) => /failed/.test(s)), [], "no message after unwatch");
  assert.deepEqual(x.calls, [], "rerun called on an ended watch");
});

test("I1b: a watch ended during the miss wait fires no headChanged", async () => {
  const x = harness(true);
  x.set(snap(FAILED, { head: B }));
  await x.tick();
  assert.deepEqual(x.heads, [], "headChanged fired on an ended watch");
});
