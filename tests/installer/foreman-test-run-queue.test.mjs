// scripts/foreman_test_run.mjs: the --wait deadline on every pass (unsettled state), the waiter budget while a live holder is inside its cap,
// and a second detached start of the same command while the first still waits in the queue.
import "./_sandbox-home.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "foreman_test_run.mjs");
// Linux PIDs end at 4194304, macOS at 99999, and Windows PIDs are multiples of 4.
const DEAD_PID = 2147483647;

const MADE = [];
after(() => {
  for (const d of MADE) fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});
const tmp = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-queue-")));
  MADE.push(d);
  return d;
};
function env(dir, extra = {}) {
  const e = { ...process.env, FOREMAN_TEST_LOCK_DIR: dir, FOREMAN_TEST_REUSE: "0" };
  for (const k of ["CI", "NODE_TEST_CONTEXT", "FOREMAN_TEST_LOCK", "FOREMAN_TEST_DETACH", "FOREMAN_TEST_DETACHED", "FOREMAN_TEST_RUN_ID", "FOREMAN_TEST_OUTER_RUN", "FOREMAN_TEST_TIMEOUT", "FOREMAN_OUT", "FOREMAN_CALL_LIMIT_SECONDS"]) delete e[k];
  return { ...e, ...extra };
}
const lockFile = (dir) => path.join(dir, "test-lock");
const runsDir = (dir) => path.join(dir, "test-runs");
const histDir = (dir) => path.join(dir, "test-history");
const queueDir = (dir) => `${lockFile(dir)}.queue`;
const tickets = (dir) => (fs.existsSync(queueDir(dir)) ? fs.readdirSync(queueDir(dir)) : []);
const liveLock = (dir, started = new Date().toISOString()) => fs.writeFileSync(lockFile(dir), JSON.stringify({ id: "held", pid: process.pid, started, cwd: "/held", command: "held" }));
const start = (dir, code, extra = {}) => spawn(process.execPath, [SCRIPT, "--exec", "--", process.execPath, "-e", code], { env: env(dir, extra), stdio: ["ignore", "pipe", "pipe"] });
function finish(child) {
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, out, err })));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 8000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    assert.ok(Date.now() < end, "condition not reached in time");
    await sleep(20);
  }
};
/** Stops the runs that still have a record in `dir` and removes the held lock. */
function cleanup(dir) {
  try {
    for (const n of fs.readdirSync(runsDir(dir))) {
      if (!n.endsWith(".json")) continue;
      try {
        process.kill(JSON.parse(fs.readFileSync(path.join(runsDir(dir), n), "utf8")).pid);
      } catch {}
    }
  } catch {}
  fs.rmSync(lockFile(dir), { force: true });
}

test("wait --max: a dead-pid record with a done file without an integer exit ends at the deadline (exit 3, the id, unsettled)", () => {
  const dir = tmp();
  fs.mkdirSync(runsDir(dir), { recursive: true });
  fs.mkdirSync(histDir(dir), { recursive: true });
  fs.writeFileSync(path.join(runsDir(dir), "dead-2.json"), JSON.stringify({ id: "dead-2", pid: DEAD_PID, cwd: dir, command: "x", started: new Date().toISOString(), mode: "suite", state: "running" }));
  fs.writeFileSync(path.join(histDir(dir), "dead-2.done.json"), JSON.stringify({ id: "dead-2", exit: "nope" }));
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [SCRIPT, "--wait", "dead-2", "--max", "1"], { env: env(dir), encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /run dead-2 unsettled \(no valid done file, record present\)/);
  assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
});

test("wait --max: no record, an invalid done file and a fresh log end at the deadline (exit 3, unsettled, record gone)", () => {
  const dir = tmp();
  fs.mkdirSync(histDir(dir), { recursive: true });
  fs.writeFileSync(path.join(histDir(dir), "gone-2.done.json"), "{not json");
  fs.writeFileSync(path.join(histDir(dir), "gone-2.log"), "booting\n");
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [SCRIPT, "--wait", "gone-2", "--max", "1"], { env: env(dir), encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /run gone-2 unsettled \(no valid done file, record gone\)/);
  assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
});

test("waiters: the head waiter and a second waiter do not exit 75 while a live holder is inside its cap, and run after it ends", async () => {
  const dir = tmp();
  try {
    liveLock(dir);
    const extra = { FOREMAN_TEST_LOCK_WAIT_MINUTES: "0.02", FOREMAN_TEST_LOCK_MAX_MINUTES: "0.1" };
    const a = finish(start(dir, "0", extra));
    await until(() => tickets(dir).length === 1);
    const b = finish(start(dir, "0", extra));
    await until(() => tickets(dir).length === 2);
    let settled;
    a.then((r) => (settled ??= r));
    b.then((r) => (settled ??= r));
    await sleep(3500); // the no-progress budget is 1.2 s
    assert.equal(settled, undefined, `a waiter ended inside the holder's cap: ${JSON.stringify(settled)}`);
    fs.rmSync(lockFile(dir));
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(ra.code, 0, ra.err);
    assert.equal(rb.code, 0, rb.err);
  } finally {
    cleanup(dir);
  }
});

test("waiters: a live holder past its cap (plus the heartbeat grace) still ends the wait with 75", async () => {
  const dir = tmp();
  try {
    liveLock(dir, new Date(Date.now() - 3 * 60_000).toISOString());
    const r = await finish(start(dir, "0", { FOREMAN_TEST_LOCK_WAIT_MINUTES: "0.02", FOREMAN_TEST_LOCK_MAX_MINUTES: "0.1" }));
    assert.equal(r.code, 75, r.err);
    assert.match(r.err, /gave up waiting for the test lock/);
  } finally {
    cleanup(dir);
  }
});

test("a run stopped in the queue records its start tree key and no end key, since its command never ran", async () => {
  const dir = tmp();
  const work = tmp();
  try {
    for (const a of [["init", "-q"], ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "one"]]) assert.equal(spawnSync("git", a, { cwd: work }).status, 0);
    liveLock(dir);
    const child = spawn(process.execPath, [SCRIPT, "--exec", "--", process.execPath, "-e", "0"], { cwd: work, env: env(dir), stdio: ["ignore", "pipe", "pipe"] });
    const done = finish(child);
    const records = () => (fs.existsSync(runsDir(dir)) ? fs.readdirSync(runsDir(dir)).filter((n) => /^[a-z0-9-]+\.json$/.test(n)) : []);
    await until(() => records().length === 1 && tickets(dir).length === 1);
    fs.writeFileSync(path.join(runsDir(dir), records()[0].replace(/json$/, "stop")), "");
    const r = await done;
    assert.equal(r.code, 130, r.err);
    const row = JSON.parse(fs.readFileSync(path.join(histDir(dir), "history.jsonl"), "utf8"));
    assert.equal(row.acquired, null);
    assert.match(row.treeStart, /^[0-9a-f]{40}$/);
    assert.equal(row.tree, "");
    assert.equal(row.envKey, "");
  } finally {
    cleanup(dir);
  }
});

test("detach: the same command started again while the first waits returns that run with the queued line and keeps one ticket", async () => {
  const dir = tmp();
  try {
    liveLock(dir);
    const go = () => spawnSync(process.execPath, [SCRIPT, "--exec", "--", process.execPath, "-e", "0"], { env: env(dir, { FOREMAN_TEST_DETACH: "1" }), encoding: "utf8", timeout: 20_000 });
    const first = go();
    assert.equal(first.status, 0, first.stderr);
    const id = /run ([a-z0-9-]+) detached/.exec(first.stdout)[1];
    const recFile = path.join(runsDir(dir), `${id}.json`);
    await until(() => fs.existsSync(recFile) && JSON.parse(fs.readFileSync(recFile, "utf8")).state === "waiting" && tickets(dir).length === 1);
    const second = go();
    assert.equal(second.status, 0, second.stderr);
    assert.equal(second.stdout, `foreman_test_run: same command already queued as run ${id}; collect it with --wait ${id}\n`);
    assert.equal(tickets(dir).length, 1);
    assert.equal(fs.readdirSync(runsDir(dir)).filter((n) => n.endsWith(".json")).length, 1);
    // a different command is not matched
    const other = spawnSync(process.execPath, [SCRIPT, "--exec", "--", process.execPath, "-e", "1"], { env: env(dir, { FOREMAN_TEST_DETACH: "1" }), encoding: "utf8", timeout: 20_000 });
    assert.match(other.stdout, /run [a-z0-9-]+ detached/);
  } finally {
    cleanup(dir);
  }
});

test("detach: a run that is already running is not matched, the same command starts a new run", async () => {
  const dir = tmp();
  try {
    const code = "setTimeout(() => {}, 60000)";
    const go = () => spawnSync(process.execPath, [SCRIPT, "--exec", "--", process.execPath, "-e", code], { env: env(dir, { FOREMAN_TEST_DETACH: "1" }), encoding: "utf8", timeout: 20_000 });
    const first = go();
    const id = /run ([a-z0-9-]+) detached/.exec(first.stdout)[1];
    const recFile = path.join(runsDir(dir), `${id}.json`);
    await until(() => fs.existsSync(recFile) && JSON.parse(fs.readFileSync(recFile, "utf8")).state === "running");
    const second = go();
    assert.match(second.stdout, /run [a-z0-9-]+ detached/, second.stdout + second.stderr);
    assert.doesNotMatch(second.stdout, /already queued/);
    assert.notEqual(/run ([a-z0-9-]+) detached/.exec(second.stdout)[1], id);
  } finally {
    cleanup(dir);
  }
});
