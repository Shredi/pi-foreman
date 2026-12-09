// A watchdog that gives up an exec frees its key at once (the next call goes out at its normal time), a late settle of the old exec
// leaves a newer exec's key alone, at most ABANDON_MAX (2) abandoned execs per key and REMOTE_CAP (2) per remote machine stay unsettled,
// and an abandoned remote exec gives its gate slot back once. Execs are fakes that never end (their resolvers are kept to end them late);
// a fake clock stands in for the timers.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { parseRadarDoc, buildTree } = await import("./model.js");
const { sess } = await import("./fixtures.mjs");
const { world } = stubs;

const REAL_NOW = Date.now;
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };

function rig() {
  const clock = { now: 1_800_000_000_000, timers: [] };
  Date.now = () => clock.now;
  const sleep = (ms) => new Promise((r) => clock.timers.push({ at: clock.now + ms, r }));
  const advance = async (ms) => {
    const end = clock.now + ms;
    for (;;) {
      await flush();
      const due = clock.timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      clock.timers.splice(clock.timers.indexOf(due), 1);
      clock.now = Math.max(clock.now, due.at);
      due.r();
    }
    clock.now = end;
    await flush();
  };
  const cx = { spawn: (f) => { f(cx); }, notify() {}, timer: { every() {} }, sleep };
  const m = Object.create(Mod.prototype);
  m.init({}, cx);
  // init's first polls ran against the default fake exec (they ended at once): forget them, the tests set the records they need.
  const ready = flush().then(() => { world.execCalls = []; m.radar.clear(); m.recs.clear(); m.prsRan?.clear(); m.failed?.clear(); });
  return { clock, cx, m, advance, ready };
}
const cleanup = () => { Date.now = REAL_NOW; world.agents = []; world.spaces = []; world.execCalls = []; world.execFn = undefined; world.notices = []; world.files = new Map(); world.reads = []; };
const GOOD = () => ({ ok: true, tree: [], nodes: [], openPrs: [], tried: 0, okAt: Date.now() });
// Execs of `on` (null: local) that never settle; `ends[i]` ends the i-th late.
const hang = (on = null) => {
  const ends = [];
  world.execFn = (cmd, args, opts) => ((opts?.on ?? null) === on ? new Promise((r) => ends.push(r)) : { code: 1, stdout: "" });
  return ends;
};
const calls = (word, on = null) => world.execCalls.filter((c) => (c[2]?.on ?? null) === on && c[1].includes(word)).length;

test("radar: the watchdog frees the key, the next poll issues again, and the late settle of the first leaves the second's key alone", async () => {
  cleanup();
  const { m, cx, advance, ready } = rig();
  await ready;
  m.radar.set("local", GOOD());
  const ends = hang();
  m.poll(cx);
  await advance(0);
  assert.equal(calls("radar"), 1);
  await advance(35_000);
  assert.equal(m.busy.has("local"), false, "freed at the watchdog");
  assert.equal(m.abandoned.get("local"), 1);
  await advance(3000);
  m.poll(cx);
  await advance(0);
  assert.equal(calls("radar"), 2, "a second exec at the normal time");
  assert.equal(m.busy.has("local"), true);
  ends[0]({ code: 1, stdout: "" });
  await advance(0);
  assert.equal(m.busy.has("local"), true, "the late settle of the old exec leaves the newer key busy");
  assert.equal(m.abandoned.has("local"), false, "its count is undone");
  cleanup();
});

test("radar: two abandoned execs of a key, no third; one settles, the next goes out", async () => {
  cleanup();
  const { m, cx, advance, ready } = rig();
  await ready;
  m.radar.set("local", GOOD());
  const ends = hang();
  for (let s = 0; s < 200; s++) { m.poll(cx); await advance(1000); }
  assert.equal(calls("radar"), 2, "ABANDON_MAX execs and no more");
  assert.equal(m.abandoned.get("local"), 2);
  ends[0]({ code: 1, stdout: "" });
  await advance(0);
  for (let s = 0; s < 10; s++) { m.poll(cx); await advance(1000); }
  assert.equal(calls("radar"), 3, "one settled: the next is issued");
  cleanup();
});

test("remote gate: the radar watchdog hands its slot back once, so a queued hc get starts; the late settle frees nothing twice", async () => {
  cleanup();
  world.spaces = [{ id: 1, machine: "box" }];
  const { m, cx, advance, ready } = rig();
  await ready;
  m.radar.set("local", GOOD());
  m.radar.set("box", { ...GOOD(), tried: Date.now() - 20_000 });
  m.remoteTargets = new Set(["box/t1"]);
  const ends = hang("box");
  m.pollPrs(cx, Date.now()); // slot 1: a long PR poll
  m.poll(cx); // slot 2: the radar; the hc get waits in the queue
  await advance(1000);
  assert.equal(m.gates.get("box").active, 2);
  assert.equal(calls("get", "box"), 0, "the hc get waits for a slot");
  m.execT("other", ["x"], { on: "box" }, 1000, undefined, 2); // a second waiting exec
  await advance(35_000);
  assert.equal(calls("get", "box"), 1, "the freed slot serves the queued hc get");
  assert.equal(calls("x", "box"), 0, "the other waiting exec still waits");
  assert.equal(m.gates.get("box").active, 2);
  // The radar exec ends late: its slot was already given back, nothing is decremented a second time.
  ends[1]({ code: 1, stdout: "" });
  await advance(0);
  assert.equal(m.gates.get("box").active, 2, "no second release");
  assert.equal(m.gates.get("box").wait.length, 1);
  cleanup();
});

test("remote machine: with 2 abandoned execs no key of it is issued until one settles", async () => {
  cleanup();
  world.spaces = [{ id: 1, machine: "box" }];
  const { m, cx, advance, ready } = rig();
  await ready;
  m.radar.set("local", GOOD());
  m.radar.set("box", { ...GOOD(), tried: Date.now() - 20_000 });
  m.remoteTargets = new Set(["box/t1"]);
  const ends = hang("box");
  for (let s = 0; s < 80; s++) { m.poll(cx); await advance(1000); }
  assert.equal(m.abandonedOn.get("box"), 2);
  const onBox = () => world.execCalls.filter((c) => c[2]?.on === "box").length;
  const before = onBox();
  m.prsRan?.clear();
  m.pollPrs(cx, Date.now());
  await advance(1000);
  for (let s = 0; s < 40; s++) { m.poll(cx); await advance(1000); }
  assert.equal(onBox(), before, "nothing new on the machine");
  ends[0]({ code: 1, stdout: "" });
  await advance(0);
  m.pollPrs(cx, Date.now());
  await advance(0);
  assert.equal(calls("prs", "box"), 1, "one settled: the next goes out");
  cleanup();
});

for (const [what, word] of [["prs poll", "prs"], ["watch poll", "watch"]]) {
  const poll = (m, cx) => (word === "prs" ? m.pollPrs(cx, Date.now()) : m.pollWatch(cx, Date.now()));
  const key = `${word}:local`;
  const setup = async () => {
    const r = rig();
    await r.ready;
    r.m.radar.set("local", { ...GOOD(), watchSources: 1 });
    return r;
  };

  test(`${what}: the watchdog frees the key and sets prsRan; the next run follows after 30 s; a late settle leaves the newer run alone`, async () => {
    cleanup();
    const { m, cx, advance } = await setup();
    const ends = hang();
    poll(m, cx);
    await advance(0);
    assert.equal(calls(word), 1);
    await advance(20 * 60000 + 1000);
    assert.equal(m.busy.has(key), false, "freed at the watchdog");
    const ran = m.prsRan.get(key);
    assert.ok(Date.now() - ran <= 1000, "prsRan was set at the watchdog");
    await advance(10_000);
    poll(m, cx);
    await advance(0);
    assert.equal(calls(word), 1, "10 s after the watchdog: wait");
    await advance(21_000);
    poll(m, cx);
    await advance(0);
    assert.equal(calls(word), 2, "30 s after the watchdog: the next run");
    ends[0]({ code: 0, stdout: "{}" });
    await advance(0);
    assert.equal(m.busy.has(key), true, "the newer run's key is left alone");
    assert.equal(m.prsRan.get(key), ran, "prsRan is left alone");
    cleanup();
  });

  test(`${what}: two abandoned runs, no third; one settles, the next run goes out`, async () => {
    cleanup();
    const { m, cx, advance } = await setup();
    const ends = hang();
    for (let i = 0; i < 2; i++) {
      poll(m, cx);
      await advance(20 * 60000 + 1000);
      await advance(31_000);
    }
    assert.equal(calls(word), 2);
    poll(m, cx);
    await advance(0);
    assert.equal(calls(word), 2, "capped");
    ends[0]({ code: 0, stdout: "{}" });
    await advance(0);
    poll(m, cx);
    await advance(0);
    assert.equal(calls(word), 3);
    cleanup();
  });
}

const TARGET = "t1";
test("hc get: the watchdog frees the key and the next poll issues again; the late settle leaves the newer key alone", async () => {
  cleanup();
  world.agents = [{ address: TARGET, app: "pi" }];
  const { m, cx, advance, ready } = rig();
  await ready;
  const ends = hang();
  m.pollRecords(cx, Date.now());
  await advance(0);
  assert.equal(calls("get"), 1);
  await advance(15_000);
  assert.equal(m.busy.has(`hc:${TARGET}`), false, "freed at the watchdog (10 s timeout + 5 s)");
  await advance(3000);
  m.pollRecords(cx, Date.now());
  await advance(0);
  assert.equal(calls("get"), 2);
  ends[0]({ code: 1, stdout: "" });
  await advance(0);
  assert.equal(m.busy.has(`hc:${TARGET}`), true, "the newer key is left alone");
  cleanup();
});

test("hc get: a remote read that hit the watchdog keeps its records, marked stale", async () => {
  cleanup();
  world.spaces = [{ id: 1, machine: "box" }];
  const { m, cx, advance, ready } = rig();
  await ready;
  m.radar.set("local", GOOD());
  m.remoteTargets = new Set(["box/t1"]);
  const good = [{ key: "x", state: "working" }];
  m.recs.set("box/t1", { recs: good, attach: "box/t1", tried: 0 });
  hang("box");
  m.pollRecords(cx, Date.now());
  await advance(20_001);
  const rec = m.recs.get("box/t1");
  assert.equal(rec.stale, true);
  assert.deepEqual(rec.recs, good);
  assert.equal(m.busy.has("hc:box/t1"), false);
  cleanup();
});

test("hc get: two abandoned reads, no third; one settles, the next goes out", async () => {
  cleanup();
  world.agents = [{ address: TARGET, app: "pi" }];
  const { m, cx, advance, ready } = rig();
  await ready;
  const ends = hang();
  for (let s = 0; s < 120; s++) { m.pollRecords(cx, Date.now()); await advance(1000); }
  assert.equal(calls("get"), 2);
  ends[0]({ code: 1, stdout: "" });
  await advance(0);
  for (let s = 0; s < 5; s++) { m.pollRecords(cx, Date.now()); await advance(1000); }
  assert.equal(calls("get"), 3);
  cleanup();
});

// pollShows: reads of plan.json that never answer.
const showMod = (rg) => {
  const doc = parseRadarDoc(JSON.stringify({ v: 1, roots: [sess("fm", "foreman", { hcTerminal: "t1", show: { dir: "/s/fm", plan: 3 } })] }));
  rg.m.radar = new Map([["local", { ok: true, tree: buildTree(doc.nodes), nodes: doc.nodes, openPrs: [], tried: Date.now() }]]);
  const ends = [];
  world.files = { get: () => new Promise((r) => ends.push(r)) };
  return ends;
};

test("pollShows: after the watchdog the next pollShows reads again; a late finish writes nothing and leaves the newer key alone", async () => {
  cleanup();
  const rg = rig();
  await rg.ready;
  const ends = showMod(rg);
  const { m, cx, advance } = rg;
  m.pollShows(cx, Date.now());
  await advance(0);
  assert.equal(world.reads.length, 1);
  await advance(35_000);
  assert.equal(m.busy.has("show:local|/s/fm"), false, "freed at the watchdog");
  const read = m.shows.get("local|/s/fm").read;
  await advance(31_000);
  m.pollShows(cx, Date.now());
  await advance(0);
  assert.equal(world.reads.length, 2);
  ends[0]('{"v":1}');
  await advance(0);
  assert.equal(m.busy.has("show:local|/s/fm"), true, "the newer key is left alone");
  assert.equal(m.shows.get("local|/s/fm").read, read, "the late finish wrote nothing");
  cleanup();
});

test("pollShows: two abandoned reads of a show key, no third; one ends, the next read goes out", async () => {
  cleanup();
  const rg = rig();
  await rg.ready;
  const ends = showMod(rg);
  const { m, cx, advance } = rg;
  for (let i = 0; i < 2; i++) { m.pollShows(cx, Date.now()); await advance(35_000); await advance(31_000); }
  assert.equal(world.reads.length, 2);
  m.pollShows(cx, Date.now());
  await advance(0);
  assert.equal(world.reads.length, 2, "capped");
  ends[0](null);
  await advance(0);
  m.pollShows(cx, Date.now());
  await advance(0);
  assert.equal(world.reads.length, 3);
  cleanup();
});
