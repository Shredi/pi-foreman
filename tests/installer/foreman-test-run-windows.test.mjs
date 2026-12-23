import "./_sandbox-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { removeTreeWithRetry } from "../../scripts/rm_retry.mjs";
import { findGitBash } from "../../setup.mjs";

const SCRIPT = path.resolve(import.meta.dirname, "../../scripts/foreman_test_run.mjs");
const WIN = process.platform === "win32";
const gitBash = findGitBash();
const BASH_ONLY = { skip: !WIN ? "Git Bash on Windows" : !gitBash && !process.env.CI ? "Git for Windows not installed" : false };
const WIN_ONLY = { skip: !WIN && "detached Windows pipe handling" };
function rig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-run-win-"));
  t.after(() => removeTreeWithRetry(dir));
  const env = { ...process.env, FOREMAN_TEST_LOCK_DIR: dir, FOREMAN_TEST_REUSE: "0", FOREMAN_OUT: dir };
  for (const key of ["FOREMAN_TEST_LOCK", "FOREMAN_TEST_DETACH", "FOREMAN_TEST_OUTER_RUN", "BASH_ENV"]) delete env[key];
  const node = (argv, options) => spawnSync(process.execPath, argv, { cwd: dir, env, encoding: "utf8", timeout: 30_000, windowsHide: true, ...options });
  const runner = (argv, generic) => node([SCRIPT, ...(generic ? ["--generic"] : []), ...argv]);
  return { dir, env, node, runner };
}

function detach(run, argv, generic) {
  const start = run(generic ? ["--detach", "--", ...argv] : ["--detach", "--exec", "--", ...argv], generic);
  assert.equal(start.status, 0, start.error?.message ?? start.stderr);
  const match = /run (\S+) detached; log (.+?); collect with:/.exec(start.stdout);
  assert.ok(match, start.stdout);
  const [, id, log] = match;
  return { log, wait: () => run(["--wait", id, "--max", "12"], generic) };
}

/** @type {[string, string, string[], number][]} */
const forms = [
  ["word", "probe", [], 0],
  ["quotes", `probe "two words" 'a "quote"'`, ["two words", 'a "quote"'], 7],
  ["lines", "tag=two\nprobe \"$tag lines\"", ["two lines"], 7],
  ["pipe", "printf '%s\\n' left | probe right", ["right"], 7],
];
for (const [form, command, expected, exit] of forms) {
  test(`detached Windows Git Bash preserves ${form} arguments, output and exit through --wait`, BASH_ONLY, (t) => {
    assert.ok(gitBash, "Git Bash is installed on Windows CI");
    const { dir, env, runner } = rig(t);
    // As in P2, the command is passed as one argv word; the function records exactly what Bash received.
    fs.writeFileSync(path.join(dir, "setup.sh"), `probe() {
  : > args
  if (( $# )); then printf '%s\\0' "$@" >> args; fi
  printf 'probe-stdout\\n'
  printf 'probe-stderr\\n' >&2
  exit ${exit}
}\n`);
    env.BASH_ENV = "./setup.sh";
    const { log, wait } = detach(runner, [gitBash, "-c", command], form !== "quotes");
    const done = wait();
    assert.equal(done.status, exit, done.stdout + done.stderr);
    assert.match(done.stdout, new RegExp(`run \\S+ done, exit ${exit}\\b`));
    const raw = fs.readFileSync(path.join(dir, "args"), "utf8");
    assert.deepEqual(raw === "" ? [] : raw.slice(0, -1).split("\0"), expected);
    for (const marker of ["probe-stdout", "probe-stderr"]) {
      assert.match(done.stdout, new RegExp(`^${marker}\\r?$`, "m"));
      assert.equal(fs.readFileSync(log, "utf8").split(/\r?\n/).filter((line) => line === marker).length, 1);
    }
  });
}

test("detached Windows pipe output is complete without waiting for the grandchild to close its handles", WIN_ONLY, (t) => {
  const { dir, runner } = rig(t);
  const marker = path.join(dir, "grandchild.json");
  const grand = "const fs = require('node:fs'); fs.writeFileSync(process.argv[1], JSON.stringify({pid:process.pid, pipes:[1,2].every(fd => !fs.fstatSync(fd).isFile())})); setTimeout(()=>{}, 45_000);";
  // The grandchild must not hold the rig's working directory open while its kill is still completing.
  const main = `const fs = require('node:fs');
    const grand = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grand)}, ${JSON.stringify(marker)}], {cwd: ${JSON.stringify(os.tmpdir())}, detached:true, windowsHide:true, stdio:['ignore','inherit','inherit']});
    grand.unref();
    const timer = setInterval(() => {
      if (!fs.existsSync('grandchild.json')) return;
      clearInterval(timer);
      for (let i=0;i<1000;i++) for (const fd of [1,2]) fs.writeSync(fd, 'child-'+fd+'-'+i+'\\n');
    }, 20);
    setTimeout(() => { if (!fs.existsSync('grandchild.json')) process.exit(1); }, 8000).unref();`;
  let pid;
  try {
    const { log, wait } = detach(runner, [process.execPath, "-e", main], true);
    const done = wait();
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.match(done.stdout, /run \S+ done, exit 0/);
    const child = JSON.parse(fs.readFileSync(marker, "utf8"));
    pid = child.pid;
    assert.ok(process.kill(pid, 0), "wait completed with the grandchild alive");
    assert.equal(child.pipes, true, "both inherited handles are pipes, not the log file");
    const lines = fs.readFileSync(log, "utf8").split(/\r?\n/);
    for (const fd of [1, 2]) assert.deepEqual(lines.filter((line) => line.startsWith(`child-${fd}-`)), Array.from({ length: 1000 }, (_, i) => `child-${fd}-${i}`));
  } finally {
    try {
      pid ??= JSON.parse(fs.readFileSync(marker, "utf8")).pid;
      if (Number.isInteger(pid) && pid > 0) process.kill(pid, "SIGKILL");
    } catch { /* already ended */ }
  }
});

test("diagnostic: Git Bash inherits a detached parent's append and write log handles", BASH_ONLY, (t) => {
  assert.ok(gitBash, "Git Bash is installed on Windows CI");
  const { dir, node } = rig(t);
  const worker = `const [bash, command] = process.argv.slice(1);
    const child = require('node:child_process').spawn(bash, ['-c', command], { stdio: 'inherit', windowsHide: true });
    child.on('exit', code => { process.exitCode = code ?? 1; });`;
  for (const mode of ["a", "w"]) {
    const file = path.join(dir, `${mode}.log`);
    const fd = fs.openSync(file, mode);
    let run;
    try {
      run = node(["-e", worker, gitBash, "printf 'probe-stdout\\n'; printf 'probe-stderr\\n' >&2"], { detached: true, stdio: ["ignore", fd, fd] });
    } finally {
      fs.closeSync(fd);
    }
    const log = fs.readFileSync(file, "utf8");
    t.diagnostic(`${mode}: exit=${run.status}, log=${JSON.stringify(log)}`);
    if (mode === "w") {
      assert.equal(run.status, 0, run.error?.message ?? log);
      assert.match(log, /^probe-stdout\r?$/m);
      assert.match(log, /^probe-stderr\r?$/m);
    }
  }
});
