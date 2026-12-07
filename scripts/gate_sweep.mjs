// Seed sweep of the permission-gate generator test (skill: .agents/skills/verifying-permission-gate).
// Usage: node scripts/gate_sweep.mjs [--seeds N] [--seed S] [--shards K]
//   N seeds (default 20) from S (default 1) of the one test file; K parts (1..4, default 1) split the seeds into contiguous ranges.
// K is capped by the seed count and by the targeted CPU share (targetedSettings().concurrency); the script prints the count it uses.
// With one part the sweep is one targeted run, as before. With more it re-runs itself once through the wrapper (`--targeted --exec`: one
// queue ticket for the whole sweep) and the inner part (`--inner`, internal) starts the parts as plain `node --test` children, waits for
// all, and stops their process trees on SIGINT/SIGTERM/SIGHUP or when its parent is gone (checked every 2 s); it never calls the wrapper.
// A failure prints the seed, the shrunk command and the rerun line. Stale-mark checks run only at the default single seed (npm run test:node);
// a part that covers only seed 1 counts as that default run (the check is correct there too).
// Test-only env FOREMAN_GATE_SWEEP_TEST: a test file path used instead of gate-generator.test.ts (tests/installer/gate-sweep.test.mjs).
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { killTree, pidAlive, targetedSettings } from "./foreman_test_run.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const MAX_SHARDS = 4;
const PRELOAD = "./extensions/core-adapter/test/_hermetic-env.mjs";
const testFile = process.env.FOREMAN_GATE_SWEEP_TEST || "extensions/core-adapter/test/gate-generator.test.ts";
const usage = "use --seeds N, --seed S, --shards K (1 to 4)";
const num = (flag, dflt) => {
  const i = args.indexOf(flag);
  if (i < 0) return dflt;
  const n = Number(args[i + 1]);
  if (!Number.isInteger(n) || n < 1) {
    console.error(`gate_sweep: ${flag} needs a positive integer`);
    process.exit(2);
  }
  return n;
};
const inner = args.includes("--inner");
for (const [i, a] of args.entries()) {
  if (a.startsWith("--") && !["--seeds", "--seed", "--shards", "--inner"].includes(a)) {
    console.error(`gate_sweep: unknown option ${a} (${usage})`);
    process.exit(2);
  }
  if (!a.startsWith("--") && !["--seeds", "--seed", "--shards"].includes(args[i - 1])) {
    console.error(`gate_sweep: unexpected argument ${a} (${usage})`);
    process.exit(2);
  }
}
const seeds = num("--seeds", 20);
const seed = num("--seed", 1);
const asked = num("--shards", 1);
if (asked > MAX_SHARDS) {
  console.error(`gate_sweep: --shards takes 1 to ${MAX_SHARDS}, got ${asked} (${usage})`);
  process.exit(2);
}
// The inner part gets the count the outer part settled on; it is not capped again.
const shards = inner ? asked : Math.min(asked, seeds, Math.max(1, targetedSettings({ env: process.env }).concurrency));

/** `count` contiguous, non-empty ranges of `total` seeds from `first`: the first (total % count) ranges get one more seed. */
function ranges(first, total, count) {
  const out = [];
  let at = first;
  for (let i = 0; i < count; i++) {
    const len = Math.floor(total / count) + (i < total % count ? 1 : 0);
    out.push({ seed: at, seeds: len });
    at += len;
  }
  return out;
}

const seedEnv = (s, n) => ({ ...process.env, FOREMAN_GATE_GEN_SEED: String(s), FOREMAN_GATE_GEN_SEEDS: String(n) });

/** Starts `child` and resolves with its exit code; SIGINT/SIGTERM/SIGHUP are passed on and the exit code follows the child. */
function runForwarding(argv, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, argv, { cwd: root, stdio: "inherit", env, windowsHide: true });
    const handlers = ["SIGINT", "SIGTERM", "SIGHUP"].map((sig) => {
      const h = () => {
        try {
          child.kill(sig);
        } catch {}
      };
      process.on(sig, h);
      return [sig, h];
    });
    child.on("error", (e) => {
      console.error(`gate_sweep: ${e.message}`);
      resolve(127);
    });
    child.on("close", (code, signal) => {
      for (const [sig, h] of handlers) process.off(sig, h);
      resolve(signal ? 128 + (os.constants.signals[signal] ?? 0) : (code ?? 1));
    });
  });
}

async function runInner() {
  const parent = process.ppid;
  const parts = ranges(seed, seeds, shards);
  console.error(`gate_sweep: ${parts.length} shard(s) for ${seeds} seed(s) from ${seed}: ${parts.map((p) => `${p.seed}-${p.seed + p.seeds - 1}`).join(", ")}`);
  const kids = parts.map((p) => {
    const child = spawn(process.execPath, ["--import", PRELOAD, "--test", testFile], { cwd: root, stdio: ["ignore", "pipe", "pipe"], env: seedEnv(p.seed, p.seeds), windowsHide: true });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const done = new Promise((resolve) => {
      child.on("error", (e) => resolve({ code: 127, out: `${e.message}\n` }));
      child.on("close", (code, signal) => resolve({ code: signal ? 128 + (os.constants.signals[signal] ?? 0) : (code ?? 1), out }));
    });
    return { part: p, child, done };
  });
  let stopping = false;
  const stopAll = async (code) => {
    if (stopping) return;
    stopping = true;
    await Promise.all(kids.map((k) => (k.child.pid && k.child.exitCode === null && k.child.signalCode === null ? killTree(k.child.pid, { graceMs: 2000 }) : undefined)));
    process.exit(code);
  };
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => void stopAll(128 + os.constants.signals[sig]));
  const watch = setInterval(() => {
    if (!pidAlive(parent)) {
      console.error(`gate_sweep: parent pid ${parent} ended; stopping the shards`);
      void stopAll(125);
    }
  }, 2000);
  const results = await Promise.all(kids.map((k) => k.done));
  clearInterval(watch);
  let worst = 0;
  results.forEach((r, i) => {
    const p = parts[i];
    process.stdout.write(`--- shard ${i + 1}: seeds ${p.seed}-${p.seed + p.seeds - 1}, exit ${r.code} ---\n${r.out}`);
    if (r.code !== 0) worst = worst || r.code;
  });
  return worst;
}

if (inner) {
  process.exitCode = await runInner();
} else if (shards === 1) {
  process.exitCode = await runForwarding(
    [path.join(root, "scripts", "foreman_test_run.mjs"), "--targeted", "--import", PRELOAD, testFile],
    seedEnv(seed, seeds),
  );
} else {
  console.error(`gate_sweep: ${shards} shard(s) in one targeted queue ticket`);
  process.exitCode = await runForwarding(
    [path.join(root, "scripts", "foreman_test_run.mjs"), "--targeted", "--exec", "--", process.execPath, path.join(root, "scripts", "gate_sweep.mjs"), "--inner", "--seeds", String(seeds), "--seed", String(seed), "--shards", String(shards)],
    process.env,
  );
}
