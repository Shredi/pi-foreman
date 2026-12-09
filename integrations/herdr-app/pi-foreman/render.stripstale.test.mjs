// The status strip of the local radar record: data last read good more than 20 s ago shows "stale <age>" in the grey head, no rows, and
// the age counts up through the clocks; the radar's own stale head loses to it; a record without okAt (sample mode) is never stale.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { parseRadarDoc, buildTree } = await import("./model.js");
const { world } = stubs;

const REAL_NOW = Date.now;
const T0 = 1_800_000_000_000;
const walk = (el, out = []) => {
  if (!el || typeof el !== "object") return out;
  out.push(el);
  el.kids?.forEach((k) => walk(k, out));
  if (el.contentEl) walk(el.contentEl, out);
  return out;
};
const texts = (el) => walk(el).flatMap((e) => (e.kids ?? []).filter((k) => typeof k === "string"));
const idOf = (e) => String(e.props?.id ?? "");
const strip = { version: 1, at: "2026-11-20T10:00:00Z", cpu: { pct: 42, history: [10, 90], tone: "neutral" }, mem: { pct: 71, usedMB: 26624, totalMB: 32768, tone: "neutral" },
  level: { level: "high", reasons: ["load"] }, disks: [{ label: "/", usedPct: 78, freeGB: 52, tone: "neutral" }] };

function view(stripDoc, okAt) {
  world.agents = []; world.terminals = []; world.spaces = []; world.notices = [];
  const doc = parseRadarDoc(JSON.stringify({ v: 1, roots: [], ...(stripDoc === undefined ? {} : { strip: stripDoc }) }));
  const m = Object.create(Mod.prototype);
  m.changed = {}; m.feed = []; m.folded = new Set(); m.busy = new Map(); m.recs = new Map(); m.childPi = new Set(); m.poll = () => {};
  m.hotCard = null; m.seenChips = new Set(); m.vp = { width: 1200, height: 900 };
  m.radar = new Map([["local", { ok: true, tree: buildTree(doc.nodes), nodes: doc.nodes, openPrs: doc.openPrs, openPrsAt: null, strip: doc.strip ?? null, tried: T0, ...(okAt === undefined ? {} : { okAt }) }]]);
  return m;
}
const at = (now, f) => { Date.now = () => now; try { return f(); } finally { Date.now = REAL_NOW; } };
const head = (root) => walk(root).find((e) => idOf(e) === "strip-head");

test("stale strip: the head says stale with the age in the muted colour, and there are no value rows", () => {
  const root = at(T0 + 30_000, () => view(strip, T0).render({}));
  const h = head(root);
  assert.match(texts(h).join(""), /● stale 30s/);
  assert.doesNotMatch(texts(h).join(""), /high|load/);
  const level = walk(h).find((e) => (e.kids ?? []).some((k) => typeof k === "string" && k.includes("stale")));
  assert.equal(level.props.text_color, "#muted");
  assert.equal(walk(root).some((e) => /^strip-(cpu|mem|disk)/.test(idOf(e))), false, "no rows");
  assert.doesNotMatch(texts(root).join("|"), /71%|42%/);
});

test("stale strip: 19 s old data is drawn as current", () => {
  const root = at(T0 + 19_000, () => view(strip, T0).render({}));
  assert.ok(walk(root).some((e) => idOf(e) === "strip-cpu"));
  assert.doesNotMatch(texts(head(root)).join(""), /stale/);
});

test("stale strip: the folded line shows the same text instead of the summary", () => {
  const m = view(strip, T0);
  m.folded.add("strip");
  const root = at(T0 + 30_000, () => m.render({}));
  const t = texts(head(root)).join("");
  assert.match(t, /● stale 30s/);
  assert.doesNotMatch(t, /CPU|Mem/);
});

test("stale strip: it wins over the radar's own stale head", () => {
  const root = at(T0 + 90_000, () => view({ stale: true }, T0).render({}));
  const t = texts(head(root)).join("");
  assert.match(t, /● stale 1m/);
  assert.doesNotMatch(t, /no session measuring/);
});

test("stale strip: the age counts up through the clocks and a fresh record flips it back", () => {
  const m = view(strip, T0);
  at(T0 + 30_000, () => m.render({}));
  let notified = 0;
  const cx = { notify() { notified++; } };
  at(T0 + 30_400, () => m.tickClocks(cx));
  assert.equal(notified, 0, "same text: no redraw");
  at(T0 + 31_000, () => m.tickClocks(cx));
  assert.equal(notified, 1, "the age moved");
  m.radar.get("local").okAt = T0 + 31_000;
  notified = 0;
  at(T0 + 31_500, () => m.tickClocks(cx));
  assert.equal(notified, 1, "a fresh read clears it");
});

test("stale strip: a kept record (a failed read keeps the last good data) turns stale by its old okAt", async () => {
  const m = view(strip, T0);
  const cx = { spawn: (f) => f(cx), notify() {}, sleep: () => new Promise(() => {}) };
  world.execFn = () => ({ code: 1, stdout: "" });
  m.radar.get("local").tried = 0;
  at(T0 + 60_000, () => m.poll(cx));
  await new Promise((r) => setImmediate(r));
  world.execFn = undefined;
  const kept = m.radar.get("local");
  assert.equal(kept.ok, true);
  assert.equal(kept.okAt, T0);
  assert.match(texts(head(at(T0 + 60_000, () => m.render({})))).join(""), /● stale 1m/);
});

test("stale strip: a record without okAt (sample mode, fixtures) is never stale", () => {
  const root = at(T0 + 3600_000, () => view(strip).render({}));
  assert.ok(walk(root).some((e) => idOf(e) === "strip-cpu"));
  assert.doesNotMatch(texts(root).join("|"), /stale/);
});
