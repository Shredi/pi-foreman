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
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase " $* " in *" core.quotepath=off "*) echo $$ >> "${mark}"; sleep ${delayS};; esac\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  return { work, bin, mark, lock: path.join(root, "lock") };
}

function launch(s, args, extra = {}, cwd = s.work) {
  const env = { ...process.env, PATH: `${s.bin}${path.delimiter}${process.env.PATH}`, FOREMAN_TEST_LOCK_DIR: s.lock, FOREMAN_TEST_REUSE: "0", ...extra };
  delete env.CI;
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, [SCRIPT, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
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
