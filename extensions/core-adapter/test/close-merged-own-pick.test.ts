// Item 8: with several merged watched PRs the session's own one is picked for the close, not the last watched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PrWatches } from "../prwatch.ts";
import type { WatchSnapshot } from "../prwatch.ts";
import type { PrKey } from "../prhost.ts";
import { storeFromPoll } from "./_storefake.ts";

const key = (n: number): PrKey => ({ host: "github.com", repo: "acme/app", n });
const snap = (): WatchSnapshot => ({ state: "open", mergeable: "mergeable", head: "abcdef0123456789", base: "main", updatedAt: "t0", runs: [] });

test("two merged watched PRs, own first and a foreign bot PR last: ownMergedPr names the own one and the list order is kept", async () => {
  const w = new PrWatches({ storeEntry: storeFromPoll(async () => ({ snap: snap() })), send: () => undefined, idle: () => true, trace: () => undefined, intervalMs: () => 5000, now: () => 0, timers: { set: () => 0, clear: () => undefined }, child: () => true, fresh: async () => "merged", persist: () => undefined });
  assert.equal(w.ownMergedPr(), undefined);
  w.start(key(7), snap(), null, false, true); // pr_create: own
  w.start(key(9), snap()); // a bare pr_watch of a bot PR: not own
  await w.refresh();
  assert.deepEqual(w.mergedPrs().map((k) => k.n), [7, 9]);
  assert.equal(w.mergedPrs().at(-1)?.n, 9, "the last merged is the foreign one");
  assert.equal(w.ownMergedPr()?.n, 7);
});
