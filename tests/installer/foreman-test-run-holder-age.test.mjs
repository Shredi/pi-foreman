// scripts/foreman_test_run.mjs: the holder's age and usual run time in every wait line.
import "./_sandbox-home.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const { holderText, slotWaitLine, lightSlotWaitLine, usualRunMs, usualOfDir, appendHistory } = await import(pathToFileURL(path.join(ROOT, "scripts", "foreman_test_run.mjs")).href);

const dirs = [];
const tmp = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-holder-age-")));
  dirs.push(d);
  return d;
};
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const MIN = 60_000;
const NOW = Date.parse("2026-12-12T12:00:00Z");
const holder = (min, command = "npm test") => ({ id: "h1", pid: 7, cwd: "/w", started: NOW - min * MIN, command });
const run = (command, minutes, extra = {}) => ({
  id: `r${Math.random()}`,
  command,
  enqueued: new Date(NOW - 3 * 3600_000).toISOString(),
  acquired: new Date(NOW - 3 * 3600_000).toISOString(),
  ended: new Date(NOW - 3 * 3600_000 + minutes * MIN).toISOString(),
  exit: 0,
  ...extra,
});
const hist = (dir, runs) => runs.forEach((r) => appendHistory(dir, r));

test("holderText shows the running time, with the usual time and the over mark only when known", () => {
  assert.match(holderText(holder(31), { now: NOW }), /^run h1 \(pid 7, cwd \/w\), since \d\d:\d\d \(running 31 min\): npm test$/);
  assert.match(holderText(holder(31), { now: NOW, usualMs: 12 * MIN }), /\(running 31 min, usual 12 min, over its usual time\): npm test$/);
  assert.match(holderText(holder(17), { now: NOW, usualMs: 12 * MIN }), /\(running 17 min, usual 12 min\): npm test$/, "1.4x is not over");
  assert.doesNotMatch(holderText(holder(18), { now: NOW, usualMs: 12 * MIN }), /over/, "exactly 1.5x is not over");
  assert.match(holderText(holder(18.5), { now: NOW, usualMs: 12 * MIN }), /over its usual time/);
});

test("holderText shows no age for a non-finite start", () => {
  const t = holderText({ id: "x", pid: 1, started: Number.NaN }, { now: NOW });
  assert.doesNotMatch(t, /running|undefined/);
  assert.doesNotMatch(holderText(holder(1), { now: NOW, usualMs: Number.NaN }), /usual/);
});

test("usualRunMs is the median of at least 3 runs of the same command; reuse lines and other commands do not count", () => {
  const dir = tmp();
  hist(dir, [run("npm test", 10), run("npm test", 30), run("npm test", 12), run("npm test", 999, { reusedFrom: "z" }), run("npm test", 5, { acquired: null }), run("other", 50)]);
  assert.equal(usualRunMs(dir, "npm test", NOW), 12 * MIN);
  assert.equal(usualRunMs(dir, "other", NOW), undefined, "one run is too few");
  assert.equal(usualRunMs(dir, undefined, NOW), undefined);
  assert.equal(usualRunMs(undefined, "npm test", NOW), undefined);
});

test("usualRunMs ignores runs older than 7 days and caches per history dir for a minute", () => {
  const a = tmp();
  const b = tmp();
  const old = (m) => run("npm test", m, { ended: new Date(NOW - 8 * 86_400_000).toISOString() });
  hist(a, [old(1), old(2), old(3), run("npm test", 4)]);
  assert.equal(usualRunMs(a, "npm test", NOW), undefined);
  hist(b, [run("npm test", 4), run("npm test", 6), run("npm test", 8)]);
  assert.equal(usualRunMs(b, "npm test", NOW), 6 * MIN, "another dir does not share the entry");
  hist(b, [run("npm test", 100)]);
  assert.equal(usualRunMs(b, "npm test", NOW + 30_000), 6 * MIN, "cached within a minute");
  assert.equal(usualRunMs(b, "npm test", NOW + 61_000), 7 * MIN, "reread after a minute");
});

test("slot wait lines and usualOfDir carry the usual time; without usualOf they carry the age only", () => {
  const dir = tmp();
  // usualOfDir reads the history against the real clock, so these entries end 3 hours before the real now (the fixed NOW would fall out of the 7-day window).
  const real = Date.now() - 3 * 3600_000;
  const recent = () => run("npm test", 10, { enqueued: new Date(real).toISOString(), acquired: new Date(real).toISOString(), ended: new Date(real + 10 * MIN).toISOString() });
  hist(dir, [recent(), recent(), recent()]);
  const h = [{ ...holder(30), started: Date.now() - 30 * MIN }];
  const withUsual = slotWaitLine(h, 2, "queue position 1 of 1", usualOfDir(dir));
  assert.match(withUsual, /^waiting for a targeted test slot \(1 of 2 busy\), queue position 1 of 1; held by: run h1 .*\(running 30 min, usual 10 min, over its usual time\): npm test$/);
  assert.match(lightSlotWaitLine(h, 2, "queue position 1 of 1", usualOfDir(dir)), /light test slot .*usual 10 min, over its usual time/);
  assert.match(slotWaitLine(h, 2, "p"), /\(running 30 min\): npm test$/);
});
