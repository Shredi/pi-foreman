// scripts/replay_run.mjs on fake replay modules: pool bound, serial order, exit codes and failure tails.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import "./_sandbox-home.mjs";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const runner = path.join(repo, "scripts", "replay_run.mjs");

let tmp;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pf-replay-run-"));
});
after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A unittest module that records its start and end (time.time()) in the log dir, sleeps, then runs `body`. */
function fakeModule(name, body) {
  return `import os, time, unittest

def mark(ev):
    with open(os.path.join(os.environ["REPLAY_RUN_LOG"], "${name}." + ev), "w") as f:
        f.write(repr(time.time()))

class T(unittest.TestCase):
    def test_run(self):
        mark("start")
        try:
            time.sleep(1.0)
${body.map((l) => `            ${l}`).join("\n")}
        finally:
            mark("end")
`;
}

const passing = (name) => fakeModule(name, ["pass"]);
const failing = (name) =>
  fakeModule(name, ["for i in range(120):", "    print('filler line %03d' % i)", "self.fail('boom-marker')"]);

function makeDir(name, modules) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, text] of Object.entries(modules)) fs.writeFileSync(path.join(dir, file), text);
  return dir;
}

function makeLog(name) {
  const log = path.join(tmp, name);
  fs.mkdirSync(log);
  return log;
}

function run(dir, { jobs, serial = "", log }) {
  const env = { ...process.env, REPLAY_RUN_LOG: log };
  if (jobs !== undefined) env.FOREMAN_REPLAY_JOBS = String(jobs);
  return spawnSync(process.execPath, [runner, "--dir", dir, "--serial", serial], { env, encoding: "utf8", timeout: 180_000 });
}

function readStamps(log, name) {
  const read = (ev) => {
    const f = path.join(log, `${name}.${ev}`);
    return fs.existsSync(f) ? Number(fs.readFileSync(f, "utf8")) : null;
  };
  return { start: read("start"), end: read("end") };
}

test("pool stays within FOREMAN_REPLAY_JOBS and the serial module starts after the pool", () => {
  const log = makeLog("log-pool");
  const dir = makeDir("pool", {
    "test_fake_a.py": passing("test_fake_a"),
    "test_fake_b.py": passing("test_fake_b"),
    "test_fake_c.py": passing("test_fake_c"),
    "test_fake_d.py": failing("test_fake_d"),
    "test_fake_serial.py": passing("test_fake_serial"),
  });
  const r = run(dir, { jobs: 2, serial: "test_fake_serial", log });
  assert.equal(r.status, 1, r.stdout + r.stderr);

  const pool = ["test_fake_a", "test_fake_b", "test_fake_c", "test_fake_d"].map((m) => readStamps(log, m));
  for (const s of pool) assert.ok(s.start !== null && s.end !== null, "every pool module ran");
  // Peak overlap of the pool: a module is in flight from its start to its end.
  let peak = 0;
  for (const s of pool) {
    const inFlight = pool.filter((o) => o.start <= s.start && s.start < o.end).length;
    peak = Math.max(peak, inFlight);
  }
  assert.ok(peak <= 2, `pool peak ${peak} exceeds FOREMAN_REPLAY_JOBS=2`);
  assert.ok(peak === 2, `pool never ran two modules at once (peak ${peak})`);

  const serial = readStamps(log, "test_fake_serial");
  assert.ok(serial.start !== null, "serial module ran");
  const poolEnd = Math.max(...pool.map((s) => s.end));
  assert.ok(serial.start >= poolEnd, "serial module started before the pool finished");
});

test("exit 0 and a PASS line per module when every module passes", () => {
  const log = makeLog("log-pass");
  const dir = makeDir("all-pass", {
    "test_fake_a.py": passing("test_fake_a"),
    "test_fake_serial.py": passing("test_fake_serial"),
  });
  const r = run(dir, { jobs: 2, serial: "test_fake_serial", log });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^PASS test_fake_a 1 tests [\d.]+s$/m);
  assert.match(r.stdout, /^PASS test_fake_serial 1 tests [\d.]+s$/m);
  assert.match(r.stdout, /replay modules: 2 passed, 0 failed/);
});

test("exit 1, FAIL line and the last 80 lines of the failing module", () => {
  const log = makeLog("log-fail");
  const dir = makeDir("one-fail", {
    "test_fake_a.py": passing("test_fake_a"),
    "test_fake_fail.py": failing("test_fake_fail"),
  });
  const r = run(dir, { jobs: 2, log });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^FAIL test_fake_fail 1 tests [\d.]+s$/m);
  assert.match(r.stdout, /^PASS test_fake_a 1 tests/m);
  assert.match(r.stdout, /--- FAIL test_fake_fail: last 80 lines ---/);
  assert.match(r.stdout, /boom-marker/);
  assert.match(r.stdout, /filler line 119/);
  assert.doesNotMatch(r.stdout, /filler line 000/);
  assert.match(r.stdout, /replay modules: 1 passed, 1 failed/);
});

test("exit 2 when the directory holds no replay module", () => {
  const dir = makeDir("empty", { "helper.py": "" });
  const r = run(dir, { jobs: 2, log: tmp });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /no replay scenarios \(test_\*\.py, test_\*\.test\.ts\) found/);
});

test("exit 2 for a FOREMAN_REPLAY_JOBS that is not a positive integer", () => {
  const dir = makeDir("bad-jobs", { "test_fake_a.py": passing("test_fake_a") });
  const r = run(dir, { jobs: "0", log: tmp });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /FOREMAN_REPLAY_JOBS must be a positive integer/);
});

// --shard, FOREMAN_REPLAY_SHARD and --list: selection on dummy modules (only the one run test starts Python).
const POOL_MODULES = Array.from({ length: 10 }, (_, k) => `test_shard_p${String(k).padStart(2, "0")}`);
const SERIAL_MODULES = ["test_shard_s0", "test_shard_s1", "test_shard_s2"];
const SHARD_ARGS = ["--serial", SERIAL_MODULES.join(",")];

let shardFixture;
function fixtureDir() {
  if (!shardFixture) {
    shardFixture = makeDir("shard-fixture", Object.fromEntries([...POOL_MODULES, ...SERIAL_MODULES].map((m) => [`${m}.py`, ""])));
  }
  return shardFixture;
}

/** Runs the runner on the fixture dir; FOREMAN_REPLAY_SHARD is cleared unless the env names it. */
function runRunner(args, env = {}) {
  const childEnv = { ...process.env, ...env };
  if (!("FOREMAN_REPLAY_SHARD" in env)) delete childEnv.FOREMAN_REPLAY_SHARD;
  return spawnSync(process.execPath, [runner, "--dir", fixtureDir(), ...args], { env: childEnv, encoding: "utf8", timeout: 180_000 });
}

/** The stems `--list` prints for these args (CRLF-safe). */
function listStems(args, env) {
  const r = runRunner(["--list", ...SHARD_ARGS, ...args], env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return r.stdout.split(/\r?\n/).filter(Boolean);
}

test("--list with no shard prints every module, pool first then serial", () => {
  assert.deepEqual(listStems([]), [...POOL_MODULES, ...SERIAL_MODULES]);
});

test("shards 1..n are disjoint and their union is every module for n = 1..4 and n above the module count", () => {
  const all = [...POOL_MODULES, ...SERIAL_MODULES].sort();
  for (const n of [1, 2, 3, 4, 20]) {
    const seen = [];
    for (let i = 1; i <= n; i += 1) seen.push(...listStems(["--shard", `${i}/${n}`]));
    assert.equal(new Set(seen).size, seen.length, `n=${n}: a module is in two shards`);
    assert.deepEqual([...seen].sort(), all, `n=${n}: union is not every module`);
  }
});

test("a shard lists the same modules on every run", () => {
  assert.deepEqual(listStems(["--shard", "2/3"]), listStems(["--shard", "2/3"]));
});

test("serial modules land on different shards", () => {
  for (const n of [2, 3, 4]) {
    const shardOf = new Map();
    for (let i = 1; i <= n; i += 1) {
      for (const stem of listStems(["--shard", `${i}/${n}`])) {
        if (SERIAL_MODULES.includes(stem)) shardOf.set(stem, i);
      }
    }
    assert.equal(shardOf.size, SERIAL_MODULES.length, `n=${n}: a serial module is in no shard`);
    assert.equal(new Set(shardOf.values()).size, Math.min(SERIAL_MODULES.length, n), `n=${n}: ${JSON.stringify([...shardOf])}`);
  }
});

test("within a shard the serial modules come after the pool modules", () => {
  for (let i = 1; i <= 3; i += 1) {
    const stems = listStems(["--shard", `${i}/3`]);
    const first = stems.findIndex((s) => SERIAL_MODULES.includes(s));
    if (first === -1) continue;
    assert.ok(stems.slice(first).every((s) => SERIAL_MODULES.includes(s)), `shard ${i}/3: ${stems.join(" ")}`);
  }
});

test("FOREMAN_REPLAY_SHARD selects the same shard as the flag", () => {
  assert.deepEqual(listStems([], { FOREMAN_REPLAY_SHARD: "2/3" }), listStems(["--shard", "2/3"]));
});

test("the --shard flag wins over FOREMAN_REPLAY_SHARD", () => {
  assert.deepEqual(listStems(["--shard", "1/3"], { FOREMAN_REPLAY_SHARD: "3/3" }), listStems(["--shard", "1/3"]));
});

test("bad shard specs exit 2 with usage, from the flag or the env", () => {
  for (const spec of ["0/4", "5/4", "a/b", "1/0", "", "1/4/2"]) {
    const r = runRunner(["--list", ...SHARD_ARGS, "--shard", spec]);
    assert.equal(r.status, 2, `--shard "${spec}": ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /usage: node scripts\/replay_run\.mjs/);
  }
  const r = runRunner(["--list", ...SHARD_ARGS], { FOREMAN_REPLAY_SHARD: "5/4" });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /FOREMAN_REPLAY_SHARD must be i\/n/);
});

test("--list starts no Python", () => {
  const r = runRunner(["--list", ...SHARD_ARGS, "--shard", "1/4"], { PI_FOREMAN_PYTHON: path.join(tmp, "no-such-python") });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("a shard with no modules exits 0 and says so", () => {
  const r = runRunner([...SHARD_ARGS, "--shard", "20/20"], { PI_FOREMAN_PYTHON: path.join(tmp, "no-such-python") });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /shard 20\/20 selects no module/);
});

test("a sharded run executes only its modules and names the shard in the summary", () => {
  const log = makeLog("log-shard-run");
  const dir = makeDir("shard-run", {
    "test_fake_a.py": passing("test_fake_a"),
    "test_fake_b.py": passing("test_fake_b"),
  });
  const r = spawnSync(process.execPath, [runner, "--dir", dir, "--shard", "2/2"], {
    env: { ...process.env, REPLAY_RUN_LOG: log, FOREMAN_REPLAY_SHARD: "" },
    encoding: "utf8",
    timeout: 180_000,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^PASS test_fake_b 1 tests/m);
  assert.doesNotMatch(r.stdout, /test_fake_a/);
  assert.match(r.stdout, /replay modules: 1 passed, 0 failed \(1 modules, \d+ workers, 0 serial, shard 2\/2, wall /);
  assert.equal(readStamps(log, "test_fake_a").start, null, "shard 2/2 ran test_fake_a");
});

// TypeScript scenarios (test_<name>.test.ts) beside the Python ones: discovery, the count line, duplicate stems, serial and shards.
/** A node:test module that stamps its start and end (seconds, as time.time() in the Python fakes) in the log dir, sleeps, then runs `body`. */
function fakeTsModule(name, body) {
  return `import * as fs from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

const mark = (ev) => fs.writeFileSync(process.env.REPLAY_RUN_LOG + "/${name}." + ev, String(Date.now() / 1000));
test("${name}", async () => {
  mark("start");
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
${body.map((l) => `    ${l}`).join("\n")}
  } finally {
    mark("end");
  }
});
`;
}

/** Two quick passing tests: the runner must count both. */
const passingTs = (name) => `import { test } from "node:test";

test("${name} one", () => {});
test("${name} two", () => {});
`;

const failingTs = (name) => `import { test } from "node:test";
import assert from "node:assert/strict";

test("${name}", () => {
${Array.from({ length: 120 }, (_, i) => `  // filler line ${String(i).padStart(3, "0")}`).join("\n")}
  assert.fail("boom-marker");
});
`;

/** A mixed fixture: `pool` Python and TypeScript stems dealt in name order, `serial` stems run after the pool. */
const MIXED_POOL = [
  "test_mix_p00.py", "test_mix_p01.test.ts", "test_mix_p02.py", "test_mix_p03.test.ts", "test_mix_p04.py",
  "test_mix_p05.test.ts", "test_mix_p06.py", "test_mix_p07.test.ts", "test_mix_p08.py", "test_mix_p09.test.ts",
];
const MIXED_SERIAL = ["test_mix_s0.test.ts", "test_mix_s1.py"];
const MIXED_STEMS = [...MIXED_POOL, ...MIXED_SERIAL].map((f) => f.replace(/\.test\.ts$/, "").replace(/\.py$/, ""));

let mixedFixture;
function mixedDir() {
  if (!mixedFixture) {
    mixedFixture = makeDir("mixed-fixture", Object.fromEntries([...MIXED_POOL, ...MIXED_SERIAL].map((f) => [f, ""])));
  }
  return mixedFixture;
}

/** Runs the runner on `dir` with `args`; FOREMAN_REPLAY_SHARD is cleared unless the env names it. */
function runIn(dir, args, env = {}) {
  const childEnv = { ...process.env, ...env };
  if (!("FOREMAN_REPLAY_SHARD" in env)) delete childEnv.FOREMAN_REPLAY_SHARD;
  return spawnSync(process.execPath, [runner, "--dir", dir, ...args], { env: childEnv, encoding: "utf8", timeout: 180_000 });
}

const COUNT_LINE = /^replay scenarios: (\d+) python, (\d+) typescript \((\d+) total\)$/m;

test("a TypeScript scenario is discovered, run with node --test and its tests counted", () => {
  const log = makeLog("log-ts-run");
  const dir = makeDir("ts-run", { "test_fake_ts.test.ts": passingTs("test_fake_ts") });
  const r = spawnSync(process.execPath, [runner, "--dir", dir], {
    env: { ...process.env, REPLAY_RUN_LOG: log },
    encoding: "utf8",
    timeout: 180_000,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^PASS test_fake_ts 2 tests [\d.]+s$/m);
  assert.match(r.stdout, /replay modules: 1 passed, 0 failed/);
});

test("the CLI runs a scenario through a symlink without import.meta.main", () => {
  // A raw ESM specifier treats # as a fragment, even on POSIX.
  const dir = makeDir("linked-run#fixture", {
    "test_linked.test.ts": passingTs("test_linked"),
    "register.mjs": `import { register } from "node:module";
register("./loader.mjs", import.meta.url);`,
    "loader.mjs": `export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (url !== ${JSON.stringify(runnerUrl().href)}) return result;
  // Insert after the shebang to simulate Node versions without this property.
  const source = Buffer.from(result.source).toString().replace("\\n", "\\ndelete import.meta.main;\\n");
  return { ...result, source };
}`,
  });
  const link = path.join(dir, "linked-scripts");
  fs.symlinkSync(path.dirname(runner), link, process.platform === "win32" ? "junction" : "dir");
  const r = spawnSync(process.execPath, ["--import", pathToFileURL(path.join(dir, "register.mjs")).href, path.join(link, path.basename(runner)), "--dir", dir], {
    env: { ...process.env, FOREMAN_REPLAY_SHARD: "" },
    encoding: "utf8",
    timeout: 180_000,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^PASS test_linked 2 tests [\d.]+s$/m);
});

test("a Python and a TypeScript scenario run together and the count line names both kinds", () => {
  const log = makeLog("log-mixed-pair");
  const dir = makeDir("mixed-pair", {
    "test_fake_a.py": passing("test_fake_a"),
    "test_fake_ts.test.ts": passingTs("test_fake_ts"),
  });
  const r = spawnSync(process.execPath, [runner, "--dir", dir], {
    env: { ...process.env, REPLAY_RUN_LOG: log },
    encoding: "utf8",
    timeout: 180_000,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^PASS test_fake_a 1 tests/m);
  assert.match(r.stdout, /^PASS test_fake_ts 2 tests/m);
  assert.match(r.stdout, /replay modules: 2 passed, 0 failed/);
  assert.match(r.stdout, /^replay scenarios: 1 python, 1 typescript \(2 total\)$/m);
});

test("the count line gives the discovered totals, before the shard is selected", () => {
  const r = runIn(mixedDir(), ["--serial", MIXED_SERIAL.map((f) => f.replace(/\.test\.ts$/, "").replace(/\.py$/, "")).join(","), "--shard", "1/3", "--list"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /^replay scenarios: 6 python, 6 typescript \(12 total\)$/m);
});

test("--list prints stems only on stdout and the count line on stderr", () => {
  const r = runIn(mixedDir(), ["--list", "--serial", "test_mix_s0,test_mix_s1"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const lines = r.stdout.split(/\r?\n/).filter(Boolean);
  assert.deepEqual(lines.filter((l) => !/^test_mix_[ps]\d\d?$/.test(l)), [], `non-stem stdout: ${r.stdout}`);
  assert.equal(lines.length, MIXED_STEMS.length, r.stdout);
  assert.match(r.stderr, COUNT_LINE);
  assert.doesNotMatch(r.stdout, /replay scenarios/);
});

test("a stem present as both .py and .test.ts exits 2 and names both files", () => {
  const dir = makeDir("dup-stem", {
    "test_fake_dup.py": passing("test_fake_dup"),
    "test_fake_dup.test.ts": passingTs("test_fake_dup"),
  });
  const r = runIn(dir, []);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /test_fake_dup\.py/);
  assert.match(r.stderr, /test_fake_dup\.test\.ts/);
  assert.match(r.stderr, /both/);
  assert.doesNotMatch(r.stdout, /PASS|FAIL/);
  const listed = runIn(dir, ["--list"]);
  assert.equal(listed.status, 2, listed.stdout + listed.stderr);
});

test("--serial with a TypeScript stem runs that scenario after the pool", () => {
  const log = makeLog("log-serial-ts");
  const dir = makeDir("serial-ts", {
    "test_fake_a.py": passing("test_fake_a"),
    "test_fake_b.py": passing("test_fake_b"),
    "test_fake_ts.test.ts": fakeTsModule("test_fake_ts", ["assert.ok(true);"]),
  });
  const r = spawnSync(process.execPath, [runner, "--dir", dir, "--serial", "test_fake_ts"], {
    env: { ...process.env, REPLAY_RUN_LOG: log, FOREMAN_REPLAY_JOBS: "2" },
    encoding: "utf8",
    timeout: 180_000,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const pool = ["test_fake_a", "test_fake_b"].map((m) => readStamps(log, m));
  for (const s of pool) assert.ok(s.start !== null && s.end !== null, "every pool module ran");
  const ts = readStamps(log, "test_fake_ts");
  assert.ok(ts.start !== null, "serial TypeScript scenario ran");
  assert.ok(ts.start >= Math.max(...pool.map((s) => s.end)), "serial TypeScript scenario started before the pool finished");
  assert.ok(r.stdout.indexOf("PASS test_fake_ts") > r.stdout.indexOf("PASS test_fake_a"), r.stdout);
});

test("a failing TypeScript scenario exits 1 with its FAIL line and the failure tail", () => {
  const dir = makeDir("ts-fail", { "test_fake_tsfail.test.ts": failingTs("test_fake_tsfail") });
  const r = runIn(dir, []);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^FAIL test_fake_tsfail /m);
  assert.match(r.stdout, /--- FAIL test_fake_tsfail: last 80 lines ---/);
  assert.match(r.stdout, /boom-marker/);
});

/** The part of the output that names the failed tests above the 80-line tail. */
function blocksOf(stdout, module) {
  const [, blocks] = stdout.split(`--- FAIL ${module}: failed tests before the last 80 lines ---`);
  assert.ok(blocks !== undefined, `no section for the failed tests:\n${stdout}`);
  return blocks.split(`--- FAIL ${module}: last 80 lines ---`)[0];
}

/** The first of two nested failures and a failed test with a TODO mark, all far above the 80-line tail. */
const earlyFailTs = `import { describe, test } from "node:test";
import assert from "node:assert/strict";

describe("outer suite", () => {
  test("group", async (t) => {
    await t.test("early nested failure", () => assert.equal("actual-marker", "expected-marker", "early-boom"));
  });
  test("known gap", { todo: true }, () => assert.fail("todo-boom"));
  for (let i = 0; i < 40; i += 1) test("passing " + i, () => {});
  test("late failure", () => assert.fail("late-boom"));
});
`;

test("a failed nested TypeScript test above the 80-line tail is reported with its error, code, values and stack", () => {
  const r = runIn(makeDir("ts-early", { "test_early.test.ts": earlyFailTs }), []);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const blocks = blocksOf(r.stdout, "test_early");
  assert.match(blocks, /^ {8}not ok 1 - early nested failure$/m);
  for (const part of [/error: [^]*early-boom/, /code: 'ERR_ASSERTION'/, /expected: 'expected-marker'/, /actual: 'actual-marker'/, /stack: [^]*test_early\.test\.ts:6:/]) {
    assert.match(blocks, part);
  }
  assert.doesNotMatch(blocks, /todo-boom|passing 0|late-boom/);
  assert.equal(r.stdout.split("not ok 43 - late failure").length, 2, "a failure inside the tail is not printed twice");
});

test("a failed Python test above the 80-line tail is reported with its traceback", () => {
  const r = runIn(makeDir("py-early", { "test_early.py": `import unittest

class T(unittest.TestCase):
    def test_a(self):
        self.assertEqual("actual-marker", "expected-marker", "early-boom")

    def test_b(self):
        self.fail("\\n".join("late line %03d" % i for i in range(120)))
` }), []);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const blocks = blocksOf(r.stdout, "test_early");
  assert.match(blocks, /^FAIL: test_a /m);
  assert.match(blocks, /^FAIL: test_b /m, "this one starts above the tail and ends in it");
  assert.match(blocks, /test_early\.py", line 5, in test_a/);
  assert.match(blocks, /'actual-marker' != 'expected-marker'[^]*early-boom/);
});

test("the report of failed tests is bounded and says what was cut", () => {
  const r = runIn(makeDir("ts-many", { "test_many.test.ts": `import { test } from "node:test";

for (let i = 0; i < 30; i += 1) {
  test("failure " + i, () => {
    throw new Error(Array.from({ length: 200 }, (_, k) => "test " + i + " line " + k).join("\\n"));
  });
}
` }), []);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const blocks = blocksOf(r.stdout, "test_many");
  for (let i = 0; i < 29; i += 1) assert.match(blocks, new RegExp(`^not ok ${i + 1} - failure ${i}\\b`, "m"));
  assert.match(blocks, /test 0 line 0$/m);
  assert.match(blocks, /^\.\.\. \d+ lines cut \.\.\.$/m);
  assert.match(blocks, /^not ok 29 - failure 28 \(\d+ lines cut\)$/m);
  assert.ok(blocks.split("\n").length < 500, `${blocks.split("\n").length} lines`);
});

test("TAP lines quoted inside an error are not taken for failed tests", () => {
  const r = runIn(makeDir("ts-quoted", { "test_quoted.test.ts": `import { test } from "node:test";

test("many quoted", () => {
  throw new Error(Array.from({ length: 500 }, (_, i) => "not ok " + (i + 1) + " - quoted").join("\\n"));
});
test("quoted block", () => {
  throw new Error("first line\\nnot ok 1 - fake\\n  ---\\n  foo: bar");
});
test("known gap", { todo: true }, () => {
  throw new Error("first line\\nnot ok 2 - quoted in a todo");
});
for (let i = 0; i < 40; i += 1) test("passing " + i, () => {});
` }), []);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const blocks = blocksOf(r.stdout, "test_quoted");
  assert.deepEqual(blocks.match(/^not ok .*$/gm), ["not ok 1 - many quoted", "not ok 2 - quoted block"]);
  assert.match(blocks, /^ {4}not ok 1 - fake\n {6}---\n {6}foo: bar$/m, "the quoted text stays in the block of its test");
  assert.doesNotMatch(blocks, /passing|quoted in a todo|\(0 lines cut\)/);
  assert.ok(blocks.split("\n").length < 120, `${blocks.split("\n").length} lines`);
});

/** The runner's report for a module that failed with this output. */
async function reportFor(t, name, kind, lines) {
  const { main } = await import(runnerUrl());
  const log = t.mock.method(console, "log", () => {});
  const file = kind === "typescript" ? `${name}.test.ts` : `${name}.py`;
  const code = await main(["--dir", makeDir(name, { [file]: "" })], {
    startScenario: async (_py, _dir, scenario) => ({ ...fakeResult(scenario, false), kind, out: lines.join("\n") }),
  });
  log.mock.restore();
  assert.equal(code, 1);
  return blocksOf(log.mock.calls.map((c) => c.arguments.join(" ")).join("\n"), name);
}

const passingTap = Array.from({ length: 100 }, (_, i) => [`# Subtest: passing ${i}`, `ok ${i + 3} - passing ${i}`]).flat();

test("a TAP block without its end stops at the next line outside it", async (t) => {
  const blocks = await reportFor(t, "test_cut", "typescript", [
    "    not ok 1 - nested", "      ---", "      error: 'nested-boom'", "    ok 2 - nested sibling",
    "not ok 1 - outer", "  ---", "  error: |-", "    outer-boom", ...passingTap,
  ]);
  assert.match(blocks, /nested-boom'\nnot ok 1 - outer\n {2}---\n {2}error: \|-\n {4}outer-boom\n/);
  assert.doesNotMatch(blocks, /passing|sibling/);
});

test("failed tests without a block are never reported as cut", async (t) => {
  const failures = Array.from({ length: 450 }, (_, i) => `not ok ${i + 1} - bare ${i}`);
  const blocks = await reportFor(t, "test_bare", "typescript", [...failures, ...passingTap]);
  assert.deepEqual(blocks.trim().split("\n"), failures);
});

test("a unittest header quoted inside a message is not taken for a failed test", async (t) => {
  const double = "=".repeat(70);
  const single = "-".repeat(70);
  const quoted = Array.from({ length: 500 }, (_, i) => [double, `FAIL: quoted ${i}`]).flat();
  const blocks = await reportFor(t, "test_quoted_py", "python", [
    double, "ERROR: test_doc (m.T.test_doc)", "Its description", single, "Traceback", "RuntimeError: doc-boom", "",
    double, "FAIL: test_sub (m.T.test_sub) [first", "second]", single, "Traceback", "AssertionError: sub-boom", "",
    double, "FAIL: test_a (m.T.test_a)", single, "Traceback", "AssertionError: first line", ...quoted, "", single,
    "Ran 3 tests in 0.1s", "", ...passingTap,
  ]);
  assert.match(blocks, /doc-boom[^]*sub-boom[^]*first line/);
  assert.deepEqual(blocks.match(/^\.\.\. \d+ lines cut \.\.\.$/gm)?.length, 1, "one block, cut in its middle");
  assert.doesNotMatch(blocks, /^FAIL: quoted \d+ \(\d+ lines cut\)$/m);
  assert.ok(blocks.split("\n").length < 120, `${blocks.split("\n").length} lines`);
});

test("shards 1..n over Python and TypeScript stems are disjoint and their union is every module", () => {
  const all = [...MIXED_STEMS].sort();
  for (const n of [1, 2, 3, 4, 20]) {
    const seen = [];
    for (let i = 1; i <= n; i += 1) {
      const r = runIn(mixedDir(), ["--list", "--serial", "test_mix_s0,test_mix_s1", "--shard", `${i}/${n}`]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      seen.push(...r.stdout.split(/\r?\n/).filter(Boolean));
    }
    assert.equal(new Set(seen).size, seen.length, `n=${n}: a module is in two shards`);
    assert.deepEqual([...seen].sort(), all, `n=${n}: union is not every module`);
  }
});

test("a mixed run with two workers keeps the TypeScript stems in the pool order", () => {
  const r = runIn(mixedDir(), ["--list", "--serial", "test_mix_s0,test_mix_s1"], { FOREMAN_REPLAY_JOBS: "2" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const stems = r.stdout.split(/\r?\n/).filter(Boolean);
  assert.deepEqual(stems, [...MIXED_POOL.map((f) => f.replace(/\.test\.ts$/, "").replace(/\.py$/, "")).sort(), "test_mix_s0", "test_mix_s1"]);
});

const cachePathFile = "cache-path";
const reportCache = `import os
from pathlib import Path
cache = Path(os.environ["FOREMAN_REPLAY_CACHE"])
assert cache.is_dir(), cache
marker = Path(os.environ["REPLAY_RUN_LOG"], "${cachePathFile}")
staged = marker.with_suffix(".tmp")
staged.write_text(str(cache), encoding="utf-8")
staged.replace(marker)`;

for (const ok of [true, false]) {
  test(`a ${ok ? "passing" : "failing"} scenario receives a per-run cache that is removed afterwards`, () => {
    const log = makeLog(`log-cache-${ok}`);
    const body = ok ? "pass" : "self.fail('cache test failed on purpose')";
    const dir = makeDir(`cache-${ok}`, { "test_cache.py": `${reportCache}\nimport unittest\nclass TestCache(unittest.TestCase):\n    def test_run(self):\n        ${body}\n` });
    const r = runIn(dir, [], { REPLAY_RUN_LOG: log, FOREMAN_REPLAY_CACHE: log });
    assert.equal(r.status, ok ? 0 : 1, r.stdout + r.stderr);
    if (!ok) assert.match(r.stdout, /cache test failed on purpose/);
    const cache = fs.readFileSync(path.join(log, cachePathFile), "utf8");
    assert.notEqual(cache, log, "runner must own the cache, not use an inherited one");
    assert.equal(fs.existsSync(cache), false, "the per-run cache was left behind");
    assert.ok(fs.existsSync(log), "the inherited directory must not be deleted");
  });
}

for (const [busyAttempts, ok] of [[2, true], [Infinity, true], [Infinity, false]]) {
  const persistent = busyAttempts === Infinity;
  test(`cache cleanup ${persistent ? `reports persistent EBUSY and preserves exit ${ok ? 0 : 1}` : "retries transient EBUSY"}`, () => {
    const base = fs.realpathSync(makeDir(`busy-cache-${busyAttempts}-${ok}`, {
      "test_cache.test.ts": ok ? passingTs("test_cache") : failingTs("test_cache"),
      "busy.cjs": `const fs = require('node:fs');
const path = require('node:path');
const { syncBuiltinESMExports } = require('node:module');
const rm = fs.rmSync;
let attempts = 0;
fs.rmSync = (dir, opts) => {
  if (typeof dir === 'string' && path.dirname(dir) === __dirname && path.basename(dir).startsWith('pf-replay-cache-')) {
    fs.appendFileSync(path.join(__dirname, 'removals'), dir + '\\n');
    if (++attempts <= ${busyAttempts}) throw Object.assign(new Error('injected busy cache'), { code: 'EBUSY' });
  }
  return rm(dir, opts);
};
syncBuiltinESMExports();`,
    }));
    const r = spawnSync(process.execPath, ["--require", path.join(base, "busy.cjs"), runner, "--dir", base], {
      env: { ...process.env, PI_FOREMAN_TEST_TMP: base, FOREMAN_REPLAY_SHARD: "" },
      encoding: "utf8",
      timeout: 180_000,
    });
    assert.equal(r.status, ok ? 0 : 1, r.stdout + r.stderr);
    assert.match(r.stdout, ok ? /replay modules: 1 passed, 0 failed/ : /replay modules: 0 passed, 1 failed/);
    if (!ok) assert.match(r.stdout, /boom-marker/);
    const removals = fs.readFileSync(path.join(base, "removals"), "utf8").trimEnd().split(/\r?\n/);
    const cache = removals[0];
    assert.deepEqual(removals, Array(persistent ? 5 : 3).fill(cache));
    assert.equal(fs.existsSync(cache), persistent);
    const warnings = r.stderr.trim().split(/\r?\n/).filter(Boolean);
    if (persistent) {
      assert.equal(warnings.length, 1, r.stderr);
      assert.match(warnings[0], /EBUSY/);
    } else {
      assert.deepEqual(warnings, []);
    }
  });
}

test("SIGTERM removes the cache before the replay runner exits", { skip: process.platform === "win32", timeout: 30_000 }, async () => {
  const log = makeLog("log-cache-signal");
  const dir = makeDir("cache-signal", { "test_cache.py": `${reportCache}\nimport time\ntime.sleep(20)\n` });
  const child = spawn(process.execPath, [runner, "--dir", dir], {
    env: { ...process.env, REPLAY_RUN_LOG: log, FOREMAN_REPLAY_SHARD: "" },
    stdio: "ignore",
  });
  const closed = once(child, "close");
  const marker = path.join(log, cachePathFile);
  try {
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(marker) && child.exitCode === null && Date.now() < deadline) await delay(25);
    assert.ok(fs.existsSync(marker), "the scenario did not receive a cache");
    const cache = fs.readFileSync(marker, "utf8");
    assert.ok(fs.existsSync(cache));
    assert.ok(child.kill("SIGTERM"));
    const [code, signal] = await closed;
    assert.ok(code === 143 || signal === "SIGTERM", `exit ${code}, signal ${signal}`);
    assert.equal(fs.existsSync(cache), false, "SIGTERM left the cache behind");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
});

function fakeResult(scenario, ok = true) {
  return { module: scenario.stem, ok, tests: 1, secs: 0, out: "" };
}

test("default warm-up runs once and finishes before the first pool scenario starts", async () => {
  const { main } = await import(runnerUrl());
  let cache;
  const events = [];
  const code = await main(["--shard", "1/20"], {
    warmUp: async (_py, env) => {
      events.push("warm start");
      cache = env.FOREMAN_REPLAY_CACHE;
      assert.ok(fs.statSync(cache).isDirectory());
      await delay(10);
      events.push("warm end");
    },
    startScenario: async (_py, _dir, scenario, env) => {
      assert.deepEqual(events.slice(0, 2), ["warm start", "warm end"]);
      assert.equal(env.FOREMAN_REPLAY_CACHE, cache);
      events.push("pool start");
      return fakeResult(scenario);
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(events.slice(0, 3), ["warm start", "warm end", "pool start"]);
  assert.equal(events.filter((e) => e === "warm start").length, 1);
  assert.equal(fs.existsSync(cache), false);
});

test("importing the replay runner does not start it", () => {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(runnerUrl().href)})`], {
    env: { ...process.env, FOREMAN_REPLAY_SHARD: "200/200" },
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout + r.stderr, "");
});

// A URL imports correctly even when `runner` is a Windows drive-letter path.
function runnerUrl() {
  return new URL("../../scripts/replay_run.mjs", import.meta.url);
}

test("--dir (even the default path) and --list skip warm-up", async () => {
  const { main } = await import(runnerUrl());
  let warmStarts = 0;
  let scenarioStarts = 0;
  const seam = {
    warmUp: async () => { warmStarts += 1; },
    startScenario: async (_py, _dir, scenario) => {
      scenarioStarts += 1;
      return fakeResult(scenario);
    },
  };
  assert.equal(await main(["--list", "--shard", "1/200"], seam), 0);
  assert.equal(scenarioStarts, 0);
  assert.equal(await main(["--dir", path.join(repo, "tests", "replay"), "--shard", "1/200"], seam), 0);
  assert.equal(scenarioStarts, 1);
  assert.equal(warmStarts, 0);
});

test("failed warm-up reports one line with the reason and leaves the exit code to the scenarios", async (t) => {
  const { main } = await import(runnerUrl());
  const errors = t.mock.method(console, "error", () => {});
  for (const ok of [true, false]) {
    let ran = 0;
    const code = await main(["--shard", "1/200"], {
      warmUp: async () => { throw new Error("probe failed\nextra detail"); },
      startScenario: async (_py, _dir, scenario) => {
        ran += 1;
        return fakeResult(scenario, ok);
      },
    });
    assert.equal(code, ok ? 0 : 1);
    assert.equal(ran, 1);
  }
  assert.deepEqual(errors.mock.calls.map((c) => c.arguments), [["replay warm-up failed: probe failed"], ["replay warm-up failed: probe failed"]]);
});
