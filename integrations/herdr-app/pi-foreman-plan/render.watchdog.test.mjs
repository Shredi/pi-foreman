// The plan mod's loads run against a watchdog: a read that never answers is given up after 30 s (reload and prefetch go on), a late finish
// clears nothing of a newer load, at most 2 given-up loads stay unsettled, and a throwing tick step does not stop the later ones.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("../pi-foreman/stubs-hooks.mjs", import.meta.url);
const stubs = await import("../pi-foreman/stubs.mjs");
const { default: Mod } = await import("./main.js");
const { world } = stubs;

const node = (key, hc, show, parent = "") => ({ key, kind: "session", name: key, hcTerminal: hc, pid: null, parent, state: "working", ...(show ? { show } : {}), children: [] });
const index = (title) => JSON.stringify({ v: 1, pages: [{ id: "plan", kind: "plan", title, state: "draft", version: 1, at: "2026-11-06T10:00:00Z", file: "plan.html" }], events: [] });
const FM = "/s/fm/pages/pages.json";
const C1 = "/s/c1/pages/pages.json";
const DEAD = "/s/dead/pages/pages.json";

// A Map whose reads can be held: a held path answers a promise that next(path) releases (oldest first).
class Gated extends Map {
  constructor(entries) { super(entries); this.gate = new Map(); }
  hold(path) { if (!this.gate.has(path)) this.gate.set(path, []); }
  next(path) { const f = this.gate.get(path)?.shift(); if (f) f(); }
  get(path) {
    const v = super.get(path) ?? null;
    const q = this.gate.get(path);
    return q ? new Promise((r) => q.push(() => r(v))) : v;
  }
}

function reset() {
  world.files = new Gated([[FM, index("Alpha")], [C1, index("Gamma")], [DEAD, index("Beta")]]);
  world.reads = []; world.runCalls = []; world.execCalls = [];
  world.shared = { "pi-foreman.radar": { machines: { local: [
    node("fm", "t1", { dir: "/s/fm" }), node("c1", "tc1", { dir: "/s/c1" }, "fm"), node("dead", "t9", { dir: "/s/dead" }),
  ] } } };
  world.agents = [{ address: "t1", tab: "tabA", pane: "p1" }];
  world.panes = [{ pane: "p1", tab: "tabA", terminal: "t1" }];
  world.terminals = [];
  world.focus = { space: "s", tab: "tabA", pane: "p1", terminal: "t1", shown: null, agent: "t1", cwd: null };
}
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
const boot = () => {
  const sleeps = [];
  let tick = null;
  const cx = { spawn(f) { f(cx); }, notify() {}, timer: { every: (_ms, f) => { tick = f; } }, sleep: (ms) => new Promise((r) => sleeps.push({ ms, r })) };
  const m = Object.create(Mod.prototype);
  m.init({}, cx);
  const fire = async () => { for (const s of sleeps.splice(0)) if (s.ms === 30000) s.r(); await settle(); };
  return { m, cx, fire, tick: () => tick(cx) };
};
const readsOf = (p) => world.reads.filter((r) => r[0] === p).length;

test("reload: after the watchdog a new reload runs; the late finish clears neither the newer busy nor the pending again", async () => {
  reset();
  world.files.hold(FM);
  const { m, cx, fire } = boot();
  await settle();
  assert.equal(m.busy, true);
  assert.equal(readsOf(FM), 1);
  await fire();
  assert.equal(m.busy, false, "freed at the watchdog");
  assert.equal(m.hungLoads, 1);
  m.reload(cx);
  await settle();
  assert.equal(readsOf(FM), 2, "a new load runs");
  assert.equal(m.busy, true);
  m.reload(cx); // busy: sets again
  assert.equal(m.again, true);
  world.files.next(FM); // the first, abandoned read ends
  await settle();
  assert.equal(m.hungLoads, 0);
  assert.equal(m.busy, true, "the newer load's busy is left alone");
  assert.equal(m.again, true, "again is not consumed by the late finish");
  assert.equal(readsOf(FM), 2);
});

test("prefetch: the next load runs after one load's watchdog", async () => {
  reset();
  world.shared["pi-foreman.radar"].machines.local[2] = node("dead", "t9", { dir: "/s/dead" }, "fm"); // a second child tab
  world.files.hold(C1);
  const { m, fire } = boot();
  await settle();
  assert.equal(m.prefetching, true, "the prefetch waits on the held read");
  assert.equal(readsOf(DEAD), 0);
  await fire();
  assert.equal(readsOf(DEAD), 1, "the next load went on");
  assert.equal(m.prefetching, false);
});

test("loads: 2 given-up loads, reload and prefetch start nothing; one settles, the next starts", async () => {
  reset();
  world.files.hold(FM);
  const { m, cx, fire } = boot();
  await settle();
  await fire();
  m.reload(cx);
  await settle();
  await fire();
  assert.equal(m.hungLoads, 2);
  const before = world.reads.length;
  m.reload(cx);
  m.prefetch(cx);
  await settle();
  assert.equal(world.reads.length, before, "nothing started at the cap");
  world.files.next(FM);
  await settle();
  assert.equal(m.hungLoads, 1);
  m.reload(cx);
  await settle();
  assert.ok(world.reads.length > before, "one settled: a load starts");
});

test("tick: a throwing step does not stop the later ones", async () => {
  reset();
  const { m, tick } = boot();
  await settle();
  m.sync = () => { throw new Error("boom"); };
  let reloaded = 0;
  m.reload = () => { reloaded++; };
  m.loadedFor = "other";
  assert.doesNotThrow(() => tick());
  assert.equal(reloaded, 1, "the reload step ran after the throw");
});

test("loads: a prefetch and a reload in flight after one given-up load stay within the cap of 2", async () => {
  reset();
  world.files.hold(FM);
  world.files.hold(C1);
  const { m, cx, fire } = boot();
  await settle();
  await fire(); // the first load is given up; its continuation starts the prefetch (C1, held)
  assert.equal(m.hungLoads, 1);
  assert.equal(m.prefetching, true);
  const before = world.reads.length;
  m.reload(cx); // given-up plus in-flight reach 2: nothing starts
  await settle();
  assert.equal(world.reads.length, before, "the reload did not start a third load");
  await fire();
  assert.ok(m.hungLoads <= 2, `given-up loads unsettled: ${m.hungLoads}`);
});

test("loads: a given-up load that finishes late and commits its record redraws the panel", async () => {
  reset();
  world.files.hold(FM);
  const { m, cx, fire } = boot();
  let notes = 0;
  cx.notify = () => { notes++; };
  await settle();
  await fire();
  const after = notes;
  world.files.next(FM); // the abandoned read ends with a page index
  await settle();
  assert.ok(m.recs.get([...m.recs.keys()][0]).pages.length > 0, "the late read committed");
  assert.ok(notes > after, "the panel was told to redraw");
});
