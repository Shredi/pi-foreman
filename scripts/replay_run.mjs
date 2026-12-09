#!/usr/bin/env node
// `node scripts/replay_run.mjs`: the replay suite, run as one process per scenario: tests/replay/test_<name>.py with
// `python -m unittest`, tests/replay/test_<name>.test.ts with `node --test`. The stem is the name without .py or .test.ts;
// a stem present as both kinds is refused (exit 2). Prints `replay scenarios: P python, T typescript (N total)` (stdout; stderr
// with --list) before the shard is selected. Scenarios run in a pool of FOREMAN_REPLAY_JOBS workers (default min(4, availableParallelism)); SERIAL scenarios run one by one
// after the pool. Prints one PASS|FAIL line per module, the slowest 15, the wall time and the last 80 lines of each failure.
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
import { withoutSessionEnv } from "./session_env.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Modules that cannot share the machine with the pool: they start processes that wait on fixed timing windows.
// test_replay_parallel_ask: timing-sensitive event ordering under parallel load.
const SERIAL = ["test_replay_intercom", "test_replay_presence", "test_replay_session_tree", "test_replay_parallel_ask"];
const TAIL_LINES = 80;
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
  const opts = { dir: path.join(root, "tests", "replay"), serial: SERIAL, shard: null, list: false };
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

/** Runs one module with unittest and resolves with its verdict, test count, wall seconds and combined output. */
function runModule(py, dir, scenario) {
  return new Promise((resolve) => {
    const started = Date.now();
    const chunks = [];
    let spawnError = null;
    const ts = scenario.kind === "typescript";
    const cmd = ts ? process.execPath : py;
    const args = ts
      ? ["--test", "--test-reporter=tap", path.join(dir, scenario.file)]
      : ["-m", "unittest", "discover", "-s", dir, "-p", scenario.file, "-v"];
    const child = spawn(cmd, args, {
      cwd: root,
      env: { ...withoutSessionEnv(process.env), PYTHONUNBUFFERED: "1", ...(ts ? { NODE_TEST_CONTEXT: undefined } : {}) },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => chunks.push(d));
    child.stderr.on("data", (d) => chunks.push(d));
    child.on("error", (e) => {
      spawnError = e;
    });
    child.on("close", (code) => {
      const out = chunks.join("") + (spawnError ? `\n${spawnError.message}\n` : "");
      const ran = ts ? /^# tests (\d+)$/m.exec(out) || /^# pass (\d+)$/m.exec(out) : /^Ran (\d+) tests? in /m.exec(out);
      resolve({
        module: scenario.stem,
        ok: code === 0 && spawnError === null,
        tests: ran ? Number(ran[1]) : 0,
        secs: (Date.now() - started) / 1000,
        out,
      });
    });
  });
}

function report(result) {
  console.log(`${result.ok ? "PASS" : "FAIL"} ${result.module} ${result.tests} tests ${result.secs.toFixed(1)}s`);
}

/** Runs the modules with at most `jobs` in flight; each finished module is reported as it completes. */
async function runPool(py, dir, scenarios, jobs, results) {
  let next = 0;
  const workers = Array.from({ length: Math.min(jobs, scenarios.length) }, async () => {
    while (next < scenarios.length) {
      const scenario = scenarios[next];
      next += 1;
      const result = await runModule(py, dir, scenario);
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

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const all = discover(opts.dir);
  if (all.error) {
    console.error(all.error);
    return 2;
  }
  if (all.length === 0) {
    console.error(`no replay scenarios (test_*.py, test_*.test.ts) found in ${opts.dir}`);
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
    console.log(`${shardLabel} selects no module (${all.length} in ${opts.dir})`);
    return 0;
  }

  const jobs = poolSize();
  const py = process.env.PI_FOREMAN_PYTHON || (process.platform === "win32" ? "python" : "python3");
  const started = Date.now();
  const results = [];
  await runPool(py, opts.dir, selected.pool, jobs, results);
  for (const scenario of selected.serial) {
    const result = await runModule(py, opts.dir, scenario);
    report(result);
    results.push(result);
  }
  const wall = (Date.now() - started) / 1000;

  console.log(`\nslowest ${SLOWEST} modules:`);
  console.log(`  ${"secs".padStart(7)}  ${"tests".padStart(5)}  status  module`);
  for (const r of [...results].sort((a, b) => b.secs - a.secs).slice(0, SLOWEST)) {
    console.log(`  ${r.secs.toFixed(1).padStart(7)}  ${String(r.tests).padStart(5)}  ${(r.ok ? "PASS" : "FAIL").padEnd(6)}  ${r.module}`);
  }

  const failed = results.filter((r) => !r.ok);
  for (const r of failed) {
    const lines = r.out.trimEnd().split("\n");
    console.log(`\n--- FAIL ${r.module}: last ${TAIL_LINES} lines ---`);
    console.log(lines.slice(-TAIL_LINES).join("\n"));
  }

  const passed = results.length - failed.length;
  console.log(`\nreplay modules: ${passed} passed, ${failed.length} failed (${results.length} modules, ${jobs} workers, ${selected.serial.length} serial${shardLabel ? `, ${shardLabel}` : ""}, wall ${wall.toFixed(1)}s)`);
  return failed.length > 0 ? 1 : 0;
}

process.exitCode = await main();
