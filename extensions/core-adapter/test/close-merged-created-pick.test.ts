// Item 8: the close names the PR the session opened with pr_create, not a bot PR watched by number that merged later.
import { test } from "node:test";
import assert from "node:assert/strict";
import { latestWatches, PRWATCH_ENTRY, PrWatches } from "../prwatch.ts";
import type { WatchRecord, WatchSnapshot } from "../prwatch.ts";
import type { PrKey } from "../prhost.ts";
import { storeFromPoll } from "./_storefake.ts";
import { mergeCleanupPrs } from "../selffinish.ts";

const key = (n: number): PrKey => ({ host: "github.com", repo: "acme/app", n });
const snap = (): WatchSnapshot => ({ state: "open", mergeable: "mergeable", head: "abcdef0123456789", base: "main", updatedAt: "t0", runs: [] });
const mk = () => {
  const saved: { watches: WatchRecord[]; merged: PrKey[]; own: PrKey[]; created?: PrKey[] }[] = [];
  const w = new PrWatches({ storeEntry: storeFromPoll(async () => ({ snap: snap() })), send: () => undefined, idle: () => true, trace: () => undefined, intervalMs: () => 5000, now: () => 0, timers: { set: () => 0, clear: () => undefined }, child: () => true, fresh: async () => "merged", persist: (watches, merged, own, created) => void saved.push({ watches, merged, own, created }) });
  return { w, saved };
};

test("pr_create #451 then pr_watch {number: 422} of a bot PR, both merged: ownMergedPr is 451, also after a reload", async () => {
  const { w, saved } = mk();
  w.start(key(451), snap(), null, false, true); // pr_create
  w.start(key(422), snap(), null, false, false, undefined, false, true); // pr_watch with a number: own, not created
  await w.refresh();
  assert.deepEqual(w.mergedPrs().map((k) => k.n).sort((a, b) => a - b), [422, 451]);
  assert.equal(w.mergedOwn(422), true);
  assert.equal(w.ownMergedPr()?.n, 451);
  const last = saved.at(-1)!;
  const entry = { type: "custom", customType: PRWATCH_ENTRY, data: { v: 2, piSessionId: "s1", watches: last.watches, merged: last.merged, mergedOwn: last.own, ...(last.created?.length ? { mergedCreated: last.created } : {}) } };
  const again = mk();
  again.w.restore(latestWatches([entry], "s1"));
  assert.equal(again.w.ownMergedPr()?.n, 451);
});

test("merge cleanup selects only own-repo created PRs newest first, including after reload", async () => {
  const { w, saved } = mk();
  const foreign = { ...key(451), repo: "acme/other" };
  const otherHost = { ...key(450), host: "git.example.invalid" };
  for (const k of [key(451), key(450), foreign, otherHost]) w.start(k, snap(), null, false, true);
  w.start(key(422), snap(), null, false, false, undefined, false, true);
  await w.refresh();
  const verify = (x: PrWatches) => {
    assert.deepEqual(mergeCleanupPrs(x.mergedCreatedPrs(), foreign.n, { host: "GITHUB.COM", repo: "ACME/APP" }), { numbers: [450, 451], skipped: [otherHost, foreign] });
    assert.deepEqual(mergeCleanupPrs(x.mergedCreatedPrs(), foreign.n, null), { numbers: [], skipped: [otherHost, foreign, key(450), key(451)] });
  };
  verify(w);
  const last = saved.at(-1)!;
  const again = mk();
  again.w.restore(latestWatches([{ type: "custom", customType: PRWATCH_ENTRY, data: { v: 2, piSessionId: "s1", watches: last.watches, merged: last.merged, mergedOwn: last.own, mergedCreated: last.created } }], "s1"));
  verify(again.w);
});

test("merge cleanup falls back to one number when no created merge was recorded", async () => {
  const { w } = mk();
  w.start(key(1), snap(), null, false, false, undefined, false, true);
  w.start(key(2), snap());
  await w.refresh();
  assert.deepEqual(mergeCleanupPrs(w.mergedCreatedPrs(), w.ownMergedPr()!.n, null), { numbers: [1], skipped: [] });
});

test("a session that only watched by number keeps the older pick (the newest own); an older record with opened counts as created", async () => {
  const a = mk();
  a.w.start(key(422), snap(), null, false, false, undefined, false, true);
  await a.w.refresh();
  assert.equal(a.w.ownMergedPr()?.n, 422);
  const b = mk();
  b.w.start(key(451), snap(), null, false, true);
  const rec = JSON.parse(JSON.stringify(b.saved.at(-1)!.watches)) as Record<string, unknown>[];
  delete rec[0].created;
  const c = mk();
  c.w.restore(latestWatches([{ type: "custom", customType: PRWATCH_ENTRY, data: { v: 2, piSessionId: "s1", watches: rec } }], "s1"));
  c.w.start(key(422), snap(), null, false, false, undefined, false, true);
  await c.w.refresh();
  assert.equal(c.w.ownMergedPr()?.n, 451);
});
