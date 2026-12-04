import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { parseRadarDoc, buildTree, waitView, detailLine } = await import("./model.js");
const { sess } = await import("./fixtures.mjs");
const { world } = stubs;

// The several-waits row of the herdr-app sidebar: count pill, next note, right-aligned time, chevron; a popover with a grid row per wait.
const AGENT = { address: "t5", pane: "p1", space: 1, space_name: "s", status: "idle", focused: false, program: { name: "pi" } };
const WAITS = [
  { id: "a", kind: "ci", note: "build check", age_s: 900, left_s: 0 },
  { id: "b", kind: "timer", note: "later timer", age_s: 60, left_s: 3600 },
  { id: "c", kind: "timer", note: "soon timer", age_s: 30, left_s: 240 },
];

function render(waits) {
  world.agents = [AGENT];
  world.terminals = [{ address: "t5", state: "live", foreground: { pid: 7 } }];
  const d = parseRadarDoc(JSON.stringify({ v: 1, roots: [sess("s-a", "agent-a", { pid: 7, hcTerminal: "t5", waits })] }));
  const m = Object.create(Mod.prototype);
  m.changed = {}; m.feed = []; m.folded = new Set();
  m.radar = new Map([["local", { ok: true, tree: buildTree(d.nodes), tried: Date.now(), openPrs: [], openPrsAt: Date.now() }]]);
  m.busy = new Map(); m.recs = new Map(); m.childPi = new Set(); m.poll = () => {};
  return { root: m.render({}), node: buildTree(d.nodes)[0] };
}
const walk = (el, out = []) => {
  if (!el || typeof el !== "object") return out;
  out.push(el);
  el.kids?.forEach((k) => walk(k, out));
  if (el.contentEl) walk(el.contentEl, out);
  if (el.kind === "HoverCard") walk(el.props.trigger, out);
  return out;
};
const text = (e) => walk(e).flatMap((x) => (x.kids ?? []).filter((k) => typeof k === "string"));

test("waitView: pill, next note, time, items in order with soonest and dim flags", () => {
  const v = waitView(WAITS.map((w) => ({ kind: w.kind, note: w.note, ageS: w.age_s, leftS: w.left_s })));
  assert.equal(v.pill, "3 waits");
  assert.equal(v.note, "soon timer");
  assert.equal(v.left, "4m");
  assert.deepEqual(v.items.map((i) => [i.icon, i.kind, i.note, i.time, i.soonest, i.dim]), [
    ["⏱", "timer", "soon timer", "in 4m", true, false],
    ["⏱", "timer", "later timer", "in 1h", false, false],
    ["⚙", "ci", "build check", "open 15m", false, true],
  ]);
});

test("waitView: none or one wait is null; a soonest without an end has no left", () => {
  assert.equal(waitView([]), null);
  assert.equal(waitView([{ kind: "ci", note: "x", ageS: 1 }]), null);
  assert.equal(waitView([{ kind: "child", note: "c", age_s: 5 }, { kind: "pid", note: "p", age_s: 9 }]).left, "");
});

test("the row: pill, next note, right-aligned dim time, chevron, pointer and hover", () => {
  const { root } = render(WAITS);
  const row = walk(root).find((e) => e.kind === "h_flex" && String(e.props.id).startsWith("waits:"));
  assert.ok(row.props.cursor_pointer);
  assert.ok(row.props.hover);
  const parts = row.kids.map((k) => [k.kind, text(k)]);
  assert.deepEqual(parts[0], ["div", ["3 waits"]]);
  assert.deepEqual(parts[1], ["div", ["next: soon timer"]]);
  assert.deepEqual(parts[2], ["h_flex", ["in 4m"]]);
  assert.equal(row.kids[2].props.justify_end, true);
  assert.equal(row.kids[3].kind, "svg");
});

test("the popover: header, a row per wait, soonest in accent, no-end dim, full note as tooltip", () => {
  const { root } = render(WAITS);
  const card = walk(root).find((e) => e.kind === "HoverCard" && String(e.cardId).startsWith("waits-card-")).contentEl;
  assert.ok(card.props.shadow_md);
  assert.equal(text(card.kids[0])[0], "3 waits");
  const rows = card.kids.slice(1);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => text(r)), [["⏱", "soon timer", "in 4m"], ["⏱", "later timer", "in 1h"], ["⚙", "build check", "open 15m"]]);
  assert.deepEqual(rows.map((r) => r.props.text_color), ["#accent", "#foreground", "#dim"]);
  assert.equal(rows[0].kids[1].props.tooltip, "soon timer");
  assert.equal(rows[2].kids[2].props.justify_end, true);
});

test("one wait: no pill row, today's line", () => {
  const { root, node } = render([WAITS[0]]);
  assert.equal(detailLine(node).waits, undefined);
  assert.equal(walk(root).some((e) => String(e.props?.id).startsWith("waits:")), false);
  assert.ok(text(root).includes("⏳ build check · 15m"));
});
