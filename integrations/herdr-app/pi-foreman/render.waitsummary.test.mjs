import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { parseRadarDoc, buildTree, waitSummary, detailLine, statusLine } = await import("./model.js");
const { sess } = await import("./fixtures.mjs");
const { world } = stubs;

// The wait row of a session: one wait as before; several waits as one summary row with the full list in its hover.
const AGENT = { address: "t5", pane: "p1", space: 1, space_name: "s", status: "idle", focused: false, program: { name: "pi" } };
const WAITS = [
  { id: "a", kind: "ci", note: "build check", age_s: 900, left_s: 0 },
  { id: "b", kind: "timer", note: "later timer", age_s: 60, left_s: 3600 },
  { id: "c", kind: "timer", note: "soon timer", age_s: 30, left_s: 240 },
];

function view(waits) {
  world.agents = [AGENT];
  world.terminals = [{ address: "t5", state: "live", foreground: { pid: 7 } }];
  const d = parseRadarDoc(JSON.stringify({ v: 1, roots: [sess("s-a", "agent-a", { pid: 7, hcTerminal: "t5", waits })] }));
  const m = Object.create(Mod.prototype);
  m.changed = {}; m.feed = []; m.folded = new Set();
  m.radar = new Map([["local", { ok: true, tree: buildTree(d.nodes), tried: Date.now(), openPrs: [], openPrsAt: Date.now() }]]);
  m.busy = new Map(); m.recs = new Map(); m.childPi = new Set(); m.poll = () => {};
  return { m, node: buildTree(d.nodes)[0] };
}
const walk = (el, out = []) => {
  if (!el || typeof el !== "object") return out;
  out.push(el);
  el.kids?.forEach((k) => walk(k, out));
  if (el.contentEl) walk(el.contentEl, out);
  if (el.kind === "HoverCard") walk(el.props.trigger, out);
  return out;
};
const rowOf = (root) => walk(root).find((e) => (e.kids ?? []).some((k) => typeof k === "string" && k.startsWith("⏳ ")));

test("one wait: today's row, no hover", () => {
  const { m, node } = view([WAITS[0]]);
  assert.deepEqual(detailLine(node), { text: "wait: build check 15m", blocked: false });
  const row = rowOf(m.render({}));
  assert.deepEqual(row.kids, ["⏳ build check · 15m"]);
  assert.equal(row.props.tooltip, undefined);
});

test("three waits: the count and the soonest timer on one row", () => {
  const { m, node } = view(WAITS);
  assert.equal(detailLine(node).text, "wait: 3 waits · next: soon timer in 4m");
  assert.deepEqual(statusLine(detailLine(node)), { icon: "⏳", text: "3 waits · next: soon timer in 4m" });
  assert.deepEqual(rowOf(m.render({})).kids, ["⏳ 3 waits · next: soon timer in 4m"]);
});

test("without a timer the soonest is the oldest wait and has no time", () => {
  const { node } = view([{ kind: "child", note: "newer child", age_s: 10 }, { kind: "pid", note: "older pid", age_s: 500 }]);
  assert.equal(detailLine(node).text, "wait: 2 waits · next: older pid");
});

test("the hover lists every wait: note, kind, time left, soonest first", () => {
  const { m } = view(WAITS);
  assert.equal(rowOf(m.render({})).props.tooltip, [
    "soon timer · timer · in 4m",
    "later timer · timer · in 1h",
    "build check · ci · open 15m",
  ].join("\n"));
});

test("a long note is cut with an ellipsis and the count and time stay", () => {
  const long = "x".repeat(70);
  const { text } = waitSummary([{ kind: "timer", note: long, leftS: 90, ageS: 1 }, { kind: "ci", note: "other", ageS: 5 }]);
  assert.equal(text, `2 waits · next: ${"x".repeat(29)}… in 1m`);
});
