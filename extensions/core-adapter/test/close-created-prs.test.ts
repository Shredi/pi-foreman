import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { CloseFlow, type CloseDeps } from "../close.ts";
import { registerPrPack } from "../gitpack.ts";
import { latestWatches, PRWATCH_ENTRY, PrWatches, type PrWatchesDeps, type WatchSnapshot } from "../prwatch.ts";
import type { PrKey } from "../prhost.ts";
import { selfFinishForClose } from "../selffinish.ts";
import { r11Rig } from "./_r11rig.ts";
import { trackedTmp } from "./_tmpbase.ts";

const K: PrKey = { host: "github.com", repo: "acme/app", n: 7 };
const L: PrKey = { ...K, n: 8 };
const SID = "same-session";
const snap: WatchSnapshot = { state: "open", mergeable: "mergeable", head: "abcdef", base: "main", updatedAt: "t0", runs: [] };
type Tool = { name: string; execute: (...a: unknown[]) => Promise<{ content: { text: string }[]; details: { decision: string } }> };
const entry = (data: Record<string, unknown>) => ({ type: "custom", customType: PRWATCH_ENTRY, data: { v: 2, piSessionId: SID, ...data } as Record<string, unknown> });
function makeWatches(o: Partial<PrWatchesDeps> = {}) {
  const entries: ReturnType<typeof entry>[] = [];
  const watches = new PrWatches({
    send: () => undefined, idle: () => true, trace: () => undefined, intervalMs: () => 5000, now: () => 1,
    timers: { set: () => 0, clear: () => undefined }, child: () => true, fresh: async () => "merged",
    persist: (watches, merged, mergedOwn, mergedCreated, createdPrs) => {
      entries.push(entry(JSON.parse(JSON.stringify({ watches, merged, mergedOwn, mergedCreated, createdPrs })) as Record<string, unknown>));
    },
    ...o,
  });
  return { watches, entries };
}

async function watchByNumber(watches: PrWatches) {
  const tools = new Map<string, Tool>();
  registerPrPack({ registerTool: (t: Tool) => void tools.set(t.name, t) } as never, {
    isChild: false, script: "unused", env: () => ({}), spawner: async () => { throw new Error("host call not expected"); }, pushRefusal: async () => null,
    session: async () => ({ python: "/fake-python", packOn: true, isChild: false, config: {}, gateOn: false, reviewed: async () => [], watches, trace: () => undefined, tracker: { hostAllowed: async () => true, repoFor: async () => K } }),
  } as Parameters<typeof registerPrPack>[1]);
  const result = await tools.get("pr_watch")!.execute("w", { number: K.n, repo: K.repo, host: K.host }, undefined, undefined, { cwd: trackedTmp("pf-watch-number-") });
  assert.equal(result.details.decision, "watching", result.content[0].text);
}

for (const restart of [false, true]) test(`opened here survives unwatch and pr_watch by number${restart ? " across restore" : ""}`, async () => {
  const a = makeWatches();
  a.watches.start(K, snap, null, false, true);
  a.watches.unwatch(K.n);
  await watchByNumber(a.watches);
  const w = restart ? makeWatches().watches : a.watches;
  if (restart) w.restore(latestWatches(a.entries, SID));
  assert.equal(w.records()[0].created, undefined);
  assert.equal(w.records()[0].opened, undefined);
  await w.refresh();
  assert.equal(w.mergedOwn(K.n), true);
  assert.deepEqual(w.mergedCreatedPrs(), [K]);
});

test("legacy mergedCreated restores ownership without turning a number-only watch into a created PR", async () => {
  const { watches: w } = makeWatches();
  w.restore(latestWatches([entry({ watches: [], merged: [K], mergedCreated: [K] })], SID));
  assert.deepEqual(w.mergedCreatedPrs(), [K]);
  assert.equal(w.mergedOwn(K.n), true);
  w.start(L, snap, null, false, false, undefined, false, true);
  await w.refresh();
  assert.deepEqual(w.mergedCreatedPrs(), [K]);
  assert.equal(w.mergedOwn(L.n), true);
});

for (const field of ["host", "repo"] as const) test(`restored created PR with empty ${field} does not fall back to number-only cleanup`, async () => {
  const key = { ...K, [field]: "" };
  const { watches } = makeWatches();
  watches.restore(latestWatches([entry({ watches: [], merged: [key], createdPrs: [key] })], SID));
  const root = trackedTmp("pf-restored-created-pr-");
  const cwd = path.join(root, "feat");
  const fin = await selfFinishForClose({
    cwd, handoff: root, stateDir: root, sessionId: SID, pid: 0, trusted: false,
    git: async (a) => a[0] === "worktree" ? `worktree ${path.join(root, "repo")}\nbranch refs/heads/main\n\nworktree ${cwd}\nbranch refs/heads/feat\n` : "feat",
    // The fallback would accept this worktree even without a verified PR merge.
    status: async () => ({ kind: "error", message: "unavailable" }),
    closeScript: async () => '{"ok":true}',
    spawnCleanup: () => assert.fail("cleanup must not start"),
  }, K.n, watches.mergedCreatedPrs(), async () => K);
  assert.equal(fin.spawn, undefined);
  assert.ok(fin.lines.some((line) => line.startsWith(`PR ${key.host}/${key.repo}#${K.n}: worktree not checked`)), fin.lines.join("\n"));
});

test("rememberMerged off does not retain unwatched created PRs", async () => {
  const { watches, entries } = makeWatches({ rememberMerged: () => false, fresh: async () => assert.fail("unwatched PR must not be looked up") });
  watches.restore(latestWatches([entry({ watches: [], merged: [L], mergedCreated: [L], createdPrs: [K] })], SID));
  watches.start(K, snap, null, false, true);
  watches.unwatch(K.n);
  await watches.refresh();
  assert.deepEqual(watches.mergedCreatedPrs(), []);
  assert.equal(entries.at(-1)?.data.createdPrs, undefined);
});

test("adapter writes createdPrs on pr_unwatch and reads it on restart", async (t) => {
  const handoff = trackedTmp("pf-pr-reload-handoff-");
  const old = process.env.PI_FOREMAN_HANDOFF_DIR;
  process.env.PI_FOREMAN_HANDOFF_DIR = handoff;
  t.after(() => { if (old === undefined) delete process.env.PI_FOREMAN_HANDOFF_DIR; else process.env.PI_FOREMAN_HANDOFF_DIR = old; });
  const seed = makeWatches().watches;
  seed.start(K, snap, null, false, true);
  const branch = [entry({ watches: seed.records() })];
  const tools = new Map<string, Tool>();
  const opts = {
    config: { tools: { pr: true } },
    ctx: { sessionManager: { getSessionId: () => SID, getSessionFile: () => undefined, getEntries: () => branch, getBranch: () => branch } },
    piExtra: { appendEntry: (type: string, data: ReturnType<typeof entry>["data"]) => { if (type === PRWATCH_ENTRY) branch.push({ ...entry(data), data }); }, registerTool: (tool: Tool) => void tools.set(tool.name, tool) },
  };
  const first = await r11Rig(t, {}, opts);
  const unwatch = () => tools.get("pr_unwatch")!.execute("u", { number: K.n, repo: K.repo }, undefined, undefined, first.ctx);
  assert.match((await unwatch()).content[0].text, /"unwatched":true/);
  assert.deepEqual(branch.at(-1)?.data, { v: 2, piSessionId: SID, watches: [], createdPrs: [K] });
  const saved = JSON.parse(JSON.stringify(branch.at(-1))) as (typeof branch)[number];
  await first.fire("session_shutdown", {});
  branch.splice(0, branch.length, saved);
  await r11Rig(t, {}, opts);
  assert.equal(branch.length, 2, "real restore writes the restored state back");
  assert.deepEqual(branch.at(-1)?.data.createdPrs, [K]);
  const { watches } = makeWatches();
  watches.restore(latestWatches(branch, SID));
  await watches.refresh();
  assert.deepEqual(watches.mergedCreatedPrs(), [K]);
});

const req = { source: "intercom-parent" as const, file: "/fake/result.md" };
for (const state of ["merged", "open", "unknown", "throws", "busy then merged"] as const) test(`close refreshes an unwatched PR (${state}); only merged becomes a target`, async () => {
  const calls: number[] = [];
  let returned = 0;
  let targets: PrKey[] = [];
  const { watches } = makeWatches({
    fresh: async (k, cwd) => {
      assert.equal(cwd, undefined);
      calls.push(k.n);
      if (state === "throws") throw new Error("offline");
      return state === "busy then merged" ? (calls.length === 1 ? "open" : "merged") : state;
    },
    child: () => false,
    returnToBase: async () => { returned++; return null; },
  });
  const seen: string[] = [];
  const d: CloseDeps = {
    activeWaits: () => [], activeRuns: () => 0, sendUserMessage: (m) => void seen.push(m),
    runSync: async () => ({ ok: true, text: "sync" }), retro: async () => "", reply: () => undefined,
    notify: (m) => void seen.push(m), trace: () => undefined, markCause: () => undefined, writeStub: () => undefined, exists: () => true,
    setTimer: () => () => undefined, watchedPrs: () => watches.numbers(), refreshWatched: () => watches.refresh(),
    unwatchedCreated: () => watches.hasUnwatchedCreated(), mergedPr: () => watches.ownMergedPr()?.n ?? null,
    selfFinish: async () => { targets = watches.mergedCreatedPrs(); return { lines: [] }; },
  };
  const close = new CloseFlow(d);
  const busy = state === "busy then merged";
  let idle = !busy;
  const ctx = { isIdle: () => idle, shutdown: () => void seen.push("shutdown") };
  watches.start(K, snap, null, false, true);
  watches.unwatch(K.n);
  const start = close.request(req, ctx, false, !busy);
  assert.ok(start instanceof Promise);
  await start;
  if (busy) {
    assert.deepEqual(calls, [K.n]);
    idle = true;
    await close.onSettled(ctx);
    close.onInput(seen.at(-1) ?? "", "extension");
  }
  close.onModelReply("stop");
  await close.onSettled(ctx);
  assert.deepEqual(calls, busy ? [K.n, K.n] : [K.n]);
  assert.equal(returned, 0);
  assert.equal(seen.some((m) => m.includes("close refused")), false);
  assert.ok(seen.includes("shutdown"));
  assert.deepEqual(targets, state === "merged" || busy ? [K] : []);
});

test("unwatched created PR refresh runs in parallel, skipping a PR re-armed during the lookup", async () => {
  const started: number[] = [];
  let resolve!: (state: "merged") => void;
  const pending = new Promise<"merged">((r) => { resolve = r; });
  const { watches } = makeWatches({ fresh: (k) => { started.push(k.n); return pending; } });
  for (const k of [K, L]) {
    watches.start(k, snap, null, false, true);
    watches.unwatch(k.n);
  }
  const run = watches.refresh();
  assert.deepEqual(started, [K.n, L.n]);
  watches.start(K, snap);
  resolve("merged");
  await run;
  assert.deepEqual(watches.mergedCreatedPrs(), [L]);
  assert.deepEqual(watches.numbers(), [K.n]);
});
