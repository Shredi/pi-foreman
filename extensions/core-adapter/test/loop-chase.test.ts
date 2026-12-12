// Loop guard, chase rule (reviewloop.ts chaseKeysOf / chaseVerdict / chaseOf, index.ts chaseCheck): a code FAIL whose predecessor in the same checkout also failed
// on a `defect` finding with the same file and fault class stops the loop with [review_loop]. Pure parts first, then the adapter over real worktrees (_hsrig.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { CEREMONY_ENTRY, buildCeremonyState, emptyCeremonyState, latestCeremonyState } from "../planstate.ts";
import { HighStakes, hsStateOfEntry } from "../highstakes.ts";
import { reviewsOfEntry } from "../reviews.ts";
import type { ReviewRecord } from "../reviews.ts";
import { chaseKeysOf, chaseOf, chaseVerdict, loopRefusal, loopRefusalParented, type ChaseEntry, type LoopStop } from "../reviewloop.ts";
import type { VerdictFinding } from "../verdict.ts";
import type { RecSpec } from "./_verdict-rig.ts";
import { type Rig, commitIn, endRecord, launch, setup, tick, traces, worktree } from "./_hsrig.ts";

let texts = 0;
/** A defect finding; every one has a text of its own, so the repeat and stalled rules (keyed on text) never fire here. */
const def = (file: string | undefined, cls: string | undefined, text = `case ${++texts}`): VerdictFinding => ({ kind: "defect", text, ...(file ? { file } : {}), ...(cls ? { class: cls } : {}) });
const fail = (...findings: VerdictFinding[]): RecSpec => ({ verdict: "fail", findings });

// ------------------------------------------------------------------ pure parts

test("chaseKeysOf: one key per defect with file and class; line, text and advice kinds do not count; sorted and unique", () => {
  const keys = chaseKeysOf([def("b.ts", "race", "one"), def("b.ts", "race", "two"), def("a.ts", "other"), def("c.ts", undefined), def(undefined, "race"), { kind: "now", text: "n", file: "d.ts", class: "race" }, { ...def("e.ts", "auth"), line: 7 }], "/repo");
  assert.deepEqual(keys, ["fc:a.ts:other", "fc:b.ts:race", "fc:e.ts:auth"]);
});

test("chaseKeysOf: ./x, x and <cwd>/x are one key; separators, repeated slashes and drive letters are normalized; a sibling prefix is not inside", () => {
  const same = ["./src/x.ts", "src/x.ts", "/repo/src/x.ts", "src\\x.ts", "/repo//src/x.ts", "/repo/src/x.ts/"].map((f) => chaseKeysOf([def(f, "race")], "/repo/")[0]);
  assert.deepEqual([...new Set(same)], ["fc:src/x.ts:race"]);
  assert.deepEqual(chaseKeysOf([def("C:\\Repo\\src\\x.ts", "race")], "c:/Repo"), ["fc:src/x.ts:race"]);
  assert.deepEqual(chaseKeysOf([def("/repo-x/src/x.ts", "race")], "/repo"), ["fc:/repo-x/src/x.ts:race"], "an absolute path outside keeps its normalized form");
});

test("chaseVerdict: both FAIL with a shared key give the shared keys; a PASS, no keys or no overlap give null", () => {
  const f = (chase?: string[]) => ({ verdict: "fail" as const, ...(chase ? { chase } : {}) });
  assert.deepEqual(chaseVerdict(f(["a", "b"]), f(["b", "c"])), ["b"]);
  assert.equal(chaseVerdict(f(["a"]), f(["b"])), null);
  assert.equal(chaseVerdict(f(["a"]), f()), null);
  assert.equal(chaseVerdict(f(), f(["a"])), null);
  assert.equal(chaseVerdict({ verdict: "pass", chase: ["a"] }, f(["a"])), null);
  assert.equal(chaseVerdict(null, f(["a"])), null);
  assert.equal(chaseVerdict(f(["a"]), { verdict: "pass", chase: ["a"] }), null);
});

test("chaseOf: record order by seq, same checkout, a PASS or a round without checkout between breaks it", () => {
  const A = "/w/a";
  const f = (seq: number | undefined, cwd: string | undefined, chase: string[] = ["k"], verdict: "pass" | "fail" = "fail"): ChaseEntry => ({ verdict, chase, ...(seq ? { seq } : {}), ...(cwd ? { cwd } : {}) });
  const p = f(1, A), c = f(2, A);
  assert.deepEqual(chaseOf([p, c], c), ["k"]);
  assert.deepEqual(chaseOf([c, p], c), ["k"], "list order does not matter, seq does");
  const other = f(2, "/w/b");
  assert.equal(chaseOf([p, other, f(3, A)], p), null, "the first round has no predecessor");
  const cur = f(3, A);
  assert.deepEqual(chaseOf([p, other, cur], cur), ["k"], "another checkout in between is skipped");
  assert.equal(chaseOf([p, f(2, A, [], "pass"), cur], cur), null, "a PASS in the checkout restarts");
  assert.equal(chaseOf([p, f(2, undefined), cur], cur), null, "a round without checkout breaks the pairing");
  assert.equal(chaseOf([p, f(2, A, ["x"]), cur], cur), null, "the round before must share a key");
  const none = f(3, undefined);
  assert.equal(chaseOf([p, none], none), null, "a current round without checkout never chases");
  const old = f(undefined, A);
  const cur2 = f(1, A);
  assert.deepEqual(chaseOf([cur2, old], cur2), ["k"], "a round without seq sorts first");
});

const STOP: LoopStop = { rule: "chase", kind: "code", sig: ["fc:src/x.ts:race"] };
const ASKED = /\(1\) reshape or drop the rule that keeps breaking, \(2\) probe the whole input class at once and say what was probed, \(3\) ask /;

test("refusal texts of a chase name the keys and the three ways on, in the plain and both parented variants; the lift sentences stay", () => {
  const plain = loopRefusal(STOP);
  assert.match(plain, /failed on the same file and fault class \(fc:src\/x\.ts:race\)/);
  assert.match(plain, ASKED);
  assert.match(plain, /ask the user with ask_user_question \(an answer lifts this stop\) or wait for a new prompt\. A parent brief, or a \/ceremony tier change, also lifts this; a review with occasion second-opinion is still allowed\.$/);
  const byFile = loopRefusalParented(STOP, true);
  assert.match(byFile, ASKED);
  assert.match(byFile, /ask the parent by file/);
  assert.match(byFile, /the parent's brief answers it and lifts this stop; a ruling-<n>\.md does not\./);
  const local = loopRefusalParented(STOP);
  assert.match(local, ASKED);
  assert.match(local, /ask the parent in an intercom message/);
  assert.match(local, /report the open findings to the parent in an intercom message whose first line starts with Question/);
  for (const t of [plain, byFile, local]) assert.doesNotMatch(t, /no new finding and no change/);
});

test("persistence: chase and seq of a review record and a high-stakes run, and a chase stop, load back; bad values are dropped", () => {
  const rec: ReviewRecord = { role: "reviewer", verdict: "fail", head: null, kind: "code", chase: ["fc:a:race"], seq: 3 };
  const entry = buildCeremonyState({ plan: null, lineages: [], planPhase: false, reviews: [rec], loopStop: STOP });
  const loaded = latestCeremonyState([{ type: "custom", customType: CEREMONY_ENTRY, data: JSON.parse(JSON.stringify(entry)) }]);
  assert.deepEqual(loaded?.reviews[0].chase, ["fc:a:race"]);
  assert.equal(loaded?.reviews[0].seq, 3);
  assert.deepEqual(loaded?.loopStop, STOP);
  const bad = reviewsOfEntry([{ role: "r", verdict: "fail", head: null, chase: [1], seq: 0 }, { role: "r", verdict: "fail", head: null, chase: Array.from({ length: 150 }, (_, i) => `k${i}`), seq: 2.5 }]);
  assert.equal(bad[0].chase, undefined);
  assert.equal(bad[0].seq, undefined);
  assert.equal(bad[1].chase?.length, 100);
  assert.equal(bad[1].seq, undefined);
  const hs = new HighStakes();
  hs.fire(["design"]);
  hs.recordFail("/w/a", "a".repeat(40), "f", { repoKey: null, gateKey: null, failAt: 1 });
  hs.tagRound("/w/a", { seq: 4, chase: ["fc:a:race"] });
  const back = hsStateOfEntry(JSON.parse(JSON.stringify(hs.state())));
  assert.deepEqual(back?.runs[0].chase, ["fc:a:race"]);
  assert.equal(back?.runs[0].seq, 4);
  const badRun = hsStateOfEntry({ fired: null, runIds: [], runs: [{ verdict: "fail", head: null, cwd: "/w/a", chase: [2], seq: -1 }], bases: {} });
  assert.equal(badRun?.runs[0].chase, undefined);
  assert.equal(badRun?.runs[0].seq, undefined);
  assert.equal(emptyCeremonyState().loopStop, undefined);
});

// ------------------------------------------------------------------ adapter

/** A session with two worktrees A and B (a tagged high-stakes review is due). */
async function rig(t: Parameters<typeof setup>[0]) {
  const s = await setup(t);
  s.w.state.answer = "allow once";
  const A = worktree(s.w, "wta");
  const B = worktree(s.w, "wtb");
  commitIn(A, "src/a/x.ts");
  commitIn(B, "src/b/y.ts");
  const b = await launch(s.a, "builder", "build the widget", { cwd: A, size: { files: ["src/a/x.ts"] }, risk: ["design"] });
  assert.equal(b.blocked, null, String(b.blocked));
  const pass = await launch(s.a, "reviewer", "[pre-pr] review the branch", { cwd: A });
  await endRecord(s.a, pass, "reviewer", { verdict: "pass" }, A); // a normal PASS stands: a high-stakes review may follow
  return { ...s, A, B };
}
/** A normal review in `cwd` with the record `spec`. */
async function review(a: Rig, cwd: string, spec: RecSpec): Promise<void> {
  const s = await launch(a, "reviewer", "[pre-pr] review the change", { cwd });
  assert.equal(s.blocked, null, String(s.blocked));
  await endRecord(a, s, "reviewer", spec, cwd);
}
/** A high-stakes review in `cwd` with the record `spec`. */
async function hs(a: Rig, cwd: string, spec: RecSpec): Promise<void> {
  const s = await launch(a, "reviewer", "[high-stakes] review the whole change", { cwd });
  assert.equal(s.blocked, null, String(s.blocked));
  await endRecord(a, s, "reviewer", spec, cwd);
}
const chases = async (w: Parameters<typeof traces>[0]) => (await traces(w, "review_loop")).filter((e) => e.rule === "chase");
const settled = async () => tick(100);
const stopped = async (a: Rig): Promise<boolean> => /\[review_loop\]/.test((await launch(a, "builder", "more work")).blocked ?? "");

test("two FAILs in one checkout on the same file and class stop the loop; the trace carries rule chase and the refusal names the key", async (t) => {
  const { w, a, A } = await rig(t);
  await review(a, A, fail(def("src/a/x.ts", "race", "first case")));
  await settled();
  assert.equal(await stopped(a), false);
  await review(a, A, fail(def(`${A}/src/a/x.ts`, "race", "another case")));
  await settled();
  const ev = await chases(w);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].kind, "code");
  const refusal = (await launch(a, "builder", "more work")).blocked ?? "";
  assert.match(refusal, /\[review_loop\].*fc:src\/a\/x\.ts:race/);
  assert.match(refusal, ASKED);
});

test("no stop: another checkout, a new file, a missing class or file, a PASS in between", async (t) => {
  const { w, a, A, B } = await rig(t);
  await review(a, A, fail(def("src/a/x.ts", "race")));
  await review(a, B, fail(def("src/a/x.ts", "race")));
  await review(a, A, fail(def("src/other.ts", "race"), def("src/a/x.ts", undefined)));
  await review(a, A, fail(def(undefined, "race")));
  await review(a, A, fail(def("src/a/x.ts", "race")));
  await review(a, A, { verdict: "pass" });
  await review(a, A, fail(def("src/a/x.ts", "race")));
  await settled();
  assert.equal((await chases(w)).length, 0);
  assert.equal(await stopped(a), false);
});

test("a fixed finding plus a finding in a new file is not a chase; a still-open one is", async (t) => {
  const { w, a, A } = await rig(t);
  await review(a, A, fail(def("src/a/x.ts", "race")));
  await review(a, A, fail(def("src/a/new.ts", "race")));
  await settled();
  assert.equal((await chases(w)).length, 0);
  await review(a, A, fail(def("src/a/new.ts", "race"), def("src/a/z.ts", "auth")));
  await settled();
  assert.equal((await chases(w)).length, 1);
});

test("a high-stakes FAIL then a normal FAIL in the same checkout stop the loop; the stop survives a reload", async (t) => {
  const { w, a, A } = await rig(t);
  await hs(a, A, fail(def("src/a/x.ts", "shell-injection")));
  await settled();
  assert.equal((await chases(w)).length, 0);
  await review(a, A, fail(def("./src/a/x.ts", "shell-injection", "other form")));
  await settled();
  assert.equal((await chases(w)).length, 1);
  assert.equal(await stopped(a), true);
  await a.down();
  const b = await w.adapter("reload");
  assert.match((await launch(b, "builder", "more work")).blocked ?? "", /\[review_loop\].*fc:src\/a\/x\.ts:shell-injection/);
});

test("a FAIL, a reload, then a FAIL on the same key stop the loop (the keys and the order are persisted)", async (t) => {
  const { w, a, A } = await rig(t);
  await review(a, A, fail(def("src/a/x.ts", "other")));
  await settled();
  await a.down();
  const b = await w.adapter("reload");
  await review(b, A, fail(def("src/a/x.ts", "other", "second")));
  await settled();
  assert.equal((await chases(w)).length, 1);
});

test("a high-stakes FAIL, then a normal PASS recorded before it, then a FAIL on the same key: no stop (record order)", async (t) => {
  const { w, a, A } = await rig(t);
  await review(a, A, fail(def("src/a/x.ts", "race")));
  await review(a, A, { verdict: "pass" });
  await hs(a, A, fail(def("src/a/x.ts", "race")));
  await settled();
  assert.equal((await chases(w)).length, 0, "the PASS before the hs FAIL restarts");
});

test("plan reviews never trip a chase", async (t) => {
  const { w, a } = await rig(t);
  const plan = { verdict: "fail" as const, findings: [def("plan.md", "other", "a")] };
  let ran = 0;
  for (const n of [1, 2, 3]) {
    const r = await a.reviewLaunch(`[plan-review] review .workflow/scratch/plan-widget.md round ${n}`);
    if (r.blocked) break; // a later round may meet the plan's own repeat stop; only the rule is judged below
    ran++;
    a.endRunRecord(r.id, { ...plan, findings: [def("plan.md", "other", `finding ${n}`)] });
    await settled();
  }
  assert.equal((await chases(w)).length, 0);
  const data = w.ceremonyEntries().at(-1)?.data as { reviews?: { kind?: string }[]; lineages?: { reviews?: number }[]; loopStop?: { rule?: string } } | undefined;
  assert.ok(ran >= 2, "at least two plan rounds ran");
  assert.ok((data?.reviews?.filter((x) => x.kind === "plan").length ?? 0) >= 2, "plan records of kind plan were recorded");
  assert.equal(data?.lineages?.[0]?.reviews, ran, "the plan lineage counts every round that ran");
  assert.notEqual(data?.loopStop?.rule, "chase");
});

test("a long fc: key is cut to 60 characters with … in the refusal, the stored key stays full", () => {
  const key = `fc:${"d/".repeat(40)}x.ts:race`;
  const stop: LoopStop = { rule: "chase", kind: "code", sig: [key] };
  assert.ok(loopRefusal(stop).includes(`${key.slice(0, 59)}…`));
  assert.ok(!loopRefusal(stop).includes(key));
  assert.equal(stop.sig[0], key);
});
