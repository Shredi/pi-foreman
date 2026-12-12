// pollShows: a readTextFile that has not settled is not issued again while its watchdog (35 s) has not fired (D311); the watchdog never fires here (sleep never resolves).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { parseRadarDoc, buildTree } = await import("./model.js");
const { sess } = await import("./fixtures.mjs");
const { world } = stubs;

test("a pages.json read that never settles, with its watchdog not fired, is not started again after 45 s", async () => {
  const realNow = Date.now;
  let now = 1_800_000_000_000;
  Date.now = () => now;
  const realFiles = world.files;
  world.reads = [];
  world.files = { get: () => new Promise(() => {}) };
  try {
    const doc = parseRadarDoc(JSON.stringify({ v: 1, roots: [sess("fm", "foreman", { hcTerminal: "t1", show: { dir: "/s/fm", plan: 3 } })] }));
    const m = Object.create(Mod.prototype);
    m.pgs = new Map(); m.rootAsked = new Set(); m.changed = {}; m.feed = []; m.folded = new Set(); m.busy = new Map(); m.recs = new Map(); m.childPi = new Set();
    m.radar = new Map([["box", { ok: true, tree: buildTree(doc.nodes), nodes: doc.nodes, openPrs: [], tried: now }]]);
    const cx = { spawn: (f) => { f(cx); }, notify() {}, sleep: () => new Promise(() => {}) };
    for (let i = 0; i < 200; i++) {
      m.pollShows(cx, now);
      await new Promise((r) => setImmediate(r));
      now += 1000;
    }
    assert.equal(world.reads.length, 1, `reads started: ${world.reads.length}`);
  } finally {
    Date.now = realNow;
    world.files = realFiles;
    world.reads = [];
  }
});
