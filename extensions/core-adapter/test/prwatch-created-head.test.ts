// pr_create keeps the head it opened the PR on in the pending watch (`createdHead`), so the own-PR fact exists before the first poll; no review or check reads it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { latestWatches, PRWATCH_ENTRY, PrWatches } from "../prwatch.ts";
import type { Timers, WatchRecord, WatchSnapshot } from "../prwatch.ts";
import type { PrKey } from "../prhost.ts";
import { sessionOwns } from "../sessionowns.ts";
import type { OwnInput } from "../sessionowns.ts";
import { storeFromPoll } from "./_storefake.ts";

const K: PrKey = { host: "github.com", repo: "acme/app", n: 7 };
const HEAD = "c".repeat(40);
const snap = (): WatchSnapshot => ({ state: "open", mergeable: "mergeable", head: "abcdef0123456789", base: "main", updatedAt: "t0", runs: [] });

const watchesOf = () => {
  const entries: { watches: WatchRecord[]; merged: PrKey[]; mergedOwn: PrKey[] }[] = [];
  const timers: Timers = { set: () => 0, clear: () => undefined };
  const w = new PrWatches({
    storeEntry: storeFromPoll(async () => ({ snap: snap() })),
    send: () => undefined,
    idle: () => true,
    trace: () => undefined,
    intervalMs: () => 5000,
    now: () => 0,
    timers,
    child: () => true,
    reviewFacts: () => ({}) as never,
    persist: (watches: WatchRecord[], merged: PrKey[], mergedOwn: PrKey[]) => void entries.push({ watches, merged, mergedOwn }),
  } as never);
  return { w, entries };
};
const ownInput = (watches: WatchRecord[]): OwnInput => ({ piSessionId: "p", foremanSession: "FS", intercomId: "i", cwd: "/work", agentDir: "/nonexistent-agent", env: {}, watches, failedRuns: () => [], hcList: async () => undefined, pidAlive: () => true, uptime: () => 1, now: () => 1 });

test("pr_create's pending watch stores createdHead; the own-PR fact is there before the first poll", async () => {
  const m = watchesOf();
  m.w.startPending(K, undefined, undefined, false, true);
  m.w.setCreatedHead(K, HEAD);
  const rec = m.w.records()[0]!;
  assert.equal(rec.state.head, "");
  assert.equal(rec.state.createdHead, HEAD);
  const f = await sessionOwns(ownInput(m.w.records()));
  assert.deepEqual(f.prs.map((p) => [p.pr, p.head]), [["github.com acme/app#7", HEAD.slice(0, 12)]]);
});

test("a pending watch with no createdHead gives no fact; a watch that has a head keeps no createdHead", async () => {
  const m = watchesOf();
  m.w.startPending(K, undefined, undefined, false, true);
  assert.deepEqual((await sessionOwns(ownInput(m.w.records()))).prs, []);
  const n = watchesOf();
  n.w.start(K, snap(), null, false, true);
  n.w.setCreatedHead(K, HEAD);
  assert.equal(n.w.records()[0]!.state.createdHead, undefined);
});

test("a reload keeps createdHead (parseState), and the fact is present after it", async () => {
  const m = watchesOf();
  m.w.startPending(K, undefined, undefined, false, true);
  m.w.setCreatedHead(K, HEAD);
  const last = m.entries.at(-1)!;
  const entry = { type: "custom", customType: PRWATCH_ENTRY, data: { v: 2, piSessionId: "s1", watches: JSON.parse(JSON.stringify(last.watches)), merged: last.merged } };
  const again = watchesOf();
  again.w.restore(latestWatches([entry], "s1"));
  assert.equal(again.w.records()[0]!.state.createdHead, HEAD);
  assert.equal((await sessionOwns(ownInput(again.w.records()))).prs.length, 1);
});

test("reviewLive ignores createdHead", () => {
  const m = watchesOf();
  m.w.startPending(K, undefined, undefined, true, true);
  m.w.setCreatedHead(K, HEAD);
  assert.deepEqual(m.w.reviewLive(), []);
});
