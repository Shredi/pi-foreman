// scripts/foreman_test_run.mjs: the queue ticket (same command = same key = same place), the wait budget derived from
// FOREMAN_CALL_LIMIT_SECONDS, parked tickets with their grace, and the detached log in $FOREMAN_OUT.
import { test, after } from "node:test";
import "./_sandbox-home.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "foreman_test_run.mjs");

const MADE = [];
after(() => {
  for (const d of MADE) fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});
const tmp = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-park-")));
  MADE.push(d);
  return d;
};
function env(dir, extra = {}) {
  const e = { ...process.env, FOREMAN_TEST_LOCK_DIR: dir, FOREMAN_TEST_REUSE: "0" };
  for (const k of ["CI", "NODE_TEST_CONTEXT", "FOREMAN_TEST_LOCK", "FOREMAN_TEST_DETACH", "FOREMAN_TEST_OUTER_RUN", "FOREMAN_OUT", "PI_SUBAGENT_CHILD", "FOREMAN_CALL_LIMIT_SECONDS"]) delete e[k];
  return { ...e, ...extra };
}
const lockFile = (dir) => path.join(dir, "test-lock");
const queueDir = (dir) => `${lockFile(dir)}.queue`;
const tickets = (dir) => (fs.existsSync(queueDir(dir)) ? fs.readdirSync(queueDir(dir)).sort() : []);
const ticketBody = (dir, name) => JSON.parse(fs.readFileSync(path.join(queueDir(dir), name), "utf8"));
const liveLock = (dir) => fs.writeFileSync(lockFile(dir), JSON.stringify({ pid: process.pid, started: new Date().toISOString(), cwd: "/held" }));
const orderFile = (dir) => path.join(dir, "order");
const appendCode = (dir, tag) => `require("fs").appendFileSync(${JSON.stringify(orderFile(dir))}, ${JSON.stringify(tag)})`;
const start = (dir, code, extra = {}, cwd) => spawn(process.execPath, [SCRIPT, "--exec", "--", process.execPath, "-e", code], { env: env(dir, extra), cwd, stdio: ["ignore", "pipe", "pipe"] });
function finish(child) {
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, out, err })));
}
const until = async (cond, ms = 8000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    assert.ok(Date.now() < end, "condition not reached in time");
    await new Promise((r) => setTimeout(r, 20));
  }
};
const LIMIT = { FOREMAN_CALL_LIMIT_SECONDS: "2", FOREMAN_TEST_CALL_MARGIN_SECONDS: "1" };
const KEPT = /still waiting for the test lock \(queue position 1 of 1\); your place is kept, run the same command again\n/;

test("a wait that reaches the budget parks its ticket, prints the kept-place line, exits 75 and runs nothing", async () => {
  const dir = tmp();
  liveLock(dir);
  const t0 = Date.now();
  const r = await finish(start(dir, appendCode(dir, "A"), LIMIT));
  assert.equal(r.code, 75, r.err);
  assert.match(r.err, KEPT);
  // Windows CI runners are slow to spawn node; a 2122 ms return was seen there once (D10 of the test-groups plan).
  assert.ok(Date.now() - t0 < (process.platform === "win32" ? 4000 : 2000), "returned before the call limit");
  assert.ok(!fs.existsSync(orderFile(dir)), "nothing ran");
  const names = tickets(dir);
  assert.equal(names.length, 1);
  const body = ticketBody(dir, names[0]);
  assert.equal(body.pid, undefined);
  assert.equal(typeof body.parkedAt, "number");
  assert.match(body.key, /^[0-9a-f]{64}$/);
});

test("the same command again takes the parked ticket (same file), and the tests then run; a different command gets its own ticket", async () => {
  const dir = tmp();
  liveLock(dir);
  await finish(start(dir, appendCode(dir, "A"), LIMIT));
  const [first] = tickets(dir);
  const again = await finish(start(dir, appendCode(dir, "A"), LIMIT));
  assert.equal(again.code, 75);
  assert.deepEqual(tickets(dir), [first], "re-run adopted the same ticket");
  await finish(start(dir, appendCode(dir, "B"), LIMIT));
  assert.equal(tickets(dir).length, 2, "another command has another key");
  assert.ok(tickets(dir).includes(first));
  fs.rmSync(lockFile(dir));
  const ran = await finish(start(dir, appendCode(dir, "A"), LIMIT));
  assert.equal(ran.code, 0, ran.err);
  assert.equal(fs.readFileSync(orderFile(dir), "utf8"), "A", "the command ran");
  assert.ok(!tickets(dir).includes(first), "the ticket is gone once the lock was taken");
});

test("FIFO: a waiter that queued behind a parked ticket waits for it; the re-run of the parked command goes first", async () => {
  const dir = tmp();
  liveLock(dir);
  await finish(start(dir, appendCode(dir, "A"), LIMIT));
  const b = finish(start(dir, appendCode(dir, "B")));
  await until(() => tickets(dir).length === 2);
  fs.rmSync(lockFile(dir));
  await new Promise((r) => setTimeout(r, 1200));
  assert.ok(!fs.existsSync(orderFile(dir)), "B stays behind the parked place");
  const a = await finish(start(dir, appendCode(dir, "A"), LIMIT));
  assert.equal(a.code, 0, a.err);
  const rb = await b;
  assert.equal(rb.code, 0, rb.err);
  assert.equal(fs.readFileSync(orderFile(dir), "utf8"), "AB");
  assert.deepEqual(tickets(dir), []);
});

test("a parked ticket nobody claims is dropped after the grace, with one line, and the next waiter runs", async () => {
  const dir = tmp();
  liveLock(dir);
  await finish(start(dir, appendCode(dir, "A"), LIMIT));
  fs.rmSync(lockFile(dir));
  const r = await finish(start(dir, appendCode(dir, "B"), { FOREMAN_TEST_PARKED_GRACE_MS: "800" }));
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /dropped a test-queue ticket: a parked place was not claimed within 1 s\n/);
  assert.equal(fs.readFileSync(orderFile(dir), "utf8"), "B");
  assert.deepEqual(tickets(dir), []);
});

test("a time limit still drops the ticket (exit 124), and without the call limit a give-up leaves no ticket", async () => {
  const dir = tmp();
  liveLock(dir);
  const limited = await finish(spawn(process.execPath, [SCRIPT, "--timeout", "1", "--exec", "--", process.execPath, "-e", "0"], { env: env(dir, { FOREMAN_CALL_LIMIT_SECONDS: "600" }), stdio: ["ignore", "pipe", "pipe"] }));
  assert.equal(limited.code, 124, limited.err);
  assert.deepEqual(tickets(dir), []);
  const gaveUp = await finish(start(dir, "0", { FOREMAN_TEST_LOCK_WAIT_MINUTES: "0.02" }));
  assert.equal(gaveUp.code, 75);
  assert.match(gaveUp.err, /gave up waiting for the test lock/);
  assert.doesNotMatch(gaveUp.err, /your place is kept/);
  assert.deepEqual(tickets(dir), []);
});

test("the no-progress give-up parks too when the call limit is set", async () => {
  const dir = tmp();
  liveLock(dir);
  const r = await finish(start(dir, "0", { FOREMAN_CALL_LIMIT_SECONDS: "600", FOREMAN_TEST_LOCK_WAIT_MINUTES: "0.02" }));
  assert.equal(r.code, 75, r.err);
  assert.match(r.err, /gave up waiting for the test lock after/);
  assert.match(r.err, /your place is kept, run the same command again/);
  assert.equal(tickets(dir).length, 1);
});

test("a detached run without generic mode writes its log under $FOREMAN_OUT/test-runs, and --wait finds it without FOREMAN_OUT", async () => {
  const dir = tmp();
  const out = tmp();
  const r = spawnSync(process.execPath, [SCRIPT, "--detach", "--exec", "--", process.execPath, "-e", "console.log('hi-detached-log')"], { env: env(dir, { FOREMAN_OUT: out }), encoding: "utf8", timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  const m = /run (\S+) detached; log (\S+\.log);/.exec(r.stdout);
  assert.ok(m, r.stdout);
  assert.equal(m[2], path.join(out, "test-runs", `${m[1]}.log`));
  await until(() => fs.existsSync(path.join(dir, "test-history", `${m[1]}.done.json`)));
  const w = spawnSync(process.execPath, [SCRIPT, "--wait", m[1], "--max", "20"], { env: env(dir), encoding: "utf8", timeout: 40_000 });
  assert.equal(w.status, 0, w.stdout + w.stderr);
  assert.match(w.stdout, /hi-detached-log/);
  assert.ok(!fs.existsSync(path.join(dir, "test-history", `${m[1]}.log`)), "no copy in the state history dir");
});

test("a half-written (unreadable) ticket body is not dropped at first sight, only when it stays unreadable", async () => {
  const dir = tmp();
  liveLock(dir);
  await finish(start(dir, appendCode(dir, "A"), LIMIT));
  const [name] = tickets(dir);
  const file = path.join(queueDir(dir), name);
  const body = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, body.slice(0, 10));
  // a second waiter polls the queue for a while: the fresh partial ticket stays
  const b = start(dir, appendCode(dir, "B"), { ...LIMIT, FOREMAN_TEST_CALL_MARGIN_SECONDS: "1" });
  const rb = await finish(b);
  assert.doesNotMatch(rb.err, /dropped a test-queue ticket/);
  assert.ok(tickets(dir).includes(name), "partial ticket kept");
  // once the file is old it is junk and goes
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(file, old, old);
  fs.rmSync(lockFile(dir), { force: true });
  const rc = await finish(start(dir, appendCode(dir, "C"), { FOREMAN_TEST_PARKED_GRACE_MS: "1000" }));
  assert.equal(rc.code, 0, rc.err);
  assert.match(rc.err, /dropped a test-queue ticket: its file is unreadable\n/);
});

test("atomic ticket rewrites leave no temp file that counts as a ticket", async () => {
  const dir = tmp();
  liveLock(dir);
  await finish(start(dir, appendCode(dir, "A"), LIMIT));
  const r = await finish(start(dir, appendCode(dir, "A"), LIMIT));
  assert.equal(r.code, 75, r.err);
  assert.match(r.err, KEPT);
  assert.equal(fs.readdirSync(queueDir(dir)).length, 1, "only the ticket, no temp leftovers");
  assert.equal(tickets(dir).length, 1);
});

test("two pollers dropping the same stale ticket print one drop line in total", async () => {
  const dir = tmp();
  liveLock(dir);
  fs.mkdirSync(queueDir(dir), { recursive: true });
  const stale = path.join(queueDir(dir), "000000000000001-000000-999999.json");
  fs.writeFileSync(stale, JSON.stringify({ pid: 2147483646, cwd: "/gone", key: "k" }));
  const run = (tag) => finish(start(dir, appendCode(dir, tag), LIMIT));
  const rs = await Promise.all([run("A"), run("B")]);
  const lines = rs.map((r) => r.err).join("").match(/dropped a test-queue ticket: its run is gone/g) ?? [];
  assert.equal(lines.length, 1, rs.map((r) => r.err).join("---"));
});

test("with FOREMAN_OUT the wrapper writes a queue-wait marker at enqueue, sets acquired, and closes it at the end", async () => {
  const dir = tmp();
  const out = tmp();
  const marks = () => (fs.existsSync(path.join(out, "test-queue")) ? fs.readdirSync(path.join(out, "test-queue")).filter((n) => n.endsWith(".json")) : []);
  liveLock(dir);
  const child = start(dir, "0", { FOREMAN_OUT: out, PI_SUBAGENT_CHILD: "1" });
  const done = finish(child);
  await until(() => marks().length === 1);
  const open = JSON.parse(fs.readFileSync(path.join(out, "test-queue", marks()[0]), "utf8"));
  assert.equal(open.acquired, null);
  assert.equal(open.ended, null);
  assert.equal(typeof open.enqueued, "number");
  fs.rmSync(lockFile(dir), { force: true });
  const r = await done;
  assert.equal(r.code, 0, r.err);
  const closed = JSON.parse(fs.readFileSync(path.join(out, "test-queue", marks()[0]), "utf8"));
  assert.equal(closed.id, open.id);
  assert.equal(typeof closed.acquired, "number");
  assert.ok(closed.acquired >= closed.enqueued);
  assert.equal(typeof closed.ended, "number");
});

test("a parked wait closes its marker without acquire", async () => {
  const dir = tmp();
  const out = tmp();
  liveLock(dir);
  const r = await finish(start(dir, "0", { ...LIMIT, FOREMAN_OUT: out, PI_SUBAGENT_CHILD: "1" }));
  assert.equal(r.code, 75, r.err);
  const names = fs.readdirSync(path.join(out, "test-queue")).filter((n) => n.endsWith(".json"));
  assert.equal(names.length, 1);
  const m = JSON.parse(fs.readFileSync(path.join(out, "test-queue", names[0]), "utf8"));
  assert.equal(m.acquired, null);
  assert.equal(typeof m.ended, "number");
});

test("a parked ticket is adopted only by a re-run with the same toolchain env", async () => {
  const dir = tmp();
  liveLock(dir);
  await finish(start(dir, appendCode(dir, "A"), { ...LIMIT, NODE_OPTIONS: "--max-old-space-size=256" }));
  const [first] = tickets(dir);
  assert.equal(tickets(dir).length, 1);
  await finish(start(dir, appendCode(dir, "A"), { ...LIMIT, NODE_OPTIONS: "--max-old-space-size=512" }));
  assert.equal(tickets(dir).length, 2, "another env got its own ticket");
  assert.ok(tickets(dir).includes(first));
  await finish(start(dir, appendCode(dir, "A"), { ...LIMIT, NODE_OPTIONS: "--max-old-space-size=256" }));
  assert.equal(tickets(dir).length, 2, "the same env adopted the parked ticket");
});
