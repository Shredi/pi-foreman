import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");

const GOOD = { ok: true, tree: [], openPrs: [], openPrsAt: null, tried: 0 };

function mod(radar = []) {
  const m = Object.create(Mod.prototype);
  m.radar = new Map(radar); m.busy = new Map(); m.recs = new Map(); m.childPi = new Set();
  m.foremanProp = undefined; m.hcProp = undefined;
  return m;
}
const recorder = () => { const tasks = []; return { tasks, cx: { spawn: (f) => tasks.push(f), notify() {}, sleep: () => new Promise(() => {}) } }; };

test("a radar poll whose watchdog has not fired (here sleep never resolves) is not polled again, however old", () => {
  const m = mod();
  const a = recorder();
  m.poll(a.cx);
  assert.equal(a.tasks.length, 1);
  m.poll(a.cx);
  assert.equal(a.tasks.length, 1, "still busy");
  m.busy.set("local", Date.now() - 46000);
  m.poll(a.cx);
  assert.equal(a.tasks.length, 1, "the watchdog never fired: the key stays busy");
});

test("an hc records poll whose watchdog has not fired is not polled again either", () => {
  stubs.world.agents = [{ address: "a/1", app: "pi" }];
  const m = mod([["local", { ...GOOD, tried: Date.now() }]]);
  const a = recorder();
  m.poll(a.cx);
  assert.equal(a.tasks.length, 1);
  assert.ok(m.busy.has("hc:a/1"));
  m.busy.set("hc:a/1", Date.now() - 46000);
  m.poll(a.cx);
  assert.equal(a.tasks.length, 1);
  stubs.world.agents = [];
});

test("a failed radar read keeps the last good data for any number of misses, its okAt unchanged (D1)", async () => {
  const OKAT = 1_800_000_000_000;
  const m = mod([["local", { ...GOOD, okAt: OKAT }]]);
  const a = recorder();
  for (let i = 1; i <= 20; i++) {
    m.radar.get("local").tried = 0;
    m.busy.clear();
    m.poll(a.cx);
    await a.tasks.at(-1)(a.cx);
    const rec = m.radar.get("local");
    assert.deepEqual([rec.ok, rec.misses, rec.okAt], [true, i, OKAT], `miss ${i}`);
  }
});

test("a radar that never read good stays {ok:false} after a failed read (the header text stays)", async () => {
  const m = mod();
  const a = recorder();
  m.poll(a.cx);
  await a.tasks.at(-1)(a.cx);
  assert.equal(m.radar.get("local").ok, false);
});
