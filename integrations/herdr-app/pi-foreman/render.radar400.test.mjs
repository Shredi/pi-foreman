import test from "node:test";
import assert from "node:assert/strict";
import { parseRadarDoc, radarKey, sessionsKey } from "./model.js";
import { sess, run } from "./fixtures.mjs";

// D349: a radar answer with 400 ended runs keys like the one without them (deterministic check). The timing check is a loose ratio only.
function text(ended) {
  const roots = [];
  for (let i = 0; i < 15; i++) {
    const kids = [run(`live${i}`, "builder")];
    for (let k = 0; k < ended / 15; k++) kids.push(run(`r${i}-${k}`, "builder", { state: "done", ended_s: 3600 + k }));
    roots.push(sess(`s${i}`, `session-${i}`, { pid: 100 + i, state: "working", sym: "working" }, kids));
  }
  return JSON.stringify({ v: 1, roots, openPrs: [] });
}
const recOf = (t) => { const d = parseRadarDoc(t); return { ok: true, nodes: d.nodes, openPrs: d.openPrs, openPrsAt: "t" }; };

test("a poll answer with 400 ended runs has the key of the answer without them", () => {
  const many = recOf(text(405));
  const none = recOf(text(0));
  assert.equal(radarKey(many), radarKey(none));
  assert.equal(sessionsKey(many), sessionsKey(none));
});

function median(fn) {
  for (let i = 0; i < 50; i++) fn();
  const per = [];
  for (let s = 0; s < 9; s++) {
    const t0 = performance.now();
    for (let i = 0; i < 200; i++) fn();
    per.push((performance.now() - t0) / 200);
  }
  return per.sort((a, b) => a - b)[4];
}

test("key work with 400 ended runs stays within 3x of the same answer without runs (loose ratio, no absolute time)", () => {
  const many = recOf(text(405));
  const none = recOf(text(0));
  const keys = (r) => () => { radarKey(r); sessionsKey(r); };
  // a busy machine can skew one measurement: the check passes when any of 5 attempts (each a median of 9 batches) is within the ratio
  const seen = [];
  for (let attempt = 0; attempt < 5; attempt++) {
    const base = median(keys(none));
    const heavy = median(keys(many));
    seen.push(`${heavy.toFixed(4)} vs ${base.toFixed(4)} ms`);
    if (heavy <= base * 3) return;
  }
  assert.fail(`keys with 400 ended runs over 3x the no-run answer in 5 attempts: ${seen.join("; ")}`);
});
