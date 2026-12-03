// D101: post-approval checks that wait for a gate are reported as waiting for the gate, not as missing; a truly missing expected check is still reported missing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EXPECT_BOUND_MS, PrWatches, expectStep } from "../prwatch.ts";
import type { ExpectInput, Run, StoreRead, Timers, WatchSnapshot } from "../prwatch.ts";
import type { PrKey } from "../prhost.ts";
import type { SafeOpOutcome } from "../safeops.ts";

const K: PrKey = { host: "github.com", repo: "acme/app", n: 7 };
const A = "a".repeat(40);
const SETTLE = 90_000;
const BOUND = EXPECT_BOUND_MS;
const OVERDUE = `expected checks not reported for ${A.slice(0, 7)} after 10 min; not counted as passed`;
const run = (name: string, bucket: Run["bucket"]): Run => ({ id: name, name, bucket, url: "u", expected: true });
const snap = (o: Partial<WatchSnapshot> = {}): WatchSnapshot => ({ state: "open", mergeable: "mergeable", head: A, base: "main", updatedAt: "t0", runs: [], required: null, comments: [], draft: false, mergeState: "clean", ...o });
const flush = () => new Promise((r) => setImmediate(r));

function harness(o: { child?: boolean; owned?: boolean; label?: boolean; start: WatchSnapshot }) {
  const fns: (() => void)[] = [];
  const timers: Timers = { set: (fn) => (fns.push(fn), fns.length), clear: () => {} };
  const sent: string[] = [];
  const drafts: boolean[] = [];
  const labels: boolean[] = [];
  const h = { read: { kind: "entry", snap: o.start, okAt: 1000 } as StoreRead, okAt: 1000, clock: 0 };
  const watches: PrWatches = new PrWatches({
    storeEntry: () => h.read,
    githubHosts: () => ({ hosts: ["github.com"] }),
    reviewFacts: () => "ok",
    draftFlow: () => true,
    draft: async (_k, _c, draft): Promise<SafeOpOutcome> => (drafts.push(draft), { kind: "ran", result: { ok: true } }),
    label: async (_k, _c, _l, on) => (labels.push(on), { kind: "ran", result: { changed: true } }),
    readyLabel: () => (o.label ? "ready" : ""),
    persist: () => {},
    cwd: () => "/work",
    child: () => o.child ?? false,
    send: (m) => void sent.push(m.content),
    idle: () => true,
    trace: () => {},
    intervalMs: () => 60_000,
    settleMs: () => SETTLE,
    now: () => h.clock,
    timers,
  });
  // one tick: the store entry changes (a new poll answer) and the clock moves to `at`
  const tick = async (s: WatchSnapshot, at: number) => {
    h.clock = at;
    h.okAt += 1000;
    h.read = { kind: "entry", snap: { ...s, updatedAt: `t${h.okAt}` }, okAt: h.okAt };
    fns.shift()?.();
    await flush();
    await flush();
  };
  watches.start(K, o.start, null, o.owned ?? false);
  return { watches, sent, drafts, labels, tick, h };
}

const finished = (sent: string[]): string[] => sent.filter((m) => m.includes("checks finished"));

test("expectStep: a missing name that is among the gate's waiting names is listed under facts.gate, and still vetoes", () => {
  const i: ExpectInput = { head: A, runs: [run("quick", "passed")], cut: false, draft: false, upgrade: false, baseline: { names: ["quick", "deploy", "slow"] }, gateWaiting: ["deploy"] };
  const r = expectStep(undefined, i, 0);
  assert.deepEqual(r.facts?.missing, ["deploy", "slow"]);
  assert.deepEqual(r.facts?.gate, ["deploy"]);
  assert.equal(expectStep(undefined, { ...i, gateWaiting: undefined }, 0).facts?.gate, undefined);
});

const flat = (sent: string[]): string => sent.join("\n");

test("a post-approval check waiting for the gate is reported as waiting for the gate, not as missing or not reported", async () => {
  const part = { runs: [run("quick", "passed")] };
  const x = harness({ start: snap({ ...part, expect: { missing: ["deploy"], gate: ["deploy"] } }) });
  await x.tick(snap({ ...part, expect: { missing: ["deploy"], gate: ["deploy"] } }), 0);
  await x.tick(snap({ ...part, expect: { missing: ["deploy"], gate: ["deploy"], overdue: true } }), BOUND);
  const all = flat(x.sent);
  assert.ok(all.includes("- waiting for gate: deploy"), all);
  assert.equal(all.includes("- not reported deploy"), false);
  assert.equal(all.includes("- missing deploy"), false);
  assert.equal(all.includes(OVERDUE), false);
  assert.deepEqual(finished(x.sent), [], "no pass is claimed while the check waits");
});

test("a truly missing expected check is still reported as not reported, next to the gate-waiting one", async () => {
  const part = { runs: [run("quick", "passed")] };
  const facts = { missing: ["deploy", "ci-build"], gate: ["deploy"] };
  const x = harness({ start: snap({ ...part, expect: facts }) });
  await x.tick(snap({ ...part, expect: facts }), 0);
  await x.tick(snap({ ...part, expect: { ...facts, overdue: true } }), BOUND);
  const all = flat(x.sent);
  assert.ok(all.includes(OVERDUE), all);
  assert.ok(all.includes("- not reported ci-build"));
  assert.equal(all.includes("- not reported deploy"), false);
  assert.ok(all.includes("- waiting for gate: deploy"));
});
