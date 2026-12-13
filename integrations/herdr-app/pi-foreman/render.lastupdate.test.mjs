// The "last update HH:MM:SS" line under the Agents title: absent while the local radar data is fresh, present once it is older than 10 s
// (the failing reads keep the data), gone after one good read even when that read returns the identical document (the clock reads the record
// at each tick and notifies the redraw).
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
const RADAR = JSON.stringify({ v: 1, roots: [] });
const walk = (el, out = []) => {
  if (!el || typeof el !== "object") return out;
  out.push(el);
  el.kids?.forEach((k) => walk(k, out));
  if (el.contentEl) walk(el.contentEl, out);
  return out;
};
const texts = (el) => walk(el).flatMap((e) => (e.kids ?? []).filter((k) => typeof k === "string"));
const idOf = (e) => String(e.props?.id ?? "");
const lastUpdate = (root) => walk(root).find((e) => idOf(e) === "last-update");
const at = (now, f) => { Date.now = () => now; try { return f(); } finally { Date.now = REAL_NOW; } };

// A mod with the real poll, its local radar read good at T0 (`okAt`), no agents and no terminals.
function view() {
  world.agents = []; world.terminals = []; world.spaces = []; world.notices = []; world.layout = null;
  const doc = parseRadarDoc(RADAR);
  const m = Object.create(Mod.prototype);
  m.changed = {}; m.feed = []; m.folded = new Set(); m.busy = new Map(); m.recs = new Map(); m.childPi = new Set(); m.remoteTargets = new Set();
  m.hotCard = null; m.seenChips = new Set(); m.vp = { width: 1200, height: 900 }; m.foremanProp = undefined; m.hcProp = undefined;
  m.radar = new Map([["local", { ok: true, tree: buildTree(doc.nodes), nodes: doc.nodes, openPrs: doc.openPrs, openPrsAt: null, strip: null, tried: 0, okAt: T0 }]]);
  return m;
}

// One real poll at `now` with the local radar exec answering `exec`; the spawned reads run to their end.
async function pollAt(m, now, exec) {
  world.execFn = exec;
  const pending = [];
  const cx = { notify() {}, spawn: (f) => { pending.push(f(cx)); }, sleep: () => new Promise(() => {}) };
  m.radar.get("local").tried = 0;
  m.busy.clear();
  at(now, () => m.poll(cx));
  await Promise.all(pending);
  world.execFn = undefined;
}

const drawn = (m, now) => at(now, () => m.render({}));

test("the age line is absent while the local data is fresh", () => {
  const m = view();
  assert.equal(lastUpdate(drawn(m, T0 + 5000)), undefined);
  assert.equal(lastUpdate(drawn(m, T0 + 10000)), undefined, "exactly 10 s is still fresh");
});

test("the age line shows the time of the last good read once it is older than 10 s", () => {
  const m = view();
  const el = lastUpdate(drawn(m, T0 + 11000));
  assert.ok(el, "the line is drawn");
  assert.match(texts(el).join(""), /^last update \d{2}:\d{2}:\d{2}$/);
});

test("the age line stays through failing reads (the data is kept) and is drawn under the title, before the strip and the list", async () => {
  const m = view();
  for (const s of [11, 14, 17]) await pollAt(m, T0 + s * 1000, () => ({ code: 1, stdout: "" }));
  assert.equal(m.radar.get("local").okAt, T0, "the read time did not move");
  const root = drawn(m, T0 + 17000);
  assert.ok(lastUpdate(root), "the line is still there");
  const kids = root.kids ?? [];
  const at2 = kids.findIndex((k) => idOf(k) === "last-update");
  assert.ok(at2 === 1, "the second part of the view: after the title row");
});

test("one good read that returns the identical document clears the age line on the next tick", async () => {
  const m = view();
  // the line is drawn (and its clock recorded) first
  drawn(m, T0 + 11000);
  assert.ok(m.clocks.has("last-update"));
  // the good read: the same document (poll's own notify is not counted, only the tick's)
  const cx = { notify() {}, spawn: (f) => { f(cx); }, sleep: () => new Promise(() => {}) };
  world.execFn = () => ({ code: 0, stdout: RADAR });
  m.radar.get("local").tried = 0;
  m.busy.clear();
  Date.now = () => T0 + 12000;
  try { m.poll(cx); await new Promise((r) => setImmediate(r)); } finally { Date.now = REAL_NOW; }
  world.execFn = undefined;
  assert.equal(m.radar.get("local").okAt, T0 + 12000, "the good read stored its time");
  // the tick sees the clock's text changed (from the line to none) and asks for the redraw
  let notified = 0;
  const tick = { notify() { notified++; } };
  at(T0 + 12000, () => m.tickClocks(tick));
  assert.equal(notified, 1, "the tick notifies the redraw");
  assert.equal(lastUpdate(drawn(m, T0 + 12000)), undefined, "the next render has no age line");
});

test("the line appears on the tick that crosses 10 s, without a radar change", () => {
  const m = view();
  drawn(m, T0 + 10000);
  let notified = 0;
  const cx = { notify() { notified++; } };
  at(T0 + 10000, () => m.tickClocks(cx));
  assert.equal(notified, 0, "still fresh");
  at(T0 + 10001 + 1000, () => m.tickClocks(cx));
  assert.equal(notified, 1, "the line is due");
  assert.ok(lastUpdate(drawn(m, T0 + 11001)));
});
