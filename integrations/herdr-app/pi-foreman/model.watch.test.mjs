import test from "node:test";
import assert from "node:assert/strict";
import { isBotPr, mergeWatch, newKeys, nextSeen, updateCleared, normWatch, watchEntries } from "./model.js";

const e = (key, over = {}) => ({ key, red: true, counted: true, t: null, ...over });
const seenOf = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { t: null, red: true, last: 1, ...v }]));

test("new: no list yet, unseen key, newer time, turned red, cleared and red again", () => {
  assert.deepEqual([...newKeys([e("a")], null)], ["a"]);
  assert.deepEqual([...newKeys([e("a")], seenOf({}))], ["a"]);
  assert.deepEqual([...newKeys([e("a", { t: 20 })], seenOf({ a: { t: 10 } }))], ["a"]);
  assert.deepEqual([...newKeys([e("a")], seenOf({ a: { red: false } }))], ["a"]);
  assert.deepEqual([...newKeys([e("a")], seenOf({ a: {} }), new Set(["a"]))], ["a"]);
});

test("not new: same state, no newer time, not cleared; items that are not counted never are", () => {
  assert.equal(newKeys([e("a", { t: 10 })], seenOf({ a: { t: 10 } })).size, 0);
  assert.equal(newKeys([e("a", { red: false, counted: false })], null).size, 0);
  assert.equal(newKeys([e("a", { red: false, counted: true })], seenOf({ a: { red: false } })).size, 0, "a bot PR seen before");
});

test("cleared: set by green and by gone, not by an unanswered machine or failing source; stays until a later open", () => {
  const seen = seenOf({ "w:s:j": {}, "pr:o/r#1": {} });
  let c = updateCleared({}, seen, [e("w:s:j", { red: false }), e("pr:o/r#1")], 100, { complete: true });
  assert.deepEqual(Object.keys(c), ["w:s:j"]);
  c = updateCleared({}, seen, [], 100, { complete: false });
  assert.deepEqual(c, {}, "a machine did not answer");
  c = updateCleared({}, seen, [], 100, { complete: true, badSources: new Set(["s"]) });
  assert.deepEqual(Object.keys(c), ["pr:o/r#1"], "the failing source keeps its item");
  c = updateCleared({ k: 100 }, { k: { red: true, last: 100 } }, [], 200);
  assert.deepEqual(c, { k: 100 }, "not shown since");
  c = updateCleared({ k: 100 }, { k: { red: true, last: 150 } }, [], 200);
  assert.deepEqual(c, {}, "a later open showed it");
});

test("nextSeen keeps old entries, drops those unseen for 7 days unless a machine is missing", () => {
  const old = { a: { t: null, red: true, last: 0 }, b: { t: 5, red: false, last: 8 * 86400000 } };
  const now = 9 * 86400000;
  assert.deepEqual(Object.keys(nextSeen(old, [e("c")], now)).sort(), ["b", "c"]);
  assert.deepEqual(Object.keys(nextSeen(old, [e("c")], now, true)).sort(), ["a", "b", "c"]);
  assert.equal(nextSeen(old, [e("a", { t: 7 })], now).a.last, now);
});

test("isBotPr: with and without [bot], case; mergeWatch: order and first wins", () => {
  assert.ok(isBotPr({ author: "renovate" }, ["Renovate[bot]"]));
  assert.ok(isBotPr({ author: "dependabot[bot]" }, ["dependabot"]));
  assert.ok(!isBotPr({ author: "alice" }, ["dependabot"]));
  assert.ok(!isBotPr({ author: "" }, [""]));
  const w = (title) => normWatch({ ci: { ok: true, items: [{ id: "j", title, state: "fail" }] } });
  const m = mergeWatch([{ machine: null, watch: w("local") }, { machine: "box", watch: w("remote") }]);
  assert.deepEqual(m.items.map((i) => i.title), ["local"]);
  assert.equal(m.sources.length, 2);
});

test("watchEntries: a red PR and a bot PR count, a green own PR does not", () => {
  const pr = (n, over) => ({ number: n, repo: "o/r", group: "o/r", checks: ["ok"], jobs: [], ...over });
  const ent = watchEntries({ prs: [pr(1, { checks: ["fail"], jobs: [{ name: "b", state: "fail" }] }), pr(2, { bot: true }), pr(3)], watch: [{ key: "w:s:j", state: "warn" }] });
  assert.deepEqual(ent.map((x) => x.counted), [false, true, true, false], "the warn item, the red PR, the bot PR, the green PR");
});
