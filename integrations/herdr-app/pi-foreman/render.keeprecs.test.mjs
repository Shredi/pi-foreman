// The records of an agent terminal (`hc get <terminal> --json`): a failed read keeps the last good records, on this computer and on a remote
// one, marked stale; a failed read is one of: exec rejects, non-zero exit, the watchdog gives it up, garbled stdout (not a JSON object or array,
// null included). A valid answer with no records clears them.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { world } = stubs;

const KEPT = [{ title: "builder", state: "working", msg: "" }];
const GOOD_DOC = JSON.stringify({ records: { r1: { app: "pi-subagents", state: "working", title: "builder", msg: "" } } });

// One pollRecords pass for `addr`: the spawned read runs to its end (its watchdog is `sleep`, resolved at once for the watchdog case).
async function readOnce(addr, exec, { sleep = () => new Promise(() => {}) } = {}) {
  const m = Object.create(Mod.prototype);
  m.radar = new Map(); m.busy = new Map(); m.recs = new Map(); m.childPi = new Set(); m.remoteTargets = new Set();
  m.foremanProp = undefined; m.hcProp = undefined; m.changed = {};
  m.recs.set(addr, { recs: KEPT, attach: "box/x", tried: 0 });
  if (addr.includes("/")) m.remoteTargets.add(addr); else m.childPi.add(addr);
  world.agents = [];
  world.execFn = exec;
  const tasks = [];
  const cx = { spawn: (f) => tasks.push(f), notify() {}, sleep };
  m.pollRecords(cx, Date.now());
  await tasks.at(-1)(cx);
  world.execFn = undefined;
  return m.recs.get(addr);
}

const assertKept = (rec) => {
  assert.equal(rec.recs, KEPT, "the last good records are kept");
  assert.equal(rec.stale, true, "marked stale");
};

test("a local hc get whose exec rejects keeps the last good records, marked stale", async () => {
  assertKept(await readOnce("t1", () => { throw new Error("exec failed"); }));
});

test("a local hc get with a non-zero exit keeps the last good records, marked stale", async () => {
  assertKept(await readOnce("t1", () => ({ code: 1, stdout: "" })));
});

test("a local hc get the watchdog gives up keeps the last good records, marked stale", async () => {
  const hang = () => new Promise(() => {});
  assertKept(await readOnce("t1", hang, { sleep: () => Promise.resolve() }));
});

test("a local hc get with garbled stdout (not JSON) keeps the last good records, marked stale", async () => {
  assertKept(await readOnce("t1", () => ({ code: 0, stdout: "<html>busy</html>" })));
});

test("a local hc get whose stdout is null keeps the last good records (null is no answer)", async () => {
  assertKept(await readOnce("t1", () => ({ code: 0, stdout: "null" })));
});

test("a remote hc get with garbled stdout keeps the last good records too, marked stale", async () => {
  assertKept(await readOnce("box/t1", () => ({ code: 0, stdout: "{\"records\": [" })));
});

test("a valid answer with no records clears the kept records (an empty object is a good answer)", async () => {
  const rec = await readOnce("t1", () => ({ code: 0, stdout: "{\"records\":{}}" }));
  assert.deepEqual(rec.recs, []);
  assert.equal(rec.stale, undefined);
});

test("a good answer with records replaces the kept ones and is not stale", async () => {
  const rec = await readOnce("t1", () => ({ code: 0, stdout: GOOD_DOC }));
  assert.deepEqual(rec.recs, [{ title: "builder", state: "working", msg: "" }]);
  assert.equal(rec.stale, undefined);
});
