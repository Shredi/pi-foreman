import test from "node:test";
import assert from "node:assert/strict";
import { parseRadarDoc, radarKey, sessionsKey } from "./model.js";
import { sess, run } from "./fixtures.mjs";

// An ended run is not drawn, so it is not in the key; a run that is still going is, with all its fields.
const doc = (kids) => parseRadarDoc(JSON.stringify({ v: 1, roots: [sess("a", "a", { state: "working" }, kids)], openPrs: [] }));
const ended = (i) => run(`r${i}`, "builder", { state: "done", ended_s: 100 + i });
const withRuns = (n) => Array.from({ length: n }, (_, i) => ended(i));
const recOf = (kids) => ({ ok: true, nodes: doc(kids).nodes, openPrs: [], openPrsAt: "t" });

test("400 ended runs leave radarKey and sessionsKey as they were", () => {
  const live = run("w", "builder");
  assert.equal(radarKey(recOf([live, ...withRuns(400)])), radarKey(recOf([live])));
  assert.equal(sessionsKey(recOf([live, ...withRuns(400)])), sessionsKey(recOf([live])));
  assert.equal(sessionsKey(recOf(withRuns(400))), sessionsKey(recOf([])));
});

test("a working run that ends changes both keys", () => {
  const working = recOf([run("w", "builder")]);
  const done = recOf([run("w", "builder", { state: "done", ended_s: 3 })]);
  assert.notEqual(radarKey(working), radarKey(done));
  assert.notEqual(sessionsKey(working), sessionsKey(done));
});

test("an ask run that has not ended stays in the key", () => {
  assert.notEqual(sessionsKey(recOf([run("q", "builder", { state: "ask" })])), sessionsKey(recOf([])));
});
