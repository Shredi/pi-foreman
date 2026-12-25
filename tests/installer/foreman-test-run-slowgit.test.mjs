// scripts/foreman_test_run.mjs: the changed-path git calls of a full-suite run overlap the queue wait and never count against the time limit; a stopped run leaves no git process behind.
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

/** {work: a git checkout, bin: a folder with the slow git shim, mark: file the shim appends its pid to}. */
function setup(delayS) {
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
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase " $* " in *" core.quotepath=off "*) echo $$ >> "${mark}"; exec sleep ${delayS};; esac\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  return { work, bin, mark, lock: path.join(root, "lock") };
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
const exec = (code) => ["--exec", "--", process.execPath, "-e", code];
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
  const s = setup(2);
  const a = launch(s, exec("setTimeout(() => {}, 1500)"), {}, tmp());
  await waitFor(() => fs.existsSync(path.join(s.lock, "test-lock")));
  const b = launch(s, exec('console.log("b ran")'));
  assert.equal(await a.done, 0);
  assert.equal(await b.done, 0);
  assert.ok(b.waitLineAt - b.t0 < 1500, `wait line after ${b.waitLineAt - b.t0} ms`);
  assert.match(b.out, /b ran/);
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
/** The run `id` ended during the facts wait at `t0`: before the 10 s budget of the facts, with this exit code, and left nothing behind. */
async function endedInFactsWait(s, h, id, t0, exit) {
  const row = await waitFor(() => rows(s, "history.jsonl").find((r) => r.id === id), 25_000);
  const ms = Date.now() - t0;
  await h.done;
  assert.equal(row.exit, exit);
  assert.ok(ms < 7000, `ended ${ms} ms after the request`);
  assert.doesNotMatch(h.out, /ran/);
  assert.equal(row.changedError, undefined, "facts of an aborted call in the history row");
  assert.deepEqual(rows(s, "changes.jsonl"), []);
  assert.ok(!fs.existsSync(lockFile(s)), "lock left behind");
  await waitFor(() => !fs.existsSync(recordFile(s, id)) && !fs.existsSync(stopFile(s, id)), 5000);
  const pids = fs.readFileSync(s.mark, "utf8").trim().split("\n").map(Number);
  await waitFor(() => pids.every((p) => !alive(p)), 5000);
}

test("a signal while the facts are awaited after the lock is taken releases the lock and leaves no git process", { skip }, async () => {
  const s = setup(30);
  const hist = path.join(s.lock, "test-history");
  const runs = path.join(s.lock, "test-runs");
  const h = launch(s, exec('console.log("ran")'));
  await waitFor(() => fs.existsSync(lockFile(s)));
  await waitFor(() => fs.existsSync(s.mark) && fs.readFileSync(s.mark, "utf8").trim().length > 0);
  const id = await waitFor(() => h.id());
  const t0 = Date.now();
  h.child.kill("SIGTERM");
  assert.equal(await h.done, 128 + os.constants.signals.SIGTERM);
  await endedInFactsWait(s, h, id, t0, 128 + os.constants.signals.SIGTERM);
  assert.ok(!fs.existsSync(lockFile(s)), "lock left behind");
  assert.ok(!fs.existsSync(path.join(runs, `${id}.json`)), "run record left behind");
  assert.ok(fs.existsSync(path.join(hist, `${id}.done.json`)), "no done file");
  assert.doesNotMatch(h.out, /ran/);
  const pids = fs.readFileSync(s.mark, "utf8").trim().split("\n").map(Number);
  await waitFor(() => pids.every((p) => !alive(p)), 5000);
});

test("a stop requested while the facts are awaited after the lock is taken starts no child and does not wait for them", { skip }, async () => {
  const s = setup(30);
  const h = launch(s, exec('console.log("ran")'));
  const id = await inFactsWait(s, h);
  const t0 = Date.now();
  const stop = spawnSync(process.execPath, [SCRIPT, "--stop", id], { cwd: s.work, env: { ...process.env, FOREMAN_TEST_LOCK_DIR: s.lock }, encoding: "utf8" });
  assert.equal(stop.status, 0, stop.stderr);
  assert.equal(await h.done, 130);
  await endedInFactsWait(s, h, id, t0, 130);
  assert.match(h.err, /stopped on request/);
});

const behindSh = ["sh", "-c", '"$@" & wait', "sh"];

test("a caller that dies while the facts are awaited ends the run without waiting for them", { skip }, async () => {
  const s = setup(30);
  const h = launch(s, exec('console.log("ran")'), {}, s.work, behindSh);
  const id = await inFactsWait(s, h);
  const t0 = Date.now();
  h.child.kill("SIGKILL");
  await endedInFactsWait(s, h, id, t0, 125);
  assert.match(h.err, /caller gone/);
});

test("a stop request wins over a dead caller while the facts are awaited", { skip }, async () => {
  const s = setup(30);
  const h = launch(s, exec('console.log("ran")'), {}, s.work, behindSh);
  const id = await inFactsWait(s, h);
  const t0 = Date.now();
  fs.writeFileSync(stopFile(s, id), "");
  h.child.kill("SIGKILL");
  await endedInFactsWait(s, h, id, t0, 130);
  assert.doesNotMatch(h.err, /caller gone/);
});

test("a detached run whose starter has exited still awaits the facts and runs its command", { skip }, async () => {
  const s = setup(1);
  const h = launch(s, ["--detach", ...exec('console.log("ran")')]);
  assert.equal(await h.done, 0, h.err);
  const id = /run ([a-z0-9-]+) detached/.exec(h.out)[1];
  const row = await waitFor(() => rows(s, "history.jsonl").find((r) => r.id === id), 25_000);
  assert.equal(row.exit, 0);
  assert.equal(rows(s, "changes.jsonl").length, 1);
});
