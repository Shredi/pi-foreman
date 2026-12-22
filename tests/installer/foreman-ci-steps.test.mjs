// scripts/foreman_ci.mjs: pin the summary and lane tables, run stub steps, and check the launcher and queue-owner CLI.
import { test } from "node:test";
import "./_sandbox-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as ci from "../../scripts/foreman_ci.mjs";

const { STEPS } = ci;
const root = fileURLToPath(new URL("../../", import.meta.url));
const script = path.join(root, "scripts", "foreman_ci.mjs");

test("the step table is in CI's order", () => {
  assert.deepEqual(STEPS.map((s) => s.name), ["unit", "ruff", "node", "installer", "typecheck", "lint-ts", "replay", "bench"]);
  for (const s of STEPS) assert.equal(typeof s.run, "function", s.name);
});

test("the three lanes contain each step once, in execution order", () => {
  assert.deepEqual(ci.LANES, [["node"], ["replay"], ["unit", "ruff", "installer", "typecheck", "lint-ts", "bench"]]);
  assert.deepEqual(ci.LANES.flat().sort(), STEPS.map((s) => s.name).sort());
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
const logLines = (t) => t.mock.method(console, "log", () => {}).mock;
const printed = (mock) => mock.calls.map(({ arguments: args }) => args.join(" "));

test("lanes overlap, steps within a lane do not, and the timed summary is in STEPS order", async (t) => {
  const events = [];
  const calls = logLines(t);
  const step = (name) => async () => {
    events.push(`start ${name}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
    events.push(`end ${name}`);
    return pass;
  };
  const steps = stubSteps(Object.fromEntries(STEPS.map(({ name }) => [name, step(name)])));
  assert.equal(await ci.runSteps(null, steps), 0);
  for (const other of ["replay", "unit"]) assert.ok(events.indexOf(`start ${other}`) < events.indexOf("end node"), events.join(", "));
  for (const lane of ci.LANES) for (let i = 1; i < lane.length; i++) {
    assert.ok(events.indexOf(`end ${lane[i - 1]}`) < events.indexOf(`start ${lane[i]}`), events.join(", "));
  }
  const summary = printed(calls);
  assert.deepEqual(summary.slice(0, STEPS.length).map((line) => /^PASS (.*?): stub passed \(\d+\.\ds\)$/.exec(line)?.[1]), STEPS.map((s) => s.name));
  assert.match(summary.join("\n"), /total wall time: \d+\.\ds/);
  assert.doesNotMatch(summary.join("\n"), /captured success output/);
  assert.ok(summary.includes("test:ci passed"));
});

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

test("the launcher captures real Node and npm output without inheriting DETACH", async () => {
  const r = await ci.launch(process.execPath, ["-e", 'console.log("out=" + process.env.FOREMAN_TEST_DETACH); console.error("err");'], { FOREMAN_TEST_DETACH: "1" });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /^out=undefined$/m);
  assert.match(r.out, /^err$/m);
  const npm = await ci.launch(process.platform === "win32" ? "npm.cmd" : "npm", ["--version"]);
  assert.equal(npm.status, 0, npm.out);
  assert.match(npm.out, /^\d+\.\d+\.\d+/m);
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

// Run the actual CLI and wrapper from a tiny checkout so --only installer has just one test.
function runFixture(t, extra) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pf-ci-steps-"));
  t.after(() => fs.rmSync(cwd, { force: true, recursive: true }));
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
  return spawnSync(process.execPath, ["scripts/foreman_ci.mjs", "--only", "installer"], { cwd, env: { ...env, ...extra }, encoding: "utf8", timeout: 30_000 });
}

test("the queue owner re-runs once in the foreground even with DETACH=1, and returns the failing step's exit", (t) => {
  const r = runFixture(t, { FOREMAN_TEST_DETACH: "1" });
  const out = r.stdout + r.stderr;
  assert.equal(r.status, 1, out);
  const ids = [...out.matchAll(/foreman_test_run: run (\S+) \(pid/g)].map((m) => m[1]);
  assert.equal(ids.length, 1, out);
  assert.ok(out.includes(`marker=${ids[0]} detach=undefined`), out);
  assert.match(out, /test:ci failed: 1 step\(s\)/);
  assert.doesNotMatch(out, /detached; log/);
});

for (const [label, env, marker] of [["outer marker", { FOREMAN_TEST_OUTER_RUN: "already-running" }, "already-running"], ["lock off", { FOREMAN_TEST_LOCK: "0" }, "undefined"], ["CI", { CI: "true" }, "undefined"]]) {
  test(`${label} runs the only step directly without re-running`, (t) => {
    const r = runFixture(t, env);
    const out = r.stdout + r.stderr;
    assert.equal(r.status, 1, out);
    assert.doesNotMatch(out, /foreman_test_run: run /);
    assert.ok(out.includes(`marker=${marker} detach=undefined`), out);
    assert.match(out, /^FAIL installer:/m);
    assert.deepEqual(out.match(/^(?:FAIL|PASS|SKIP) \w+/gm), ["FAIL installer"]);
  });
}
