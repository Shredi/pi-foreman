// scripts/foreman_test_run.mjs at its switches: waiting -> running and running -> finished. A signal, a stop request, a gone caller or a failure there still releases the lock,
// leaves no record, count dir or temp root behind, and the history row and the done file say what happened.
// No test measures time: a preload in the wrapper process (HOOK) acts at a named moment of the run, so the order of events is fixed. The 90 s limit only ends a run that hangs.
// Windows: a process cannot be sent a POSIX signal there, so the signal tests are skipped; every other test here runs on all three systems.
import "./_sandbox-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "foreman_test_run.mjs");
const noSignals = process.platform === "win32" ? "no POSIX signals on Windows" : false;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

const dirs = [];
test.after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

/**
 * The preload. It acts only in the wrapper itself. HANDOFF_AT names the moment, HANDOFF_DO the action, once per run.
 * Moments: waiting | running (the run record with that state was written), count-dir (the spawn count dir is being made), run-root (the temp root is being made), release (the lock file was removed),
 * command-exit (the command's process ended, before the wrapper's own listeners), closing-git (the first git call after the start of the command).
 * Actions: a signal name (sent to this process), stop (the stop file of the run is written), gone (the caller looks dead from now on), throw (the call fails).
 * Git calls after the command was started, or after its count dir was asked for, are listed in HANDOFF_LATE. HANDOFF_SLOW_FACTS=<file>: the git calls of the facts become a process that writes <file> after 60 s, and
 * their 10 s budget timer is held back.
 */
const HOOK = `
if (/foreman_test_run\\.mjs$/.test(process.argv[1] || "")) {
  const fs = require("node:fs");
  const path = require("node:path");
  const cp = require("node:child_process");
  const { HANDOFF_AT: at, HANDOFF_DO: act, HANDOFF_LATE: late, HANDOFF_SLOW_FACTS: slow } = process.env;
  const write = fs.writeFileSync;
  let record;
  let done = false;
  let commandTurn = false;
  const moment = (name) => {
    if (done || name !== at) return;
    done = true;
    if (act === "stop") write(path.join(path.dirname(record.file), record.id + ".stop"), "");
    else if (act === "throw") throw new Error("made to fail by the test");
    else if (act === "gone") {
      const parent = process.ppid;
      const kill = process.kill;
      process.kill = (pid, sig) => {
        if (pid === parent && sig === 0) throw Object.assign(new Error("gone"), { code: "ESRCH" });
        return kill.call(process, pid, sig);
      };
      Object.defineProperty(process, "ppid", { value: 1 });
    } else process.kill(process.pid, act);
  };
  fs.writeFileSync = (file, data, ...rest) => {
    const r = write(file, data, ...rest);
    const state = typeof data === "string" && /"state":"(waiting|running)"/.exec(data);
    if (state && path.basename(path.dirname(String(file))) === "test-runs") {
      record = { file: String(file), id: JSON.parse(data).id };
      moment(state[1]);
    }
    return r;
  };
  const mkdtemp = fs.mkdtempSync;
  fs.mkdtempSync = (prefix, ...rest) => {
    if (String(prefix).includes("pf-spawn-count-")) {
      commandTurn = true;
      moment("count-dir");
    }
    if (String(prefix).includes("pf-run-")) moment("run-root");
    return mkdtemp(prefix, ...rest);
  };
  const rm = fs.rmSync;
  fs.rmSync = (file, ...rest) => {
    const r = rm(file, ...rest);
    if (/^test-(lock|slot-\\d+|light-slot-\\d+)$/.test(path.basename(String(file)))) moment("release");
    return r;
  };
  const isGit = (cmd) => /^git(\\.exe)?$/.test(path.basename(String(cmd)));
  const git = (args) => {
    if (!commandTurn) return;
    fs.appendFileSync(late, args.join(" ") + "\\n");
    moment("closing-git");
  };
  const { spawn, spawnSync } = cp;
  cp.spawnSync = (cmd, args, ...rest) => {
    if (isGit(cmd)) git(args);
    return spawnSync(cmd, args, ...rest);
  };
  cp.spawn = (cmd, args, ...rest) => {
    if (isGit(cmd)) {
      git(args);
      if (slow) return spawn(process.execPath, ["-e", "setTimeout(() => require('node:fs').writeFileSync(process.argv[1], ''), 60000)", slow], ...rest);
      return spawn(cmd, args, ...rest);
    }
    commandTurn = true;
    const child = spawn(cmd, args, ...rest);
    child.on("exit", () => moment("command-exit"));
    return child;
  };
  if (slow) {
    const timeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...a) => timeout(fn, ms > 5000 && ms <= 10000 ? 2 ** 31 - 1 : ms, ...a);
  }
  require("node:module").syncBuiltinESMExports();
}
`;

/** A git checkout with one commit, a lock dir and a temp dir of its own, so what a run leaves behind can be listed. */
function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-handoff-")));
  dirs.push(root);
  const s = { root, work: path.join(root, "work"), lock: path.join(root, "lock"), tmp: path.join(root, "tmp"), hook: path.join(root, "hook.cjs"), late: path.join(root, "late.calls"), ran: path.join(root, "ran") };
  for (const d of [s.work, s.lock, s.tmp]) fs.mkdirSync(d);
  fs.writeFileSync(s.hook, HOOK);
  for (const a of [["init", "-q", "-b", "main"], ["commit", "-q", "--allow-empty", "-m", "one"]]) {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd: s.work, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  }
  return s;
}

function envOf(s, extra = {}) {
  const env = { ...process.env, FOREMAN_TEST_LOCK_DIR: s.lock, FOREMAN_TEST_REUSE: "0", TMPDIR: s.tmp, TMP: s.tmp, TEMP: s.tmp, ...extra };
  for (const k of ["CI", "NODE_TEST_CONTEXT", "FOREMAN_TEST_LOCK", "FOREMAN_TEST_TMP_ROOT", "FOREMAN_OUT"]) delete env[k];
  return env;
}

/** Runs the wrapper with `args` to its end, with the action `act` at the moment `at`; returns {code, signal, out, err}. */
function run(s, args, { at = "", act = "", env = {} } = {}) {
  const hooked = { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require "${s.hook.replaceAll("\\", "/")}"`.trim(), HANDOFF_AT: at, HANDOFF_DO: act, HANDOFF_LATE: s.late };
  const child = spawn(process.execPath, [SCRIPT, ...args], { cwd: s.work, env: envOf(s, { ...hooked, ...env }), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const r = { out: "", err: "" };
  child.stdout.on("data", (d) => (r.out += d));
  child.stderr.on("data", (d) => (r.err += d));
  const hang = setTimeout(() => {
    r.err += "\n(the test ended a run that hung for 90 s)";
    child.kill("SIGKILL");
  }, 90_000);
  return new Promise((resolve) =>
    child.on("close", (code, signal) => {
      clearTimeout(hang);
      resolve({ ...r, code, signal });
    }),
  );
}

const list = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
const late = (s) => (fs.existsSync(s.late) ? fs.readFileSync(s.late, "utf8") : "");
/** The one history row and the done file of the run in `s`. */
function ended(s, r) {
  const file = path.join(s.lock, "test-history", "history.jsonl");
  assert.ok(fs.existsSync(file), `no history row; exit ${r.code}, signal ${r.signal}\n${r.err}`);
  const rows = fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(rows.length, 1);
  return { row: rows[0], done: JSON.parse(fs.readFileSync(path.join(s.lock, "test-history", `${rows[0].id}.done.json`), "utf8")) };
}
/** Nothing of the run is left: no lock, slot or ticket, no record or stop file, no temp root or count dir. */
function nothingLeft(s, r) {
  const left = {
    locks: list(s.lock).filter((n) => /^test-(lock|slot-\d+|light-slot-\d+)$/.test(n)),
    tickets: list(s.lock).filter((n) => n.endsWith(".queue")).flatMap((n) => list(path.join(s.lock, n))),
    records: list(path.join(s.lock, "test-runs")),
    temp: list(s.tmp).filter((n) => n.startsWith("pf-run-") || n.startsWith("pf-spawn-count-")),
  };
  assert.deepEqual(left, { locks: [], tickets: [], records: [], temp: [] }, `exit ${r.code}, signal ${r.signal}\n${r.err}`);
}
/** The run ended before its command started: no git call after that moment, an empty end key and setup key, no facts. */
function neverStarted(s, r) {
  const { row } = ended(s, r);
  assert.equal(late(s), "", "git calls for a command that never ran");
  assert.notEqual(row.treeStart, "", "the test's own checkout has a key");
  assert.deepEqual([row.tree, row.envKey], ["", ""]);
  assert.equal(row.changedTotal, undefined, "facts of a run without a command");
  assert.ok(!fs.existsSync(path.join(s.lock, "test-history", "changes.jsonl")), "a changes row of a run without a command");
  assert.ok(!fs.existsSync(s.ran), "the command ran");
}

const node = (code) => [process.execPath, "-e", code];
const exec = (code) => ["--exec", "--", ...node(code)];
const forever = "setInterval(() => {}, 1000)";
const touch = (s) => `require("node:fs").writeFileSync(${JSON.stringify(s.ran)}, "")`;
/** Makes this test process the live holder of the lock, so a runner with this env is an inner run. */
function outerRun(s) {
  fs.writeFileSync(path.join(s.lock, "test-lock"), JSON.stringify({ id: "outer-1", pid: process.pid, started: new Date().toISOString(), cwd: s.work, command: "outer" }));
  return { FOREMAN_TEST_OUTER_RUN: "outer-1" };
}

// ---- signals ----

for (const sig of SIGNALS) {
  test(`${sig} between the wait and the start of the command ends the run in order`, { skip: noSignals }, async () => {
    const s = setup();
    const r = await run(s, exec(forever), { at: "running", act: sig });
    assert.deepEqual([r.code, r.signal], [128 + os.constants.signals[sig], null], r.err);
    nothingLeft(s, r);
    const { row, done } = ended(s, r);
    assert.deepEqual([row.exit, done.exit, done.stopped], [r.code, r.code, undefined]);
  });
}

test("a signal before the wait, when the record is already written, ends the run in order", { skip: noSignals }, async () => {
  const s = setup();
  const r = await run(s, exec(touch(s)), { at: "waiting", act: "SIGTERM" });
  assert.deepEqual([r.code, r.signal], [143, null], r.err);
  nothingLeft(s, r);
  neverStarted(s, r);
});

test("a signal at the release of the lock leaves no record and no temp root", { skip: noSignals }, async () => {
  const s = setup();
  const r = await run(s, exec("0"), { at: "release", act: "SIGTERM" });
  assert.equal(r.signal, null, `killed by the default action of ${r.signal}`);
  // the command had ended: its own exit code, or the signal's when the wrapper still sees the signal
  assert.ok([0, 143].includes(r.code), `exit ${r.code}\n${r.err}`);
  nothingLeft(s, r);
  assert.equal(ended(s, r).done.exit, r.code);
});

test("a signal during the closing git calls of a finished run does not lose its result", { skip: noSignals }, async () => {
  const s = setup();
  const r = await run(s, exec("process.exit(3)"), { at: "closing-git", act: "SIGTERM" });
  assert.deepEqual([r.code, r.signal], [3, null], r.err);
  nothingLeft(s, r);
  const { row, done } = ended(s, r);
  assert.deepEqual([row.exit, done.exit], [3, 3]);
});

test("a signal to an inner run before the start of its command leaves no count dir", { skip: noSignals }, async () => {
  const s = setup();
  const r = await run(s, ["--generic", "--targeted", "--node-test", "--", ...node(forever)], { at: "count-dir", act: "SIGTERM", env: outerRun(s) });
  assert.deepEqual([r.code, r.signal], [143, null], r.err);
  assert.match(r.err, /inside run outer-1/);
  assert.deepEqual(list(s.tmp).filter((n) => n.startsWith("pf-spawn-count-")), []);
});

// ---- a command that cannot be started ----

test("a command that spawn refuses at once ends with 127 and one line, in every kind of run", async () => {
  for (const args of [["--exec", "--", ""], ["--generic", "--light", "--node-test", "--", ""]]) {
    const s = setup();
    const r = await run(s, args);
    assert.equal(r.code, 127, r.err);
    nothingLeft(s, r);
    neverStarted(s, r);
    assert.match(r.err, /^foreman_test_run: .*(empty|invalid)/im);
    assert.doesNotMatch(r.err, /^\s+at /m, "a stack trace");
    assert.equal(ended(s, r).done.exit, 127);
  }
  const s = setup();
  const r = await run(s, ["--generic", "--targeted", "--node-test", "--", ""], { env: outerRun(s) });
  assert.equal(r.code, 127, r.err);
  assert.doesNotMatch(r.err, /^\s+at /m, "a stack trace");
  assert.deepEqual(list(s.tmp).filter((n) => n.startsWith("pf-spawn-count-")), []);
});

test("a command that is not found makes no closing git call and has empty keys", async () => {
  const s = setup();
  const r = await run(s, ["--exec", "--", "pf-no-such-program"]);
  assert.equal(r.code, 127, r.err);
  nothingLeft(s, r);
  neverStarted(s, r);
});

test("a run without a spawn count dir makes no closing git call and has empty keys", async () => {
  const s = setup();
  const r = await run(s, ["a.test.mjs"], { at: "count-dir", act: "throw" });
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /no spawn count dir/);
  nothingLeft(s, r);
  neverStarted(s, r);
});

// ---- a stop request or a gone caller at a switch ----

test("a stop request between the wait and the start starts no command", async () => {
  const s = setup();
  const r = await run(s, exec(touch(s)), { at: "running", act: "stop" });
  assert.equal(r.code, 130, r.err);
  assert.match(r.err, /stopped on request/);
  nothingLeft(s, r);
  neverStarted(s, r);
  const { row, done } = ended(s, r);
  assert.deepEqual([row.exit, done.exit, done.stopped], [130, 130, true]);
});

test("a caller that is gone between the wait and the start starts no command, also in an inner run", async () => {
  const s = setup();
  const r = await run(s, exec(touch(s)), { at: "running", act: "gone" });
  assert.equal(r.code, 125, r.err);
  assert.match(r.err, /caller gone/);
  nothingLeft(s, r);
  neverStarted(s, r);
  assert.equal(ended(s, r).done.stopped, undefined);

  const i = setup();
  const inner = await run(i, ["--generic", "--targeted", "--node-test", "--", ...node(touch(i))], { at: "count-dir", act: "gone", env: outerRun(i) });
  assert.equal(inner.code, 125, inner.err);
  assert.ok(!fs.existsSync(i.ran), "the command ran");
  assert.deepEqual(list(i.tmp).filter((n) => n.startsWith("pf-spawn-count-")), []);
});

test("a stop request after the command ended by itself keeps the exit code and marks nothing as stopped", async () => {
  const s = setup();
  // a process the command leaves behind holds the output pipes, so the wrapper waits its 300 ms for the last output: the 200 ms stop poll falls into that time
  const holder = `require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 3000)"], { detached: true, stdio: ["ignore", "inherit", "inherit"], windowsHide: true }).unref()`;
  const r = await run(s, ["--generic", "--", ...node(holder)], { at: "command-exit", act: "stop" });
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.err, /stopped on request/);
  nothingLeft(s, r);
  const { row, done } = ended(s, r);
  assert.deepEqual([row.exit, done.exit, done.stopped], [0, 0, undefined]);
});

test("a stop file that nobody acted on does not mark a run as stopped", async () => {
  const s = setup();
  const r = await run(s, exec("process.exit(4)"), { at: "release", act: "stop" });
  assert.equal(r.code, 4, r.err);
  nothingLeft(s, r);
  assert.equal(ended(s, r).done.stopped, undefined);
});

test("--stop and --stop-owner say of a run that ended by itself that it was not stopped", async () => {
  for (const [args, check] of [
    [["--stop", "own-end"], (out) => assert.equal(out, "foreman_test_run: run own-end ended before the stop request took effect, exit 0\n")],
    [["--stop-owner", "launch:X", "--json"], (out) => assert.deepEqual(JSON.parse(out), { stopped: [], still: [], before: [] })],
  ]) {
    const s = setup();
    const runs = path.join(s.lock, "test-runs");
    const history = path.join(s.lock, "test-history");
    for (const d of [runs, history]) fs.mkdirSync(d);
    // this test plays the run: it ends with exit 0 at the moment the request arrives
    fs.writeFileSync(path.join(runs, "own-end.json"), JSON.stringify({ id: "own-end", pid: process.pid, cwd: s.work, command: "x", started: new Date().toISOString(), state: "running", owner: "launch:X" }));
    const answer = run(s, args);
    const end = Date.now() + 60_000;
    while (!fs.existsSync(path.join(runs, "own-end.stop"))) {
      assert.ok(Date.now() < end, "no stop file");
      await new Promise((r) => setTimeout(r, 20));
    }
    fs.writeFileSync(path.join(history, "own-end.done.json"), JSON.stringify({ id: "own-end", exit: 0, ended: new Date().toISOString(), owner: "launch:X" }));
    fs.rmSync(path.join(runs, "own-end.json"));
    const r = await answer;
    assert.equal(r.code, 0, r.err);
    check(r.out);
  }
});

// ---- no temp root ----

test("a run without a temp root does not wait for its facts", async () => {
  const s = setup();
  const finished = path.join(s.root, "facts-finished");
  const r = await run(s, exec(touch(s)), { at: "run-root", act: "throw", env: { HANDOFF_SLOW_FACTS: finished } });
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /no run temp root/);
  assert.ok(!fs.existsSync(finished), "the run ended only after its git calls had");
  nothingLeft(s, r);
  neverStarted(s, r);
});
