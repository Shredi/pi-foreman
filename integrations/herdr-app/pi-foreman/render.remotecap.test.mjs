// Remote execs of the mod are capped per machine (D311/D318): a slow process start per exec must not starve the radar, re-issue an
// unsettled call, clear the details on a timeout, or hold a link click. A fake clock stands in for the app's 10 s exec start.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { world } = stubs;

const REAL_NOW = Date.now;
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };

function rig() {
  const clock = { now: 1_800_000_000_000, timers: [] };
  Date.now = () => clock.now;
  const sleep = (ms) => new Promise((r) => clock.timers.push({ at: clock.now + ms, r }));
  const delay = (ms, v) => sleep(ms).then(() => v);
  const advance = async (ms, each) => {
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
    each?.();
  };
  const cx = { spawn: (f) => { f(cx); }, notify() {}, timer: { every() {} }, sleep };
  const m = Object.create(Mod.prototype);
  m.init({}, cx);
  return { clock, cx, m, advance, delay };
}
const cleanup = () => { Date.now = REAL_NOW; world.agents = []; world.spaces = []; world.execCalls = []; world.execFn = undefined; world.platform = undefined; world.notices = []; };
const RADAR_DOC = JSON.stringify({ v: 1, now: "2026-11-21T12:00:00Z", roots: [], openPrs: [] });

test("50 remote terminals through pollRecords, 10 s per exec start: the radar record is ok within two intervals, at most 2 execs in flight, a link opens within 2 s", async () => {
  cleanup();
  world.platform = "linux";
  world.spaces = [{ id: 1, machine: "box" }];
  const { m, cx, advance, delay } = rig();
  m.remoteTargets = new Set(Array.from({ length: 50 }, (_, i) => `box/t${i}`));
  m.radar.set("local", { ok: true, tree: [], nodes: [], openPrs: [], tried: Date.now() });
  // The remote radar is not due yet, so the 50 hc gets of pollRecords fill the queue first; it falls due 5 s later.
  const t0 = Date.now();
  m.radar.set("box", { ok: true, tree: [], nodes: [], openPrs: [], tried: t0 - 10_000, okAt: t0 - 10_000 });
  let inflight = 0;
  let peak = 0;
  let hold = false;
  world.execFn = async (cmd, args, opts) => {
    if (opts?.on !== "box") return { code: 0, stdout: "" };
    if (hold && (args.includes("poll") || args.includes("held"))) return new Promise(() => {});
    inflight++; peak = Math.max(peak, inflight);
    await delay(10_000);
    inflight--;
    return args.includes("radar") ? { code: 0, stdout: RADAR_DOC } : { code: 1, stdout: "" };
  };
  const hcGets = () => world.execCalls.filter((c) => c[1]?.[0] === "get").length;
  m.poll(cx);
  await advance(0);
  const queued = m.gates?.get("box")?.wait.length ?? 0;
  assert.ok(hcGets() + queued >= 40, `hc gets issued ${hcGets()} + queued ${queued}`);
  let okAt = null;
  for (let s = 0; s < 40; s++) {
    await advance(1000);
    m.poll(cx);
    if (okAt === null && m.radar.get("box")?.okAt > t0) okAt = Date.now() - t0;
  }
  // Due at 5 s; two radar intervals later is 35 s.
  assert.ok(okAt !== null && okAt <= 35_000, `radar ok at ${okAt}`);
  assert.ok(peak <= 2, `peak in flight ${peak}`);
  assert.ok(peak >= 1);
  // 10+ remote execs are queued now: a click on a link still opens at once.
  assert.ok((m.gates.get("box").wait.length) >= 10, "remote execs still queued");
  // Both slots of the machine go to a running PR poll and an hc get that never settle: an opener that waits behind the remote gate cannot run.
  hold = true;
  m.execT("foreman", ["prs", "poll"], { on: "box" }, 20 * 60000, undefined, 2);
  m.execT("hc", ["get", "held", "--json"], { on: "box" }, 30000, undefined, 1);
  for (let s = 0; s < 2000 && m.gates.get("box").active < 2; s++) { m.poll(cx); await advance(1000); }
  assert.equal(m.gates.get("box").active, 2, "both slots of the machine are held");
  world.execCalls.length = 0;
  m.openUrl("https://example.com/pr/1", cx);
  await advance(2000);
  assert.ok(world.execCalls.some((c) => c[0] === "xdg-open"), "the opener ran within 2 s");
  cleanup();
});

test("a hung remote machine: the watchdogs free the keys, but with 2 abandoned execs nothing new goes out until one settles", async () => {
  cleanup();
  world.spaces = [{ id: 1, machine: "box" }];
  const { m, cx, advance } = rig();
  m.radar.set("local", { ok: true, tree: [], nodes: [], openPrs: [], tried: Date.now() });
  m.remoteTargets = new Set(["box/t1"]);
  const hung = [];
  world.execFn = (cmd, args, opts) => (opts?.on === "box" ? new Promise((r) => hung.push(r)) : { code: 1, stdout: "" });
  for (let s = 0; s < 200; s++) { m.poll(cx); await advance(1000); }
  const on = (word) => world.execCalls.filter((c) => c[2]?.on === "box" && c[1].includes(word)).length;
  assert.equal(on("radar"), 1, "one radar exec");
  assert.equal(on("get"), 1, "one hc get");
  assert.equal(m.busy.has("box"), false, "the watchdog freed the radar key");
  assert.equal(m.abandonedOn.get("box"), 2, "both abandoned execs count against the machine");
  assert.equal(m.gates.get("box").active, 0, "both slots were handed back");
  // One of them settles at last: the machine is asked again.
  hung[0]({ code: 1, stdout: "" });
  await advance(1000);
  for (let s = 0; s < 40; s++) { m.poll(cx); await advance(1000); }
  assert.ok(on("radar") + on("get") > 2, "a new exec went out once one abandoned exec had settled");
  cleanup();
});

test("a remote radar timeout counts from the exec start, not from the queue", async () => {
  cleanup();
  world.spaces = [{ id: 1, machine: "box" }];
  const { m, cx, advance, delay } = rig();
  m.radar.set("local", { ok: true, tree: [], nodes: [], openPrs: [], tried: Date.now() });
  m.radar.set("box", { ok: true, tree: [], nodes: [], openPrs: [], tried: Date.now() - 10000 });
  let missed = false;
  world.execFn = async (cmd, args, opts) => {
    if (opts?.on !== "box") return { code: 1, stdout: "" };
    await delay(args.includes("radar") ? 5000 : 45_000);
    return args.includes("radar") ? { code: 0, stdout: RADAR_DOC } : { code: 1, stdout: "" };
  };
  // One long exec (a PR poll, priority 2) and one hc get hold both slots for 45 s: the radar waits in the queue past its 35 s watchdog.
  m.execT("foreman", ["prs", "poll"], { on: "box" }, 20 * 60000, undefined, 2);
  m.execT("hc", ["get", "t1"], { on: "box" }, 30000, undefined, 1);
  for (let s = 0; s < 70; s++) { m.poll(cx); await advance(1000); missed ||= (m.radar.get("box")?.misses ?? 0) > 0; }
  const rec = m.radar.get("box");
  assert.equal(rec.ok, true);
  assert.ok(rec.okAt > Date.now() - 70_000 && rec.okAt > 1_800_000_000_000, "the radar read landed");
  assert.equal(missed, false, "no miss recorded for the time spent in the queue");
  cleanup();
});

test("a failed remote refresh keeps the last good radar and hc records, marked stale, past five misses", async () => {
  cleanup();
  world.spaces = [{ id: 1, machine: "box" }];
  const { m, cx, advance } = rig();
  m.radar.set("local", { ok: true, tree: [], nodes: [], openPrs: [], tried: Date.now() });
  m.radar.set("box", { ok: true, tree: [], nodes: [{ key: "k", name: "s", machine: "box", state: "working" }], openPrs: [{ number: 7 }], tried: 0, okAt: Date.now() });
  m.remoteTargets = new Set(["box/t1"]);
  const goodRec = [{ key: "x", state: "working" }];
  m.recs.set("box/t1", { recs: goodRec, attach: "box/t1", tried: 0 });
  world.execFn = () => ({ code: 1, stdout: "" });
  for (let s = 0; s < 400; s++) { m.poll(cx); await advance(1000); }
  const rec = m.radar.get("box");
  assert.equal(rec.ok, true, "the details are kept");
  assert.deepEqual(rec.openPrs, [{ number: 7 }]);
  assert.ok(rec.misses > 5);
  assert.ok(rec.nodes[0].remoteStale > 0, "the node carries the stale mark the model draws");
  const hc = m.recs.get("box/t1");
  assert.deepEqual(hc.recs, goodRec);
  assert.equal(hc.stale, true);
  cleanup();
});
