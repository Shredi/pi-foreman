// The wrapper flag --node-test (the test_run `tests` form): the command stays an exec command, and in the targeted or light lane it gets the spawn guard.
// Also: a missing named test file fails the run, the queue key separates guarded and unguarded runs, and the wait line shows queue and running time apart.
import "./_sandbox-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "foreman_test_run.mjs");
const { genericArgs } = await import(pathToFileURL(SCRIPT).href);
const MADE = [];
process.on("exit", () => {
  for (const d of MADE) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-nodetest-")));
  MADE.push(d);
  return d;
};
const baseEnv = (extra = {}) => {
  const e = { ...process.env, FOREMAN_TEST_LOCK_DIR: tmp(), FOREMAN_OUT: tmp(), FOREMAN_SCRATCH: "/scratch-x", FOREMAN_TEST_REUSE: "0", ...extra };
  // These runs deliberately exercise titled fixtures; only their own guard should see them.
  for (const k of ["CI", "NODE_TEST_CONTEXT", "FOREMAN_TEST_LOCK", "FOREMAN_TEST_DETACH", "FOREMAN_TEST_OUTER_RUN", "FOREMAN_TEST_SESSION_PATHS", "FOREMAN_TEST_NODE_TEST", "FOREMAN_TEST_GENERIC", "FOREMAN_SPAWN_COUNT_DIR", "FOREMAN_TEST_FILE", "FOREMAN_TEST_WRAPPER_PID", "NODE_OPTIONS"]) delete e[k];
  return Object.assign(e, extra);
};

/** Runs the wrapper in `cwd`; a detached run is collected with --wait. Returns status and the whole output (a detached run: the wait output). */
function run(flags, cmd, { cwd = tmp(), env = baseEnv() } = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, "--generic", ...flags, "--", ...cmd], { cwd, env, encoding: "utf8", timeout: 60000 });
  if (!flags.includes("--detach")) return { status: r.status, out: r.stdout + r.stderr, env };
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const id = /run (\S+) detached/.exec(r.stdout + r.stderr)?.[1];
  assert.ok(id, r.stdout + r.stderr);
  const w = spawnSync(process.execPath, [SCRIPT, "--wait", id, "--max", "60"], { cwd, env, encoding: "utf8", timeout: 90000 });
  return { status: w.status, out: w.stdout + w.stderr, env, id };
}

const testFile = (dir, name, body) => {
  fs.writeFileSync(path.join(dir, name), `import { test } from "node:test";\n${body}\n`);
  return name;
};

test("genericArgs: --node-test sets out.nodeTest, keeps the exec form, and needs a lane and a command", () => {
  for (const lane of ["--targeted", "--light"]) {
    const out = {};
    assert.deepEqual(genericArgs([lane, "--session-paths", "--node-test", "--", "node", "--test", "x"], out), [lane, "--exec", "--", "node", "--test", "x"]);
    assert.equal(out.nodeTest, true);
    assert.equal(out.sessionPaths, true);
    assert.equal(genericArgs([lane, "--node-test", "--"], {}), undefined, "no command after --");
  }
  assert.equal(genericArgs(["--node-test", "--", "node", "--test", "x"], {}), undefined, "exclusive lane");
  assert.equal(genericArgs(["--targeted", "--node-test", "node", "--test", "x"], {}), undefined, "no -- (node mode)");
  const out = {};
  assert.deepEqual(genericArgs(["--light", "--", "node", "--node-test", "--detach"], out), ["--light", "--exec", "--", "node", "--node-test", "--detach"]);
  assert.equal(out.nodeTest, undefined, "a word after -- is a command word");
});

let titleCounter = 0;
const lanes = ["--targeted", "--light"];
for (const lane of lanes) for (const detach of [false, true]) {
  const how = `${detach ? "detached " : ""}${lane}`;
  const lead = [...(detach ? ["--detach"] : []), lane, "--session-paths"];

  test(`${how} --node-test: a test file that changes the process title fails the guard; without the flag it passes`, () => {
    const dir = tmp();
    // A unique title per run (built from numbers only, no path): on Windows process.title is the console title, shared by the processes of one console, so a title an earlier foreground run left behind would equal this run's start title and hide the change.
    const f = testFile(dir, "t.test.mjs", `test("x", () => { process.title = "changed-" + ${Number(process.pid)} + "-" + ${Number(++titleCounter)}; });`);
    const guarded = run([...lead, "--node-test"], [process.execPath, "--test", f], { cwd: dir });
    assert.notEqual(guarded.status, 0, guarded.out);
    assert.match(guarded.out, /titled node process in/);
    const plain = run(lead, [process.execPath, "--test", f], { cwd: dir });
    assert.equal(plain.status, 0, plain.out);
    assert.doesNotMatch(plain.out, /titled node process/);
  });

  test(`${how} --node-test: the spawned argv is the given argv, the session folders are visible, the flag is not`, () => {
    const probe = `process.stdout.write("PROBE=" + JSON.stringify({ argv: process.argv.slice(1), execArgv: process.execArgv, out: process.env.FOREMAN_OUT, scratch: process.env.FOREMAN_SCRATCH, flag: process.env.FOREMAN_TEST_NODE_TEST, sp: process.env.FOREMAN_TEST_SESSION_PATHS }))`;
    const r = run([...lead, "--node-test"], [process.execPath, "-e", probe, "--", "--detach", "--node-test", "--timeout", "5"]);
    assert.equal(r.status, 0, r.out);
    const seen = JSON.parse(/PROBE=(\{.*\})/.exec(r.out)?.[1] ?? "null");
    assert.ok(seen, r.out);
    assert.deepEqual(seen.argv, ["--detach", "--node-test", "--timeout", "5"]);
    assert.equal(seen.out, r.env.FOREMAN_OUT);
    assert.equal(seen.scratch, "/scratch-x");
    assert.equal(seen.flag, undefined);
    assert.equal(seen.sp, undefined);
  });

  test(`${how} --node-test: node options before --test reach node (--test-reporter dot)`, () => {
    const dir = tmp();
    const f = testFile(dir, "ok.test.mjs", `test("fine", () => {});`);
    const r = run([...lead, "--node-test"], [process.execPath, "--test-reporter", "dot", "--test", f], { cwd: dir });
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /✔ fine/, "dot reporter, not spec");
  });

  test(`${how} --node-test: a named test file that does not exist fails with the node line`, () => {
    const r = run([...lead, "--node-test"], [process.execPath, "--test", "missing-file.test.mjs"]);
    assert.notEqual(r.status, 0, r.out);
    assert.match(r.out, /Could not find/);
  });
}

for (const nodeTest of [false, true]) {
  test(`a nested ${nodeTest ? "--node-test" : "node-mode"} run trips the same spawn guard as a bare run`, () => {
    const dir = tmp();
    const env = baseEnv();
    const f = testFile(dir, "nested.test.mjs", `test("x", () => { process.title = "changed-" + process.pid; });`);
    const inner = nodeTest ? ["--generic", "--light", "--node-test", "--", process.execPath, "--test", f] : [f];
    const bare = spawnSync(process.execPath, [SCRIPT, ...inner], { cwd: dir, env, encoding: "utf8", timeout: 30_000 });
    assert.equal(bare.status, 1, bare.stdout + bare.stderr);
    assert.match(bare.stderr, /titled node process in.*nested\.test\.mjs/);
    const nested = run([], [process.execPath, SCRIPT, ...inner], { cwd: dir, env });
    assert.match(nested.out, /running without the lock/);
    assert.equal(nested.status, 1, nested.out);
    assert.match(nested.out, /titled node process in.*nested\.test\.mjs/);
  });
}

function runTitledNpm({ preload = false, script = "npm" } = {}) {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, "nested"));
  const f = path.join("nested", "starts-npm.test.mjs");
  fs.writeFileSync(path.join(dir, script), `process.title = ${JSON.stringify(`npm-fixture-${process.pid}-${++titleCounter}`)};\n`);
  testFile(dir, f, `import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
test("start the titled stub", () => {
  const r = spawnSync(process.execPath, [${JSON.stringify(script)}], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});`);
  const nodeArgs = preload ? ["--import", pathToFileURL(path.join(ROOT, preload)).href] : [];
  return { ...run(["--light", "--node-test"], [process.execPath, ...nodeArgs, "--test", f], { cwd: dir, env: baseEnv({ FOREMAN_TEST_FILE: "inherited.test.mjs" }) }), f };
}

test("the guard names the test file and npm when a titled npm stub is started without the counting preload", () => {
  for (const [script, name] of [["npm", "npm"], ["npm-cli.js", "npm"], ["npx", "npx"], ["npx-cli.js", "npx"]]) {
    const r = runTitledNpm({ script });
    assert.equal(r.status, 1, r.out);
    assert.ok(r.out.includes(`titled ${name} process in ${r.f}`), r.out);
    assert.doesNotMatch(r.out, /titled node process in (?:npm|npx)|inherited\.test\.mjs/);
  }
});

test("the guard explains a missing count record without assuming which preload ran", () => {
  for (const preload of [false, "tests/installer/_hermetic-env.mjs"]) {
    const missing = runTitledNpm({ preload });
    assert.equal(missing.status, 1, missing.out);
    assert.ok(missing.out.includes(`child-process counts do not cover ${missing.f}: no count record.`), missing.out);
    assert.match(missing.out, /If the suite has a counting preload, pass it with `node --import <preload>` \(`nodeArgs` in the test_run tool; see docs\/development\.md\)/);
    assert.doesNotMatch(missing.out, /ran without the test preload/);
  }
  const counted = runTitledNpm({ preload: "extensions/core-adapter/test/_spawn-count.mjs" });
  assert.equal(counted.status, 1, counted.out);
  assert.ok(counted.out.includes(`titled npm process in ${counted.f}`), counted.out);
  assert.match(counted.out, /child processes: [1-9]/);
  assert.doesNotMatch(counted.out, /child-process counts do not cover/);
});

test("light --node-test lets npm --version through the installer shim", () => {
  const dir = tmp();
  const f = testFile(dir, "shim-version.test.mjs", `import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
test("read npm version through the shim", () => {
  const win = process.platform === "win32";
  const r = spawnSync(win ? "npm.cmd" : "npm", ["--version"], { encoding: "utf8", shell: win });
  assert.equal(r.status, 0, r.error?.message ?? r.stderr);
  assert.match(r.stdout.trim(), /^\\d+\\.\\d+\\.\\d+/);
});`);
  const preload = pathToFileURL(path.join(ROOT, "tests/installer/_hermetic-env.mjs")).href;
  const r = run(["--light", "--node-test"], [process.execPath, "--import", preload, "--test-reporter", "tap", "--test", f], { cwd: dir });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /^ok 1 - read npm version through the shim$/m);
  assert.match(r.out, /^# tests 1$/m);
  assert.match(r.out, /^# pass 1$/m);
  assert.match(r.out, /^child processes: \d+ \([^\r\n]*\bnpm 0,/m);
  assert.doesNotMatch(r.out, /titled npm process/);
});

test("the wrapper fixtures do not inherit an outer spawn guard", () => {
  const outer = { FOREMAN_SPAWN_COUNT_DIR: tmp(), FOREMAN_TEST_FILE: "outer.test.mjs", FOREMAN_TEST_WRAPPER_PID: String(process.pid), NODE_OPTIONS: "--no-warnings" };
  const previous = Object.fromEntries(Object.keys(outer).map((key) => [key, process.env[key]]));
  try {
    Object.assign(process.env, outer);
    const env = baseEnv();
    for (const key of Object.keys(outer)) assert.equal(env[key], undefined, key);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("a plain nested run started by an ordinary test still reaches the outer guard", () => {
  const dir = tmp();
  const script = path.join(dir, "titled.cjs");
  fs.writeFileSync(script, `process.title = ${JSON.stringify(`nested-fixture-${process.pid}-${++titleCounter}`)};\n`);
  const f = testFile(dir, "starts-wrapper.test.mjs", `import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
test("start a plain nested run", () => {
  const r = spawnSync(process.execPath, [${JSON.stringify(SCRIPT)}, "--generic", "--light", "--", process.execPath, ${JSON.stringify(script)}], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});`);
  const r = run(["--light", "--node-test"], [process.execPath, "--test", f], { cwd: dir });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /titled node process in starts-wrapper\.test\.mjs/);
});

test("the caller's env cannot switch the guard on: FOREMAN_TEST_NODE_TEST is removed without the flag", () => {
  const dir = tmp();
  const f = testFile(dir, "t.test.mjs", `test("x", () => { process.title = "changed-title"; });`);
  const r = run(["--light", "--session-paths"], [process.execPath, "--test", f], { cwd: dir, env: baseEnv({ FOREMAN_TEST_NODE_TEST: "1" }) });
  assert.equal(r.status, 0, r.out);
});

test("a background guarded run does not join a queued unguarded run of the same argv, and the reverse", () => {
  const dir = tmp();
  const env = baseEnv({ FOREMAN_TEST_LIGHT_SLOTS: "1" });
  const hold = spawnSync(process.execPath, [SCRIPT, "--generic", "--detach", "--light", "--", process.execPath, "-e", "setTimeout(() => {}, 20000)"], { cwd: dir, env, encoding: "utf8" });
  assert.equal(hold.status, 0, hold.stderr);
  const holdId = /run (\S+) detached/.exec(hold.stdout + hold.stderr)?.[1];
  const cmd = [process.execPath, "-e", "0"];
  const start = (flags) => {
    const r = spawnSync(process.execPath, [SCRIPT, "--generic", "--detach", ...flags, "--", ...cmd], { cwd: dir, env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return { text: r.stdout + r.stderr, id: /run (\S+) detached/.exec(r.stdout + r.stderr)?.[1] };
  };
  try {
    // wait until the holder runs, so the next ones queue
    const until = Date.now() + 15000;
    while (Date.now() < until && !fs.readdirSync(path.join(env.FOREMAN_TEST_LOCK_DIR, "test-runs")).some((n) => n.startsWith(holdId) && /"state":"running"/.test(fs.readFileSync(path.join(env.FOREMAN_TEST_LOCK_DIR, "test-runs", n), "utf8")))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    const plain = start(["--light"]);
    assert.ok(plain.id, plain.text);
    const guarded = start(["--light", "--node-test"]);
    assert.ok(guarded.id, `the guarded run did not join the unguarded one: ${guarded.text}`);
    assert.notEqual(guarded.id, plain.id);
    // the worker writes its key into the record a moment after the start
    const runsDir = path.join(env.FOREMAN_TEST_LOCK_DIR, "test-runs");
    const keyed = (id) => { try { return JSON.parse(fs.readFileSync(path.join(runsDir, `${id}.json`), "utf8")).key !== undefined; } catch { return false; } };
    const limit = Date.now() + 15000;
    while (Date.now() < limit && !(keyed(plain.id) && keyed(guarded.id))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    const again = start(["--light", "--node-test"]);
    assert.match(again.text, new RegExp(`same command already queued as run ${guarded.id}`));
    const plainAgain = start(["--light"]);
    assert.match(plainAgain.text, new RegExp(`same command already queued as run ${plain.id}`));
  } finally {
    spawnSync(process.execPath, [SCRIPT, "--list"], { cwd: dir, env });
    for (const f of fs.readdirSync(path.join(env.FOREMAN_TEST_LOCK_DIR, "test-runs"))) {
      const id = f.replace(/\.json$/, "");
      spawnSync(process.execPath, [SCRIPT, "--stop", id], { cwd: dir, env });
    }
  }
});

test("the run record carries acquired; the wait line shows running time from it and queue time apart; no acquired keeps the old text", () => {
  const env = baseEnv();
  const dir = tmp();
  const runs = path.join(env.FOREMAN_TEST_LOCK_DIR, "test-runs");
  fs.mkdirSync(runs, { recursive: true });
  const now = Date.now();
  const rec = (id, extra) => fs.writeFileSync(path.join(runs, `${id}.json`), JSON.stringify({ id, pid: process.pid, cwd: dir, command: "x", mode: "light", state: "running", started: new Date(now - 74 * 60_000).toISOString(), ...extra }));
  rec("with-acq", { acquired: new Date(now - 4 * 60_000).toISOString() });
  rec("no-acq", {});
  const wait = (id) => spawnSync(process.execPath, [SCRIPT, "--wait", id, "--max", "1"], { cwd: dir, env, encoding: "utf8" });
  const a = wait("with-acq");
  assert.match(a.stdout + a.stderr, /run with-acq running for 4(\.\d)? min \(queued 70(\.\d)? min\)/);
  const b = wait("no-acq");
  assert.match(b.stdout + b.stderr, /run no-acq running for 74(\.\d)? min(?! \()/);
});

for (const lock of ["on", "off"]) {
  test(`a running record has acquired (${lock === "on" ? "lock" : "lock off"})`, () => {
    const dir = tmp();
    const env = baseEnv(lock === "off" ? { FOREMAN_TEST_LOCK: "0" } : {});
    const probe = `const fs = require("fs"), p = require("path"); const d = process.env.FOREMAN_TEST_LOCK_DIR; const runs = p.join(d, "test-runs"); const f = fs.readdirSync(runs).find((n) => n.endsWith(".json") && !n.endsWith(".done.json")); process.stdout.write("REC=" + fs.readFileSync(p.join(runs, f), "utf8"));`;
    const r = run(["--light"], [process.execPath, "-e", probe], { cwd: dir, env });
    assert.equal(r.status, 0, r.out);
    const rec = JSON.parse(/REC=(\{.*\})/.exec(r.out)?.[1] ?? "null");
    assert.ok(rec, r.out);
    assert.equal(rec.state, "running");
    assert.ok(Number.isFinite(Date.parse(rec.acquired)), JSON.stringify(rec));
  });
}
