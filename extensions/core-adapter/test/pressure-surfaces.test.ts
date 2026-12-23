// Pressure surfaces (R5 P1c): the presence file field and the doctor and status lines.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pressureLines } from "../doctorlines.ts";
import { LiveState, liveDir } from "../livestate.ts";
import { pressureDoctorLine, pressurePath, pressureStatusLine } from "../pressure.ts";
import type { PressureState } from "../pressure.ts";
import { trackedTmp } from "./_tmpbase.ts";

const read = (d: string, id: string) => JSON.parse(fs.readFileSync(path.join(liveDir(d), `${id}.json`), "utf8"));
const start = (pressure: () => { level: string; reasons: string[] } | null) => {
  const d = trackedTmp("ls-pr-");
  const l = LiveState.start({ agentDir: d, sessionId: "p", cwd: "/w", mode: "rpc", env: {} }, () => [], undefined, undefined, pressure)!;
  return { d, l };
};

test("snapshot carries pressure only when the level is high or critical", () => {
  let cur: { level: string; reasons: string[] } | null = { level: "high", reasons: ["load", "mem"] };
  const { d, l } = start(() => cur);
  assert.deepEqual(read(d, "p").pressure, { level: "high", reasons: ["load", "mem"] });
  cur = { level: "ok", reasons: ["stale"] };
  assert.equal("pressure" in l.snapshot(), false);
  cur = null;
  assert.equal("pressure" in l.snapshot(), false);
  cur = { level: "critical", reasons: ["disk"] };
  assert.deepEqual(l.snapshot().pressure, { level: "critical", reasons: ["disk"] });
  l.stop();
});

test("a throwing pressure source leaves the snapshot without the field", () => {
  const { l } = start(() => {
    throw new Error("boom");
  });
  assert.equal("pressure" in l.snapshot(), false);
  l.stop();
});

const state = (over: Partial<PressureState>): PressureState => ({ level: "ok", reasons: [], at: "2026-01-01T12:00:00Z", host: {}, ...over });

test("doctor line: values, reasons and unknown fields", () => {
  assert.equal(
    pressureDoctorLine(state({ level: "high", reasons: ["load", "mem"], host: { loadPerCore: 1.8, load1PerCore: 3.25, freeMemMB: 512, freeDiskGB: 40.25 } })),
    "INFO pressure: high (load, mem) load5/core=1.80 load1/core=3.25 freeMem=512MB freeDisk=40.3GB swap=unknown",
  );
  assert.equal(pressureDoctorLine(state({ host: { loadPerCore: null, freeMemMB: 2048 } })), "INFO pressure: ok (none) load5/core=unknown load1/core=unknown freeMem=2048MB freeDisk=unknown swap=unknown");
});

test("doctor's pressure line gives swap in GB or unknown for a missing or failed probe", () => {
  assert.match(pressureDoctorLine(state({ host: { swapUsedMB: 16384 } })), / swap=16GB$/);
  assert.match(pressureDoctorLine(state({ host: { swapUsedMB: 0 } })), / swap=0GB$/);
  for (const host of [{}, { swapUsedMB: null }]) assert.match(pressureDoctorLine(state({ host })), / swap=unknown$/);
});

test("doctor records a fresh edge but never a stored old sample after a failed sampler", async () => {
  const agentDir = trackedTmp("doctor-swap-");
  const file = pressurePath(agentDir);
  const causeFile = path.join(path.dirname(file), "swap-causes.json");
  const sample = state({ host: { swapUsedMB: 8192, totalMemMB: 32768, freeMemMB: 2000 } });
  const text = JSON.stringify(sample);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  const deps = { agentDir, cwd: agentDir, config: {}, env: {}, now: () => Date.parse(sample.at) };
  const failed = await pressureLines({ ...deps, run: async () => ({ ok: false, text }) });
  assert.equal(failed.length, 1);
  assert.match(failed[0]!, /swap=8GB/);
  assert.equal(fs.existsSync(causeFile), false);
  const a = await pressureLines({ ...deps, run: async () => ({ ok: true, text }) });
  assert.equal(a.length, 2);
  assert.match(a[1]!, /INFO swap cause: 2026-01-01T12:00:00Z amber swap=8GB RAM=32GB freeMem=2000MB/);
  assert.ok(a[1]!.includes(causeFile));
  const saved = fs.readFileSync(causeFile, "utf8");
  assert.equal((JSON.parse(saved).records as unknown[]).length, 1);
  assert.deepEqual(await pressureLines({ ...deps, run: async () => { throw new Error("failed sample"); } }), a);
  assert.equal(fs.readFileSync(causeFile, "utf8"), saved);
});

test("doctor shows the top two from the last cause record, including after a failed probe", async () => {
  const agentDir = trackedTmp("doctor-swap-top-");
  const file = path.join(path.dirname(pressurePath(agentDir)), "swap-causes.json");
  const at = "2026-01-01T12:00:00Z";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, band: "red", seenAt: at, records: [{
    id: "last", at, band: "red", swapUsedMB: 16384, totalMemMB: 32768, freeMemMB: null,
    top: ["Wattle", "Poppy", "Olive"].map((name, i) => ({ name, count: i + 1, memMB: 3072 - i * 1024, residentMB: 1024, swappedMB: null })),
  }] }));
  const lines = await pressureLines({ agentDir, cwd: agentDir, config: {}, env: {}, now: () => Date.parse(at), run: async () => undefined });
  assert.match(lines[0]!, /swap=unknown$/);
  assert.match(lines[1]!, /freeMem=unknown.*Wattle 3GB.*Poppy 2GB/);
  assert.doesNotMatch(lines[1]!, /Olive/);
});

test("status line: level, reasons and the age of the sample", () => {
  const now = Date.parse("2026-01-01T12:00:42Z");
  assert.equal(pressureStatusLine(state({ level: "critical", reasons: ["disk"] }), now), "pressure: critical (disk) sampled 42s ago");
  assert.equal(pressureStatusLine(state({}), now), "pressure: ok (none) sampled 42s ago");
});
