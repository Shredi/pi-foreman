// Exhaustive walk for the review gates (skill: .agents/skills/verifying-review-gates). EVERY order of the events build / builder launch / builder end / PASS / FAIL (per checkout),
// checkout deleted, mark V, tier rise (trivial -> standard), dialog answer and session restart, up to a stated depth over two checkouts (no random sample), drives the real pure entry
// points (gatesRevise, gatesVerdict, goneDropped, vAccepts, standsFor, combined, planLedgerCall, withVItem and, through a temp agent dir, ChildBlocked) and a model written from the events
// alone is the oracle. After every step:
//   A. the finish verdict (combined of the gates that are not dropped) is a PASS iff every kept checkout stands (a PASS with no work since), and one exists;
//      a gone checkout is dropped exactly when its directory no longer exists and its entry does not stand (D189b); a standing PASS of a removed checkout is kept (D361)
//   B. `mark V` is accepted iff a counted PASS exists in a kept checkout and no kept checkout's last review failed (later revisions do not reopen V); the mark event closes the V line when it is accepted
//   E. a reviewer launch in an existing checkout is refused as a repeat iff that checkout stands and `mark V` is accepted; so while `mark V` is refused no launch is (D203, never both refused)
//   D. the ledger holds one V line once the tier rose above trivial and none before (D164: withVItem appends once, also after V was closed), and a closed V stays closed
//   F. (ledger finish-stale-checkouts) the finish view also leaves out a settled checkout (git says: clean, state already in the default branch; the walk's `settle` event
//      makes that fact true until the next build or FAIL there): an entry that does not stand and whose last verdict is not FAIL. A standing or FAIL entry stays, so
//      leaving checkouts out never finishes a session with no standing PASS. `mark V` and the launch refusal read the gates without this view.
//   G. (ledger worktree-containment) the finish view then leaves out a covered checkout (git says: clean, HEAD inside the PASS head recorded for another checkout; the walk's `cover` event makes that fact true
//      until the next build or FAIL there): an entry that does not stand, whose last verdict is not FAIL, and only while another kept entry stands. A standing or FAIL entry stays; a finish still needs a standing PASS.
//   C. (dialog episodes of childblocked.ts) the ended-episode words say "answered" only with an answer at or after the episode start, and a restart wins over any answer (D159); the walk
//      checks them after every answer or restart event, with and without an answer older than the episode, and a second test sweeps every order of up to 3 of them on their own.
// Env: FOREMAN_REVIEW_GEN_DEPTH (default 5): the walk depth; a larger value is the opt-in sweep (about 17x the cases per step).
import assert from "node:assert/strict";
import { test } from "node:test";
import { combined, gatesRevise, gatesVerdict, goneDropped, settledDropped, coveredDropped, stands as gateStands, standsFor, vAccepts, type ReviewGates } from "../reviewgates.ts";
import { planLedgerCall, withVItem } from "../ledgercall.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ChildBlocked } from "../childblocked.ts";
import { liveDir } from "../livestate.ts";
import { writeRegistry } from "../session.ts";

export type Op = "build" | "launch" | "end" | "pass" | "fail" | "delete" | "markV" | "tier" | "answer" | "restart" | "settle" | "cover";
export type Ev = { op: Op; k: number };
const KEYS = ["/w/c0", "/w/c1", "/w/c2"];
const OPS: Op[] = ["build", "pass", "fail", "delete", "launch", "end", "settle", "cover", "markV", "tier", "answer", "restart"];
const PER_CHECKOUT = new Set<Op>(["build", "pass", "fail", "delete", "launch", "end", "settle", "cover"]);
const LEDGER0 = "# LEDGER t\nTier: trivial\n\n- [ ] 1. a\n";

export type Words = "answered" | "restart" | "none";
/** `stale`: the child had given an answer before the episode began; `events`: what happened inside the episode, in order. */
export interface Scenario { stale: boolean; events: readonly ("answer" | "restart")[] }

/** The entry points under test; the self-test hands in broken ones. */
export interface Impl {
  revise: typeof gatesRevise;
  verdict: typeof gatesVerdict;
  drop: typeof goneDropped;
  /** The finish view's second step: the settled checkouts (the fact `settled`) left out of the gates that remain after `drop`. */
  settle: typeof settledDropped;
  /** The finish view's third step: the checkouts the fact `covered` (clean, HEAD inside the recorded PASS head of a standing other entry; the walk's fact names the first such entry) names, left out of what remains after `settle`. */
  cover: typeof coveredDropped;
  /** The reviewer-launch repeat refusal in the checkout `key` (index.ts: stands there and `mark V` would be accepted over the live gates). */
  launchRefused: (gates: ReviewGates, key: string, exists: (dir: string) => boolean) => boolean;
  mark: (gate: ReturnType<typeof combined>) => boolean;
  withV: typeof withVItem;
  words: (s: Scenario) => Words;
}

interface M { last: "pass" | "fail" | null; revised: boolean; hasPass: boolean }
/** The walk state: the real code's values (gates, ledger text) beside the model's (what the events alone say they must be). */
interface S {
  gates: ReviewGates;
  ledger: string;
  model: ReadonlyMap<string, M>;
  gone: ReadonlySet<string>;
  settled: ReadonlySet<string>; // checkouts git calls settled (clean, in the default branch): set by a settle event, cleared by a build or FAIL there
  covered: ReadonlySet<string>; // checkouts git calls covered (clean, HEAD inside the PASS head recorded for another checkout): set by a cover event, cleared by a build or FAIL there
  running: ReadonlyMap<string, number>; // builder runs launched and not ended, per checkout
  now: number;
  tierUp: boolean;
  vClosed: boolean;
  dialog: readonly ("answer" | "restart")[];
}
const START: S = { gates: {}, ledger: LEDGER0, model: new Map(), gone: new Set(), settled: new Set(), covered: new Set(), running: new Map(), now: 0, tierUp: false, vClosed: false, dialog: [] };
export interface Seen { dropped: boolean; settled: boolean; covered: boolean; finish: boolean; accepted: boolean; refused: boolean; vAppended: boolean; vClosed: boolean }

/** The model: the events alone, no gate code. */
const wantWords = (s: Scenario): Words => (s.events.includes("restart") ? "restart" : s.events.includes("answer") ? "answered" : "none");

/** One event applied to the real code and the model; the new state, or the first rule it breaks, plus what the step reached. */
export function step(s: S, ev: Ev, impl: Impl, words: Map<string, [Words, Words]> = new Map()): { s: S; err: string | null; seen: Seen } {
  const key = KEYS[ev.k];
  const now = s.now + 1;
  let { gates, ledger, tierUp, vClosed, dialog } = s;
  const model = new Map(s.model);
  const gone = new Set(s.gone);
  const fact = new Set(s.settled);
  const cov = new Set(s.covered);
  const running = new Map(s.running);
  let dialogEvent = false;
  if (ev.op === "delete") gone.add(key);
  else if (ev.op === "end") {
    if (running.get(key)) { // an end needs a launch
      running.set(key, running.get(key)! - 1);
      // a builder end changes no gate (D189b: no build time is kept any more)
    }
  } else if (ev.op === "settle") {
    if (!gone.has(key)) fact.add(key);
  } else if (ev.op === "cover") {
    if (!gone.has(key)) cov.add(key);
  } else if (ev.op === "tier") {
    tierUp = true;
    ledger = impl.withV(ledger) ?? ledger;
  } else if (ev.op === "answer" || ev.op === "restart") {
    dialog = [...dialog, ev.op];
    dialogEvent = true;
  } else if (ev.op === "markV") {
    // handled below, once the kept checkouts are known
  } else if (gone.has(key)) {
    // nothing builds or is reviewed in a deleted checkout
  } else if (ev.op === "build" || ev.op === "launch") {
    if (ev.op === "launch") running.set(key, (running.get(key) ?? 0) + 1);
    fact.delete(key);
    cov.delete(key);
    gates = impl.revise(gates, key);
    const m = model.get(key) ?? { last: null, revised: false, hasPass: false };
    model.set(key, { ...m, revised: true });
  } else {
    gates = impl.verdict(gates, [key], [ev.op], now, `run${now}`);
    if (ev.op === "fail") { fact.delete(key); cov.delete(key); }
    const m = model.get(key) ?? { last: null, revised: false, hasPass: false };
    model.set(key, ev.op === "pass" ? { ...m, last: "pass", revised: false, hasPass: true } : { ...m, last: "fail", revised: false });
  }
  // expected: which entries are dropped, and the finish verdict and V over the rest
  const stands = (m: M): boolean => m.last === "pass" && !m.revised;
  const dropped = new Set([...model].filter(([k, m]) => gone.has(k) && !stands(m)).map(([k]) => k));
  const kept = [...model].filter(([k]) => !dropped.has(k)).map(([, m]) => m);
  const wantSettled = [...model].filter(([k, m]) => !dropped.has(k) && fact.has(k) && !stands(m) && m.last !== "fail").map(([k]) => k);
  const afterSettle = [...model].filter(([k]) => !dropped.has(k) && !wantSettled.includes(k));
  const wantCovered = afterSettle.filter(([k, m]) => cov.has(k) && !stands(m) && m.last !== "fail" && afterSettle.some(([k2, m2]) => k2 !== k && !gone.has(k2) && stands(m2))).map(([k]) => k);
  const view = afterSettle.filter(([k]) => !wantCovered.includes(k)).map(([, m]) => m);
  const wantFinish = view.length > 0 && view.every(stands);
  const wantV = kept.some((m) => m.hasPass) && !kept.some((m) => m.last === "fail");
  const exists = (d: string): boolean => !gone.has(d);
  const r = impl.drop(gates, exists);
  const got = new Set(r.dropped);
  const c = combined(r.gates);
  const accepted = impl.mark(c);
  const sr = impl.settle(r.gates, (k) => fact.has(k));
  const coverer = (k: string): string | null => (cov.has(k) ? (Object.entries(sr.gates).find(([k2, e]) => k2 !== k && gateStands(e) && !gone.has(k2))?.[0] ?? null) : null); // the real fact names a standing other entry whose PASS head holds the checkout
  const cr = impl.cover(sr.gates, coverer);
  const cf = combined(cr.gates);
  const gotFinish = cf.last === "pass" && !cf.revised;
  const vLine = /^- \[ \] V\./m.test(ledger);
  if (ev.op === "markV" && accepted && vLine) { // the ledger script closes the line; the model closes it when the rule allows
    ledger = ledger.replace("- [ ] V.", "- [x] V.");
    vClosed = true;
  }
  const seen: Seen = { dropped: r.dropped.length > 0, settled: sr.settled.length > 0, covered: cr.covered.length > 0, finish: gotFinish, accepted, refused: !accepted, vAppended: tierUp && /V\./.test(ledger), vClosed };
  const next: S = { gates, ledger, model, gone, settled: fact, covered: cov, running, now, tierUp, vClosed, dialog };
  const where = `after ${ev.op}${PER_CHECKOUT.has(ev.op) ? ` c${ev.k}` : ""}`;
  const fail = (msg: string) => ({ s: next, err: `${where}: ${msg}`, seen });
  if (got.size !== dropped.size || [...dropped].some((d) => !got.has(d))) return fail(`dropped [${[...got].join(",")}], want [${[...dropped].join(",")}]`);
  if (sr.settled.length !== wantSettled.length || sr.settled.some((k) => !wantSettled.includes(k))) return fail(`settled [${sr.settled.join(",")}], want [${wantSettled.join(",")}]`);
  if (cr.covered.length !== wantCovered.length || cr.covered.some(([k]) => !wantCovered.includes(k))) return fail(`covered [${cr.covered.map(([k]) => k).join(",")}], want [${wantCovered.join(",")}]`);
  if (gotFinish !== wantFinish) return fail(`finish verdict ${gotFinish ? "pass" : "open"}, want ${wantFinish ? "pass" : "open"}`);
  if (accepted !== wantV) return fail(`mark V ${wantV ? "refused" : "accepted"}, want ${wantV ? "accepted" : "refused"}`);
  for (const [k, m] of model) {
    if (gone.has(k)) continue;
    const refused = impl.launchRefused(gates, k, exists);
    if (refused !== (stands(m) && wantV)) return fail(`review launch in ${k} ${refused ? "refused" : "allowed"}, want ${stands(m) && wantV ? "refused" : "allowed"}`);
    if (refused && !accepted) return fail(`mark V and a review launch in ${k} are both refused`);
  }
  const vLines = (ledger.match(/^- \[.\] V\./gm) ?? []).length;
  if (vLines !== (tierUp ? 1 : 0)) return fail(`${vLines} V lines in the ledger, want ${tierUp ? 1 : 0}`);
  if (vClosed !== /^- \[x\] V\./m.test(ledger)) return fail(`V ${vClosed ? "closed" : "open"} by the model, the ledger says otherwise`);
  if (dialogEvent) {
    for (const stale of [false, true]) {
      const sc: Scenario = { stale, events: dialog };
      const id = `${stale}:${dialog.join(",")}`;
      if (!words.has(id)) words.set(id, [impl.words(sc), wantWords(sc)]);
      const [g, w] = words.get(id)!;
      if (g !== w) return fail(`dialog (older answer: ${stale}; ${dialog.join(", ")}): said ${g}, want ${w}`);
    }
  }
  return { s: next, err: null, seen };
}

const none: Seen = { dropped: false, settled: false, covered: false, finish: false, accepted: false, refused: false, vAppended: false, vClosed: false };

/** A sequence of events from the start: the first broken rule, or null. */
export function replay(events: readonly Ev[], impl: Impl): string | null {
  let s = START;
  const words = new Map<string, [Words, Words]>();
  for (const [i, ev] of events.entries()) {
    const r = step(s, ev, impl, words);
    if (r.err !== null) return `step ${i + 1} ${r.err}`;
    s = r.s;
  }
  return null;
}

/** The shortest failing sequence: drop one event at a time while it still fails, to a fixed point. */
export function shrink(events: readonly Ev[], impl: Impl): Ev[] {
  for (let i = 0; i < events.length; i++) {
    const shorter = events.filter((_, j) => j !== i);
    if (shorter.length > 0 && replay(shorter, impl) !== null) return shrink(shorter, impl);
  }
  return [...events];
}

const alphabet = (checkouts: number): Ev[] => OPS.flatMap((op) => (PER_CHECKOUT.has(op) ? KEYS.slice(0, checkouts).map((_, k): Ev => ({ op, k })) : [{ op, k: 0 }]));
const show = (evs: readonly Ev[]): string => evs.map((e) => (PER_CHECKOUT.has(e.op) ? `${e.op} c${e.k}` : e.op)).join("; ");

/** Every sequence of 1 to `depth` events, depth first, each prefix checked once (a failing prefix is not extended). `onStep` sees every step. */
export function walk(impl: Impl, depth: number, onStep: (seen: Seen) => void = () => {}, checkouts = 2): { cases: number; failures: string[] } {
  const failures: string[] = [];
  const events = alphabet(checkouts);
  let cases = 0;
  const words = new Map<string, [Words, Words]>(); // the real ChildBlocked, once per distinct dialog
  const go = (s: S, path: Ev[]): void => {
    if (path.length === depth || failures.length >= 3) return;
    for (const ev of events) {
      const r = step(s, ev, impl, words);
      cases += 1;
      onStep(r.seen);
      const here = [...path, ev];
      if (r.err !== null) {
        const small = shrink(here, impl);
        failures.push(`${show(small)}: ${replay(small, impl)}\nrerun: node scripts/foreman_test_run.mjs --targeted extensions/core-adapter/test/review-gates-generator.test.ts`);
        if (failures.length >= 3) return;
        continue;
      }
      go(r.s, here);
    }
  };
  go(START, []);
  return { cases, failures };
}

/** The entry points as the product has them. */
export const REAL: Impl = {
  revise: gatesRevise,
  verdict: gatesVerdict,
  drop: goneDropped,
  settle: settledDropped,
  cover: coveredDropped,
  launchRefused: (gates, key, exists) => standsFor(gates, [key]) && vAccepts(goneDropped(gates, exists).gates),
  mark: (gate) => !("error" in planLedgerCall({ action: "mark", items: ["V"] }, { gate })),
  withV: withVItem,
  words: (s) => realWords(s),
};

const DEPTH = Number(process.env.FOREMAN_REVIEW_GEN_DEPTH ?? "5");

test(`A, B, C, D: the finish verdict, \`mark V\`, the ledger V line and the dialog words follow the model after every step, over every order of up to ${DEPTH} events in 2 checkouts`, () => {
  const t0 = Date.now();
  const r = walk(REAL, DEPTH);
  console.log(`review gates walk: depth ${DEPTH}, ${r.cases} steps checked, ${Date.now() - t0} ms`);
  assert.deepEqual(r.failures, []);
});

test("A, B, C, D over every order of up to 4 events in 3 checkouts", () => {
  const t0 = Date.now();
  const r = walk(REAL, 4, () => {}, 3);
  console.log(`review gates walk: 3 checkouts, depth 4, ${r.cases} steps checked, ${Date.now() - t0} ms`);
  assert.deepEqual(r.failures, []);
});

test("self-check: the walk reaches each outcome (a dropped checkout, a settled checkout, a covered checkout, a finish pass, V accepted and refused, V appended by the tier rise, V closed)", () => {
  const total = { ...none };
  walk(REAL, 4, (s) => {
    for (const k of Object.keys(total) as (keyof Seen)[]) total[k] ||= s[k];
  });
  assert.ok(Object.values(total).every(Boolean), JSON.stringify(total));
});

test("self-test: broken rules are each reported with a shrunk case: a drop that never drops, a drop that keeps a failed entry, a drop that also drops a standing PASS (D361), a V rule that reads only the last verdict, a launch refusal that ignores V (the old rule), a V line appended on every tier rise, the old dialog words, a settle that leaves out a FAIL entry, a cover that leaves out a FAIL or a standing-less entry", () => {
  const neverDrops: Impl = { ...REAL, drop: (g) => ({ gates: g, dropped: [] }) };
  const keepsFailed: Impl = { ...REAL, drop: (g, exists) => { const r = goneDropped(g, exists); return { gates: { ...r.gates, ...Object.fromEntries(r.dropped.filter((d) => g[d].last === "fail").map((d) => [d, g[d]])) }, dropped: r.dropped.filter((d) => g[d].last !== "fail") }; } };
  const dropsStanding: Impl = { ...REAL, drop: (g, exists) => ({ gates: Object.fromEntries(Object.entries(g).filter(([k]) => k === "" || exists(k))), dropped: Object.keys(g).filter((k) => k !== "" && !exists(k)) }) }; // the old rule: a gone standing PASS dropped too (D361)
  const lastOnly: Impl = { ...REAL, mark: (gate) => gate.last === "pass" };
  const launchIgnoresV: Impl = { ...REAL, launchRefused: (g, key) => standsFor(g, [key]) }; // the old rule: both can be refused at once
  const vTwice: Impl = { ...REAL, withV: (file) => `${file}- [ ] V. fresh-eyes verification passed\n` }; // no check for an existing V line
  const oldWords: Impl = { ...REAL, words: (sc) => (sc.stale || sc.events.includes("answer") ? "answered" : sc.events.includes("restart") ? "restart" : "none") };
  const settlesFail: Impl = { ...REAL, settle: (g, f) => ({ gates: Object.fromEntries(Object.entries(g).filter(([k]) => !f(k))), settled: Object.keys(g).filter((k) => f(k)) }) }; // settles every entry the fact names, a FAIL included
  const coversFail: Impl = { ...REAL, cover: (g, f) => { const out = Object.keys(g).filter((k) => k !== "" && f(k) !== null); return { gates: Object.fromEntries(Object.entries(g).filter(([k]) => !out.includes(k))), covered: out.map((k) => [k, f(k)!] as [string, string]) }; } }; // covers every entry the fact names, a FAIL or standing one included
  for (const broken of [neverDrops, keepsFailed, dropsStanding, lastOnly, launchIgnoresV, vTwice, oldWords, settlesFail, coversFail]) {
    const found = walk(broken, 4).failures;
    assert.ok(found.length > 0 && /rerun: node scripts\/foreman_test_run/.test(found[0]));
    assert.ok(found[0].split("\n")[0].split(": ")[0].split("; ").length <= 5, found[0]);
  }
});

// ---- C: the words of an ended dialog episode (childblocked.ts) ----
const MIN = 60_000;
const T0 = Date.parse("2026-11-20T08:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();
export interface EndedImpl { words: (s: Scenario) => Words }

/** The real ChildBlocked: an episode starting at T0 is announced, the live file then shows the scenario's last answer and last start, and the next tick ends it. */
function realWords(s: Scenario): Words {
  const agentDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gen-c-")));
  try {
    let now = T0 - 30 * MIN; // the watcher started before the stale answer, so that answer is not seeded away
    const sent: string[] = [];
    const cb = new ChildBlocked({ agentDir, sessionId: "parent-sess", opener: () => "fm-parent", seconds: () => 600, send: (text) => sent.push(text), now: () => now });
    const handoff = path.join(agentDir, "pi-foreman", "handoffs", "20261120-080000-job");
    fs.mkdirSync(handoff, { recursive: true });
    fs.writeFileSync(path.join(handoff, "live.json"), JSON.stringify({ intercomId: "fm-job-1", piSessionId: "child-sess" }));
    writeRegistry(agentDir, { version: 1, sessions: [{ label: "job", child: "fm-job-1", parent: "fm-parent", handoff, status: "open" }] });
    const live = (f: Record<string, unknown>): void => {
      fs.mkdirSync(liveDir(agentDir), { recursive: true });
      fs.writeFileSync(path.join(liveDir(agentDir), "child-sess.json"), JSON.stringify({ heartbeatAt: iso(now), startedAt: iso(T0 - MIN), ...f }));
    };
    now = T0 + 11 * MIN;
    live({ blockedOn: "owner", blockedKind: "approval", ownerBlockedSince: iso(T0) });
    cb.tick();
    now += MIN;
    const at = (i: number): number => T0 + (i + 1) * MIN;
    const answers = s.events.flatMap((e, i) => (e === "answer" ? [at(i)] : []));
    const restarts = s.events.flatMap((e, i) => (e === "restart" ? [at(i)] : []));
    const lastAnswer = answers.at(-1) ?? (s.stale ? T0 - 5 * MIN : undefined);
    live({ ...(lastAnswer !== undefined ? { lastCheckpoint: { decision: "approve", at: iso(lastAnswer) } } : {}), ...(restarts.length ? { startedAt: iso(restarts.at(-1)!) } : {}) });
    cb.tick();
    const text = sent[1] ?? "";
    return /was answered/.test(text) ? "answered" : /restart/.test(text) ? "restart" : "none";
  } finally {
    fs.rmSync(agentDir, { recursive: true, force: true });
  }
}
const REAL_C: EndedImpl = { words: realWords };

export function scenarios(): Scenario[] {
  const out: Scenario[] = [];
  let layer: ("answer" | "restart")[][] = [[]];
  for (let d = 0; d <= 3; d++) {
    for (const events of layer) for (const stale of [false, true]) out.push({ stale, events });
    layer = layer.flatMap((e) => (["answer", "restart"] as const).map((x) => [...e, x]));
  }
  return out;
}

export function failuresC(impl: EndedImpl): string[] {
  return scenarios().flatMap((sc) => {
    const got = impl.words(sc);
    return got === wantWords(sc) ? [] : [`stale answer: ${sc.stale}; episode: ${sc.events.join(", ") || "nothing"}: said ${got}, want ${wantWords(sc)}`];
  });
}

test("C: the ended-episode words follow the model for every order of answers and restarts, with and without an older answer", () => {
  assert.deepEqual(failuresC(REAL_C), []);
});

test("C self-check: the scenarios reach each wording", () => {
  const seen = new Set(scenarios().map(wantWords));
  assert.deepEqual([...seen].sort(), ["answered", "none", "restart"]);
});

test("C self-test: the old order (any stored answer says answered, a restart only without one) is reported", () => {
  const legacy: EndedImpl = { words: (sc) => (sc.stale || sc.events.includes("answer") ? "answered" : sc.events.includes("restart") ? "restart" : "none") };
  const found = failuresC(legacy);
  assert.ok(found.some((f) => /stale answer: true; episode: restart: said answered, want restart/.test(f)), found.join("\n"));
});
