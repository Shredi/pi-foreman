// scripts/gate_sweep.mjs: --shards splits the seeds into at most 4 parts inside one targeted queue ticket, with a stub test file
// (FOREMAN_GATE_SWEEP_TEST) instead of the real generator. A stopped sweep leaves no shard and no grandchild alive.
import "./_sandbox-home.mjs";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SWEEP = path.join(ROOT, "scripts", "gate_sweep.mjs");
const WIN = process.platform === "win32";
const CORES = os.availableParallelism();

const STUB = `import { test } from "node:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
const dir = process.env.STUB_DIR;
const seed = process.env.FOREMAN_GATE_GEN_SEED;
const seeds = process.env.FOREMAN_GATE_GEN_SEEDS;
test("stub", async () => {
  const rec = { pid: process.pid, seed, seeds };
  if (process.env.STUB_MODE === "hang") {
    const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    rec.grandchild = g.pid;
  }
  fs.writeFileSync(path.join(dir, "shard-" + seed + ".json"), JSON.stringify(rec));
  if (process.env.STUB_MODE === "hang") await new Promise(() => setInterval(() => {}, 1000));
  if (process.env.STUB_FAIL_SEED === seed) throw new Error("stub failure at seed " + seed);
});
`;

const dirs = [];
function setup() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-gate-sweep-")));
  dirs.push(d);
  fs.mkdirSync(path.join(d, "out"));
  fs.mkdirSync(path.join(d, "stub"));
  fs.mkdirSync(path.join(d, "tmp"));
  fs.writeFileSync(path.join(d, "stub.test.mjs"), STUB);
  return d;
}

function env(dir, extra = {}) {
  const e = {
    ...process.env,
    FOREMAN_TEST_LOCK_DIR: dir,
    FOREMAN_TEST_REUSE: "0",
    FOREMAN_TEST_TARGETED_SHARE: "1",
    FOREMAN_OUT: path.join(dir, "out"),
    FOREMAN_GATE_SWEEP_TEST: path.join(dir, "stub.test.mjs"),
    STUB_DIR: path.join(dir, "stub"),
    TMPDIR: path.join(dir, "tmp"),
    TMP: path.join(dir, "tmp"),
    TEMP: path.join(dir, "tmp"),
    ...extra,
  };
  for (const k of ["CI", "NODE_TEST_CONTEXT", "FOREMAN_TEST_LOCK", "FOREMAN_TEST_TIMEOUT", "FOREMAN_TEST_DETACH", "FOREMAN_TEST_RUN_ID", "FOREMAN_TEST_DETACHED", "FOREMAN_TEST_OUTER_RUN", "FOREMAN_CALL_LIMIT_SECONDS"]) if (!(k in extra)) delete e[k];
  return e;
}

const sweep = (dir, a, extra = {}) => spawnSync(process.execPath, [SWEEP, ...a], { env: env(dir, extra), encoding: "utf8", timeout: 120_000 });
const records = (dir) => fs.readdirSync(path.join(dir, "stub")).filter((n) => n.endsWith(".json")).map((n) => JSON.parse(fs.readFileSync(path.join(dir, "stub", n), "utf8"))).sort((a, b) => Number(a.seed) - Number(b.seed));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};
after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const needsShards = (n) => ({ skip: CORES < n ? `needs ${n} cores for the targeted CPU share` : false });

test("--shards above 4 and a bad value exit 2 with a usage line", () => {
  const dir = setup();
  for (const bad of ["5", "0", "x", "1.5"]) {
    const r = sweep(dir, ["--shards", bad]);
    assert.equal(r.status, 2, `${bad}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /gate_sweep: --shards/);
  }
  assert.match(sweep(dir, ["--shards", "5"]).stderr, /takes 1 to 4/);
});

test("without --shards the sweep is one targeted run of the test file with the seed env", () => {
  const dir = setup();
  const r = sweep(dir, ["--seeds", "3", "--seed", "2"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(records(dir).map((x) => [x.seed, x.seeds]), [["2", "3"]]);
});

test("--shards 2 --seeds 5 runs the ranges 1-3 and 4-5", needsShards(2), () => {
  const dir = setup();
  const r = sweep(dir, ["--seeds", "5", "--shards", "2"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /1-3, 4-5/);
  assert.deepEqual(records(dir).map((x) => [x.seed, x.seeds]), [["1", "3"], ["4", "2"]]);
});

test("the shard count never exceeds the seeds: --shards 4 --seeds 2 uses 2", needsShards(2), () => {
  const dir = setup();
  const r = sweep(dir, ["--seeds", "2", "--shards", "4"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /2 shard\(s\) in one targeted queue ticket/);
  assert.deepEqual(records(dir).map((x) => [x.seed, x.seeds]), [["1", "1"], ["2", "1"]]);
});

test("the shard count never exceeds the targeted CPU share", () => {
  const dir = setup();
  const r = sweep(dir, ["--seeds", "4", "--shards", "4"], { FOREMAN_TEST_TARGETED_SHARE: String(CORES + 1) });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(records(dir).length, 1);
});

test("a failing shard makes the sweep exit non-zero and its output is printed", needsShards(2), () => {
  const dir = setup();
  const r = sweep(dir, ["--seeds", "4", "--shards", "2"], { STUB_FAIL_SEED: "3" });
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /stub failure at seed 3/);
  assert.equal(records(dir).length, 2);
});

test("SIGTERM to the sweep leaves no shard and no grandchild alive", { skip: WIN || CORES < 2 }, async () => {
  const dir = setup();
  const child = spawn(process.execPath, [SWEEP, "--seeds", "4", "--shards", "2"], { env: env(dir, { STUB_MODE: "hang" }), stdio: "ignore" });
  const exited = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));
  let pids = [];
  try {
    for (let i = 0; i < 300 && pids.length < 4; i++) {
      await sleep(100);
      try {
        pids = records(dir).flatMap((x) => [x.pid, x.grandchild]).filter(Boolean);
      } catch {}
    }
    assert.equal(pids.length, 4, "two shards and two grandchildren started");
    assert.ok(pids.every(alive), "all alive before the signal");
    child.kill("SIGTERM");
    await Promise.race([exited, sleep(40_000)]);
    for (let i = 0; i < 100 && pids.some(alive); i++) await sleep(200);
    assert.deepEqual(pids.filter(alive), [], "no shard or grandchild survives");
  } finally {
    for (const p of pids) {
      try {
        process.kill(p, "SIGKILL");
      } catch {}
    }
    child.kill("SIGKILL");
  }
});
