// scripts/foreman_test_run.mjs: an inner run ends when the run that holds the lock or slot is dead, also while its own direct caller lives on,
// and it does not end because of the lock file alone (a late heartbeat, a takeover) while that run lives.
import "./_sandbox-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { removeTree } from "../../scripts/test_tmp_root.mjs";

const SCRIPT = fileURLToPath(new URL("../../scripts/foreman_test_run.mjs", import.meta.url));

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};
const until = async (cond, what, ms = 20_000) => {
  for (const end = Date.now() + ms; !cond(); await sleep(25)) assert.ok(Date.now() < end, `not in time: ${what}`);
};
/** Kills the process, or with a negative pid its group; one that is gone already is fine. */
const kill = (pid) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
};

/** A folder with a lock dir and a temp root of its own (a killed run cannot remove the one it makes), and an inner command that writes its pid to `command.pid` and runs until the file `gate` exists; then it exits 7. */
function setup(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-outer-gone-")));
  const s = { dir, lock: path.join(dir, "test-lock"), pidFile: path.join(dir, "command.pid"), gate: path.join(dir, "gate"), command: path.join(dir, "command.cjs") };
  const tmp = path.join(dir, "tmp");
  fs.mkdirSync(tmp);
  fs.writeFileSync(s.command, `
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(`${s.pidFile}.tmp`)}, String(process.pid));
fs.renameSync(${JSON.stringify(`${s.pidFile}.tmp`)}, ${JSON.stringify(s.pidFile)});
setInterval(() => { if (fs.existsSync(${JSON.stringify(s.gate)})) process.exit(7); }, 20);
setTimeout(() => process.exit(9), 60_000); // never outlives a broken test by long
`);
  s.env = { ...process.env, FOREMAN_TEST_LOCK_DIR: dir, FOREMAN_TEST_REUSE: "0", FOREMAN_TEST_TMP_ROOT: tmp };
  for (const k of ["CI", "NODE_TEST_CONTEXT", "FOREMAN_TEST_LOCK", "FOREMAN_TEST_DETACH", "FOREMAN_TEST_OUTER_RUN", "FOREMAN_TEST_TIMEOUT", "FOREMAN_OUT"]) delete s.env[k];
  s.commandPid = () => Number(fs.readFileSync(s.pidFile, "utf8"));
  s.pids = [];
  t.after(async () => {
    if (fs.existsSync(s.pidFile)) s.pids.push(s.commandPid());
    for (const pid of s.pids) kill(pid);
    await until(() => !s.pids.some(alive), "the end of the test's processes");
    removeTree(dir);
  });
  return s;
}

/** An inner run started by this test, so its caller lives; the lock record names `holderPid` as the outer run. */
function innerRun(s, holderPid) {
  fs.writeFileSync(s.lock, JSON.stringify({ id: "outer-1", pid: holderPid, started: new Date().toISOString(), command: "outer" }));
  const child = spawn(process.execPath, [SCRIPT, "--exec", "--", process.execPath, s.command], { cwd: s.dir, env: { ...s.env, FOREMAN_TEST_OUTER_RUN: "outer-1" }, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  s.pids.push(child.pid);
  const h = { err: "", exit: undefined };
  child.stderr.setEncoding("utf8").on("data", (d) => (h.err += d));
  child.on("close", (code) => (h.exit = code));
  return h;
}

test("an inner run ends when the outer run is killed while a process between them lives on", { skip: process.platform === "win32" && "POSIX process groups" }, async (t) => {
  const s = setup(t);
  const result = path.join(s.dir, "result.json");
  const middlePid = path.join(s.dir, "middle.pid");
  // The outer command starts the middle process in a group of its own, as foreman_ci.mjs starts its steps; the middle one waits for the inner run, as npm does.
  const middle = path.join(s.dir, "middle.cjs");
  fs.writeFileSync(middle, `
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(middlePid)}, String(process.pid));
const r = require("node:child_process").spawnSync(process.execPath, ${JSON.stringify([SCRIPT, "--exec", "--", process.execPath, s.command])}, { encoding: "utf8" });
fs.writeFileSync(${JSON.stringify(`${result}.tmp`)}, JSON.stringify({ exit: r.status, err: r.stderr }));
fs.renameSync(${JSON.stringify(`${result}.tmp`)}, ${JSON.stringify(result)});
`);
  const relay = `require("node:child_process").spawn(process.execPath, [${JSON.stringify(middle)}], { detached: true, stdio: "ignore" })`;
  const outer = spawn(process.execPath, [SCRIPT, "--exec", "--", process.execPath, "-e", relay], { cwd: s.dir, env: s.env, detached: true, stdio: "ignore" });
  s.pids.push(-outer.pid);
  await until(() => fs.existsSync(s.pidFile), "the start of the inner command");
  const { id, pid } = JSON.parse(fs.readFileSync(s.lock, "utf8"));
  assert.equal(pid, outer.pid);
  s.pids.push(Number(fs.readFileSync(middlePid, "utf8")));
  process.kill(-outer.pid, "SIGKILL");
  await until(() => fs.existsSync(result), "the end of the inner run");
  const { exit, err } = JSON.parse(fs.readFileSync(result, "utf8"));
  assert.equal(exit, 125, err);
  assert.ok(err.includes(`outer run ${id} ended`), err);
  assert.doesNotMatch(err, /caller gone/);
  assert.ok(!alive(s.commandPid()), "the inner command still runs");
});

test("an inner run ends when the process that holds the lock is gone, with its own caller alive", async (t) => {
  const s = setup(t);
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  s.pids.push(holder.pid);
  const inner = innerRun(s, holder.pid);
  await until(() => fs.existsSync(s.pidFile), "the start of the inner command");
  holder.kill("SIGKILL");
  await until(() => inner.exit !== undefined, "the end of the inner run");
  assert.equal(inner.exit, 125, inner.err);
  assert.match(inner.err, /outer run outer-1 ended/);
  assert.doesNotMatch(inner.err, /caller gone/);
  assert.ok(!alive(s.commandPid()), "the inner command still runs");
});

for (const [label, change] of [
  ["a heartbeat that stopped", (s) => {
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(s.lock, old, old);
  }],
  ["a lock file another run took over", (s) => fs.writeFileSync(s.lock, JSON.stringify({ id: "other-1", pid: process.pid, started: new Date().toISOString(), command: "other" }))],
  ["a lock file that is gone", (s) => fs.rmSync(s.lock)],
]) {
  test(`an inner run whose outer run lives completes despite ${label}`, async (t) => {
    const s = setup(t);
    const inner = innerRun(s, process.pid);
    await until(() => fs.existsSync(s.pidFile), "the start of the inner command");
    change(s);
    await sleep(1000); // proves an absence: several rounds of the 200 ms stop poll
    assert.equal(inner.exit, undefined, inner.err);
    fs.writeFileSync(s.gate, "");
    await until(() => inner.exit !== undefined, "the end of the inner run");
    assert.equal(inner.exit, 7, inner.err);
    assert.doesNotMatch(inner.err, /ended|stopped/);
  });
}
