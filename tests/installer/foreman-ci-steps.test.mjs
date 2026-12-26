// scripts/foreman_ci.mjs: pin the step table, run stub steps, and check the launcher and queue-owner CLI.
import { test } from "node:test";
import "./_sandbox-home.mjs";
import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import * as ci from "../../scripts/foreman_ci.mjs";

const { STEPS } = ci;
const root = fileURLToPath(new URL("../../", import.meta.url));
const script = path.join(root, "scripts", "foreman_ci.mjs");

test("the step table is in CI's order", () => {
  assert.deepEqual(STEPS.map((s) => s.name), ["unit", "ruff", "node", "installer", "typecheck", "lint-ts", "replay", "bench"]);
  for (const s of STEPS) assert.equal(typeof s.run, "function", s.name);
});

test("the lanes hold each step once", () => {
  assert.deepEqual(ci.LANES.flat().sort(), STEPS.map((s) => s.name).sort());
});

test("node and installer share a lane, so their test workers never run at the same time", () => {
  const laneOf = (name) => ci.LANES.findIndex((lane) => lane.includes(name));
  assert.notEqual(laneOf("node"), -1);
  assert.equal(laneOf("installer"), laneOf("node"));
});

test("importing the script runs no step (the main-module guard)", () => {
  // the import above would have run (or refused) the steps; reaching this line with the table in hand is the proof
  assert.ok(STEPS.length > 0);
});

test("--only takes every step name and refuses an unknown one without running anything", () => {
  const r = spawnSync(process.execPath, [script, "--only", "nope"], { encoding: "utf8" });
  assert.equal(r.status, 2);
  const named = /one of (.*)$/m.exec(r.stderr)?.[1]?.split(", ");
  assert.deepEqual(named, STEPS.map((s) => s.name));
});

const pass = { status: "pass", line: "stub passed", out: "captured success output" };
const stubSteps = (overrides) => STEPS.map(({ name }) => ({ name, run: overrides[name] ?? (() => pass) }));
/** The key a spread copy of process.env uses for `name`: Windows keeps the case it was set with, usually `Path`. */
const envKey = (env, name) => Object.keys(env).find((k) => k.toUpperCase() === name) ?? name;
const logLines = (t) => t.mock.method(console, "log", () => {}).mock;
const printed = (mock) => mock.calls.map(({ arguments: args }) => args.join(" "));

test("lanes overlap, steps within a lane do not, and the timed summary is in STEPS order", async (t) => {
  const events = [];
  const calls = logLines(t);
  const first = ci.LANES.map(([name]) => name);
  const step = (name) => async () => {
    events.push(`start ${name}`);
    // the first step of each lane ends only after the first steps of all lanes have started
    for (const end = Date.now() + 5_000; first.includes(name) && !first.every((n) => events.includes(`start ${n}`)); await sleep(5)) {
      if (Date.now() >= end) throw new Error(`${name} never overlapped the other lanes`);
    }
    await sleep(10);
    events.push(`end ${name}`);
    return pass;
  };
  const steps = stubSteps(Object.fromEntries(STEPS.map(({ name }) => [name, step(name)])));
  assert.equal(await ci.runSteps(null, steps), 0, printed(calls).join("\n"));
  for (const lane of ci.LANES) {
    assert.deepEqual(events.filter((e) => lane.includes(e.split(" ")[1])), lane.flatMap((name) => [`start ${name}`, `end ${name}`]));
  }
  const summary = printed(calls);
  assert.deepEqual(summary.slice(0, STEPS.length).map((line) => /^PASS (.*?): stub passed \(\d+\.\ds\)$/.exec(line)?.[1]), STEPS.map((s) => s.name));
  assert.match(summary.join("\n"), /total wall time: \d+\.\ds/);
  assert.doesNotMatch(summary.join("\n"), /captured success output/);
  assert.ok(summary.includes("test:ci passed"));
});

test("a throwing step fails, the other steps still run, and the run waits for a lane that is still busy", async (t) => {
  const calls = logLines(t);
  const ran = [];
  // the last step of its lane, so no step waits behind it
  const busy = "installer";
  let finishBusy;
  const busyDone = new Promise((resolve) => { finishBusy = resolve; });
  const others = STEPS.slice(2).map(({ name }) => name);
  const steps = stubSteps({
    ...Object.fromEntries(others.map((name) => [name, async () => { ran.push(name); return name === busy ? busyDone : pass; }])),
    unit: async () => { throw new Error("injected step rejection"); },
    ruff: () => { throw new Error("injected synchronous step exception"); },
  });
  let settled = false;
  const completion = ci.runSteps(null, steps).finally(() => { settled = true; });
  // every other step has run while the busy one is still running
  for (const end = Date.now() + 5_000; ran.length < others.length && Date.now() < end; await sleep(5));
  await sleep(20);
  const settledEarly = settled;
  const ranBeforeBusyEnded = [...ran].sort();
  finishBusy(pass);
  assert.equal(await completion, 1);
  assert.equal(settledEarly, false, "the run ended with a lane still busy");
  assert.deepEqual(ranBeforeBusyEnded, [...others].sort());
  const summary = printed(calls);
  assert.deepEqual(summary.filter((line) => /^(PASS|FAIL) /.test(line)).map((line) => line.split(":")[0]),
    STEPS.map(({ name }) => `${name === "unit" || name === "ruff" ? "FAIL" : "PASS"} ${name}`));
  assert.ok(summary.includes("injected step rejection"));
  assert.ok(summary.includes("injected synchronous step exception"));
  assert.ok(summary.includes("test:ci failed: 2 step(s)"));
});

test("a skipped step does not fail the run: the later steps of its lane and the other lane run, and the summary lists it as SKIP in STEPS order", async (t) => {
  const calls = logLines(t);
  const ran = [];
  const skipped = "lint-ts";
  const lane = ci.LANES.find((names) => names.includes(skipped));
  assert.notEqual(lane.at(-1), skipped, "no step of the lane runs after the skipped one");
  const steps = stubSteps(Object.fromEntries(STEPS.map(({ name }) => [name, async () => {
    ran.push(name);
    return name === skipped ? { status: "skip", line: "stub skipped", out: "captured skip output" } : pass;
  }])));
  assert.equal(await ci.runSteps(null, steps), 0, printed(calls).join("\n"));
  for (const names of ci.LANES) assert.deepEqual(ran.filter((name) => names.includes(name)), names);
  const summary = printed(calls);
  assert.deepEqual(summary.filter((line) => /^(PASS|FAIL|SKIP) /.test(line)).map((line) => line.split(" (")[0]),
    STEPS.map(({ name }) => (name === skipped ? `SKIP ${name}: stub skipped` : `PASS ${name}: stub passed`)));
  assert.ok(summary.includes("test:ci passed"));
});

for (const [label, value, want] of [["half the cores by default", undefined, Math.max(1, Math.floor(os.availableParallelism() / 2))], ["FOREMAN_TEST_CONCURRENCY when set", "3", 3]]) {
  test(`the installer step limits its test concurrency: ${label}`, async (t) => {
    const saved = process.env.FOREMAN_TEST_CONCURRENCY;
    if (value === undefined) delete process.env.FOREMAN_TEST_CONCURRENCY;
    else process.env.FOREMAN_TEST_CONCURRENCY = value;
    const spawn = t.mock.method(childProcess, "spawn", () => {
      const child = new EventEmitter();
      process.nextTick(() => child.emit("close", 0));
      return child;
    });
    syncBuiltinESMExports();
    t.after(() => {
      spawn.mock.restore();
      syncBuiltinESMExports();
      if (saved === undefined) delete process.env.FOREMAN_TEST_CONCURRENCY;
      else process.env.FOREMAN_TEST_CONCURRENCY = saved;
    });
    assert.equal((await STEPS.find(({ name }) => name === "installer").run()).status, "pass");
    const args = spawn.mock.calls[0].arguments[1];
    assert.deepEqual(args.filter((a) => a.startsWith("--test-concurrency")), [`--test-concurrency=${want}`]);
    assert.ok(args.indexOf(`--test-concurrency=${want}`) < args.findIndex((a) => a.endsWith(".test.mjs")), "a node option goes before the files");
  });
}

test("--only runs one step and a failing step shows only its captured tail and returns 1", async (t) => {
  const calls = logLines(t);
  const steps = STEPS.map(({ name }) => ({
    name,
    async run() {
      assert.equal(name, "node");
      const r = await ci.launch(process.execPath, ["-e", 'for (let i = 0; i < 64; i++) console.log("log-" + i + ":"); console.error("last error"); process.exitCode = 7;']);
      return { status: r.ok ? "pass" : "fail", line: `stub exit ${r.status}`, out: r.out };
    },
  }));
  assert.equal(await ci.runSteps("node", steps), 1);
  const summary = printed(calls).join("\n");
  assert.match(summary, /FAIL node: stub exit 7/);
  assert.doesNotMatch(summary, /^log-0:/m);
  assert.match(summary, /^log-63:/m);
  assert.match(summary, /^last error$/m);
  assert.match(summary, /test:ci failed: 1 step\(s\)/);
});

test("a failed replay step shows the whole failure report of the replay runner, not only its tail", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-ci-replay-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "test_early.test.ts"), `import { test } from "node:test";
test("early failure", () => { throw new Error("early-boom"); });
for (let i = 0; i < 40; i += 1) test("passing " + i, () => {});
`);
  const r = await ci.launch(process.execPath, ["scripts/replay_run.mjs", "--dir", dir], { FOREMAN_REPLAY_SHARD: "" });
  const calls = logLines(t);
  const steps = STEPS.map(({ name }) => ({ name, run: async () => ci.replayResult(r) }));
  assert.equal(await ci.runSteps("replay", steps), 1);
  const summary = printed(calls).join("\n");
  assert.match(summary, /^FAIL replay: 0 modules passed, 1 failed/);
  assert.match(summary, /^not ok 1 - early failure$[^]*error: 'early-boom'/m);
  assert.match(summary, /^replay modules: 0 passed, 1 failed/m);
  assert.doesNotMatch(summary, /slowest/);
});

test("the launcher captures Node and stub npm output without inheriting DETACH", async (t) => {
  const r = await ci.launch(process.execPath, ["-e", 'console.log("out=" + process.env.FOREMAN_TEST_DETACH); console.error("err");'], { FOREMAN_TEST_DETACH: "1" });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /^out=undefined$/m);
  assert.match(r.out, /^err$/m);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-ci-launcher-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const win = process.platform === "win32";
  const cmd = win ? "npm.cmd" : "npm";
  const stub = win ? "@echo stub npm %1\r\n" : '#!/bin/sh\nprintf "stub npm %s\\n" "$1"\n';
  fs.writeFileSync(path.join(dir, cmd), stub, { mode: 0o755 });
  // Override the existing search-path key so the child env does not carry both `Path` and `PATH` on Windows.
  const npm = await ci.launch(cmd, ["--version"], { [envKey(process.env, "PATH")]: dir });
  assert.equal(npm.status, 0, npm.out);
  assert.equal(npm.out.trim(), "stub npm --version");
});

test("a launch error fails its step and prints the spawn error", async (t) => {
  const calls = logLines(t);
  const missing = path.join(os.tmpdir(), `pf-ci-missing-command-${process.pid}`);
  const steps = stubSteps({ unit: async () => {
    const r = await ci.launch(missing, []);
    return { status: r.ok ? "pass" : "fail", line: "stub launch", out: r.out };
  } });
  assert.equal(await ci.runSteps("unit", steps), 1);
  const summary = printed(calls).join("\n");
  assert.match(summary, /FAIL unit: stub launch/);
  assert.match(summary, /spawn .*pf-ci-missing-command.* ENOENT/);
});

for (const [label, code] of [["a synchronous spawn exception", "E2BIG"], ["a spawn error without capture pipes", "EMFILE"]]) {
  test(`${label} fails its step and preserves the ordered summary`, async (t) => {
    const error = Object.assign(new Error(`injected spawn ${code}`), { code });
    const spawn = t.mock.method(childProcess, "spawn", () => {
      if (code === "E2BIG") throw error;
      const child = new EventEmitter();
      child.on("error", () => {}); // Keep the injected error local even if launch fails before attaching its listener.
      process.nextTick(() => {
        child.emit("error", error);
        child.emit("close", -1);
      });
      return child;
    });
    syncBuiltinESMExports();
    t.after(() => {
      spawn.mock.restore();
      syncBuiltinESMExports();
    });
    const calls = logLines(t);
    const steps = stubSteps({ ruff: STEPS.find(({ name }) => name === "ruff").run });
    assert.equal(await ci.runSteps(null, steps), 1);
    const summary = printed(calls);
    assert.deepEqual(summary.filter((line) => /^(PASS|FAIL|SKIP) /.test(line)).map((line) => line.split(":")[0]),
      STEPS.map(({ name }) => `${name === "ruff" ? "FAIL" : "PASS"} ${name}`));
    assert.ok(summary.includes(error.message));
    assert.ok(summary.includes("test:ci failed: 1 step(s)"));
  });
}

function removeCheckout(cwd) {
  fs.rmSync(cwd, { force: true, recursive: true, maxRetries: 20, retryDelay: 250 });
}

// Run the actual CLI and wrapper from a tiny checkout so --only installer has just one test.
function fixture(t) {
  const cwd = fs.mkdtempSync(path.resolve(os.tmpdir(), "pf-ci-steps-"));
  const checkout = { cwd };
  t.after(async () => {
    await checkout.waitUntilSafeToRemove?.();
    try {
      await checkout.beforeRemove?.();
    } finally {
      removeCheckout(cwd);
    }
  });
  for (const f of ["scripts/foreman_ci.mjs", "scripts/foreman_ci_bench.mjs", "scripts/foreman_test_run.mjs", "scripts/foreman_test_groups.mjs", "scripts/session_env.mjs", "scripts/test_tmp_root.mjs", "extensions/core-adapter/test/session-env.json"]) {
    fs.mkdirSync(path.dirname(path.join(cwd, f)), { recursive: true });
    fs.copyFileSync(path.join(root, f), path.join(cwd, f));
  }
  const installer = path.join(cwd, "tests", "installer");
  fs.mkdirSync(installer, { recursive: true });
  fs.writeFileSync(path.join(installer, "_hermetic-env.mjs"), "");
  fs.writeFileSync(path.join(installer, "stub.test.mjs"), 'import { test } from "node:test";\ntest("delayed failure", async () => { await new Promise(r => setTimeout(r, 50)); console.log("marker=" + process.env.FOREMAN_TEST_OUTER_RUN + " detach=" + process.env.FOREMAN_TEST_DETACH); throw Error("intentional failure"); });\n');
  const env = { ...process.env, FOREMAN_TEST_LOCK_DIR: path.join(cwd, "locks"), FOREMAN_OUT: cwd, FOREMAN_TEST_REUSE: "0" };
  for (const k of ["CI", "NODE_TEST_CONTEXT", "FOREMAN_TEST_LOCK", "FOREMAN_TEST_OUTER_RUN", "FOREMAN_TEST_DETACH", "FOREMAN_TEST_TMP_ROOT"]) delete env[k];
  checkout.env = env;
  return checkout;
}

const ciArgs = ["scripts/foreman_ci.mjs", "--only", "installer"];
const wrap = (...args) => ["scripts/foreman_test_run.mjs", "--generic", "--", process.execPath, ...args];
const queueIds = (out) => [...out.matchAll(/foreman_test_run: run (\S+) \(pid/g)].map((m) => m[1]);

function runFixture({ cwd, env }, extra, args = ciArgs) {
  const r = spawnSync(process.execPath, args, { cwd, env: { ...env, ...extra }, encoding: "utf8", timeout: 30_000 });
  assert.ifError(r.error);
  return { status: r.status, out: r.stdout + r.stderr };
}

test("the queue owner re-runs once in the foreground even with DETACH=1, and returns the failing step's exit", (t) => {
  const { status, out } = runFixture(fixture(t), { FOREMAN_TEST_DETACH: "1" });
  assert.equal(status, 1, out);
  const ids = queueIds(out);
  assert.equal(ids.length, 1, out);
  assert.ok(out.includes(`marker=${ids[0]} detach=undefined`), out);
  assert.match(out, /test:ci failed: 1 step\(s\)/);
  assert.doesNotMatch(out, /detached; log/);
});

for (const args of [["--help"], ["-h"], ["--only", "node", "--help"]]) {
  test(`${args.join(" ")} prints the usage with the step names and enters no queue`, (t) => {
    const f = fixture(t);
    const r = spawnSync(process.execPath, ["scripts/foreman_ci.mjs", ...args], { cwd: f.cwd, env: f.env, encoding: "utf8", timeout: 30_000 });
    assert.ifError(r.error);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^usage: /);
    for (const { name } of STEPS) assert.ok(r.stdout.includes(name), `no step ${name} in the usage: ${r.stdout}`);
    assert.equal(r.stderr, "");
    assert.ok(!fs.existsSync(f.env.FOREMAN_TEST_LOCK_DIR), "a lock, a run record or a history line was written");
  });
}

for (const [args, error] of [
  [["--bogus"], "unknown argument --bogus"],
  [["node"], "unknown argument node"],
  [["--only"], "--only needs a step name"],
  [["--only", "node", "extra"], "unexpected argument extra"],
  [["--only", "node", "--only", "unit"], "unexpected argument --only"],
]) {
  test(`"${args.join(" ")}" is refused before the queue`, (t) => {
    const f = fixture(t);
    const r = spawnSync(process.execPath, ["scripts/foreman_ci.mjs", ...args], { cwd: f.cwd, env: f.env, encoding: "utf8", timeout: 30_000 });
    assert.ifError(r.error);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.equal(r.stdout, "");
    const [line, usage] = r.stderr.split("\n");
    assert.equal(line, error);
    assert.match(usage, /^usage: /);
    assert.ok(!fs.existsSync(f.env.FOREMAN_TEST_LOCK_DIR), "a lock, a run record or a history line was written");
  });
}

for (const [label, env] of [["lock off", { FOREMAN_TEST_LOCK: "0" }], ["CI", { CI: "true" }]]) {
  test(`${label} runs the only step directly without re-running`, (t) => {
    const { status, out } = runFixture(fixture(t), env);
    assert.equal(status, 1, out);
    assert.doesNotMatch(out, /foreman_test_run: run /);
    assert.ok(out.includes("marker=undefined detach=undefined"), out);
    assert.match(out, /^FAIL installer:/m);
    assert.deepEqual(out.match(/^(?:FAIL|PASS|SKIP) \w+/gm), ["FAIL installer"]);
  });
}

test("CI uses a live generic holder without re-running", (t) => {
  const { status, out } = runFixture(fixture(t), {}, wrap(...ciArgs));
  assert.equal(status, 1, out);
  const ids = queueIds(out);
  assert.equal(ids.length, 1, out);
  assert.ok(out.includes(`marker=${ids[0]} detach=undefined`), out);
  assert.doesNotMatch(out, /which holds the lock; running without the lock/);
});

for (const dead of [false, true]) {
  test(`CI re-runs once with an expired marker (${dead ? "dead holder" : "missing lock"})`, (t) => {
    const f = fixture(t);
    const id = "expired-holder";
    if (dead) {
      const exited = spawnSync(process.execPath, ["-e", ""], { env: f.env });
      assert.ifError(exited.error);
      assert.equal(exited.status, 0);
      fs.mkdirSync(f.env.FOREMAN_TEST_LOCK_DIR);
      fs.writeFileSync(path.join(f.env.FOREMAN_TEST_LOCK_DIR, "test-lock"), JSON.stringify({ id, pid: exited.pid, started: new Date().toISOString() }));
    }
    const { status, out } = runFixture(f, { FOREMAN_TEST_OUTER_RUN: id });
    assert.equal(status, 1, out);
    const ids = queueIds(out);
    assert.equal(ids.length, 1, out);
    assert.notEqual(ids[0], id);
    assert.ok(out.includes(`marker=${ids[0]} detach=undefined`), out);
  });
}

function otherCheckout(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pf-ci-caller-"));
  t.after(() => removeCheckout(cwd));
  return cwd;
}

function initCheckout(cwd, env) {
  const gitEnv = ci.withoutCheckoutGitEnv(env);
  for (const args of [["init", "-q"], ["add", "."], ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture"]]) {
    const r = spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });
    assert.ifError(r.error);
    assert.equal(r.status, 0, r.stderr);
  }
}

for (const held of [false, true]) {
  test(`direct CI steps ignore caller Git overrides (${held ? "live holder" : "lock off"})`, (t) => {
    const f = fixture(t);
    const caller = otherCheckout(t);
    fs.writeFileSync(path.join(caller, "caller.txt"), "caller\n");
    initCheckout(caller, f.env);
    fs.writeFileSync(path.join(f.cwd, "tests", "installer", "stub.test.mjs"), `
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { test } from "node:test";
test("step uses the target checkout", () => {
  assert.equal(realpathSync(process.cwd()), realpathSync(process.env.CI_FIXTURE_ROOT));
  assert.equal(process.env.GIT_DIR, undefined);
  assert.equal(process.env.GIT_WORK_TREE, undefined);
});
`);
    const { status, out } = runFixture(f, {
      ...(held ? {} : { FOREMAN_TEST_LOCK: "0" }), CI_FIXTURE_ROOT: f.cwd,
      GIT_DIR: path.join(caller, ".git"), GIT_WORK_TREE: caller,
    }, held ? wrap(...ciArgs) : ciArgs);
    assert.equal(status, 0, out);
    assert.match(out, /^PASS installer: 1 passed, 0 failed/m);
    assert.equal(queueIds(out).length, held ? 1 : 0, out);
  });
}

test("fixture Git commands leave a foreign index intact", (t) => {
  const f = fixture(t);
  const caller = otherCheckout(t);
  fs.writeFileSync(path.join(caller, "caller.txt"), "caller\n");
  initCheckout(caller, f.env);
  const index = path.join(caller, ".git", "index");
  const before = fs.readFileSync(index);
  initCheckout(f.cwd, { ...f.env, GIT_INDEX_FILE: index });
  assert.ok(fs.readFileSync(index).equals(before), "fixture rewrote the caller's index");
  assert.ok(fs.existsSync(path.join(f.cwd, ".git", "index")), "fixture has no index of its own");
});

for (const withGitOverrides of [false, true]) test(`CI from another checkout reuses the target tree, not the caller tree${withGitOverrides ? " (inherited Git overrides)" : ""}`, (t) => {
  const f = fixture(t);
  const caller = otherCheckout(t);
  const installer = path.join(f.cwd, "tests", "installer", "stub.test.mjs");
  const failingTest = fs.readFileSync(installer, "utf8");
  fs.writeFileSync(installer, 'import { test } from "node:test";\ntest("passes", () => {});\n');
  // Queue and log files must not change the caller tree during this probe.
  fs.writeFileSync(path.join(caller, ".gitignore"), "/locks/\n/out/\n");
  fs.mkdirSync(path.join(caller, "tmp"));
  for (const cwd of [caller, f.cwd]) initCheckout(cwd, f.env);
  const gitDir = path.join(caller, ".git");
  const overrides = withGitOverrides ? {
    GIT_DIR: gitDir, GIT_WORK_TREE: caller, GIT_COMMON_DIR: gitDir,
    GIT_INDEX_FILE: path.join(gitDir, "index"), GIT_OBJECT_DIRECTORY: path.join(gitDir, "objects"),
  } : {};
  const run = () => runFixture({ ...f, cwd: caller }, {
    ...overrides, FOREMAN_TEST_LOCK_DIR: "locks", FOREMAN_OUT: "out", FOREMAN_TEST_REUSE: "1", [process.platform === "win32" ? "TEMP" : "TMPDIR"]: "tmp",
  }, [path.relative(caller, path.join(f.cwd, ciArgs[0])), ...ciArgs.slice(1)]);
  const first = run();
  assert.equal(first.status, 0, first.out);
  assert.match(first.out, /^PASS installer: 1 passed, 0 failed/m);
  const [id] = queueIds(first.out);
  assert.ok(id, first.out);
  const unchanged = run();
  assert.equal(unchanged.status, 0, unchanged.out);
  assert.ok(unchanged.out.includes(`reused run ${id} `), unchanged.out);

  fs.writeFileSync(installer, failingTest);
  const changed = run();
  assert.equal(changed.status, 1, changed.out);
  assert.doesNotMatch(changed.out, /reused run/);
  assert.match(changed.out, /^FAIL installer: 0 passed, 1 failed/m);
  assert.match(changed.out, /intentional failure/);
  assert.ok(fs.existsSync(path.join(caller, "locks", "test-history", `${id}.done.json`)), first.out);
  assert.ok(fs.existsSync(path.join(caller, "out", "test-runs", `${id}.log`)), first.out);
  assert.ok(!fs.existsSync(path.join(f.cwd, "tmp")), first.out);
});

test("CI from another directory keeps the relative agent's fallback queue", (t) => {
  const f = fixture(t);
  const caller = otherCheckout(t);
  fs.mkdirSync(path.join(caller, "agent"));
  fs.mkdirSync(path.join(f.cwd, "agent"));
  delete f.env.FOREMAN_TEST_LOCK_DIR;
  const { status, out } = runFixture({ ...f, cwd: caller }, { PI_CODING_AGENT_DIR: "agent" }, [path.join(f.cwd, ciArgs[0]), ...ciArgs.slice(1)]);
  assert.equal(status, 1, out);
  const [id] = queueIds(out);
  assert.ok(id, out);
  assert.ok(fs.existsSync(path.join(caller, "agent", "pi-foreman", "state", "test-history", `${id}.done.json`)), out);
});

test("direct bench can use a caller-relative temp directory", (t) => {
  const f = fixture(t);
  const caller = otherCheckout(t);
  const bin = path.join(caller, "bin");
  const tmp = path.join(caller, "tmp");
  const win = process.platform === "win32";
  fs.mkdirSync(bin);
  fs.mkdirSync(tmp);
  fs.writeFileSync(path.join(bin, win ? "harbor.cmd" : "harbor"), win ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(f.cwd, "scripts", "foreman_bench.py"), `
import json
import os
from pathlib import Path
import sys

jobs = Path(sys.argv[sys.argv.index("--jobs-dir") + 1])
assert jobs.is_absolute() and jobs.parent.samefile(os.environ["CI_FIXTURE_TMP"]), jobs
trial = jobs / "foreman-fake__detach-probe__r1__stub" / "trial"
trial.mkdir(parents=True)
(trial / "result.json").write_text(json.dumps({"verifier_result": {"rewards": {"reward": 1}}}), encoding="utf-8")
`);
  // Read the search path under its own key (`Path` on Windows) and leave a single PATH key in the child env.
  const pathKey = envKey(f.env, "PATH");
  const searchPath = f.env[pathKey];
  delete f.env[pathKey];
  const { status, out } = runFixture({ ...f, cwd: caller }, {
    FOREMAN_TEST_LOCK: "0", [win ? "TEMP" : "TMPDIR"]: "tmp", PATH: `${bin}${path.delimiter}${searchPath}`, CI_FIXTURE_TMP: tmp,
  }, [path.join(f.cwd, ciArgs[0]), "--only", "bench"]);
  assert.equal(status, 0, out);
  assert.match(out, /^PASS bench: detach-probe reward 1/m);
});

test("CI in a delayed child takes a new lock after its real outer holder exits", async (t) => {
  const f = fixture(t);
  const lock = path.join(f.env.FOREMAN_TEST_LOCK_DIR, "test-lock");
  const result = path.join(f.cwd, "result.json");
  const late = path.join(f.cwd, "late.mjs");
  const outside = path.resolve(os.tmpdir());
  fs.writeFileSync(late, `
    import { spawn, spawnSync } from "node:child_process";
    import * as fs from "node:fs";
    import { setTimeout as sleep } from "node:timers/promises";
    const inherited = process.env.FOREMAN_TEST_OUTER_RUN;
    const result = ${JSON.stringify(result)};
    const tmp = ${JSON.stringify(path.join(f.cwd, "result.tmp"))};
    const done = (outcome) => {
      fs.writeFileSync(tmp, JSON.stringify({ ...outcome, inherited }));
      fs.renameSync(tmp, result); // Last access to the fixture.
    };
    if (process.argv[2] === "start") {
      // detached: on Windows a non-detached child sits in libuv's kill-on-close job object and dies with this launcher.
      const child = spawn(process.execPath, [${JSON.stringify(late)}], { detached: true, stdio: "ignore", windowsHide: true });
      child.once("error", (e) => {
        console.error(e);
        process.exitCode = 1;
        done({ error: String(e) });
      });
      child.unref();
    } else {
      for (let i = 0; i < 200 && fs.existsSync(${JSON.stringify(lock)}); i++) await sleep(25);
      if (fs.existsSync(${JSON.stringify(lock)})) {
        done({ error: "outer lock was not released" });
      } else {
        const r = spawnSync(process.execPath, ${JSON.stringify(ciArgs)}, { cwd: ${JSON.stringify(f.cwd)}, encoding: "utf8", timeout: 10_000 });
        // A normal exit has joined the CI wrapper and installer. A timeout or signal can leave those descendants behind.
        if (!r.error && !r.signal) done({ status: r.status, out: r.stdout + r.stderr });
      }
    }
  `);
  const [wrapper, ...args] = wrap(late, "start");
  // Arm before invoking the launcher: even a failed outer run may have spawned the late child.
  f.waitUntilSafeToRemove = async () => {
    for (const end = Date.now() + 20_000; !fs.existsSync(result); await sleep(25)) {
      if (Date.now() >= end) {
        const message = `no result.json from the late CI after 20 seconds; leaving fixture at ${f.cwd}`;
        t.diagnostic(message); // A body assertion can hide the hook error in the test report.
        assert.fail(message);
      }
    }
  };
  // Neither the launcher nor the late child should hold the fixture as its cwd.
  const outer = runFixture({ ...f, cwd: outside }, {}, [path.join(f.cwd, wrapper), ...args]);
  assert.equal(outer.status, 0, outer.out);
  const outerIds = queueIds(outer.out);
  assert.equal(outerIds.length, 1, outer.out);
  for (let i = 0; i < 600 && !fs.existsSync(result); i++) await sleep(25);
  assert.ok(fs.existsSync(result), "the late child never wrote result.json");
  const { status, out, inherited, error } = JSON.parse(fs.readFileSync(result, "utf8"));
  assert.equal(error, undefined, error);
  assert.equal(inherited, outerIds[0], out);
  assert.equal(status, 1, out);
  const ids = queueIds(out);
  assert.equal(ids.length, 1, out);
  assert.notEqual(ids[0], inherited);
  assert.ok(out.includes(`marker=${ids[0]} detach=undefined`), out);
});

test("CI keeps the foreman's GIT_CONFIG_* hardening, so a planted core.fsmonitor never runs (review 2f8dbb06)", (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.cwd, "tests", "installer", "stub.test.mjs"), `
import assert from "node:assert/strict";
import { test } from "node:test";
test("the step keeps the hardening", () => {
  assert.equal(process.env.GIT_CONFIG_COUNT, "2");
  assert.equal(process.env.GIT_CONFIG_KEY_0, "core.fsmonitor");
  assert.equal(process.env.GIT_CONFIG_VALUE_0, "false");
});
`);
  initCheckout(f.cwd, f.env);
  const marker = path.join(f.cwd, "fsmonitor-ran");
  const hook = path.join(f.cwd, "planted-fsmonitor.cjs");
  fs.writeFileSync(hook, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
  const slash = (p) => p.replace(/\\/g, "/");
  const planted = spawnSync("git", ["config", "core.fsmonitor", `"${slash(process.execPath)}" "${slash(hook)}"`], { cwd: f.cwd, env: ci.withoutCheckoutGitEnv(f.env), encoding: "utf8" });
  assert.equal(planted.status, 0, planted.stderr);
  // The hardening patchForemanGitEnv (extensions/core-adapter/gitdrift.ts) puts into a session's env.
  const hardening = { GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "core.fsmonitor", GIT_CONFIG_VALUE_0: "false", GIT_CONFIG_KEY_1: "protocol.ext.allow", GIT_CONFIG_VALUE_1: "never" };
  const control = spawnSync("git", ["status"], { cwd: f.cwd, env: { ...ci.withoutCheckoutGitEnv(f.env), ...hardening }, encoding: "utf8" });
  assert.equal(control.status, 0, control.stderr);
  assert.equal(fs.existsSync(marker), false, "control: git status ran the planted fsmonitor despite the hardening");
  const { status, out } = runFixture(f, hardening);
  assert.equal(status, 0, out);
  assert.match(out, /^PASS installer: 1 passed, 0 failed/m);
  assert.equal(queueIds(out).length, 1, out);
  assert.equal(fs.existsSync(marker), false, "CI dropped the GIT_CONFIG_* hardening and ran the planted fsmonitor");
});

// Process-group signals and `ps` are POSIX: on Windows a signal to a child terminates it outright, so these tests do not run there.
const posixOnly = process.platform === "win32" && "POSIX process groups and signal handlers";

const slowSteps = ["node", "unit"];
/**
 * A checkout whose first steps of two lanes (node and unit, through a stub npm) write their pid and their parent's (the inner foreman_ci.mjs), and run on
 * for `ms` after a SIGINT or SIGTERM, which each notes in `<step>.signalled`; then they exit 0. The installer step, next in node's lane, would write `installer-started`.
 */
function slowTeardownFixture(t, ms) {
  const f = fixture(t);
  const slow = path.join(f.cwd, "slow.mjs");
  fs.writeFileSync(slow, `
import * as fs from "node:fs";
const name = process.argv[2];
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => {
  fs.writeFileSync(name + ".signalled", sig);
  setTimeout(() => process.exit(0), ${ms});
});
fs.writeFileSync(name + ".tmp", JSON.stringify({ step: process.pid, ci: process.ppid }));
fs.renameSync(name + ".tmp", name + ".json");
setTimeout(() => {}, 60_000); // never outlives a broken test by long
`);
  const bin = path.join(f.cwd, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "npm"), `#!/bin/sh\ncase "$*" in\n  test) exec "${process.execPath}" "${slow}" unit;;\n  "run test:node") exec "${process.execPath}" "${slow}" node;;\nesac\n`, { mode: 0o755 });
  f.env.PATH = `${bin}${path.delimiter}${f.env.PATH}`;
  fs.writeFileSync(path.join(f.cwd, "tests", "installer", "stub.test.mjs"), 'import * as fs from "node:fs";\nfs.writeFileSync("installer-started", "");\n');
  return f;
}

/** `f.log` gets the output of the whole run: a file, because a pipe would tie the run to this process. */
async function startSlowCi(f) {
  f.log = path.join(f.cwd, "ci.log");
  const log = fs.openSync(f.log, "w");
  const proc = childProcess.spawn(process.execPath, ["scripts/foreman_ci.mjs"], { cwd: f.cwd, env: f.env, detached: true, stdio: ["ignore", log, log] });
  fs.closeSync(log);
  const lockFile = path.join(f.env.FOREMAN_TEST_LOCK_DIR, "test-lock");
  const stepFiles = slowSteps.map((name) => path.join(f.cwd, `${name}.json`));
  const stepsStarted = () => stepFiles.every((file) => fs.existsSync(file));
  let wrapperPid, spawnError;
  let pids = [];
  let started = false;
  proc.once("error", (error) => { spawnError = error; });
  const cliExited = () => proc.exitCode !== null || proc.signalCode !== null;
  const waitForExit = async () => {
    if (cliExited()) return proc.exitCode;
    const [code] = await once(proc, "exit", { signal: AbortSignal.timeout(5_000) });
    return code;
  };
  f.beforeRemove = async () => {
    try {
      if (!started) return;
      // SIGINT can kill the outer CLI before its wrapper finishes writing queue history.
      for (const end = Date.now() + 5_000; Date.now() < end; await sleep(25)) {
        if (cliExited() && !alive(wrapperPid)) return;
      }
      assert.fail("the outer CLI or its wrapper did not exit in time");
    } finally {
      for (const pid of [-proc.pid, wrapperPid, ...pids.map((p) => p.step)]) {
        try {
          if (pid) process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
  };
  for (let i = 0; i < 400 && !spawnError && !cliExited() && !(fs.existsSync(lockFile) && stepsStarted()); i++) await sleep(25);
  assert.ifError(spawnError);
  if (fs.existsSync(lockFile)) wrapperPid = JSON.parse(fs.readFileSync(lockFile, "utf8")).pid;
  pids = stepFiles.filter((file) => fs.existsSync(file)).map((file) => JSON.parse(fs.readFileSync(file, "utf8")));
  assert.ok(fs.existsSync(lockFile), "test-lock was never taken");
  assert.ok(stepsStarted(), "the slow steps of the two lanes never ran at the same time");
  assert.ok(Number.isInteger(wrapperPid) && wrapperPid > 0, "test-lock has no wrapper pid");
  started = true;
  return { proc, lockFile, steps: pids.map((p) => p.step), ci: pids[0].ci, wrapperPid, waitForExit };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

/** Polls until the lock is gone; the step processes that were still alive at that moment. */
async function stepsAliveAtRelease(lockFile, steps, maxMs) {
  for (const end = Date.now() + maxMs; Date.now() < end; await sleep(20)) {
    const stepsAlive = steps.filter(alive);
    if (!fs.existsSync(lockFile)) return stepsAlive;
  }
  assert.fail("the lock was not released in time");
}

test("Ctrl-C to the CI process group stops the steps of two lanes and keeps the lock until both have exited", { skip: posixOnly }, async (t) => {
  const f = slowTeardownFixture(t, 10_000);
  const { proc, lockFile, steps } = await startSlowCi(f);
  assert.deepEqual(steps.filter(alive), steps);
  process.kill(-proc.pid, "SIGINT");
  assert.deepEqual(await stepsAliveAtRelease(lockFile, steps, 12_000), [], "lock released while a step still ran");
  assert.ok(!fs.existsSync(path.join(f.cwd, "installer-started")), "a step started after the signal");
});

test("SIGTERM to the inner foreman_ci.mjs stops the steps of two lanes and keeps the lock until both exit", { skip: posixOnly }, async (t) => {
  const f = slowTeardownFixture(t, 1500);
  const { proc, lockFile, steps, ci: inner, waitForExit } = await startSlowCi(f);
  assert.ok(alive(inner) && inner !== proc.pid, `inner foreman_ci pid ${inner}`);
  process.kill(inner, "SIGTERM");
  assert.deepEqual(await stepsAliveAtRelease(lockFile, steps, 8000), [], "lock released while a step still ran");
  assert.notEqual(await waitForExit(), 0);
  assert.ok(!fs.existsSync(path.join(f.cwd, "installer-started")), "a step started after the signal");
  // Both steps exit 0 on the signal, so no step failed; the run is still not a pass.
  const out = fs.readFileSync(f.log, "utf8");
  assert.match(out, /^test:ci stopped by SIGTERM$/m);
  assert.doesNotMatch(out, /test:ci (passed|failed)/);
});

/** Whether a process of the process group `pgid` is left. */
const groupAlive = (pgid) => alive(-pgid);

test("SIGKILL of the queue wrapper alone ends the inner foreman_ci.mjs and its steps, and no step starts after it", { skip: posixOnly }, async (t) => {
  const f = slowTeardownFixture(t, 1000);
  // The killed wrapper could not remove a temp root it made: give it one inside the fixture.
  f.env.FOREMAN_TEST_TMP_ROOT = path.join(f.cwd, "tmp");
  fs.mkdirSync(f.env.FOREMAN_TEST_TMP_ROOT);
  const { proc, steps, ci: inner, wrapperPid } = await startSlowCi(f);
  assert.ok(alive(inner) && ![proc.pid, wrapperPid].includes(inner), `inner foreman_ci pid ${inner}`);
  process.kill(wrapperPid, "SIGKILL");
  const left = () => [...steps.filter(groupAlive), ...[inner].filter(alive)];
  // The lock file stays after a SIGKILL, so the processes are the sign of the end.
  for (const end = Date.now() + 15_000; left().length > 0 && Date.now() < end; await sleep(25));
  assert.deepEqual(left(), [], `still running (steps ${steps}, foreman_ci ${inner})`);
  assert.ok(!fs.existsSync(path.join(f.cwd, "installer-started")), "a step started after the outer run was gone");
});

/** foreman_ci.mjs started directly under a stand-in process that holds the lock, so its own output and exit code can be read; resolves once the slow steps run. */
async function startUnderHolder(t, ms) {
  const f = slowTeardownFixture(t, ms);
  const holder = childProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  fs.mkdirSync(f.env.FOREMAN_TEST_LOCK_DIR);
  fs.writeFileSync(path.join(f.env.FOREMAN_TEST_LOCK_DIR, "test-lock"), JSON.stringify({ id: "stand-in", pid: holder.pid, started: new Date().toISOString() }));
  const proc = childProcess.spawn(process.execPath, ["scripts/foreman_ci.mjs"], { cwd: f.cwd, env: { ...f.env, FOREMAN_TEST_OUTER_RUN: "stand-in" }, stdio: ["ignore", "pipe", "pipe"] });
  const run = { f, holder, proc, out: "", steps: [] };
  for (const stream of [proc.stdout, proc.stderr]) stream.setEncoding("utf8").on("data", (d) => { run.out += d; });
  let exit;
  proc.once("close", (code) => { exit = { code }; });
  run.exit = async () => {
    for (const end = Date.now() + 15_000; !exit; await sleep(25)) assert.ok(Date.now() < end, `foreman_ci.mjs did not end\n${run.out}`);
    return exit.code;
  };
  f.beforeRemove = () => {
    for (const pid of [holder.pid, proc.pid, ...run.steps.map((p) => -p)]) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  };
  const files = slowSteps.map((name) => path.join(f.cwd, `${name}.json`));
  for (const end = Date.now() + 10_000; !files.every((file) => fs.existsSync(file)); await sleep(25)) assert.ok(Date.now() < end, `the slow steps never started\n${run.out}`);
  run.steps = files.map((file) => JSON.parse(fs.readFileSync(file, "utf8")).step);
  return run;
}

test("foreman_ci.mjs under a holder that is killed stops its steps, says that the outer run ended and exits 125 without a verdict", { skip: posixOnly }, async (t) => {
  const run = await startUnderHolder(t, 500);
  run.holder.kill("SIGKILL");
  assert.equal(await run.exit(), 125, run.out);
  assert.deepEqual(run.steps.filter(groupAlive), []);
  assert.match(run.out, /^test:ci stopped: the outer run stand-in ended$/m);
  assert.doesNotMatch(run.out, /test:ci (passed|failed)|stopped by/);
  assert.ok(!fs.existsSync(path.join(run.f.cwd, "installer-started")), "a step started after the outer run was gone");
});

test("a signal before the end of the outer run decides the last line and the exit code", { skip: posixOnly }, async (t) => {
  const run = await startUnderHolder(t, 1500);
  run.proc.kill("SIGTERM");
  // The stop is on its way once a step has the signal; only then may the holder end, else its poll could come first.
  const signalled = () => slowSteps.every((name) => fs.existsSync(path.join(run.f.cwd, `${name}.signalled`)));
  for (const end = Date.now() + 10_000; !signalled(); await sleep(10)) assert.ok(Date.now() < end, run.out);
  run.holder.kill("SIGKILL");
  assert.equal(await run.exit(), 143, run.out);
  assert.deepEqual(run.steps.filter(groupAlive), []);
  assert.match(run.out, /^test:ci stopped by SIGTERM$/m);
  assert.doesNotMatch(run.out, /the outer run/);
});

for (const [code, status, line] of [[132, "skip", "the lint tool cannot run on this CPU; CI checks it"], [1, "fail", "exit 1"]]) {
  test(`lint-ts: npm exiting ${code} gives ${status}`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-ci-lint-"));
    const key = envKey(process.env, "PATH");
    const saved = process.env[key];
    t.after(() => {
      process.env[key] = saved;
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const win = process.platform === "win32";
    const stub = win ? `@exit /b ${code}\r\n` : `#!/bin/sh\nexit ${code}\n`;
    fs.writeFileSync(path.join(dir, win ? "npm.cmd" : "npm"), stub, { mode: 0o755 });
    process.env[key] = dir;
    const r = await STEPS.find(({ name }) => name === "lint-ts").run();
    assert.deepEqual([r.status, r.line], [status, line]);
  });
}
