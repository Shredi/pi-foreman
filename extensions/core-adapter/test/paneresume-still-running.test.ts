// Restart message of a crash resume (paneresume.ts `gone()`): bg tasks and child runs of the old process that still run are named with their pid
// (`kill <pid>`); dead ones, ones without a pid, the new process's own folder and a plain start (no PI_FOREMAN_RESUMED) are not.
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { PaneResume } from "../paneresume.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";
import { posixOnly } from "./_platform.ts";

const SID = "11111111-2222-3333-4444-555555555555";
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function rig(t: TestContext) {
  const root = fs.realpathSync(mkTestTmp("pf-prsr-"));
  t.after(() => rmTestTmp(root));
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "project");
  const runs = path.join(root, "runs");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(runs);
  const sessionFile = path.join(agentDir, "sessions", `2026_${SID}.jsonl`);
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: SID })}\n`);
  const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
  t.after(() => void sleeper.kill("SIGKILL"));
  const sent: string[] = [];
  const task = (dir: string, id: string, o: Record<string, unknown>): void => {
    fs.mkdirSync(path.join(cwd, ".pi", "tasks", dir), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".pi", "tasks", dir, `${id}.json`), JSON.stringify({ id, status: "running", startTime: Date.now() - 5000, name: `${id} job`, ...o }));
  };
  const run = (id: string, o: Record<string, unknown>): void => {
    fs.mkdirSync(path.join(runs, id), { recursive: true });
    fs.writeFileSync(path.join(runs, id, "status.json"), JSON.stringify({ runId: id, sessionId: SID, state: "running", startedAt: Date.now() - 600_000, steps: [{ agent: "builder" }], ...o }));
  };
  const start = async (resumed: boolean): Promise<string[]> => {
    const env: Record<string, string | undefined> = {};
    if (resumed) env.PI_FOREMAN_RESUMED = String(Date.UTC(2026, 10, 16, 8, 30));
    const p = PaneResume.start({ agentDir, sessionId: SID, sessionFile, cwd, mode: "tui", platform: "linux", env, reason: "startup", hcTerminal: null, setting: "auto", send: (x) => void sent.push(x), trace: () => {}, delayMs: 10, runsDir: runs, uptimeS: () => 3600 });
    await wait(150);
    p?.stop("quit");
    return sent;
  };
  return { sleepPid: sleeper.pid as number, task, run, start };
}

test("a crash resume names still-running bg tasks and child runs with kill <pid>; dead, pid-less, own-folder and pre-boot ones are not named as running", { skip: posixOnly }, async (t) => {
  const r = rig(t);
  r.task(`${SID}-4321`, "t-live", { pid: r.sleepPid });
  r.task(`${SID}-4321`, "t-dead", { pid: 999_999_999 });
  r.task(`${SID}-4321`, "t-nopid", {});
  r.task(`${SID}-${process.pid}`, "t-own", { pid: r.sleepPid });
  r.run("run-live", { pid: r.sleepPid });
  r.run("run-deadpid", { pid: 999_999_999 });
  r.run("run-nopid", {});
  r.run("run-preboot", { pid: r.sleepPid, startedAt: Date.now() - 7_200_000 });
  r.run("run-done", { pid: r.sleepPid, state: "complete" });
  const sent = await r.start(true);
  assert.equal(sent.length, 1);
  const text = sent[0];
  assert.match(text, new RegExp(`Background tasks still running from before the restart \\(they run without a turn of this session; stop one with kill <pid>\\): t-live \\(t-live job, pid ${r.sleepPid}\\)\\.`));
  assert.match(text, new RegExp(`Child runs still running from before the restart \\(stop one with kill <pid>\\): builder run-live \\(pid ${r.sleepPid}\\)\\.`));
  const still = text.slice(text.indexOf("Background tasks still running"));
  for (const gone of ["t-dead", "t-nopid", "t-own", "run-deadpid", "run-nopid", "run-preboot", "run-done"]) assert.equal(still.includes(gone), false, gone);
  assert.match(text, /t-dead \(t-dead job\)/, "the dead task keeps its own line");
});

test("a plain start without PI_FOREMAN_RESUMED lists no still-running work", { skip: posixOnly }, async (t) => {
  const r = rig(t);
  r.task(`${SID}-4321`, "t-live", { pid: r.sleepPid });
  r.run("run-live", { pid: r.sleepPid });
  assert.deepEqual(await r.start(false), []);
});

test("a crash resume with nothing still running names no such line", { skip: posixOnly }, async (t) => {
  const r = rig(t);
  const sent = await r.start(true);
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0], /still running from before the restart/);
});
