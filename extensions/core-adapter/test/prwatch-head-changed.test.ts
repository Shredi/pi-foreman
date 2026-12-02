// The head-changed hook of the PR watches (the add-on event foreman:pr_head_changed): once per new head, never on a first sighting, a stored head is the baseline after a reload.
import { test } from "node:test";
import assert from "node:assert/strict";
import { latestWatches, PRWATCH_ENTRY, PrWatches } from "../prwatch.ts";
import type { Timers, WatchPoll, WatchRecord, WatchSnapshot } from "../prwatch.ts";
import type { PrKey } from "../prhost.ts";
import { storeFromPoll } from "./_storefake.ts";

const SID = "sess-1";
const K: PrKey = { host: "github.com", repo: "acme/app", n: 7 };
const snap = (o: Partial<WatchSnapshot> = {}): WatchSnapshot => ({ state: "open", mergeable: "mergeable", head: "aaa111", base: "main", updatedAt: "t0", runs: [], ...o });

function rig(poll: () => Promise<WatchPoll>, headChanged: (i: { key: PrKey; from: string; to: string }) => void) {
  const timers: { fn: () => void; live: boolean }[] = [];
  const fake: Timers = { set: (fn) => (timers.push({ fn, live: true }), timers.length - 1), clear: (h) => { if (timers[h as number]) timers[h as number].live = false; } };
  const persisted: WatchRecord[][] = [];
  const w = new PrWatches({ storeEntry: storeFromPoll(() => poll()), cwd: () => "/work", persist: (x) => void persisted.push(x), send: () => undefined, idle: () => true, trace: () => undefined, intervalMs: () => 5000, now: () => 1_000_000, timers: fake, headChanged });
  const settle = () => new Promise((r) => setImmediate(r));
  const tick = async () => { const t = timers.filter((x) => x.live).at(-1); assert.ok(t, "a live timer"); t.live = false; t.fn(); await settle(); await settle(); };
  return { w, persisted, settle, tick };
}

test("a first sighting emits nothing, a changed head emits once with from and to, an unchanged head emits nothing", async () => {
  let head = "aaa111";
  const seen: { from: string; to: string }[] = [];
  const h = rig(async () => ({ snap: snap({ head }) }), (i) => void seen.push({ from: i.from, to: i.to }));
  h.w.start(K, snap({ head }));
  await h.settle();
  assert.deepEqual(seen, []);
  await h.tick();
  assert.deepEqual(seen, [], "same head");
  head = "bbb222";
  await h.tick();
  assert.deepEqual(seen, [{ from: "aaa111", to: "bbb222" }]);
  await h.tick();
  assert.equal(seen.length, 1, "once per new head");
  head = "ccc333";
  await h.tick();
  assert.deepEqual(seen.at(-1), { from: "bbb222", to: "ccc333" });
});

test("a throwing listener never stops the watch", async () => {
  let head = "aaa111";
  const h = rig(async () => ({ snap: snap({ head }) }), () => { throw new Error("listener"); });
  h.w.start(K, snap({ head }));
  head = "bbb222";
  await h.tick();
  assert.equal(h.w.has(K), true);
});

test("after a reload the stored head is the baseline: unchanged emits nothing, moved while down emits once", async () => {
  const a = rig(async () => ({ snap: snap() }), () => undefined);
  a.w.start(K, snap({ head: "aaa111" }));
  const stored = JSON.parse(JSON.stringify(a.persisted[0]));
  const entry = [{ type: "custom", customType: PRWATCH_ENTRY, data: { v: 2, piSessionId: SID, watches: stored } }];

  const same: unknown[] = [];
  const b = rig(async () => ({ snap: snap({ head: "aaa111" }) }), (i) => void same.push(i));
  b.w.restore(latestWatches(entry, SID));
  await b.settle();
  await b.settle();
  assert.deepEqual(same, [], "unchanged head after a reload");

  const moved: { from: string; to: string }[] = [];
  const c = rig(async () => ({ snap: snap({ head: "ddd444" }) }), (i) => void moved.push({ from: i.from, to: i.to }));
  c.w.restore(latestWatches(entry, SID));
  await c.settle();
  await c.settle();
  assert.deepEqual(moved, [{ from: "aaa111", to: "ddd444" }]);
});
