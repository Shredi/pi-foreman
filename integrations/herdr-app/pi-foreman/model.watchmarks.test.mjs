import test from "node:test";
import assert from "node:assert/strict";
import { mergeWatch, newKeys, nextSeen, normWatch, sessionsKey, radarKey, updateCleared, watchBases, watchEntries, watchMarks } from "./model.js";

const job = (key, over = {}) => ({ key, kind: "job", red: true, counted: true, t: null, ...over });
const prE = (key, over = {}) => ({ key, kind: "pr", red: true, counted: true, t: null, fill: "red", conflict: false, ...over });
const seenOf = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { t: null, red: true, last: 1, ...v }]));
const mark = (entries, seen, cleared = new Set()) => Object.fromEntries(watchMarks(entries, seen, cleared));

test("marks: no seen entry is new, with the reason of the kind of item", () => {
  const seen = seenOf({});
  assert.deepEqual(mark([job("j")], seen), { j: { tag: "new", why: "job failed" } });
  assert.deepEqual(mark([prE("a", { kind: "bot", red: false, counted: true, fill: "green" })], seen), { a: { tag: "new", why: "new bot PR" } });
  assert.deepEqual(mark([prE("b", { kind: "bot" })], seen), { b: { tag: "new", why: "new bot PR" } }, "also when its checks fail");
  assert.deepEqual(mark([prE("c")], seen), { c: { tag: "new", why: "checks failing" } });
  assert.deepEqual(mark([prE("d", { fill: "green", conflict: true })], seen), { d: { tag: "new", why: "conflict" } });
  assert.deepEqual(mark([job("j")], null), { j: { tag: "new", why: "job failed" } }, "no list yet");
});

test("marks: red, then green, then red again is changed (failed again / checks turned red)", () => {
  const seen = seenOf({ j: {}, p: {}, q: {} });
  const cleared = new Set(["j", "p", "q"]);
  assert.deepEqual(mark([job("j"), prE("p"), prE("q", { fill: "green", conflict: true })], seen, cleared), {
    j: { tag: "changed", why: "failed again" }, p: { tag: "changed", why: "checks turned red" }, q: { tag: "changed", why: "conflict" } });
});

test("marks: first seen as warn, run or info and red now is changed 'job failed' (not in cleared)", () => {
  assert.deepEqual(mark([job("j")], seenOf({ j: { red: false } })), { j: { tag: "changed", why: "job failed" } });
  assert.deepEqual(mark([prE("p")], seenOf({ p: { red: false } })), { p: { tag: "changed", why: "checks turned red" } });
});

test("marks: seen red and a newer time is changed 'failed again, newer run'", () => {
  assert.deepEqual(mark([job("j", { t: 20 })], seenOf({ j: { t: 10 } })), { j: { tag: "changed", why: "failed again, newer run" } });
});

test("marks: the first matching rule wins (cleared before a not-red seen entry before a newer time)", () => {
  assert.equal(mark([job("j", { t: 20 })], seenOf({ j: { t: 10 } }), new Set(["j"])).j.why, "failed again");
  assert.equal(mark([job("j", { t: 20 })], seenOf({ j: { t: 10, red: false } })).j.why, "job failed");
});

test("marks are exactly the keys of newKeys, over a mixed list", () => {
  const entries = [job("j1"), job("j2", { t: 5 }), job("j3", { t: 5 }), prE("p1"), prE("p2", { kind: "bot", red: false }), prE("p3", { red: false, counted: false }),
    { key: "i1", kind: "issue", red: false, counted: false, t: 50, src: "iss", note: "" }];
  const seen = seenOf({ j2: { t: 5 }, j3: { t: 1 }, p2: { red: false }, "src:iss": { t: 10, red: false } });
  const cleared = new Set(["p1"]);
  assert.deepEqual([...watchMarks(entries, seen, cleared).keys()].sort(), [...newKeys(entries, seen, cleared)].sort());
  assert.deepEqual([...newKeys(entries, seen, cleared)].sort(), ["i1", "j1", "j3", "p1"]);
});

test("cleared: a key absent from the seen list is dropped, a present one stays until a later open", () => {
  assert.deepEqual(updateCleared({ gone: 100, here: 100 }, { here: { red: true, last: 100 } }, [], 200), { here: 100 }, "gone for good");
  assert.deepEqual(updateCleared({ k: 100 }, null, [], 200), {}, "no list at all");
  assert.equal(newKeys([job("gone")], { other: { t: null, red: true, last: 1 } }, new Set()).has("gone"), true, "an unseen key is new anyway");
});

const issue = (key, t, over = {}) => ({ key, kind: "issue", red: false, counted: false, t, src: "iss", note: "", ...over });
test("issues: counted only after the source baseline; new after it, changed when newer than its entry; never red", () => {
  const base = { "src:iss": { t: 100, red: false, last: 1 } };
  assert.equal(newKeys([issue("i", 200)], null).size, 0, "no list");
  assert.equal(newKeys([issue("i", 200)], seenOf({})).size, 0, "no baseline entry yet");
  assert.deepEqual([...newKeys([issue("i", 200)], base)], ["i"], "new after the baseline");
  assert.equal(newKeys([issue("old", 50)], base).size, 0, "older than the baseline, no entry: not counted");
  assert.equal(newKeys([issue("i", 200)], { ...base, i: { t: 200, red: false, last: 1 } }).size, 0, "seen");
  assert.deepEqual([...newKeys([issue("i", 300)], { ...base, i: { t: 200, red: false, last: 1 } })], ["i"], "updated");
  assert.equal(newKeys([issue("i", null)], base).size, 0, "no time");
});

test("issues: marks say new or changed with the note, else new issue / issue updated", () => {
  const base = { "src:iss": { t: 100, red: false, last: 1 }, u: { t: 150, red: false, last: 1 } };
  assert.deepEqual(mark([issue("n", 200, { note: "opened" }), issue("m", 200), issue("u", 200, { note: "updated, 3 comments" }), issue("v", 200)], { ...base, v: { t: 150, red: false, last: 1 } }), {
    n: { tag: "new", why: "opened" }, m: { tag: "new", why: "new issue" }, u: { tag: "changed", why: "updated, 3 comments" }, v: { tag: "changed", why: "issue updated" } });
});

test("watchEntries: items of an issues source are issue entries, never red; job and PR rules are unchanged; PR entries keep fill and conflict", () => {
  const doc = {
    sources: [{ machine: null, source: "iss", ok: true, kind: "issues" }, { machine: null, source: "ci", ok: true }],
    watch: [{ key: "w:iss:1", source: "iss", machine: null, id: "1", state: "fail", time: 7, note: "closed" }, { key: "w:ci:j", source: "ci", machine: null, id: "j", state: "fail", time: 8 }],
    prs: [{ number: 1, repo: "o/r", group: "o/r", checks: ["ok"], jobs: [], mergeable: "CONFLICTING", mergeState: "dirty" }],
  };
  const [i, j, p] = watchEntries(doc);
  assert.deepEqual(i, { key: "w:iss:1", kind: "issue", red: false, counted: false, t: 7, src: "iss", note: "closed" });
  assert.deepEqual([j.kind, j.red, j.counted], ["job", true, true]);
  assert.deepEqual([p.kind, p.conflict, p.red], ["pr", true, true]);
  assert.deepEqual(watchBases(doc), ["src:iss"]);
});

test("nextSeen: a source baseline keeps its time and gets a new last; a missing one starts at now (unix seconds); it drops after 7 days like any entry", () => {
  const now = 10 * 86400000;
  const out = nextSeen({ "src:a": { t: 5, red: false, last: now - 1000 }, "src:old": { t: 1, red: false, last: 0 } }, [], now, false, ["src:a", "src:b"]);
  assert.deepEqual(out["src:a"], { t: 5, red: false, last: now });
  assert.deepEqual(out["src:b"], { t: now / 1000, red: false, last: now });
  assert.equal(out["src:old"], undefined);
});

test("normWatch and mergeWatch carry kind issues and the note (cut to 80); jobs sources have no kind", () => {
  const w = normWatch({ iss: { ok: true, kind: "issues", items: [{ id: "1", title: "t", state: "info", note: "n".repeat(120) }] }, ci: { ok: true, kind: "jobs", items: [] }, bad: { ok: false, kind: "x", error: "e", items: [] } });
  assert.equal(w.iss.kind, "issues");
  assert.equal(w.iss.items[0].note.length, 80);
  assert.equal("kind" in w.ci, false);
  assert.equal("kind" in w.bad, false);
  const m = mergeWatch([{ machine: "box", watch: w }]);
  assert.deepEqual(m.sources.map((s) => [s.source, s.kind]), [["iss", "issues"], ["ci", undefined], ["bad", undefined]]);
  assert.equal(m.items[0].note.length, 80);
});

test("sessionsKey: ages change it by their label only, and every change of it changes radarKey too", () => {
  const rec = (blockedS, openPrs = []) => ({ ok: true, nodes: [{ key: "s", name: "a", blockedS, waits: [], tasks: [], children: [] }], openPrs, openPrsAt: 1, strip: null });
  assert.equal(sessionsKey(rec(61)), sessionsKey(rec(62)), "same label");
  assert.notEqual(sessionsKey(rec(61)), sessionsKey(rec(7200)));
  assert.notEqual(radarKey(rec(61)), radarKey(rec(7200)));
  assert.equal(sessionsKey(rec(61, [{ number: 1 }])), sessionsKey(rec(61)), "the open PRs are no part of it");
  assert.equal(sessionsKey({ ok: false }), "off");
});
