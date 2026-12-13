import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { world } = stubs;

const recorder = () => { const tasks = []; return { tasks, cx: { spawn: (f) => tasks.push(f), notify() {}, timer: { every() {} }, sleep: () => new Promise(() => {}) } }; };
const mod = (foremanProp, machines = [null, "alpha"]) => {
  const m = Object.create(Mod.prototype);
  m.radar = new Map(); m.busy = new Map(); m.recs = new Map(); m.childPi = new Set();
  m.foremanProp = foremanProp; m.hcProp = undefined; m.localMachines = {};
  m.machines = () => machines;
  m.publish = () => {};
  return m;
};
const reset = () => { world.execCalls = []; world.notices = []; world.execFn = undefined; };
const ARGV = ["node", "/opt/foreman.mjs"];
const radarDoc = (machines) => JSON.stringify({ v: 1, now: "2026-01-01T00:00:00Z", roots: [], ...(machines ? { machines } : {}) });
const onAlpha = () => world.execCalls.filter((c) => c[2]?.on === "alpha");

test("a configured argv is used for the radar, the PR poll and the watch poll of a remote machine", async () => {
  reset();
  const m = mod(undefined, ["alpha"]);
  m.localMachines = { alpha: { foremanArgv: ARGV } };
  m.radar.set("local", { ok: false, tried: Date.now() });
  m.radar.set("alpha", { ok: true, tried: 0, watchSources: 1, tree: [], openPrs: [], nodes: [] });
  const a = recorder();
  m.poll(a.cx);
  m.pollPrs(a.cx, Date.now());
  m.pollWatch(a.cx, Date.now());
  for (const t of a.tasks.splice(0)) await t(a.cx);
  const calls = onAlpha().map((c) => [c[0], c[1]]);
  assert.deepEqual(calls, [
    ["node", ["/opt/foreman.mjs", "radar", "--json"]],
    ["node", ["/opt/foreman.mjs", "prs", "poll", "--json"]],
    ["node", ["/opt/foreman.mjs", "watch", "poll", "--json"]],
  ]);
});

test("wait rule: a remote poll without a prop entry is skipped before the first local try, runs with the fallback after a failed one", async () => {
  reset();
  const m = mod(undefined);
  const a = recorder();
  m.pollPrs(a.cx, Date.now());
  assert.equal(a.tasks.length, 1, "only the local poll started");
  for (const t of a.tasks.splice(0)) await t(a.cx);
  assert.equal(onAlpha().length, 0);
  m.radar.set("local", { ok: false, tried: Date.now() }); // the local radar was tried and failed
  m.pollPrs(a.cx, Date.now());
  for (const t of a.tasks.splice(0)) await t(a.cx);
  assert.deepEqual(onAlpha().map((c) => [c[0], c[1]]), [["foreman", ["prs", "poll", "--json"]]]);
});

test("wait rule: a prop entry for the machine does not wait", async () => {
  reset();
  const m = mod({ alpha: "/p/foreman" }, ["alpha"]);
  const a = recorder();
  m.pollPrs(a.cx, Date.now());
  for (const t of a.tasks.splice(0)) await t(a.cx);
  assert.deepEqual(onAlpha().map((c) => c[0]), ["/p/foreman"]);
});

test("the kept list survives failing reads (the local record is kept, no longer dropped) and is cleared by a good doc without machines", async () => {
  reset();
  const m = mod(undefined, [null]);
  const a = recorder();
  world.execFn = () => ({ code: 0, stdout: radarDoc({ alpha: { foremanArgv: ARGV } }) });
  m.poll(a.cx);
  for (const t of a.tasks.splice(0)) await t(a.cx);
  assert.deepEqual(m.localMachines, { alpha: { foremanArgv: ARGV } });
  world.execFn = () => ({ code: 1, stdout: "" });
  for (let i = 0; i < 8; i++) {
    m.radar.get("local").tried = 0;
    m.busy.clear();
    m.poll(a.cx);
    for (const t of a.tasks.splice(0)) await t(a.cx);
  }
  assert.equal(m.radar.get("local").ok, true, "the once-good record is kept");
  assert.deepEqual(m.localMachines, { alpha: { foremanArgv: ARGV } });
  world.execFn = () => ({ code: 0, stdout: radarDoc() });
  m.radar.get("local").tried = 0;
  m.poll(a.cx);
  for (const t of a.tasks.splice(0)) await t(a.cx);
  assert.deepEqual(m.localMachines, {});
});

test("the remote toast names sessions.machines.<m>.foremanArgv; the local text is unchanged", async () => {
  reset();
  world.execFn = () => { throw new Error("herdr.exec: cannot start foreman: program not found"); };
  const m = mod(undefined);
  m.radar.set("local", { ok: false, tried: Date.now() });
  const a = recorder();
  m.pollPrs(a.cx, Date.now());
  for (const t of a.tasks.splice(0)) await t(a.cx);
  assert.equal(world.notices.length, 2);
  assert.match(world.notices[0].body, /foreman was not found on this computer.*PATH/);
  assert.match(world.notices[1].body, /foreman was not found on alpha: .*sessions\.machines\.alpha\.foremanArgv/);
});
