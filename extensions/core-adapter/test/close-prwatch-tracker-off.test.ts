// Close with a PR watch when no PR tracker runs (D265): the watch no longer refuses; a running tracker still does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CloseFlow } from "../close.ts";
import type { CloseDeps } from "../close.ts";
import { PrWatches } from "../prwatch.ts";
import type { StoreRead, Timers, WatchSnapshot } from "../prwatch.ts";
import type { PrKey } from "../prhost.ts";
import { strRaw } from "../strof.ts";

const K: PrKey = { host: "github.com", repo: "acme/app", n: 7 };
const snap: WatchSnapshot = { state: "open", mergeable: "mergeable", head: "a".repeat(40), base: "main", updatedAt: "t0", runs: [] };

function rig(feedOn: boolean) {
  const log: string[] = [];
  const h = { read: { kind: "waiting" } as StoreRead };
  const fns: (() => void)[] = [];
  const timers: Timers = { set: (fn) => (fns.push(fn), fns.length), clear: () => undefined };
  const watches = new PrWatches({
    storeEntry: () => h.read,
    reviewedHeads: () => [],
    send: () => undefined,
    idle: () => true,
    trace: () => undefined,
    intervalMs: () => 5000,
    now: () => 0,
    timers,
    fresh: async () => "open",
  });
  const deps: CloseDeps = {
    activeWaits: () => [],
    activeRuns: () => 0,
    sendUserMessage: (t) => void log.push(`prompt:${t}`),
    runSync: async () => ({ text: "sync", ok: true }),
    retro: async () => "",
    reply: () => undefined,
    notify: (t) => void log.push(`notify:${t}`),
    trace: (r) => void log.push(`trace:${strRaw(r.decision)}`),
    markCause: () => undefined,
    writeStub: () => undefined,
    exists: () => true,
    setTimer: () => () => undefined,
    watchedPrs: () => watches.numbers(),
    prTrackerOff: () => !feedOn || watches.trackerIsDown(),
    refreshWatched: () => watches.refresh(),
  };
  const ctx = { isIdle: () => true, shutdown: () => undefined };
  const tick = async () => {
    fns.shift()?.();
    await new Promise((r) => setImmediate(r));
  };
  return { log, h, watches, flow: new CloseFlow(deps), ctx, tick };
}
const req = { source: "intercom-parent" as const, file: "/x/.workflow/r.md", replyTo: "parent-1" };
const refused = (log: string[]): boolean => log.some((l) => l.includes("close refused"));

test("tracker running with a watch: the close is still refused", async () => {
  const r = rig(true);
  r.watches.start(K, snap);
  await r.tick();
  await r.flow.request(req, r.ctx);
  assert.ok(refused(r.log));
  assert.equal(r.flow.active, false);
});

test("PR feed off: a watch does not refuse the close", async () => {
  const r = rig(false);
  r.watches.start(K, snap);
  await r.flow.request(req, r.ctx);
  assert.ok(!refused(r.log));
  assert.equal(r.flow.active, true);
});

test("tracker down at the last store read: a watch does not refuse the close", async () => {
  const r = rig(true);
  r.h.read = { kind: "down" };
  r.watches.start(K, snap);
  await r.tick();
  assert.equal(r.watches.trackerIsDown(), true);
  await r.flow.request(req, r.ctx);
  assert.ok(!refused(r.log));
  assert.equal(r.flow.active, true);
});
