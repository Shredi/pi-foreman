// scripts/foreman_test_run.mjs: the changed-path git calls of a full-suite run overlap the queue wait and never count against the time limit; a stopped run leaves no git process behind,
// and a run that ends before its command starts makes no git call after the request.
// A `git` shim on PATH sleeps before the calls the run makes for the facts (the ones with `-c core.quotepath=off`) and then runs the real git.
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
const skip = process.platform === "win32" ? "the git shim is a shell script" : false;

const dirs = [];
const tmp = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-slowgit-")));
  dirs.push(d);
  return d;
};
test.after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();

/** {work: a git checkout, bin: a folder with the slow git shim, mark: file the shim appends its pid to, requested: file a test creates before it asks a run to end, late: file with every git call that started after that}.
 * With `gate` (a file) the shim does not sleep `delayS` but waits until that file exists, 30 s at most, and then runs the real git. */
function setup(delayS, gate) {
  const root = tmp();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  const g = (...a) => spawnSync(realGit, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd: work, encoding: "utf8" });
  g("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(work, "a.txt"), "a\n");
  g("add", "-A");
  g("commit", "-q", "-m", "one");
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const mark = path.join(root, "shim.pids");
  const requested = path.join(root, "requested");
  const late = path.join(root, "late.calls");
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\n[ -e "${requested}" ] && echo "$*" >> "${late}"\ncase " $* " in *" core.quotepath=off "*) echo $$ >> "${mark}"; ${gate ? `n=0; while [ ! -e "${gate}" ] && [ $n -lt 300 ]; do sleep 0.1; n=$((n+1)); done` : `exec sleep ${delayS}`};; esac\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  return { work, bin, mark, requested, late, lock: path.join(root, "lock") };
}

/** `prefix`: a command line that starts the runner as its child. */
function launch(s, args, extra = {}, cwd = s.work, prefix = []) {
  const env = { ...process.env, PATH: `${s.bin}${path.delimiter}${process.env.PATH}`, FOREMAN_TEST_LOCK_DIR: s.lock, FOREMAN_TEST_REUSE: "0", ...extra };
  delete env.CI;
  delete env.NODE_TEST_CONTEXT;
  const [cmd, ...rest] = [...prefix, process.execPath, SCRIPT, ...args];
  const child = spawn(cmd, rest, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const h = { child, out: "", err: "", t0: Date.now(), id: () => /foreman_test_run: run (\S+) \(pid/.exec(h.err)?.[1] };
  child.stdout.on("data", (d) => (h.out += d));
  child.stderr.on("data", (d) => {
    h.err += d;
    if (/waiting for the test lock/.test(h.err)) h.waitLineAt ??= Date.now();
  });
  h.done = new Promise((resolve) => child.on("close", (code) => resolve(code)));
  return h;
}
const exec = (code, ...args) => ["--exec", "--", process.execPath, "-e", code, ...args];
const waitFor = async (cond, ms = 10_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await cond();
    if (v) return v;
    assert.ok(Date.now() < end, "condition not reached in time");
    await new Promise((r) => setTimeout(r, 20));
  }
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("a queued run prints its wait line before the slow git calls finish", { skip }, async () => {
  // The git calls of b and the command of a, which holds the lock, end only once this test has seen the wait line of b. A b that waited for git first would never print it: heldBudget keeps
  // the 10 s facts budget from ending that wait, and both 30 s fallbacks are longer than waitFor.
  const gate = path.join(tmp(), "gate");
  const s = setup(0, gate);
  const a = launch(s, exec(`const end = Date.now() + 30_000; setInterval(() => { if (require("node:fs").existsSync(process.argv[1])) process.exit(0); if (Date.now() > end) process.exit(9); }, 20)`, gate), {}, tmp());
  let b;
  try {
    await waitFor(() => fs.existsSync(path.join(s.lock, "test-lock")));
    b = launch(s, exec('console.log("b ran")'), heldBudget());
    await waitFor(() => b.waitLineAt);
  } finally {
    fs.writeFileSync(gate, "");
    await Promise.all([a.done, b?.done]);
  }
  assert.equal(await a.done, 0);
  assert.equal(await b.done, 0);
  assert.match(b.out, /b ran/);
  const row = rows(s, "history.jsonl").find((r) => r.id === b.id());
  assert.ok(row);
  assert.equal(row.changedError, undefined, "the git calls of b did not finish");
});

test("the time limit and its figure do not count the slow git calls", { skip }, async () => {
  const s = setup(1);
  const h = launch(s, ["--timeout", "3", ...exec("setInterval(() => {}, 1000)")]);
  assert.equal(await h.done, 124);
  assert.match(h.err, /time limit of 3 s reached after 3\.\d s/);
});

test("--stop during the git calls leaves no git shim process behind", { skip }, async () => {
  const s = setup(30);
  const a = launch(s, exec("setTimeout(() => {}, 20000)"), {}, tmp());
  await waitFor(() => fs.existsSync(path.join(s.lock, "test-lock")));
  const b = launch(s, exec('console.log("b ran")'));
  const id = await waitFor(() => b.id());
  await waitFor(() => fs.existsSync(s.mark) && fs.readFileSync(s.mark, "utf8").trim().length > 0);
  const stop = spawnSync(process.execPath, [SCRIPT, "--stop", id], { cwd: s.work, env: { ...process.env, FOREMAN_TEST_LOCK_DIR: s.lock }, encoding: "utf8" });
  assert.equal(stop.status, 0, stop.stderr);
  assert.equal(await b.done, 130);
  const pids = fs.readFileSync(s.mark, "utf8").trim().split("\n").map(Number);
  await waitFor(() => pids.every((p) => !alive(p)), 5000);
  spawnSync(process.execPath, [SCRIPT, "--stop", a.id()], { cwd: s.work, env: { ...process.env, FOREMAN_TEST_LOCK_DIR: s.lock } });
  await a.done;
});

const lockFile = (s) => path.join(s.lock, "test-lock");
const recordFile = (s, id) => path.join(s.lock, "test-runs", `${id}.json`);
const stopFile = (s, id) => path.join(s.lock, "test-runs", `${id}.stop`);
const rows = (s, name) => {
  const f = path.join(s.lock, "test-history", name);
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
};
/** Resolves with the run id once `h` holds the lock and its first facts call sleeps in the shim. */
async function inFactsWait(s, h) {
  await waitFor(() => fs.existsSync(lockFile(s)));
  await waitFor(() => fs.existsSync(s.mark) && fs.readFileSync(s.mark, "utf8").trim().length > 0);
  return waitFor(() => h.id());
}
const FACTS_S = 120;
/** Env that holds back the timer of the 10 s facts budget. With `setup(FACTS_S)` the facts then end only after FACTS_S, so a run that ends within the 60 s of `endedInFactsWait` did not wait for them. */
function heldBudget() {
  const file = path.join(tmp(), "hold-budget.cjs");
  fs.writeFileSync(file, "const real = globalThis.setTimeout;\nglobalThis.setTimeout = (fn, ms, ...a) => real(fn, ms > 5000 && ms <= 10_000 ? 2 ** 31 - 1 : ms, ...a);\n");
  return { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require "${file}"`.trim() };
}
/** Marks the moment of the request: every git call the shim sees from here on lands in `late`. */
const request = (s) => fs.writeFileSync(s.requested, "");
/** The run `id` (`setup(FACTS_S)`, `heldBudget()`) ended without waiting for its facts and without a git call after the request, with this exit code, and left nothing behind. */
async function endedInFactsWait(s, h, id, exit) {
  const row = await waitFor(() => rows(s, "history.jsonl").find((r) => r.id === id), 60_000);
  await h.done;
  assert.equal(row.exit, exit);
  assert.equal(fs.existsSync(s.late) ? fs.readFileSync(s.late, "utf8") : "", "", "git calls after the request: a slow one delays the end of the run");
  assert.doesNotMatch(h.out, /ran/);
  assert.equal(row.changedError, undefined, "facts of an aborted call in the history row");
  assert.deepEqual(rows(s, "changes.jsonl"), []);
  assert.ok(!fs.existsSync(lockFile(s)), "lock left behind");
  await waitFor(() => !fs.existsSync(recordFile(s, id)) && !fs.existsSync(stopFile(s, id)), 5000);
  const pids = fs.readFileSync(s.mark, "utf8").trim().split("\n").map(Number);
  await waitFor(() => pids.every((p) => !alive(p)), 5000);
}

test("a signal while the facts are awaited after the lock is taken releases the lock and leaves no git process", { skip }, async () => {
  const s = setup(FACTS_S);
  const hist = path.join(s.lock, "test-history");
  const runs = path.join(s.lock, "test-runs");
  const h = launch(s, exec('console.log("ran")'), heldBudget());
  await waitFor(() => fs.existsSync(lockFile(s)));
  await waitFor(() => fs.existsSync(s.mark) && fs.readFileSync(s.mark, "utf8").trim().length > 0);
  const id = await waitFor(() => h.id());
  request(s);
  h.child.kill("SIGTERM");
  assert.equal(await h.done, 128 + os.constants.signals.SIGTERM);
  await endedInFactsWait(s, h, id, 128 + os.constants.signals.SIGTERM);
  assert.ok(!fs.existsSync(lockFile(s)), "lock left behind");
  assert.ok(!fs.existsSync(path.join(runs, `${id}.json`)), "run record left behind");
  assert.ok(fs.existsSync(path.join(hist, `${id}.done.json`)), "no done file");
  assert.doesNotMatch(h.out, /ran/);
  const pids = fs.readFileSync(s.mark, "utf8").trim().split("\n").map(Number);
  await waitFor(() => pids.every((p) => !alive(p)), 5000);
});

test("a stop requested while the facts are awaited after the lock is taken starts no child and does not wait for them", { skip }, async () => {
  const s = setup(FACTS_S);
  const h = launch(s, exec('console.log("ran")'), heldBudget());
  const id = await inFactsWait(s, h);
  request(s);
  const stop = spawnSync(process.execPath, [SCRIPT, "--stop", id], { cwd: s.work, env: { ...process.env, FOREMAN_TEST_LOCK_DIR: s.lock }, encoding: "utf8" });
  assert.equal(stop.status, 0, stop.stderr);
  assert.equal(await h.done, 130);
  await endedInFactsWait(s, h, id, 130);
  assert.match(h.err, /stopped on request/);
});

const behindSh = ["sh", "-c", '"$@" & wait', "sh"];

test("a caller that dies while the facts are awaited ends the run without waiting for them", { skip }, async () => {
  const s = setup(FACTS_S);
  const h = launch(s, exec('console.log("ran")'), heldBudget(), s.work, behindSh);
  const id = await inFactsWait(s, h);
  request(s);
  h.child.kill("SIGKILL");
  await endedInFactsWait(s, h, id, 125);
  assert.match(h.err, /caller gone/);
});

test("a stop request wins over a dead caller while the facts are awaited", { skip }, async () => {
  const s = setup(FACTS_S);
  const h = launch(s, exec('console.log("ran")'), heldBudget(), s.work, behindSh);
  const id = await inFactsWait(s, h);
  request(s);
  fs.writeFileSync(stopFile(s, id), "");
  h.child.kill("SIGKILL");
  await endedInFactsWait(s, h, id, 130);
  assert.doesNotMatch(h.err, /caller gone/);
});

test("a stop, a signal and a gone caller in the lock queue end the run without a git call", { skip }, async () => {
  for (const [prefix, end, exit] of [
    [[], (s, h, id) => fs.writeFileSync(stopFile(s, id), ""), 130],
    [[], (s, h) => h.child.kill("SIGTERM"), 128 + os.constants.signals.SIGTERM],
    [behindSh, (s, h) => h.child.kill("SIGKILL"), 125],
  ]) {
    const s = setup(30);
    fs.mkdirSync(s.lock);
    fs.writeFileSync(lockFile(s), JSON.stringify({ id: "held", pid: process.pid, started: new Date().toISOString(), cwd: "/held", command: "held" }));
    const h = launch(s, exec('console.log("ran")'), {}, s.work, prefix);
    await waitFor(() => fs.existsSync(s.mark) && h.waitLineAt);
    const id = h.id();
    request(s);
    end(s, h, id);
    const row = await waitFor(() => rows(s, "history.jsonl").find((r) => r.id === id), 60_000);
    await h.done;
    assert.equal(row.exit, exit);
    assert.equal(row.acquired, null);
    assert.equal(fs.existsSync(s.late) ? fs.readFileSync(s.late, "utf8") : "", "", `git calls after the request, exit ${exit}`);
    assert.doesNotMatch(h.out, /ran/);
  }
});

test("a detached run whose starter has exited still awaits the facts and runs its command", { skip }, async () => {
  const s = setup(1);
  const h = launch(s, ["--detach", ...exec('console.log("ran")')]);
  assert.equal(await h.done, 0, h.err);
  const id = /run ([a-z0-9-]+) detached/.exec(h.out)[1];
  const row = await waitFor(() => rows(s, "history.jsonl").find((r) => r.id === id), 25_000);
  assert.equal(row.exit, 0);
  await waitFor(() => rows(s, "changes.jsonl").length > 0); // appended right after the history row
  assert.equal(rows(s, "changes.jsonl").length, 1);
});
