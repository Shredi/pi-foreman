// A machine with many remote terminals keeps every poll class running (D311): the hc gets hold one of the two slots at most, so the
// radar, the PR poll and the watch poll still start; an unsettled poll is never queued twice and raises no timeout notice.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { world } = stubs;

const REAL_NOW = Date.now;
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
const RADAR_DOC = JSON.stringify({ v: 1, now: "2026-11-21T12:00:00Z", roots: [], openPrs: [], watchSources: 1 });

test("50 remote terminals, 10 s exec start, 45 min: radar, PR poll and watch poll all run, at most 2 in flight and 1 hc get, no duplicate poll, no timeout notice", async () => {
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
  world.platform = "linux";
  world.spaces = [{ id: 1, machine: "box" }];
  world.agents = [];
  world.notices = [];
  world.execCalls = [];
  const m = Object.create(Mod.prototype);
  m.init({}, cx);
  m.remoteTargets = new Set(Array.from({ length: 50 }, (_, i) => `box/t${i}`));
  m.radar.set("local", { ok: true, tree: [], nodes: [], openPrs: [], tried: Date.now() });
  m.localMachines = {};
  let inflight = 0, peak = 0, hcIn = 0, hcPeak = 0;
  const starts = { radar: [], prs: [], watch: [], get: [] };
  world.execFn = async (cmd, args, opts) => {
    if (opts?.on !== "box") return { code: 0, stdout: "" };
    const kind = args.includes("radar") ? "radar" : args.includes("prs") ? "prs" : args.includes("watch") ? "watch" : args[0] === "get" ? "get" : "other";
    inflight++; peak = Math.max(peak, inflight);
    if (kind === "get") { hcIn++; hcPeak = Math.max(hcPeak, hcIn); }
    starts[kind]?.push(Date.now());
    await sleep(10_000);
    inflight--;
    if (kind === "get") hcIn--;
    return kind === "radar" ? { code: 0, stdout: RADAR_DOC } : { code: kind === "get" ? 1 : 0, stdout: "" };
  };
  // Outstanding (queued or running) copies per poll key.
  const out = new Map();
  let dup = 0;
  const orig = m.execForeman.bind(m);
  m.execForeman = (machine, args, ...rest) => {
    const k = args[0] + ":" + machine;
    if (args[0] === "prs" || args[0] === "watch") { out.set(k, (out.get(k) ?? 0) + 1); if (out.get(k) > 1) dup++; }
    return orig(machine, args, ...rest).finally(() => { if (out.has(k)) out.set(k, out.get(k) - 1); });
  };
  for (let s = 0; s < 2700; s++) {
    m.poll(cx); m.pollPrs(cx, Date.now()); m.pollWatch(cx, Date.now());
    await advance(1000);
  }
  const gap = (a) => a.slice(1).reduce((mx, t, i) => Math.max(mx, t - a[i]), 0);
  assert.ok(starts.prs.length >= 30, `remote prs polls ${starts.prs.length}`);
  assert.ok(starts.watch.length >= 30, `remote watch polls ${starts.watch.length}`);
  assert.ok(starts.prs[0] - 1_800_000_000_000 <= 60_000, "the first PR poll starts within a minute");
  // 30 s after the previous run ended + one exec of waiting + a tick.
  assert.ok(gap(starts.prs) <= 60_000, `prs gap ${gap(starts.prs)}`);
  assert.ok(gap(starts.watch) <= 60_000, `watch gap ${gap(starts.watch)}`);
  assert.ok(gap(starts.radar) <= 60_000, `radar gap ${gap(starts.radar)}`);
  assert.ok(peak <= 2, `peak in flight ${peak}`);
  assert.ok(starts.get.length > 0, "hc gets ran");
  assert.ok(hcPeak <= 1, `hc gets in flight ${hcPeak}`);
  assert.equal(dup, 0, "a poll is never queued while an earlier copy of it is unsettled");
  assert.equal(world.notices.filter((n) => /timed out/.test(n.title)).length, 0);
  Date.now = REAL_NOW; world.execFn = undefined; world.platform = undefined; world.spaces = []; world.notices = []; world.execCalls = [];
});
