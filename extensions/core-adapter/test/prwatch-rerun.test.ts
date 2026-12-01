// The PR watch reruns the cancelled workflow runs of a settled-failed head once (prwatch.ts rerunStep, rerunCandidates): a PR the session opened, key on,
// every failed check a GitHub Actions check run with a workflow run id. In-process, a fake host dep.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { latestWatches, PRWATCH_ENTRY, PrWatches, prDelta, baselineOf, prMessage, rerunCandidates } from "../prwatch.ts";
import type { Run, StoreRead, Timers, WatchRecord, WatchSnapshot } from "../prwatch.ts";
import { clearStoreCache, parseSnap, readStoreEntry, storeKey, trackedStateFile } from "../prstore.ts";
import type { PrKey } from "../prhost.ts";
import type { SafeOpOutcome } from "../safeops.ts";
import { trackedTmp } from "./_tmpbase.ts";

const K: PrKey = { host: "github.com", repo: "acme/app", n: 7 };
const A = "a".repeat(40);
const flush = () => new Promise((r) => setImmediate(r));
const wf = (id: string, name: string, bucket: Run["bucket"], runId: string | null = "900"): Run => ({ id, name, bucket, url: `https://h.invalid/${id}`, ...(runId ? { workflowRunId: runId } : {}) });
const snap = (runs: Run[], o: Partial<WatchSnapshot> = {}): WatchSnapshot => ({ state: "open", mergeable: "mergeable", head: A, base: "main", updatedAt: "t1", runs, comments: [], ...o });
const PENDING = [wf("1", "ci", "pending")];
const FAILED = [wf("1", "ci", "failed"), wf("2", "agg", "failed")];

function harness(o: { on?: boolean; opened?: boolean; holdDraft?: boolean; answer?: () => SafeOpOutcome | Promise<SafeOpOutcome>; restored?: WatchRecord[] } = {}) {
  const fns: (() => void)[] = [];
  const timers: Timers = { set: (fn) => (fns.push(fn), fns.length), clear: () => {} };
  const sent: string[] = [];
  const calls: { head: string; runs: string[] }[] = [];
  const traces: string[] = [];
  const persisted: WatchRecord[][] = [];
  const h = { read: { kind: "entry", snap: snap(PENDING), okAt: 1000 } as StoreRead, okAt: 1000, on: o.on ?? true, answer: o.answer ?? ((): SafeOpOutcome => ({ kind: "ran", result: { rerun: calls.at(-1)?.runs ?? [], refused: {} } })) };
  const watches = new PrWatches({
    storeEntry: () => h.read,
    githubHosts: () => ({ hosts: ["github.com"] }),
    rerun: async (_k, _c, head, runs) => (calls.push({ head, runs }), h.answer()),
    rerunOn: () => h.on,
    persist: (w) => void persisted.push(JSON.parse(JSON.stringify(w))),
    cwd: () => "/work",
    send: (m) => void sent.push(m.content),
    idle: () => true,
    trace: (r) => void traces.push(String(r.outcome)),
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
  const set = (s: WatchSnapshot) => {
    h.okAt += 1000;
    h.read = { kind: "entry", snap: { ...s, updatedAt: `t${h.okAt}` }, okAt: h.okAt };
  };
  if (o.restored) watches.restore({ status: "ok", watches: o.restored, bad: 0 });
  else watches.start(K, snap(PENDING), null, false, o.opened ?? true, undefined, o.holdDraft ?? false);
  return { watches, sent, calls, traces, persisted, h, tick, set, last: () => sent.at(-1) ?? "" };
}

const LINE = "CI: cancelled jobs rerun once (run 900)";

test("an opened watch, settled fail with workflow runs: one call, the line, the fail line stays, rerunIds persisted before and after", async () => {
  const x = harness();
  x.set(snap(FAILED));
  await x.tick();
  assert.deepEqual(x.calls, [{ head: A, runs: ["900"] }]);
  assert.match(x.last(), /checks finished: fail/);
  assert.match(x.last(), /- failed ci /);
  assert.ok(x.last().includes(LINE));
  assert.deepEqual(x.persisted.at(-1)![0].state.rerunIds, ["900"]);
  assert.ok(x.traces.includes("ci_rerun"));
});

test("a second failure of the same run (rerun failed again) and a later tick make no second call", async () => {
  const x = harness();
  x.set(snap(FAILED));
  await x.tick();
  x.set(snap(PENDING));
  await x.tick();
  x.set(snap(FAILED));
  await x.tick();
  assert.equal(x.calls.length, 1);
  assert.ok(!x.last().includes("rerun once"));
});

test("a restored state keeps the recorded run ids: no second call", async () => {
  const x = harness();
  x.set(snap(FAILED));
  await x.tick();
  const rec = latestWatches([{ type: "custom", customType: PRWATCH_ENTRY, data: { v: 2, piSessionId: "s", watches: x.persisted.at(-1) } }], "s");
  assert.equal(rec.status, "ok");
  const y = harness({ restored: rec.status === "ok" ? rec.watches : [] });
  y.set(snap(PENDING));
  await y.tick();
  y.set(snap(FAILED));
  await y.tick();
  assert.equal(y.calls.length, 0);
});

test("the key off: no call and no line", async () => {
  const x = harness({ on: false });
  x.set(snap(FAILED));
  await x.tick();
  assert.equal(x.calls.length, 0);
  assert.ok(!x.last().includes("rerun once"));
  assert.match(x.last(), /checks finished: fail/);
});

test("a watch the session did not open (pr_watch): no call", async () => {
  const x = harness({ opened: false });
  x.set(snap(FAILED));
  await x.tick();
  assert.equal(x.calls.length, 0);
});

test("a holdDraft PR the session opened: the call is made", async () => {
  const x = harness({ holdDraft: true });
  x.set(snap(FAILED));
  await x.tick();
  assert.equal(x.calls.length, 1);
});

test("the host refuses (not every failure is cancelled) or errors: today's report, no line", async () => {
  for (const answer of [(): SafeOpOutcome => ({ kind: "ran", result: { rerun: [], refused: { "900": "x" } } }), (): SafeOpOutcome => ({ kind: "error", message: "boom" })]) {
    const x = harness({ answer });
    x.set(snap(FAILED));
    await x.tick();
    assert.equal(x.calls.length, 1);
    assert.match(x.last(), /checks finished: fail/);
    assert.ok(!x.last().includes("rerun once"));
  }
});

test("a failed status context (no workflow run id) or a missing check: no call", async () => {
  const x = harness();
  x.set(snap([wf("1", "ci", "failed"), wf("ctx@t", "ctx", "failed", null)]));
  await x.tick();
  assert.equal(x.calls.length, 0);
  const y = harness();
  y.set(snap([wf("1", "ci", "failed"), wf("2", "m", "missing", null)]));
  await y.tick();
  assert.equal(y.calls.length, 0);
});

test("rerunCandidates: distinct run ids, at most 5, none already asked, no source check", () => {
  const many = ["1", "2", "3", "4", "5", "6"].map((i) => wf(i, `j${i}`, "failed", `10${i}`));
  assert.equal(rerunCandidates(snap(many)).length, 0);
  assert.deepEqual(rerunCandidates(snap(many.slice(0, 5))).length, 5);
  assert.deepEqual(rerunCandidates(snap(FAILED)), ["900"]);
  assert.deepEqual(rerunCandidates(snap(FAILED), ["900"]), []);
  assert.deepEqual(rerunCandidates(snap([{ ...wf("1", "ci", "failed"), source: "x" }])), []);
});

test("prDelta: the candidates come only on the tick the fail result is first reported", () => {
  const base = baselineOf(snap(PENDING));
  const first = prDelta(base, snap(FAILED), false);
  assert.deepEqual(first.rerun, ["900"]);
  assert.equal(prDelta(first.state, snap(FAILED), false).rerun, undefined);
  const text = prMessage(7, { ...first.delta!, rerun: ["900", "901"] }).content;
  assert.ok(text.includes("CI: cancelled jobs rerun once (run 900, 901)"));
});

test("prstore: a stored snap keeps workflowRunId and drops an odd one", () => {
  const p = parseSnap({ state: "open", runs: [{ id: "1", name: "ci", bucket: "failed", url: "u", workflowRunId: "123" }, { id: "2", name: "b", bucket: "failed", url: "u", workflowRunId: "x1" }] });
  assert.equal(p?.runs[0].workflowRunId, "123");
  assert.equal(p?.runs[1].workflowRunId, undefined);
  const dir = trackedTmp("pf-rerun-");
  fs.mkdirSync(path.dirname(trackedStateFile(dir)), { recursive: true });
  fs.writeFileSync(trackedStateFile(dir), JSON.stringify({ v: 1, trackedAt: 9000, prs: { [storeKey("acme/app", 7)]: { repo: "acme/app", number: 7, at: 10000, okAt: 9000, snap: { state: "open", mergeable: "mergeable", head: A, base: "main", updatedAt: "t1", runs: [{ id: "1", name: "ci", bucket: "failed", url: "u", workflowRunId: "123" }] } } } }));
  clearStoreCache();
  const r = readStoreEntry(dir, K, 10000, true);
  assert.equal(r.kind === "entry" && r.snap.runs[0].workflowRunId, "123");
});
