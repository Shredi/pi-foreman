// What a script leaves in its process group: named when it ends (scriptrun.ts endGroup, leftoversText), ended in every end path. POSIX only.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";
import { endGroup, leftoversText, runScript, runScriptDetachable } from "../scriptrun.ts";
import type { GroupExec, ScriptRunDetached, ScriptRunResult } from "../scriptrun.ts";
import { posixOnly } from "./_platform.ts";
import { waitFor } from "./_waitfor.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function dirs(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(mkTestTmp("pf-scriptleft-"));
  t.after(() => rmTestTmp(root));
  const tmp = path.join(root, "tmp");
  const ws = path.join(root, "ws");
  for (const d of [tmp, ws]) fs.mkdirSync(d);
  return { tmp, ws, log: (n: string) => path.join(root, "logs", n) };
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const groupAlive = (pgid: number): boolean => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
};

function ran(r: Awaited<ReturnType<typeof runScript>>): ScriptRunResult {
  assert.ok(!("code" in r), JSON.stringify(r));
  assert.equal(r.error, undefined);
  return r;
}

/** A process group of its own: a shell that keeps one `sleep 300` child; resolves with the group id once the sleep runs. */
async function group(): Promise<{ pgid: number; exited: Promise<void> }> {
  const child = spawn("/bin/sh", ["-c", "sleep 300 & wait"], { detached: true, stdio: "ignore" });
  const exited = new Promise<void>((r) => child.on("exit", () => r()));
  await sleep(150);
  return { pgid: child.pid as number, exited };
}

const BG = "sleep 300 &\nsleep 1\necho started\n";

test("leftovers: a script that leaves `sleep 300 &` in its group: listed as ended with its command, and gone", { skip: posixOnly }, async (t) => {
  const d = dirs(t);
  const r = ran(await runScript({ bytes: Buffer.from(BG), kind: "run", cwd: d.ws, logPath: d.log("a.log"), tmpDir: d.tmp }));
  assert.equal(r.exitCode, 0);
  assert.ok(r.leftovers, "the leftover is reported");
  assert.equal(r.leftovers.ended.length, 1);
  assert.match(r.leftovers.ended[0].command, /^sleep 300/);
  assert.equal(r.leftovers.unknown, undefined);
  assert.equal(r.leftovers.stillPresent, undefined);
  const pid = r.leftovers.ended[0].pid;
  for (let i = 0; i < 40 && alive(pid); i++) await sleep(25);
  assert.equal(alive(pid), false, "the leftover is ended");
  const text = leftoversText(r.leftovers);
  assert.match(text, /Processes still running in the script's process group were ended: \d+ sleep 300/);
  assert.match(text, /needs its own service \(systemd, launchd\); detach: true keeps the whole script running as a background job\./);
});

test("leftovers: a script that leaves nothing: no leftovers, no line", { skip: posixOnly }, async (t) => {
  const d = dirs(t);
  const r = ran(await runScript({ bytes: Buffer.from("echo hi\n"), kind: "run", cwd: d.ws, logPath: d.log("b.log"), tmpDir: d.tmp }));
  assert.equal(r.leftovers, undefined);
  assert.equal(leftoversText(r.leftovers), "");
});

test("leftovers: pgrep exit 1 (injected): nothing listed, no line, the group is killed", { skip: posixOnly }, async () => {
  const g = await group();
  const exec: GroupExec = async () => ({ code: 1, stdout: "" });
  const l = await endGroup(g.pgid, "linux", { exec });
  assert.equal(l, undefined);
  await g.exited;
  assert.equal(groupAlive(g.pgid), false);
});

test("leftovers: pgrep missing (injected): unknown line, group killed", { skip: posixOnly }, async () => {
  const g = await group();
  const exec: GroupExec = async () => ({ code: null, stdout: "", failed: true });
  const l = await endGroup(g.pgid, "linux", { exec });
  assert.deepEqual(l, { ended: [], unknown: true });
  assert.match(leftoversText(l), /could not be listed/);
  await g.exited;
  assert.equal(groupAlive(g.pgid), false);
});

test("leftovers: pgrep timeout (injected): unknown, and the group is still killed, not left frozen", { skip: posixOnly }, async () => {
  const g = await group();
  const exec: GroupExec = async () => {
    await sleep(50);
    return { code: null, stdout: "", failed: true };
  };
  const l = await endGroup(g.pgid, "linux", { exec });
  assert.equal(l?.unknown, true);
  await g.exited;
  assert.equal(groupAlive(g.pgid), false, "SIGKILL ended the stopped group");
});

test("leftovers: an empty group (ESRCH at the freeze) reports nothing; no pid reports nothing", { skip: posixOnly }, async () => {
  const g = await group();
  process.kill(-g.pgid, "SIGKILL");
  await g.exited;
  // On macOS the killed members stay in the group until they are reaped: wait for the group to be gone, then the freeze meets ESRCH.
  await waitFor(() => !groupAlive(g.pgid), { what: "the killed group is gone" });
  assert.equal(await endGroup(g.pgid, "linux"), undefined);
  assert.equal(await endGroup(undefined, "linux"), undefined);
});

test("leftovers: a command with a token is redacted and cut to 120 characters; more than 20 members: `(n more)`", { skip: posixOnly }, async () => {
  const g = await group();
  const pids = Array.from({ length: 22 }, (_, i) => 900000 + i);
  const exec: GroupExec = async (program) =>
    program === "pgrep"
      ? { code: 0, stdout: pids.join("\n") }
      : { code: 0, stdout: pids.map((p, i) => `${p} ${i === 0 ? 'curl -H "Authorization: Bearer abcdef123456ghijkl"' : "x".repeat(300)}`).join("\n") };
  const l = await endGroup(g.pgid, "linux", { exec });
  assert.ok(l);
  assert.equal(l.ended.length, 20);
  assert.equal(l.more, 2);
  assert.ok(!l.ended[0].command.includes("abcdef123456ghijkl"), l.ended[0].command);
  assert.match(l.ended[0].command, /\[redacted\]/);
  assert.ok(l.ended.every((e) => e.command.length <= 120));
  assert.match(leftoversText(l), /\(2 more\)/);
  await g.exited;
});

test("leftovers: win32 (platform injected): no leftovers are looked for", async () => {
  let called = 0;
  const exec: GroupExec = async () => (called++, { code: 0, stdout: "1" });
  assert.equal(await endGroup(999999, "win32", { exec }), undefined);
  assert.equal(called, 0);
});

test("leftovers: the timeout path reports the leftover", { skip: posixOnly }, async (t) => {
  const d = dirs(t);
  const r = ran(await runScript({ bytes: Buffer.from("sleep 300 &\nwait\n"), kind: "run", cwd: d.ws, logPath: d.log("t.log"), tmpDir: d.tmp, timeoutSeconds: 1 }));
  assert.equal(r.timedOut, true);
  assert.equal(r.leftovers?.ended.length, 1, JSON.stringify(r.leftovers));
  assert.match(r.leftovers?.ended[0].command ?? "", /^sleep 300/);
});

test("leftovers: the abort path reports the leftover", { skip: posixOnly }, async (t) => {
  const d = dirs(t);
  const ctl = new AbortController();
  const p = runScript({ bytes: Buffer.from("sleep 300 &\nwait\n"), kind: "run", cwd: d.ws, logPath: d.log("x.log"), tmpDir: d.tmp, signal: ctl.signal });
  await sleep(400);
  ctl.abort();
  const r = ran(await p);
  assert.equal(r.aborted, true);
  assert.equal(r.leftovers?.ended.length, 1, JSON.stringify(r.leftovers));
  assert.match(r.leftovers?.ended[0].command ?? "", /^sleep 300/);
});

test("leftovers: the stop path reports the leftover", { skip: posixOnly }, async (t) => {
  const d = dirs(t);
  const run = await runScriptDetachable({ bytes: Buffer.from("sleep 300 &\nwait\n"), kind: "run", cwd: d.ws, logPath: d.log("s.log"), tmpDir: d.tmp, detachAtStart: true });
  assert.ok("detached" in run);
  const det = run as ScriptRunDetached;
  await sleep(400);
  det.stop("stopped");
  const r = ran(await det.finished);
  assert.equal(r.stopped, true);
  assert.equal(r.leftovers?.ended.length, 1, JSON.stringify(r.leftovers));
  assert.match(r.leftovers?.ended[0].command ?? "", /^sleep 300/);
});
