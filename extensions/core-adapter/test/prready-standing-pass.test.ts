// A standing [pre-pr] PASS on the pushed head keeps the PR out of draft: a later item PASS on that head does not send it back (prready.ts reviewFactsOf),
// a later [pre-pr] FAIL does. The PR watch (prwatch.ts) fed by reviewFactsOf over the session's records, as in rework-watch.test.ts. In-process, no child processes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PrWatches } from "../prwatch.ts";
import type { StoreRead, Timers, WatchSnapshot } from "../prwatch.ts";
import { reviewFactsOf } from "../prready.ts";
import type { ReviewRecord } from "../reviews.ts";
import type { PrKey } from "../prhost.ts";
import type { SafeOpOutcome } from "../safeops.ts";

const K: PrKey = { host: "ghe.example.com", repo: "acme/app", n: 7 };
const A = "a".repeat(40);
const snap = (o: Partial<WatchSnapshot> = {}): WatchSnapshot => ({ state: "open", mergeable: "mergeable", head: A, base: "main", updatedAt: "t1", runs: [{ id: "1", name: "ci", bucket: "passed", url: "u" }], comments: [], draft: false, ...o });
const flush = () => new Promise((r) => setImmediate(r));
const ran: SafeOpOutcome = { kind: "ran", result: { ok: true } };
const rec = (o: Partial<ReviewRecord> = {}): ReviewRecord => ({ role: "reviewer", verdict: "pass", head: A, kind: "code", occasion: "pre-pr", ...o });

function harness() {
  const fns: (() => void)[] = [];
  const timers: Timers = { set: (fn) => (fns.push(fn), fns.length), clear: () => {} };
  const calls: { key: PrKey; draft: boolean }[] = [];
  const s = { records: [rec()] as ReviewRecord[] };
  const read = { v: { kind: "entry", snap: snap({ draft: false }), okAt: 1000 } as StoreRead };
  const watches = new PrWatches({
    storeEntry: () => read.v,
    githubHosts: () => ({ hosts: ["ghe.example.com"] }),
    reviewFacts: (head) => reviewFactsOf(s.records, head, false, false),
    draftFlow: () => true,
    draft: async (key, _cwd, draft) => (calls.push({ key, draft }), ran),
    tick: () => {},
    persist: () => {},
    cwd: () => "/work",
    child: () => true,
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
  watches.start(K, snap({ draft: false }), null, true);
  return { watches, calls, s, read, tick };
}

test("watch: a PR out of draft with a standing [pre-pr] PASS stays out of draft when an item PASS lands on the same head", async () => {
  const x = harness();
  await x.tick();
  assert.deepEqual(x.calls, [], "out of draft, reviewed: no draft call");
  x.s.records.push(rec({ occasion: "item" }));
  x.read.v = { kind: "entry", snap: snap({ draft: false, updatedAt: "t2" }), okAt: 2000 };
  await x.tick();
  await x.watches.reconcileOwned();
  await x.tick();
  assert.deepEqual(x.calls, [], "no draft(true) call after the item PASS");
});

test("watch: a [pre-pr] FAIL after the standing PASS on the same head drafts the PR", async () => {
  const x = harness();
  await x.tick();
  x.s.records.push(rec({ occasion: "item" }));
  await x.tick();
  assert.deepEqual(x.calls, []);
  x.s.records.push(rec({ verdict: "fail" }));
  x.read.v = { kind: "entry", snap: snap({ draft: false, updatedAt: "t3" }), okAt: 3000 };
  await x.tick();
  await x.watches.reconcileOwned();
  assert.deepEqual(x.calls, [{ key: K, draft: true }]);
});
