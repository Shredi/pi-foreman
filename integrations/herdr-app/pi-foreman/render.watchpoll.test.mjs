import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { world } = stubs;

function mod(machines, sources) {
  const m = Object.create(Mod.prototype);
  m.radar = new Map(Object.entries(sources).map(([k, n]) => [k, { ok: true, watchSources: n }]));
  m.busy = new Map(); m.recs = new Map(); m.childPi = new Set();
  m.foremanProp = undefined; m.hcProp = undefined;
  m.machines = () => machines;
  return m;
}
const recorder = () => { const tasks = []; return { tasks, cx: { spawn: (f) => tasks.push(f), notify() {}, sleep: () => new Promise(() => {}) } }; };
const watchCalls = () => world.execCalls.filter((c) => c[1]?.[0] === "watch");

test("watch poll runs only on a machine whose radar has watchSources > 0", async () => {
  world.execCalls.length = 0;
  const m = mod([null, "alpha", "old"], { local: 2, alpha: 0 }); // "old" has no radar answer at all
  const a = recorder();
  m.pollWatch(a.cx, Date.now());
  assert.equal(a.tasks.length, 1);
  assert.ok(m.busy.has("watch:local") && !m.busy.has("watch:alpha") && !m.busy.has("watch:old"));
  await a.tasks[0](a.cx);
  assert.deepEqual(watchCalls().map((c) => [c[1], c[2].on]), [[["watch", "poll", "--json"], null]]);
});

test("the next run starts 30 s after the previous one ended", async () => {
  const m = mod([null], { local: 1 });
  const a = recorder();
  m.pollWatch(a.cx, Date.now());
  await a.tasks[0](a.cx);
  m.pollWatch(a.cx, Date.now() + 10000);
  assert.equal(a.tasks.length, 1, "10 s after the end: wait");
  m.pollWatch(a.cx, Date.now() + 31000);
  assert.equal(a.tasks.length, 2, "31 s after the end: run");
});

test("a failure raises one notice, a repeat none, and the next success clears it so the next failure raises one again", async () => {
  world.notices = [];
  const m = mod([null], { local: 1 });
  let code = 3;
  world.execFn = () => ({ code, stdout: "", stderr: "boom\nmore" });
  try {
    const run = async () => { const a = recorder(); m.pollWatch(a.cx, Date.now() + 1e9 * (m.n = (m.n ?? 0) + 1)); await a.tasks[0](a.cx); };
    await run();
    assert.equal(world.notices.length, 1);
    assert.equal(world.notices[0].title, "Foreman watch poll failed");
    await run();
    assert.equal(world.notices.length, 1, "still failing: no second notice");
    code = 0;
    await run();
    assert.equal(world.notices.length, 1);
    code = 3;
    await run();
    assert.equal(world.notices.length, 2, "failed again after a success: one more");
  } finally { world.execFn = undefined; }
});
