// /foreman doctor: the PR tracker line and the live doctor's list-order diagnostic.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { lastPollAgeMs, trackedStateFile, trackerDoctorLine } from "../prstore.ts";
import { r11Rig } from "./_r11rig.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

// the tracker line
const NOW = 1_700_000_000_000;
const DOWN = "WARN no PR tracker running: PR watches get no reports and pr_create opens no draft; herdr-app belongs to the pi-foreman setup (without it not the whole feature set) — fix: run herdr-app, or foreman prs poll on a timer";
const writeState = (agentDir: string, body: Record<string, unknown>): void => {
  const file = trackedStateFile(agentDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(body));
};

test("tracker live: OK with the age of the last poll", (t) => {
  const dir = mkTestTmp("pf-doctor-tracker-");
  t.after(() => rmTestTmp(dir));
  writeState(dir, { v: 1, trackedAt: NOW - 12_000, prs: {} });
  const age = lastPollAgeMs(dir, NOW);
  assert.equal(age, 12_000);
  assert.equal(trackerDoctorLine(true, undefined, age), "OK   PR tracker: last poll 12s ago");
});

test("tracker down: no state file, a poll older than 10 minutes, a state marked off", (t) => {
  const dir = mkTestTmp("pf-doctor-tracker-");
  t.after(() => rmTestTmp(dir));
  assert.equal(lastPollAgeMs(dir, NOW), null);
  assert.equal(trackerDoctorLine(true, undefined, lastPollAgeMs(dir, NOW)), DOWN);
  writeState(dir, { v: 1, trackedAt: NOW - 11 * 60_000, prs: {} });
  assert.equal(trackerDoctorLine(true, undefined, lastPollAgeMs(dir, NOW)), DOWN);
  writeState(dir, { v: 1, off: true, trackedAt: NOW, prs: {} });
  assert.equal(lastPollAgeMs(dir, NOW), null);
  assert.equal(trackerDoctorLine(true, undefined, lastPollAgeMs(dir, NOW)), DOWN);
});

test("PR feed off: the INFO line, whatever the state file says", () => {
  assert.equal(trackerDoctorLine(false, undefined, 1_000), "INFO PR tracking is off (radar.openPrs.enabled or tools.prHost)");
});

test("hosts config error: the not-checked WARN with the error", () => {
  assert.equal(trackerDoctorLine(true, "tools.prGithubHosts: is empty", 1_000), "WARN PR tracker not checked: tools.prGithubHosts: is empty");
});

// the wiring: real /foreman doctor output
interface Opts {
  config: Record<string, unknown>;
  model: { provider: string; id: string } | undefined;
  child?: boolean;
}
/** A rig whose `run()` returns the doctor's lines; the registry knows every model, so the rank and tracker lines are the only ones that vary. */
async function doctor(t: Parameters<typeof r11Rig>[0], o: Opts) {
  const commands = new Map<string, { handler: (a: string, c: unknown) => Promise<void> }>();
  const notes: string[] = [];
  const reg = { find: (p: string, id: string) => ({ provider: p, id }), getProviderAuthStatus: () => ({ configured: true }), getAll: () => [] };
  const r = await r11Rig(t, {}, {
    config: o.config,
    child: o.child,
    ctx: { model: o.model, modelRegistry: reg, ui: { notify: (m: string) => void notes.push(m), confirm: async () => false, select: async () => "approve", setStatus: () => undefined, setWidget: () => undefined } },
    piExtra: { registerCommand: (n: string, c: { handler: (a: string, c: unknown) => Promise<void> }) => void commands.set(n, c), appendEntry: () => undefined },
  });
  const run = async (): Promise<string[]> => {
    notes.length = 0;
    await commands.get("foreman")!.handler("doctor", r.ctx);
    return notes.join("\n").split("\n");
  };
  return { run, noticeTurn: r.noticeTurn, ctx: r.ctx };
}
const rankLines = (lines: string[]): string[] => lines.filter((l) => /last entry|not launchable|rank policy/.test(l));
const trackerLines = (lines: string[]): string[] => lines.filter((l) => /PR tracker|PR tracking/.test(l));
const PR = { tools: { pr: true, prGithubHosts: ["github.com"] }, radar: { openPrs: { enabled: true } } };
const PRESET = (): Record<string, any> => JSON.parse(fs.readFileSync(new URL("../../../config/presets/claude-bridge.json", import.meta.url), "utf8"));
const failing = (extra: Record<string, unknown>): Record<string, unknown> => {
  const config = PRESET();
  config.providers["claude-bridge"].roles.foreman = { model: "claude-bridge/claude-sonnet-5-5", thinking: "high", idle: { model: "claude-bridge/claude-haiku-5-5", thinking: "low" } };
  config.providers["claude-bridge"].roles.builder.model.reverse();
  return { ...config, ...extra };
};
const SONNET_ID = { provider: "claude-bridge", id: "claude-sonnet-5-5" };

test("doctor output: a reversed list and the tracker WARN line even on the idle model", async (t) => {
  const d = await doctor(t, { config: failing(PR), model: SONNET_ID });
  await d.noticeTurn();
  assert.equal((d.ctx.model as { id: string }).id, "claude-haiku-5-5");
  const lines = await d.run();
  assert.equal(rankLines(lines).length, 1);
  assert.match(rankLines(lines)[0], /^WARN .*builder.*last entry.*sonnet.*opus/);
  assert.deepEqual(trackerLines(lines), [DOWN]);
});

test("a child session: no rank line and no tracker line", async (t) => {
  const d = await doctor(t, { config: failing(PR), model: SONNET_ID, child: true });
  const lines = await d.run();
  assert.deepEqual(rankLines(lines), []);
  assert.deepEqual(trackerLines(lines), []);
});

test("no model and PR tools off: no rank line and no tracker line", async (t) => {
  const d = await doctor(t, { config: failing({ tools: { pr: false, prGithubHosts: ["github.com"] }, radar: { openPrs: { enabled: true } } }), model: undefined });
  const lines = await d.run();
  assert.deepEqual(rankLines(lines), []);
  assert.deepEqual(trackerLines(lines), []);
});

test("doctor output: an ordered list does not warn about rank", async (t) => {
  const d = await doctor(t, { config: PRESET(), model: { provider: "claude-bridge", id: "claude-opus-5-5" } });
  const lines = await d.run();
  assert.deepEqual(rankLines(lines), []);
  assert.ok(!lines.some((l) => l.startsWith("FAIL") && /rank policy/.test(l)));
});
