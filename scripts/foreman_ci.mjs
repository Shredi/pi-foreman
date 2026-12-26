#!/usr/bin/env node
// `npm run test:ci` holds the test queue once and runs the local CI steps in two lanes at once: node, then installer; and the other steps one after another.
// The fresh-install job stays out (it needs the network). The timed summary follows in STEPS order, with the captured tail of each failure (replay: the runner's
// whole failure report); exits 1 on failure.
// `--only <step>` runs one step; `--help` or `-h` prints the usage. Any other argument is refused (exit 2) before the queue is entered.
// FOREMAN_TEST_TIMEOUT applies to the whole queue run.
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { pickTrialResult } from "./foreman_ci_bench.mjs";
import { testStateDir } from "./foreman_test_groups.mjs";
import { ORPHAN_EXIT, killTree, lockDisabled, outerHolder, pidAlive, testConcurrency } from "./foreman_test_run.mjs";

const script = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(script), "..");
const py = process.platform === "win32" ? "python" : "python3";
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

// Repository-local overrides from `git rev-parse --local-env-vars`, plus checkout discovery overrides. Config from the environment
// (GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT/KEY_n/VALUE_n) stays: it carries the foreman's hardening such as core.fsmonitor=false.
const checkoutGitEnv = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG",
  "GIT_OBJECT_DIRECTORY", "GIT_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE", "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE", "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_PREFIX", "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR", "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM",
]);

/** Let Git discover the checkout from the subprocess cwd, not the caller's repository. */
export function withoutCheckoutGitEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => {
    const name = process.platform === "win32" ? key.toUpperCase() : key;
    return !checkoutGitEnv.has(name);
  }));
}

const win = process.platform === "win32";
/** The running step children, one per lane; a stop of this process reaches them before it exits. */
const active = new Set();
/** Why this run stops, {line, exit}: the first of a SIGINT, SIGTERM or SIGHUP and the end of the outer run. After it no step and no child starts. */
let stopReason;

/** POSIX: the signal goes to the child's process group, its whole step. Windows: taskkill /T /F of the child's tree. */
function stopChild(child, sig) {
  if (child.pid === undefined) return;
  if (win) void killTree(child.pid);
  else {
    try {
      process.kill(-child.pid, sig);
    } catch {}
  }
}

/** Resolves once no process of the process group `pgid` is left (POSIX). */
async function groupGone(pgid) {
  for (;;) {
    try {
      process.kill(-pgid, 0);
    } catch (e) {
      if (e.code === "ESRCH") return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** A foreground step in the repo root, with stdout and stderr captured. On POSIX the step runs in its own process group. */
export function launch(cmd, args, extraEnv = {}) {
  const { FOREMAN_TEST_DETACH: _detach, ...env } = withoutCheckoutGitEnv({ ...process.env, ...extraEnv });
  return new Promise((resolve) => {
    if (stopReason) {
      resolve({ ok: false, status: null, out: `not started: ${stopReason.line}\n` });
      return;
    }
    let child;
    try {
      child = spawn(cmd, args, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: !win, shell: win && cmd.endsWith(".cmd") });
    } catch (error) {
      resolve({ ok: false, status: null, error, out: `${error.message}\n` });
      return;
    }
    active.add(child);
    const stdout = [];
    const stderr = [];
    child.stdout?.setEncoding("utf8").on("data", (d) => stdout.push(d));
    child.stderr?.setEncoding("utf8").on("data", (d) => stderr.push(d));
    let error;
    child.on("error", (e) => { error = e; });
    child.on("close", async (status) => {
      // Stopped: wait for the rest of the step's process group too (a runner may exit before its own children).
      if (stopReason && !win && child.pid !== undefined) await groupGone(child.pid);
      active.delete(child);
      resolve({ ok: status === 0 && !error, status, error, out: stdout.join("") + stderr.join("") + (error ? `${error.message}\n` : "") });
    });
  });
}

// Below the 5 s after which foreman_test_run.mjs kills this process: by then every step group, orphans included, must be gone.
const STOP_GRACE_MS = 3000;

const OUTER_POLL_MS = 200;

/**
 * Until the returned function is called, SIGINT, SIGTERM and SIGHUP stop new steps and reach the running children, and so does the end of
 * `outerRun` (the record of the run that holds the queue; undefined with the lock off): the step groups outlive a SIGKILL of that run and
 * would go on outside the lock. The steps still running STOP_GRACE_MS after the first stop get SIGKILL; a later signal still reaches the
 * children but changes neither the reason nor that time.
 */
function watchStops(outerRun) {
  let poll;
  const stop = (sig, reason) => {
    if (!stopReason) {
      stopReason = reason;
      clearInterval(poll);
      setTimeout(() => {
        for (const child of active) stopChild(child, "SIGKILL");
      }, STOP_GRACE_MS).unref();
    }
    for (const child of active) stopChild(child, sig);
  };
  const handlers = ["SIGINT", "SIGTERM", "SIGHUP"].map((sig) => [sig, () => stop(sig, { line: `test:ci stopped by ${sig}`, exit: 128 + (os.constants.signals[sig] ?? 0) })]);
  for (const [sig, h] of handlers) process.on(sig, h);
  // The pid alone decides, not the lock file: a late heartbeat or a takeover does not end a run whose outer run lives.
  if (outerRun) {
    poll = setInterval(() => {
      if (!pidAlive(outerRun.pid)) stop("SIGTERM", { line: `test:ci stopped: the outer run ${outerRun.id} ended`, exit: ORPHAN_EXIT });
    }, OUTER_POLL_MS);
    poll.unref();
  }
  return () => {
    clearInterval(poll);
    for (const [sig, h] of handlers) process.off(sig, h);
  };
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
  if (r.status === 132) return { status: "skip", line: "the lint tool cannot run on this CPU; CI checks it", out: r.out };
  return { status: r.ok ? "pass" : "fail", line: r.ok ? "oxlint --type-aware" : `exit ${r.status}`, out: r.out };
}

async function replay() {
  const cli = path.join(root, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
  if (!fs.existsSync(cli)) return { status: "fail", line: `Pi CLI missing at ${cli} (run npm install)`, out: "" };
  const r = await launch(process.execPath, ["scripts/replay_run.mjs"], { FOREMAN_PI_CLI: cli, FOREMAN_REPLAY_REQUIRED: "1" });
  return replayResult(r);
}

/** The step result of a replay_run.mjs run. `report` is its output from the first failed module on: the runner bounds it, so it is printed whole. */
export function replayResult(r) {
  const counts = /replay modules: (\d+) passed, (\d+) failed/.exec(r.out);
  const at = r.out.search(/^--- FAIL /m);
  return { status: r.ok ? "pass" : "fail", line: counts ? `${counts[1]} modules passed, ${counts[2]} failed` : `exit ${r.status}`, out: r.out, report: at === -1 ? undefined : r.out.slice(at).trimEnd() };
}

async function installer() {
  const files = fs.readdirSync(path.join(root, "tests", "installer")).filter((f) => f.endsWith(".test.mjs")).map((f) => `tests/installer/${f}`);
  const r = await launch(process.execPath, ["--import", "./tests/installer/_hermetic-env.mjs", "--test", `--test-concurrency=${testConcurrency()}`, ...files]);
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

/** The order in which the summary lists the steps; LANES holds the order in which they run. */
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

/**
 * The lanes run at the same time, the steps of one lane one after another. node and installer each start test workers for half the cores,
 * replay up to 4: node and installer share a lane so that at most one of them runs beside replay (12 cores: 6 + 4 workers).
 */
export const LANES = [["node", "installer"], ["unit", "ruff", "typecheck", "lint-ts", "bench", "replay"]];

const secondsSince = (started) => ((performance.now() - started) / 1000).toFixed(1);

export async function runSteps(only, steps = STEPS) {
  const started = performance.now();
  const results = new Map();
  const byName = new Map(steps.map((s) => [s.name, s.run]));
  await Promise.all((only === null ? LANES : [[only]]).map(async (lane) => {
    for (const name of lane) {
      if (stopReason) break;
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
      if (r.out) console.log(r.report ?? tail(r.out));
    }
  }
  console.log(`test:ci total wall time: ${wall}s`);
  // A stopped run has no verdict: a step that never started counts neither as passed nor as failed.
  if (stopReason) return stopReason.exit;
  if (failed > 0) {
    console.log(`test:ci failed: ${failed} step(s)`);
    return 1;
  }
  console.log("test:ci passed");
  return 0;
}

const usage = () => `usage: node scripts/foreman_ci.mjs [--only <step>] | --help\nsteps: ${STEPS.map((st) => st.name).join(", ")}`;

/** The step to run alone (`only`, null for all steps), `help`, or the `error` line of arguments that are refused. */
function parseArgs(args) {
  if (args.includes("--help") || args.includes("-h")) return { help: true };
  if (args.length === 0) return { only: null };
  const [option, only, ...rest] = args;
  if (option !== "--only") return { error: `unknown argument ${option}\n${usage()}` };
  if (only === undefined) return { error: `--only needs a step name\n${usage()}` };
  if (!STEPS.some((st) => st.name === only)) return { error: `unknown step ${only}; one of ${STEPS.map((st) => st.name).join(", ")}` };
  if (rest.length > 0) return { error: `unexpected argument ${rest[0]}\n${usage()}` };
  return { only };
}

async function main(args) {
  const { help, error, only } = parseArgs(args);
  if (help) {
    console.log(usage());
    return 0;
  }
  if (error) {
    console.error(error);
    return 2;
  }
  const outerRun = lockDisabled() ? undefined : outerHolder(process.env.FOREMAN_TEST_OUTER_RUN, process.env);
  if (!lockDisabled() && !outerRun) {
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
  const off = watchStops(outerRun);
  try {
    const code = await runSteps(only);
    if (stopReason) console.log(stopReason.line);
    return code;
  } finally {
    off();
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(script)) process.exitCode = await main(process.argv.slice(2));
