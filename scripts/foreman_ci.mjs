#!/usr/bin/env node
// `npm run test:ci` holds the test queue once and runs local CI checks in three lanes: node; replay; and the remaining steps in series.
// The fresh-install job stays out (it needs the network). The timed summary is in STEPS order, with the captured tail of each failure; exits 1 on failure.
// `--only <step>` runs one step. FOREMAN_TEST_TIMEOUT applies to the whole queue run.
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { pickTrialResult } from "./foreman_ci_bench.mjs";
import { testStateDir } from "./foreman_test_groups.mjs";
import { lockDisabled, outerHolds } from "./foreman_test_run.mjs";

const script = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(script), "..");
const py = process.platform === "win32" ? "python" : "python3";
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

// Repository-local overrides from `git rev-parse --local-env-vars`, plus checkout discovery overrides.
const checkoutGitEnv = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY", "GIT_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE", "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE", "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_PREFIX", "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR", "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM",
]);

/** Let Git discover the checkout from the subprocess cwd, not the caller's repository. */
export function withoutCheckoutGitEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => {
    const name = process.platform === "win32" ? key.toUpperCase() : key;
    return !checkoutGitEnv.has(name) && !/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(name);
  }));
}

/** A foreground step in the repo root, with stdout and stderr captured. */
export function launch(cmd, args, extraEnv = {}) {
  const { FOREMAN_TEST_DETACH: _detach, ...env } = withoutCheckoutGitEnv({ ...process.env, ...extraEnv });
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: process.platform === "win32" && cmd.endsWith(".cmd") });
    } catch (error) {
      resolve({ ok: false, status: null, error, out: `${error.message}\n` });
      return;
    }
    const stdout = [];
    const stderr = [];
    child.stdout?.setEncoding("utf8").on("data", (d) => stdout.push(d));
    child.stderr?.setEncoding("utf8").on("data", (d) => stderr.push(d));
    let error;
    child.on("error", (e) => { error = e; });
    child.on("close", (status) => resolve({ ok: status === 0 && !error, status, error, out: stdout.join("") + stderr.join("") + (error ? `${error.message}\n` : "") }));
  });
}

const tail = (out) => out.trimEnd().split("\n").slice(-60).join("\n");

async function unit() {
  const r = await launch(npm, ["test"]);
  return { status: r.ok ? "pass" : "fail", line: r.ok ? "npm test" : `npm test exit ${r.status}`, out: r.out };
}

async function ruff() {
  const version = await launch("ruff", ["--version"]);
  if (version.error && version.error.code !== "ENOENT") return { status: "fail", line: `exit ${version.status}`, out: version.out };
  if (!version.ok) return { status: "skip", line: "ruff is not installed, so the lint is skipped; install it with python -m pip install -r .github/lint-requirements.txt" };
  const r = await launch("ruff", ["check", "."]);
  return { status: r.ok ? "pass" : "fail", line: r.ok ? "ruff check ." : `exit ${r.status}`, out: r.out };
}

async function nodeTests() {
  const r = await launch(npm, ["run", "test:node"]);
  return { status: r.ok ? "pass" : "fail", line: r.ok ? "npm run test:node" : `npm run test:node exit ${r.status}`, out: r.out };
}

async function typecheck() {
  const r = await launch(npm, ["run", "typecheck"]);
  return { status: r.ok ? "pass" : "fail", line: r.ok ? "tsc --noEmit" : `exit ${r.status}`, out: r.out };
}

async function lintTs() {
  const r = await launch(npm, ["run", "lint:ts"]);
  return { status: r.ok ? "pass" : "fail", line: r.ok ? "oxlint --type-aware" : `exit ${r.status}`, out: r.out };
}

async function replay() {
  const cli = path.join(root, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
  if (!fs.existsSync(cli)) return { status: "fail", line: `Pi CLI missing at ${cli} (run npm install)`, out: "" };
  const r = await launch(process.execPath, ["scripts/replay_run.mjs"], { FOREMAN_PI_CLI: cli, FOREMAN_REPLAY_REQUIRED: "1" });
  const counts = /replay modules: (\d+) passed, (\d+) failed/.exec(r.out);
  return { status: r.ok ? "pass" : "fail", line: counts ? `${counts[1]} modules passed, ${counts[2]} failed` : `exit ${r.status}`, out: r.out };
}

async function installer() {
  const files = fs.readdirSync(path.join(root, "tests", "installer")).filter((f) => f.endsWith(".test.mjs")).map((f) => `tests/installer/${f}`);
  const r = await launch(process.execPath, ["--import", "./tests/installer/_hermetic-env.mjs", "--test", ...files]);
  const pass = /^(?:# |ℹ )pass (\d+)/m.exec(r.out); // TAP prints `# pass N`, the spec reporter `ℹ pass N`
  const fail = /^(?:# |ℹ )fail (\d+)/m.exec(r.out);
  return { status: r.ok ? "pass" : "fail", line: pass && fail ? `${pass[1]} passed, ${fail[1]} failed` : r.ok ? "node --test" : `exit ${r.status}`, out: r.out };
}

async function bench() {
  const lookup = await launch(process.platform === "win32" ? "where" : "which", ["harbor"]);
  if (lookup.error) return { status: "fail", line: `exit ${lookup.status}`, out: lookup.out };
  if (!lookup.ok) return { status: "skip", line: "harbor is not on PATH (the bench probe needs Harbor)" };
  const jobs = fs.mkdtempSync(path.join(path.resolve(os.tmpdir()), "pf-ci-bench-"));
  try {
    const r = await launch(py, ["scripts/foreman_bench.py", "run", "--preset", "bench/presets/smoke.json", "--rows", "foreman-fake", "--task", "detach-probe", "--jobs-dir", jobs], { HARBOR_TELEMETRY: "off" });
    if (!r.ok) return { status: "fail", line: `bench run exit ${r.status}`, out: r.out };
    const result = pickTrialResult(jobs);
    if (result === null) return { status: "fail", line: "no result.json for detach-probe", out: r.out };
    const reward = JSON.parse(fs.readFileSync(result, "utf8")).verifier_result?.rewards?.reward;
    if (reward !== 1) return { status: "fail", line: `detach-probe reward ${reward}, need 1`, out: r.out };
    return { status: "pass", line: "detach-probe reward 1", out: r.out };
  } finally {
    fs.rmSync(jobs, { recursive: true, force: true });
  }
}

/** The order of the summary, independent of execution order. */
export const STEPS = [
  { name: "unit", run: unit },
  { name: "ruff", run: ruff },
  { name: "node", run: nodeTests },
  { name: "installer", run: installer },
  { name: "typecheck", run: typecheck },
  { name: "lint-ts", run: lintTs },
  { name: "replay", run: replay },
  { name: "bench", run: bench },
];

export const LANES = [["node"], ["replay"], ["unit", "ruff", "installer", "typecheck", "lint-ts", "bench"]];
const secondsSince = (started) => ((performance.now() - started) / 1000).toFixed(1);

export async function runSteps(only, steps = STEPS) {
  const started = performance.now();
  const results = new Map();
  const byName = new Map(steps.map((s) => [s.name, s.run]));
  await Promise.all((only === null ? LANES : [[only]]).map(async (lane) => {
    for (const name of lane) {
      const stepStarted = performance.now();
      let r;
      try {
        r = await byName.get(name)();
      } catch (error) {
        r = { status: "fail", line: "step threw", out: `${error instanceof Error ? error.message : String(error)}\n` };
      }
      results.set(name, { ...r, secs: secondsSince(stepStarted) });
    }
  }));
  const wall = secondsSince(started);
  let failed = 0;
  for (const { name } of steps) {
    const r = results.get(name);
    if (!r) continue;
    console.log(`${r.status.toUpperCase().padEnd(4)} ${name}: ${r.line} (${r.secs}s)`);
    if (r.status === "fail") {
      failed += 1;
      if (r.out) console.log(tail(r.out));
    }
  }
  console.log(`test:ci total wall time: ${wall}s`);
  if (failed > 0) {
    console.log(`test:ci failed: ${failed} step(s)`);
    return 1;
  }
  console.log("test:ci passed");
  return 0;
}

async function main(args) {
  const argOnly = args.indexOf("--only");
  const only = argOnly === -1 ? null : args[argOnly + 1];
  if (only !== null && !STEPS.some((st) => st.name === only)) {
    console.error(`unknown step ${only}; one of ${STEPS.map((st) => st.name).join(", ")}`);
    return 2;
  }
  if (!lockDisabled() && !outerHolds(process.env.FOREMAN_TEST_OUTER_RUN, process.env)) {
    const { FOREMAN_TEST_DETACH: _detach, ...env } = withoutCheckoutGitEnv(process.env);
    // Key the run to the tested checkout without moving the caller's queue, logs or temp files.
    env.FOREMAN_TEST_LOCK_DIR = path.resolve(testStateDir(env));
    if (env.FOREMAN_OUT) env.FOREMAN_OUT = path.resolve(env.FOREMAN_OUT);
    const tmp = os.tmpdir();
    if (!path.isAbsolute(tmp)) env[process.platform === "win32" ? "TEMP" : "TMPDIR"] = path.resolve(tmp);
    const r = spawnSync(process.execPath, [path.join(root, "scripts", "foreman_test_run.mjs"), "--generic", "--", process.execPath, script, ...args], { cwd: root, env, stdio: "inherit", windowsHide: true });
    if (r.error) console.error(r.error.message);
    return r.status ?? 1;
  }
  return runSteps(only);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(script)) process.exitCode = await main(process.argv.slice(2));
