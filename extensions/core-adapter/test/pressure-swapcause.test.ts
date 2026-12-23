import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { PressureSampler, pressurePath, readPressure } from "../pressure.ts";
import { readSwapCauses, swapCausePath } from "../swapcause.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const NOW = Date.parse("2026-04-01T12:00:00Z");
const at = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const flush = () => new Promise<void>((done) => setImmediate(done));

// Model a process that can stay alive between kill() and close. Use the real spawner's
// 10-second deadlines, abort handling, and output parsing with this controllable child.
class Probe extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  closed = false;
  kills: (NodeJS.Signals | undefined)[] = [];
  readonly exe: string;
  constructor(exe: string) { super(); this.exe = exe; }
  kill(signal?: NodeJS.Signals) { this.kills.push(signal); return true; }
  close(code: number | null, signal?: NodeJS.Signals, output?: string) {
    if (this.closed) return;
    this.closed = true;
    this.exitCode = code;
    this.signalCode = signal ?? null;
    this.stdout.end(output);
    this.stderr.end();
    this.emit("exit", code, signal);
    this.emit("close", code, signal);
  }
  top(name: string) { this.close(0, undefined, `123 ${name} 100M 20M\n`); }
  rss() { this.close(0, undefined, "123 81920\n"); }
}

function rig(t: TestContext) {
  const dir = mkTestTmp("pf-pressure-probes-");
  const file = pressurePath(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const causeFile = swapCausePath(file);
  const traces: Record<string, unknown>[] = [];
  const samples: number[] = [];
  const probes: Probe[] = [];
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  const platform = (value: string) => Object.defineProperty(process, "platform", { ...descriptor, value });
  platform("darwin");
  const spawn = t.mock.method(childProcess, "spawn", (exe: string) => {
    const probe = new Probe(exe);
    probes.push(probe);
    return probe;
  });
  syncBuiltinESMExports();
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: NOW });
  let swapUsedMB = 5000;
  const sampler = new PressureSampler({
    file, workspace: dir, config: () => ({ resources: { sampleSeconds: 5 } }),
    run: async () => {
      samples.push(Date.now() - NOW);
      const level = swapUsedMB === 5000 ? "critical" : "ok";
      const text = JSON.stringify({ at: at(Date.now()), level, reasons: level === "critical" ? ["mem", "swap"] : [],
        host: { swapUsedMB, totalMemMB: 10000, freeMemMB: 1000 } });
      fs.writeFileSync(file, text);
      return { ok: true, text };
    },
    trace: (r) => traces.push(r),
  });
  t.after(async () => {
    const stopped = sampler.stop();
    for (const p of probes) p.close(null, "SIGTERM");
    try { await stopped; } finally {
      spawn.mock.restore();
      syncBuiltinESMExports();
      Object.defineProperty(process, "platform", descriptor);
      rmTestTmp(dir);
    }
  });
  const advance = async (ms: number, swap = swapUsedMB) => {
    swapUsedMB = swap;
    t.mock.timers.tick(ms);
    await flush();
  };
  return { sampler, causeFile, samples, probes, traces, advance, platform,
    read: () => readSwapCauses(file), gate: () => readPressure(file, 5),
    names: () => readSwapCauses(file).records.map((r) => r.top?.[0]?.name ?? null) };
}

test("five-second ticks keep the critical gate fresh across two ten-second process probes", async (t) => {
  const r = rig(t);
  r.sampler.start();
  await flush();
  await r.advance(5000);
  await r.advance(4999);
  assert.deepEqual(r.probes.map((p) => p.exe), ["/usr/bin/top"]);
  r.probes[0]!.top("Slow");
  await flush();
  await r.advance(1);
  await r.advance(5000);
  await r.advance(1000);
  assert.deepEqual([r.gate().level, r.gate().at], ["critical", at(NOW + 15_000)]);
  assert.deepEqual(r.probes.map((p) => p.exe), ["/usr/bin/top", "/bin/ps"]);
  await r.advance(3998);
  r.probes[1]!.rss();
  await flush();
  await r.advance(2);
  assert.deepEqual(r.samples, [0, 5000, 10_000, 15_000, 20_000]);
  assert.deepEqual([r.gate().level, r.gate().at], ["critical", at(NOW + 20_000)]);
  assert.deepEqual(r.names(), ["Slow"]);
});

test("a queued crossing is stored immediately and gets its own serial process list", async (t) => {
  const r = rig(t);
  await r.advance(0, 2600);
  r.sampler.start();
  await flush();
  // Start with an amber sample; the timer will raise it to red while amber is measuring.
  assert.equal(r.read().band, "amber");
  await r.advance(5000, 5000);
  assert.deepEqual(r.read().records.map(({ id: _id, ...rec }) => rec), [
    { at: at(NOW), band: "amber", swapUsedMB: 2600, totalMemMB: 10000, freeMemMB: 1000, top: null },
    { at: at(NOW + 5000), band: "red", swapUsedMB: 5000, totalMemMB: 10000, freeMemMB: 1000, top: null },
  ]);
  assert.equal(r.probes.length, 1);
  r.probes[0]!.top("Amber");
  await flush();
  await r.advance(5000, 0);
  assert.deepEqual([r.read().band, r.read().seenAt], ["ok", at(NOW + 10_000)]);
  assert.deepEqual(r.probes.map((p) => p.exe), ["/usr/bin/top", "/bin/ps"]);
  r.probes[1]!.rss();
  await flush();
  assert.deepEqual(r.names(), ["Amber", null]);
  assert.deepEqual(r.probes.map((p) => p.exe), ["/usr/bin/top", "/bin/ps", "/usr/bin/top"]);
  r.probes[2]!.top("Red");
  await flush();
  r.probes[3]!.rss();
  await flush();
  assert.deepEqual(r.names(), ["Amber", "Red"]);
  assert.deepEqual([r.read().band, r.read().seenAt], ["ok", at(NOW + 10_000)]);
});

test("stop aborts the active recording, drains the child, and discards queued measurements", async (t) => {
  const r = rig(t);
  await r.advance(0, 2600);
  r.sampler.start();
  await flush();
  r.probes[0]!.top("Earlier");
  await flush();
  r.probes[1]!.rss();
  await flush();
  const earlier = r.read().records[0];
  await r.advance(5000, 5000);
  await r.advance(5000, 0);
  r.probes[2]!.top("Active");
  await flush();
  await r.advance(5000, 2600);
  assert.deepEqual(r.names(), ["Earlier", null, null]);
  assert.deepEqual(r.probes.map((p) => p.exe), ["/usr/bin/top", "/bin/ps", "/usr/bin/top", "/bin/ps"]);
  const bytes = fs.readFileSync(r.causeFile, "utf8");
  const active = r.probes[3]!;
  let ended = false;
  const stopped = r.sampler.stop().then(() => { ended = true; });
  await flush();
  assert.deepEqual(active.kills, [undefined]);
  assert.equal(ended, false);
  await r.advance(2000);
  assert.deepEqual(active.kills, [undefined, "SIGKILL"]);
  assert.equal(ended, false, "sending SIGKILL is not the same as reaping the child");
  active.close(null, "SIGKILL");
  await stopped;
  assert.ok(r.probes.every((p) => p.closed));
  await r.advance(20_000);
  await r.sampler.tick();
  assert.equal(r.probes.length, 4);
  assert.equal(fs.readFileSync(r.causeFile, "utf8"), bytes);
  assert.deepEqual(JSON.parse(bytes).records[0], earlier);
});

for (const outcome of ["failure", "timeout", "rejection"]) {
  test(`a cause ${outcome} leaves the gate critical and lets the next edge measure`, async (t) => {
    const r = rig(t);
    let reject!: (reason: Error) => void;
    if (outcome === "rejection") {
      r.platform("linux");
      t.mock.method(fs.promises, "readdir", () => new Promise((_resolve, fail) => { reject = fail; }));
    }
    await r.advance(0, 2600);
    r.sampler.start();
    await flush();
    r.platform("darwin");
    await r.advance(5000, 5000);
    const before = [r.gate().level, r.gate().reasons, r.names()];
    if (outcome === "rejection") reject(new Error("process directory unavailable"));
    else if (outcome === "timeout") {
      await r.advance(5000);
      assert.deepEqual(r.probes[0]!.kills, ["SIGKILL"]);
      r.probes[0]!.close(null, "SIGKILL");
    } else r.probes[0]!.close(1);
    await flush();
    assert.deepEqual(before, ["critical", ["mem", "swap"], [null, null]]);
    assert.deepEqual(r.names(), [null, null]);
    r.probes.at(-1)!.top("Next");
    await flush();
    r.probes.at(-1)!.rss();
    await flush();
    assert.deepEqual(r.names(), [null, "Next"]);
    assert.deepEqual([r.gate().level, r.gate().reasons, r.traces], ["critical", ["mem", "swap"], []]);
  });
}
