// Grouped usage rows and money amounts (docs/herdr.md#status-strip): source parsing, the pure fold, and the sampler.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { StripSampler, stripPath } from "../strip.ts";
import type { StripDeps, StripDoc } from "../strip.ts";
import { HOUR_MS, WEEK_MS, foldGroups, parseSourceOutput, quotaDoc } from "../strip-model.ts";
import type { CpuTimes, QuotaValue, Sample } from "../strip-model.ts";
import type { StatusRunResult } from "../extstatus.ts";
import type { Timers } from "../prwatch.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const win = process.platform === "win32";
const NOW = Date.parse("2026-03-04T12:00:00Z"); // a Wednesday
const day = 24 * HOUR_MS;
const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

// ---- parseSourceOutput ----

test("parse: group, groupLabel, capacity, amount and unit are read and bounded; old rows keep their shape", () => {
  const rows = parseSourceOutput(JSON.stringify([
    { id: "a", label: "A", used: 0.2 },
    { id: "b", label: "B", used: 0.3, group: "week", groupLabel: "All accounts", capacity: 5 },
    { id: "c", used: 0.1, group: "week", capacity: 0 },
    { id: "d", used: 0.1, group: "week", capacity: 101 },
    { id: "e", used: 0.1, group: "week", capacity: "2" },
    { id: "f", used: 0.1, group: "BAD GROUP", groupLabel: "x" },
    { id: "g", amount: 41.2049, unit: "€" },
    { id: "h", amount: 1e9, unit: "€" },
  ]))!;
  const more = parseSourceOutput(JSON.stringify([{ id: "i", amount: "5" }, { id: "j", amount: -3, unit: "\u0007ab\ncdefg" }]))!;
  assert.deepEqual(rows[0], { id: "a", label: "A", used: 0.2, resetsAt: null, periodMs: null });
  assert.deepEqual([rows[1].group, rows[1].groupLabel, rows[1].capacity], ["week", "All accounts", 5]);
  assert.deepEqual(rows.slice(2, 5).map((r) => r.capacity), [1, 1, 1], "invalid capacity is 1");
  assert.equal(rows[5].group, undefined);
  assert.equal(rows[5].groupLabel, undefined);
  assert.deepEqual([rows[6].amount, rows[6].unit], [41.2, "€"]);
  assert.equal(rows[7].amount, undefined);
  assert.equal(more[0].amount, undefined);
  assert.deepEqual([more[1].amount, more[1].unit], [-3, "abcd"]);
});

test("parse: the 8-row cap counts before the fold", () => {
  const rows = parseSourceOutput(JSON.stringify(Array.from({ length: 12 }, (_, i) => ({ id: `r${i}`, used: 0.1, group: "w" }))))!;
  assert.equal(rows.length, 8);
});

// ---- foldGroups ----

const mv = (id: string, used: number | null, o: Partial<QuotaValue> = {}): QuotaValue => ({
  key: `s:${id}`, label: id, used, resetsAt: NOW + 3 * day, periodMs: WEEK_MS, group: "week", ...o,
});
const fold = (values: QuotaValue[], samples: Record<string, Sample[]> = {}) =>
  foldGroups(values, values.map((v) => quotaDoc(v, NOW, samples[v.key] ?? [])), NOW);

test("fold: used and pace are capacity-weighted means, earliest reset, first groupLabel wins, at the first member's position", () => {
  const out = fold([
    mv("x", 0.5, { key: "s:x", group: undefined }),
    mv("a", 0.2, { resetsAt: NOW + 6 * day, groupLabel: "Claude week" }), // pace 1/7
    mv("b", 0.3, { resetsAt: NOW + 2 * day, groupLabel: "Second", capacity: 3 }), // pace 5/7
  ]);
  assert.deepEqual(out.map((d) => d.key), ["s:x", "s:week"]);
  const g = out[1];
  assert.equal(g.label, "Claude week");
  assert.equal(g.used, 0.275); // (0.2 + 0.9) / 4
  assert.equal(g.pace, Math.round(((1 / 7 + 3 * (5 / 7)) / 4) * 10000) / 10000);
  assert.equal(g.resetsAt, iso(NOW + 2 * day));
  assert.equal(g.amount, undefined);
});

test("fold: the Tuesday/Friday example gives the mean pace 3/7; default label is the group id", () => {
  const g = fold([mv("a", 0.2, { resetsAt: NOW + 6 * day }), mv("b", 0.3, { resetsAt: NOW + 2 * day })])[0];
  assert.equal(g.pace, Math.round((3 / 7) * 10000) / 10000);
  assert.equal(g.used, 0.25);
  assert.equal(g.label, "week");
  assert.equal(g.key, "s:week");
});

test("fold: no counting member gives a dash; a member without pace removes the marker and the tone", () => {
  assert.deepEqual(fold([mv("a", null), mv("b", null)])[0], { key: "s:week", label: "week", used: null, tone: "neutral" });
  const g = fold([mv("a", 0.9), mv("b", 0.1, { resetsAt: null, periodMs: null })])[0];
  assert.equal(g.pace, undefined);
  assert.equal(g.tone, "neutral");
  assert.equal(g.used, 0.5);
});

test("fold: a member past its reset counts as used 0, pace 0 and not red (Ruling 1)", () => {
  const g = fold([mv("a", 0.8, { resetsAt: NOW + 3.5 * day }), mv("b", 1.5, { resetsAt: NOW - HOUR_MS })])[0];
  assert.equal(g.used, 0.4);
  assert.equal(g.pace, 0.25, "(0.5 + 0) / 2");
  assert.equal(g.resetsAt, iso(NOW + 3.5 * day));
  assert.notEqual(g.tone, "red");
});

test("fold: an ungrouped row with a group's id is dropped; a member whose id is its group works", () => {
  const out = fold([mv("week", 0.4, { group: undefined, label: "dup" }), mv("a", 0.2)]);
  assert.deepEqual(out.map((d) => d.key), ["s:week"], "key clash: the group wins");
  const clash = fold([mv("week", 0.2), mv("b", 0.4)]);
  assert.deepEqual(clash.map((d) => [d.key, d.used]), [["s:week", 0.3]]);
});

test("fold: an overrun member is capped at 1 (A 1.3 + B 0.7 gives 0.85, not red)", () => {
  const g = fold([mv("a", 1.3, { resetsAt: NOW + 6 * day }), mv("b", 0.7, { resetsAt: NOW + 6 * day })])[0];
  assert.equal(g.used, 0.85);
  assert.notEqual(g.tone, "red");
});

test("tone: red at combined used 1; red when every member is red on its own; one red and one green is not red; amber ahead of pace", () => {
  assert.equal(fold([mv("a", 1.3), mv("b", 1)])[0].tone, "red");
  // steep samples over the last seventh of the week: forecast red for b; a is stuck at 100 % (zero slope)
  const t = Math.round(NOW / 1000);
  const steep: Sample[] = [[t - 20 * 3600, 0.5], [t - 1000, 0.8]];
  const red = fold([mv("a", 1), mv("b", 0.82)], { "s:b": steep });
  assert.equal(red[0].tone, "red");
  const mixed = fold([mv("a", 0.1), mv("b", 0.82)], { "s:b": steep });
  assert.notEqual(mixed[0].tone, "red");
  assert.equal(fold([mv("a", 0.8, { resetsAt: NOW + 3.5 * day }), mv("b", 0.8, { resetsAt: NOW + 3.5 * day })])[0].tone, "amber");
  assert.equal(fold([mv("a", 0.5, { resetsAt: NOW + 3.5 * day })])[0].tone, "green");
});

test("amount: a doc carries amount and unit; a row past its reset is a plain dash", () => {
  const v: QuotaValue = { key: "s:c", label: "C", used: null, resetsAt: null, periodMs: null, amount: 41.2, unit: "€" };
  assert.deepEqual(quotaDoc(v, NOW, []), { key: "s:c", label: "C", used: null, tone: "neutral", amount: 41.2, unit: "€" });
  assert.equal(quotaDoc({ ...v, used: 0.3 }, NOW, []).amount, 41.2);
  assert.deepEqual(quotaDoc({ ...v, resetsAt: NOW - 1 }, NOW, []), { key: "s:c", label: "C", used: null, tone: "neutral" });
});

// ---- sampler ----

function rig(config: unknown) {
  const root = mkTestTmp("pf-stripgrp-");
  const agentDir = path.join(root, "agent");
  const ws = path.join(root, "ws");
  const bin = path.join(root, "bin");
  for (const d of [agentDir, ws, bin]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(bin, "usagecmd"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const clock = { now: NOW };
  const cfg = { value: config };
  const reply = { fn: (): Partial<StatusRunResult> => ({ stdout: "[]" }) };
  const cpus: CpuTimes[] = [{ times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } }];
  const s = new StripSampler({
    agentDir, diskPath: () => ws, workspace: () => ws, cwd: () => ws, sessionId: () => "s1", config: () => cfg.value,
    env: { PATH: bin }, platform: process.platform, trace: () => undefined, cpus: () => cpus, now: () => clock.now,
    timers: { set: () => 0, clear: () => undefined } as Timers,
    spawner: async () => ({ code: 0, stdout: "[]", stderr: "", overflow: false, timedOut: false, ...reply.fn() }),
  } as StripDeps);
  const read = (): StripDoc => JSON.parse(fs.readFileSync(stripPath(agentDir), "utf8")) as StripDoc;
  const round = async (): Promise<void> => {
    s.tick();
    await s.drain();
    clock.now += 1000;
    s.tick();
  };
  return { s, clock, cfg, reply, read, round, done: () => rmTestTmp(root) };
}
const conf = (extra: Record<string, unknown> = {}): unknown => ({ sidebar: { strip: { quotas: { claude: false, sources: { team: { command: "usagecmd", seconds: 60 } }, ...extra } } } });
const acct = (id: string, used: number, extra: Record<string, unknown> = {}) =>
  ({ id, label: id, used, group: "week", groupLabel: "Claude week", resetsAt: iso(NOW + 3.5 * day), period: "7d", ...extra });

test("sampler: a group shows one combined row, members keep their samples, hide and order take the combined key, strip.json carries amount and unit", { skip: win }, async (t) => {
  const r = rig(conf());
  t.after(r.done);
  r.reply.fn = () => ({ stdout: JSON.stringify([acct("acct-a", 0.2), acct("acct-b", 0.4), { id: "credits-a", label: "Credits A", amount: 41.2, unit: "€" }]) });
  await r.round();
  const doc = r.read();
  assert.deepEqual(doc.quotas?.map((q) => [q.key, q.label, q.used]), [["team:week", "Claude week", 0.3], ["team:credits-a", "Credits A", null]]);
  assert.deepEqual([doc.quotas![1].amount, doc.quotas![1].unit], [41.2, "€"]);
  assert.deepEqual(Object.keys(doc.samples).sort(), ["team:acct-a", "team:acct-b", "team:credits-a"]);
  r.cfg.value = conf({ order: ["team:credits-a", "team:week"] });
  r.clock.now += 10_000;
  r.s.tick();
  assert.deepEqual(r.read().quotas?.map((q) => q.key), ["team:credits-a", "team:week"]);
  r.cfg.value = conf({ hide: ["team:week"] });
  r.clock.now += 10_000;
  r.s.tick();
  assert.deepEqual(r.read().quotas?.map((q) => q.key), ["team:credits-a"]);
});

test("sampler: one failed run keeps the amount, two failed runs make plain dashes (group too); a passed reset drops the amount", { skip: win }, async (t) => {
  const r = rig(conf());
  t.after(r.done);
  const credit = (o: Record<string, unknown> = {}) => ({ id: "credits-a", label: "Credits A", amount: 12, unit: "$", ...o });
  r.reply.fn = () => ({ stdout: JSON.stringify([acct("acct-a", 0.2), credit()]) });
  await r.round();
  r.reply.fn = () => ({ stdout: "not json" });
  r.clock.now += 60_000;
  await r.round();
  assert.equal(r.read().quotas?.find((q) => q.key === "team:credits-a")?.amount, 12, "one failed run keeps it");
  r.clock.now += 60_000;
  await r.round();
  const q = r.read().quotas!;
  assert.deepEqual(q.map((x) => [x.key, x.used, x.amount, x.unit]), [["team:week", null, undefined, undefined], ["team:credits-a", null, undefined, undefined]]);
  r.reply.fn = () => ({ stdout: JSON.stringify([credit({ resetsAt: iso(r.clock.now + 5000) })]) });
  r.clock.now += 60_000;
  await r.round();
  assert.equal(r.read().quotas?.find((x) => x.key === "team:credits-a")?.amount, 12);
  r.clock.now += 60_000;
  r.s.tick();
  const past = r.read().quotas?.find((x) => x.key === "team:credits-a");
  assert.deepEqual([past?.used, past?.amount], [null, undefined]);
});
