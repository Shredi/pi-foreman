#!/usr/bin/env node
// `node scripts/replay_run.mjs`: the replay suite, run as one process per scenario: tests/replay/test_<name>.py with
// `python -m unittest`, tests/replay/test_<name>.test.ts with `node --test`. The stem is the name without .py or .test.ts;
// a stem present as both kinds is refused (exit 2). Prints `replay scenarios: P python, T typescript (N total)` (stdout; stderr
// with --list) before the shard is selected. Scenarios run in a pool of FOREMAN_REPLAY_JOBS workers (default min(4, availableParallelism)); SERIAL scenarios run one by one
// after the pool. Prints one PASS|FAIL line per module, the slowest 15, the wall time and, for each failed module, the
// failed tests that start before its last 80 lines (long ones cut in the middle, with a note) and those 80 lines.
// Exits 0 when every module passed, 1 when one failed, 2 when no module was found or the arguments are wrong.
// Options (for tests): --dir <path> replaces tests/replay, --serial a,b replaces the SERIAL list (stems of either kind).
// Shards: --shard i/n (or FOREMAN_REPLAY_SHARD=i/n; the flag wins) runs shard i of n. Pool modules are dealt round-robin,
// then SERIAL modules continue the count, so the shards are disjoint and their union is every module.
// --list prints the stems the selection runs (pool first, then serial) and exits without starting a scenario.
// The interpreter is PI_FOREMAN_PYTHON, else python on Windows and python3 elsewhere.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { killTree } from "./foreman_test_run.mjs";
import { removeTreeWithRetry } from "./rm_retry.mjs";
import { withoutSessionEnv } from "./session_env.mjs";
import { realTmpBase } from "./test_tmp_root.mjs";

const script = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(script), "..");
// Modules that cannot share the machine with the pool: they start processes that wait on fixed timing windows.
// test_replay_parallel_ask: timing-sensitive event ordering under parallel load.
const SERIAL = ["test_replay_intercom", "test_replay_presence", "test_replay_session_tree", "test_replay_parallel_ask"];
const TAIL_LINES = 80;
// The failed tests above the tail: at most this many lines per test (its start and its end) and per module; after that one line per test.
const BLOCK_LINES = 80;
const BLOCKS_LINES = 400;
const SLOWEST = 15;

function usage(message) {
  console.error(`${message}\nusage: node scripts/replay_run.mjs [--dir <path>] [--serial a,b] [--shard i/n] [--list]`);
  process.exit(2);
}

function parseShard(spec, source) {
  const m = /^([1-9]\d*)\/([1-9]\d*)$/.exec(spec);
  if (!m || Number(m[1]) > Number(m[2])) usage(`${source} must be i/n with 1 <= i <= n, got "${spec}"`);
  return { index: Number(m[1]), count: Number(m[2]) };
}

function parseArgs(argv) {
  const opts = { dir: null, serial: SERIAL, shard: null, list: false };
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i + 1];
    if (argv[i] === "--dir" && value !== undefined) {
      opts.dir = path.resolve(root, value);
      i += 1;
    } else if (argv[i] === "--serial" && value !== undefined) {
      opts.serial = value.split(",").map((s) => s.trim()).filter(Boolean);
      i += 1;
    } else if (argv[i] === "--shard" && value !== undefined) {
      opts.shard = parseShard(value, "--shard");
      i += 1;
    } else if (argv[i] === "--list") {
      opts.list = true;
    } else {
      usage(`unknown or incomplete argument ${argv[i]}`);
    }
  }
  const envShard = process.env.FOREMAN_REPLAY_SHARD;
  if (opts.shard === null && envShard) opts.shard = parseShard(envShard, "FOREMAN_REPLAY_SHARD");
  return opts;
}

function poolSize() {
  const raw = process.env.FOREMAN_REPLAY_JOBS;
  if (raw === undefined || raw === "") return Math.min(4, os.availableParallelism());
  if (!/^[1-9]\d*$/.test(raw)) usage(`FOREMAN_REPLAY_JOBS must be a positive integer, got ${raw}`);
  return Number(raw);
}

function capture(start, cmd, args, env) {
  return new Promise((resolve) => {
    const chunks = [];
    let spawnError = null;
    const child = start(cmd, args, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => chunks.push(d));
    child.stderr.on("data", (d) => chunks.push(d));
    child.on("error", (e) => {
      spawnError = e;
    });
    child.on("close", (code, signal) => {
      const out = chunks.join("") + (spawnError ? `\n${spawnError.message}\n` : "");
      resolve({ ok: code === 0 && spawnError === null, out, code, signal });
    });
  });
}

async function warm(py, env, start) {
  const { ok, out, code, signal } = await capture(start, py, ["tests/replay/driver.py", "warm"], env);
  if (!ok) throw new Error(out.trim().split(/\r?\n/).at(-1) || (signal ? `signal ${signal}` : `exit ${code}`));
}

/** Runs one module and resolves with its verdict, test count, wall seconds and combined output. */
async function runModule(py, dir, scenario, env, start) {
  const started = Date.now();
  const ts = scenario.kind === "typescript";
  const cmd = ts ? process.execPath : py;
  const args = ts
    ? ["--test", "--test-reporter=tap", path.join(dir, scenario.file)]
    : ["-m", "unittest", "discover", "-s", dir, "-p", scenario.file, "-v"];
  const { ok, out } = await capture(start, cmd, args, ts ? { ...env, NODE_TEST_CONTEXT: undefined } : env);
  const ran = ts ? /^# tests (\d+)$/m.exec(out) || /^# pass (\d+)$/m.exec(out) : /^Ran (\d+) tests? in /m.exec(out);
  return { module: scenario.stem, ok, tests: ran ? Number(ran[1]) : 0, secs: (Date.now() - started) / 1000, out, kind: scenario.kind };
}

/** The [start, end) lines of each failed test: a TAP `not ok` line with its YAML block (at any depth), or a unittest ERROR/FAIL section. */
function failedTests(lines, kind) {
  const found = [];
  if (kind === "typescript") {
    for (let i = 0; i < lines.length; i += 1) {
      const m = /^( *)not ok \d+/.exec(lines[i]);
      if (!m) continue;
      const start = i;
      const indent = `${m[1]}  `;
      // The block can quote TAP lines, so the scan goes on after it. Node indents every line of it; one without its end stops at the first line outside.
      if (lines[i + 1] === `${indent}---`) {
        while (lines[i] !== `${indent}...` && lines[i + 1]?.startsWith(indent)) i += 1;
      }
      if (!/ # (?:TODO|SKIP)\b/i.test(lines[start])) found.push([start, i + 1]);
    }
    return found;
  }
  const rule = (char, i) => lines[i] === char.repeat(70);
  // A dashed line ends the header of a real section; a message can quote the lines before it.
  const opens = (i) => {
    if (!rule("=", i) || !/^(?:ERROR|FAIL|UNEXPECTED SUCCESS): /.test(lines[i + 1] ?? "")) return false;
    if (lines[i + 1].startsWith("UNEXPECTED")) return true;
    let end = i + 2;
    while (lines[end] && !rule("=", end) && !rule("-", end)) end += 1;
    return rule("-", end);
  };
  for (let i = 0; i < lines.length; i += 1) {
    if (!opens(i)) continue;
    let end = i + 1;
    while (end < lines.length && !opens(end) && !/^Ran \d+ tests? in /.test(lines[end])) end += 1;
    found.push([i + 1, end]);
  }
  return found;
}

/** The report lines for the failed tests that start before line `tailStart`; [] when there is none. */
function failedTestReport(lines, kind, tailStart) {
  const report = [];
  for (const [start, end] of failedTests(lines, kind)) {
    if (start >= tailStart) continue;
    let block = lines.slice(start, end);
    if (block.length > BLOCK_LINES) {
      const half = BLOCK_LINES / 2;
      block = [...block.slice(0, half), `... ${block.length - BLOCK_LINES} lines cut ...`, ...block.slice(-half)];
    }
    if (block.length > 1 && report.length + block.length > BLOCKS_LINES) block = [`${lines[start]} (${end - start - 1} lines cut)`];
    report.push(...block);
  }
  return report;
}

function report(result) {
  console.log(`${result.ok ? "PASS" : "FAIL"} ${result.module} ${result.tests} tests ${result.secs.toFixed(1)}s`);
}

/** Runs the modules with at most `jobs` in flight; each finished module is reported as it completes. */
async function runPool(scenarios, jobs, results, run, stopped) {
  let next = 0;
  const workers = Array.from({ length: Math.min(jobs, scenarios.length) }, async () => {
    while (next < scenarios.length && !stopped()) {
      const scenario = scenarios[next];
      next += 1;
      const result = await run(scenario);
      report(result);
      results.push(result);
    }
  });
  await Promise.all(workers);
}

/** The modules of one shard ({index, count}, 1-based; null runs all). Pool modules are dealt round-robin, serial modules continue the count. */
function selectShard(poolFiles, serialFiles, shard) {
  if (shard === null) return { pool: poolFiles, serial: serialFiles };
  const mine = (k) => k % shard.count === shard.index - 1;
  return {
    pool: poolFiles.filter((_, k) => mine(k)),
    serial: serialFiles.filter((_, j) => mine(poolFiles.length + j)),
  };
}

/** The scenarios in `dir` sorted by stem as {stem, file, kind}; `.error` is set when one stem exists as both kinds. */
function discover(dir) {
  const found = [];
  const names = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  for (const file of names) {
    const py = /^test_(.*)\.py$/.exec(file);
    const ts = /^test_(.*)\.test\.ts$/.exec(file);
    if (py) found.push({ stem: `test_${py[1]}`, file, kind: "python" });
    else if (ts) found.push({ stem: `test_${ts[1]}`, file, kind: "typescript" });
  }
  found.sort((a, b) => (a.stem < b.stem ? -1 : a.stem > b.stem ? 1 : 0));
  for (let i = 1; i < found.length; i += 1) {
    if (found[i].stem === found[i - 1].stem) {
      found.error = `stem ${found[i].stem} exists as both ${found[i - 1].file} and ${found[i].file}; remove one`;
      break;
    }
  }
  return found;
}

/** warmUp and startScenario replace only the process starts for the runner tests. */
export async function main(argv = process.argv.slice(2), { warmUp = warm, startScenario = runModule } = {}) {
  const opts = parseArgs(argv);
  const dir = opts.dir ?? path.join(root, "tests", "replay");
  const all = discover(dir);
  if (all.error) {
    console.error(all.error);
    return 2;
  }
  if (all.length === 0) {
    console.error(`no replay scenarios (test_*.py, test_*.test.ts) found in ${dir}`);
    return 2;
  }
  const python = all.filter((s) => s.kind === "python").length;
  const countLine = `replay scenarios: ${python} python, ${all.length - python} typescript (${all.length} total)`;
  (opts.list ? console.error : console.log)(countLine);
  const serialFiles = opts.serial.map((stem) => all.find((s) => s.stem === stem)).filter(Boolean);
  const poolFiles = all.filter((s) => !serialFiles.includes(s));
  const selected = selectShard(poolFiles, serialFiles, opts.shard);
  if (opts.list) {
    for (const s of [...selected.pool, ...selected.serial]) console.log(s.stem);
    return 0;
  }
  const shardLabel = opts.shard ? `shard ${opts.shard.index}/${opts.shard.count}` : "";
  if (selected.pool.length + selected.serial.length === 0) {
    console.log(`${shardLabel} selects no module (${all.length} in ${dir})`);
    return 0;
  }

  const jobs = poolSize();
  const py = process.env.PI_FOREMAN_PYTHON || (process.platform === "win32" ? "python" : "python3");
  const started = Date.now();
  const base = path.resolve(process.env.PI_FOREMAN_TEST_TMP?.trim() || realTmpBase());
  fs.mkdirSync(base, { recursive: true });
  const cache = fs.mkdtempSync(path.join(base, "pf-replay-cache-"));
  const env = { ...withoutSessionEnv(process.env), PYTHONUNBUFFERED: "1", FOREMAN_REPLAY_CACHE: cache };
  const children = new Set();
  const start = (cmd, args, options) => {
    const child = spawn(cmd, args, { ...options, windowsHide: true });
    children.add(child);
    child.once("close", () => children.delete(child));
    return child;
  };
  let interrupted;
  let stopping;
  const stop = (signal) => {
    if (interrupted) return;
    interrupted = signal;
    // Stop cache writers before removing the cache, including Pi grandchildren of the scenario processes.
    stopping = Promise.all([...children].filter((c) => c.pid !== undefined && c.exitCode === null && c.signalCode === null)
      .map((c) => killTree(c.pid)));
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.on(signal, stop);

  const results = [];
  const run = (scenario) => startScenario(py, dir, scenario, env, start);
  try {
    if (opts.dir === null) {
      try {
        await warmUp(py, env, start);
      } catch (e) {
        if (!interrupted) console.error(`replay warm-up failed: ${(e?.message ?? String(e)).split(/\r?\n/, 1)[0]}`);
      }
    }
    await runPool(selected.pool, jobs, results, run, () => interrupted !== undefined);
    for (const scenario of selected.serial) {
      if (interrupted) break;
      const result = await run(scenario);
      report(result);
      results.push(result);
    }
  } finally {
    await stopping;
    for (const signal of signals) process.off(signal, stop);
    try {
      removeTreeWithRetry(cache);
    } catch (e) {
      console.error(`replay: could not remove cache ${JSON.stringify(cache)} (${e?.code ?? "UNKNOWN"})`);
    }
  }
  if (interrupted) return 128 + os.constants.signals[interrupted];
  const wall = (Date.now() - started) / 1000;

  console.log(`\nslowest ${SLOWEST} modules:`);
  console.log(`  ${"secs".padStart(7)}  ${"tests".padStart(5)}  status  module`);
  for (const r of [...results].sort((a, b) => b.secs - a.secs).slice(0, SLOWEST)) {
    console.log(`  ${r.secs.toFixed(1).padStart(7)}  ${String(r.tests).padStart(5)}  ${(r.ok ? "PASS" : "FAIL").padEnd(6)}  ${r.module}`);
  }

  const failed = results.filter((r) => !r.ok);
  for (const r of failed) {
    const lines = r.out.trimEnd().split(/\r?\n/);
    const early = failedTestReport(lines, r.kind, lines.length - TAIL_LINES);
    if (early.length > 0) console.log(`\n--- FAIL ${r.module}: failed tests before the last ${TAIL_LINES} lines ---\n${early.join("\n")}`);
    console.log(`\n--- FAIL ${r.module}: last ${TAIL_LINES} lines ---`);
    console.log(lines.slice(-TAIL_LINES).join("\n"));
  }

  const passed = results.length - failed.length;
  console.log(`\nreplay modules: ${passed} passed, ${failed.length} failed (${results.length} modules, ${jobs} workers, ${selected.serial.length} serial${shardLabel ? `, ${shardLabel}` : ""}, wall ${wall.toFixed(1)}s)`);
  return failed.length > 0 ? 1 : 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(script)) process.exitCode = await main();
