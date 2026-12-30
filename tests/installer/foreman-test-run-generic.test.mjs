// scripts/foreman_test_run.mjs generic mode: `foreman test-run [--detach] [--targeted] -- <cmd>`, one log per run, nested runs.
import { test, after } from "node:test";
import "./_sandbox-home.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "foreman_test_run.mjs");
const { genericArgs } = await import(pathToFileURL(SCRIPT).href);

const MADE = [];
after(() => {
  for (const d of MADE) fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});
const tmp = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-generic-")));
  MADE.push(d);
  return d;
};
function env(lockDir, out, extra = {}) {
  const e = { ...process.env, FOREMAN_TEST_LOCK_DIR: lockDir, FOREMAN_OUT: out, FOREMAN_TEST_REUSE: "0", ...extra };
  for (const k of ["CI", "NODE_TEST_CONTEXT", "FOREMAN_TEST_LOCK", "FOREMAN_TEST_DETACH", "FOREMAN_TEST_OUTER_RUN"]) delete e[k];
  return { ...e, ...extra };
}
const foreman = (args, e, cwd) => spawnSync(process.execPath, [SCRIPT, "--generic", ...args], { env: e, cwd, encoding: "utf8", timeout: 60_000 });

test("genericArgs maps the generic form to --exec and rejects a missing command", () => {
  assert.deepEqual(genericArgs(["--", "npm", "test"]), ["--exec", "--", "npm", "test"]);
  assert.deepEqual(genericArgs(["--targeted", "--detach", "--", "x"]), ["--detach", "--targeted", "--exec", "--", "x"]);
  assert.deepEqual(genericArgs(["--wait", "abc"]), ["--wait", "abc"]);
  assert.deepEqual(genericArgs(["--targeted", "--import", "./x.mjs", "a.test.mjs"]), ["--targeted", "--import", "./x.mjs", "a.test.mjs"]);
  assert.equal(genericArgs(["npm", "test"]), undefined);
  assert.equal(genericArgs(["--targeted"]), undefined);
  assert.equal(genericArgs(["--"]), undefined);
});

test("node mode refuses a misplaced wrapper option, direct, generic and detached", (t) => {
  const lock = tmp();
  const out = tmp();
  const cwd = tmp();
  const e = env(lock, out);
  const message = /foreman_test_run: --detach goes at the start, before the node options and files/;
  const direct = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { env: e, cwd, encoding: "utf8", timeout: 60_000 });
  const nodeArgs = ["--targeted", "--import", "./unused.mjs", "--detach", "example.test.mjs"];
  const cases = [
    ["direct", () => direct(["--targeted", "--detach", "example.test.mjs"])],
    ["generic", () => foreman(nodeArgs, e, cwd)],
    ["detached", () => {
      const start = foreman(["--detach", ...nodeArgs], e, cwd);
      assert.equal(start.status, 0, start.stdout + start.stderr);
      const id = /run (\S+) detached/.exec(start.stdout + start.stderr)?.[1];
      assert.ok(id, start.stdout + start.stderr);
      const waited = foreman(["--wait", id, "--max", "30"], e, cwd);
      assert.match(waited.stdout, /done, exit 2/, waited.stdout + waited.stderr);
      return waited;
    }],
  ];
  return Promise.all(cases.map(([name, run]) => t.test(name, () => {
    const r = run();
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, message);
  })));
});

test("node mode leaves wrapper-like option values and words after a file or -- to Node", () => {
  const cwd = tmp();
  const e = env(tmp(), tmp());
  const file = "example.test.mjs";
  fs.writeFileSync(path.join(cwd, file), 'import { test } from "node:test"; test("--detach", () => {});');
  for (const tail of [["--test-name-pattern", "--detach", file], [file, "--detach"], ["--", "--detach", file]]) {
    // Start with a Node option so genericArgs enters node mode before seeing a bare --.
    const r = foreman(["--targeted", "--no-warnings", ...tail], e, cwd);
    assert.match(r.stderr, /foreman_test_run: run /, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout + r.stderr, /goes at the start/);
  }
});

test("a foreground run in a temp repo writes one log under FOREMAN_OUT and prints its path", () => {
  const lock = tmp();
  const out = tmp();
  const repo = tmp();
  const r = foreman(["--", process.execPath, "-e", "console.log('hello from generic'); console.error('err line'); process.exit(4)"], env(lock, out), repo);
  assert.equal(r.status, 4);
  const m = /foreman_test_run: log (\S+\.log)/.exec(r.stderr);
  assert.ok(m, r.stderr);
  assert.ok(m[1].startsWith(path.join(out, "test-runs")), m[1]);
  const log = fs.readFileSync(m[1], "utf8");
  assert.match(log, /hello from generic/);
  assert.match(log, /err line/);
  assert.match(r.stdout, /hello from generic/);
});

test("--wait from another FOREMAN_OUT reports the log of a live foreground run", async () => {
  const lock = tmp();
  const out = tmp();
  const repo = tmp();
  fs.writeFileSync(path.join(lock, "test-light-slot-0"), JSON.stringify({ id: "held", pid: process.pid, started: new Date().toISOString(), cwd: repo, command: "held" }));
  const child = spawn(process.execPath, [SCRIPT, "--generic", "--light", "--timeout", "25", "--", process.execPath, "-e", "0"], { env: env(lock, out, { FOREMAN_TEST_LIGHT_SLOTS: "1" }), cwd: repo, stdio: ["ignore", "ignore", "pipe"] });
  const closed = new Promise((resolve) => child.once("close", resolve));
  let err = "";
  child.stderr.setEncoding("utf8").on("data", (text) => { err += text; });
  try {
    const deadline = Date.now() + 10_000;
    const id = () => /foreman_test_run: run (\S+) \(pid/.exec(err)?.[1];
    const log = () => path.join(out, "test-runs", `${id()}.log`);
    while ((!id() || !fs.existsSync(log())) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(id() && fs.existsSync(log()), err);
    const waited = foreman(["--wait", id(), "--max", "0.1"], env(lock, tmp()), repo);
    assert.equal(waited.status, 3, waited.stdout + waited.stderr);
    assert.ok(waited.stdout.split("\n").includes(`foreman_test_run: log ${log()}`), waited.stdout);
    assert.match(waited.stdout, /run \S+ (running|queued)/);
  } finally {
    child.kill();
    await closed;
  }
});

test("--wait from another or no FOREMAN_OUT collects the log of a finished foreground run", () => {
  const lock = tmp();
  const out = tmp();
  const repo = tmp();
  const r = foreman(["--", process.execPath, "-e", "console.log('foreground tail')"], env(lock, out), repo);
  assert.equal(r.status, 0, r.stderr);
  const id = /foreman_test_run: run (\S+) \(pid/.exec(r.stderr)[1];
  const log = path.join(out, "test-runs", `${id}.log`);
  for (const otherOut of [tmp(), undefined]) {
    const waitEnv = env(lock, otherOut);
    if (!otherOut) delete waitEnv.FOREMAN_OUT;
    const waited = foreman(["--wait", id, "--max", "0.1"], waitEnv, repo);
    assert.equal(waited.status, 0, waited.stdout + waited.stderr);
    assert.equal(waited.stdout.split("\n")[0], `foreman_test_run: log ${log}`);
    assert.match(waited.stdout, /foreground tail\nforeman_test_run: run \S+ done, exit 0/);
  }
});

test("a log file that cannot be made leaves the run and its exit code alone", { skip: (process.platform === "win32" || process.getuid() === 0) && "needs a folder without write permission" }, () => {
  const out = tmp();
  const logs = path.join(out, "test-runs");
  fs.mkdirSync(logs, { mode: 0o555 });
  try {
    const r = foreman(["--light", "--", process.execPath, "-e", "console.log('ran'); process.exit(4)"], env(tmp(), out), tmp());
    assert.equal(r.status, 4, r.stderr);
    assert.match(r.stdout, /ran/);
    assert.match(r.stderr, /foreman_test_run: no log file \(EACCES/);
  } finally {
    fs.chmodSync(logs, 0o755);
  }
});

/** A foreground generic run (light lane, one slot) that waits for its slot; its log file exists. `free()` gives it the slot. */
async function waitingRun(args, extra = {}) {
  const lock = tmp();
  const out = tmp();
  const slot = path.join(lock, "test-light-slot-0");
  fs.writeFileSync(slot, JSON.stringify({ id: "held", pid: process.pid, started: new Date().toISOString(), command: "held" }));
  const child = spawn(process.execPath, [SCRIPT, "--generic", "--light", ...args], { env: env(lock, out, { FOREMAN_TEST_LIGHT_SLOTS: "1", ...extra }), cwd: tmp(), stdio: ["ignore", "pipe", "pipe"] });
  const run = { out: "", err: "", log: undefined, free: () => fs.rmSync(slot, { force: true }), closed: new Promise((resolve) => child.once("close", resolve)) };
  child.stdout.setEncoding("utf8").on("data", (d) => { run.out += d; });
  child.stderr.setEncoding("utf8").on("data", (d) => { run.err += d; });
  for (const end = Date.now() + 10_000; !/waiting for .*slot/.test(run.err); await new Promise((r) => setTimeout(r, 20))) {
    if (Date.now() > end) {
      child.kill();
      assert.fail(`no wait line\n${run.err}`);
    }
  }
  run.log = /foreman_test_run: log (.+\.log)/.exec(run.err)?.[1];
  return run;
}

test("a log file that cannot be opened when the command starts leaves the run and its exit code alone", async () => {
  const run = await waitingRun(["--", process.execPath, "-e", "console.log('ran'); setTimeout(() => { console.log('later'); process.exit(4); }, 200)"]);
  fs.rmSync(run.log);
  fs.mkdirSync(run.log);
  run.free();
  assert.equal(await run.closed, 4, run.err);
  assert.match(run.out, /ran\n(.*\n)*later/);
  assert.match(run.err, /foreman_test_run: the log file cannot be written/);
});

test("a log file that fails at its end leaves the run and its exit code alone", () => {
  const preload = path.join(tmp(), "failing-end.cjs");
  fs.writeFileSync(preload, `const fs = require("node:fs");
const real = fs.createWriteStream;
fs.createWriteStream = (...a) => Object.assign(real(...a), { _final: (cb) => cb(new Error("disk full")) });
require("node:module").syncBuiltinESMExports();
`);
  const r = foreman(["--light", "--", process.execPath, "-e", "console.log('ran'); process.exit(4)"], env(tmp(), tmp(), { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require "${preload.replace(/\\/g, "/")}"`.trim() }), tmp());
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /foreman_test_run: the log file cannot be written \(disk full\)/);
});

test("a run that ends in the queue leaves its log file", async () => {
  const run = await waitingRun(["--timeout", "2", "--", process.execPath, "-e", "0"]);
  assert.equal(await run.closed, 124, run.err);
  assert.equal(fs.readFileSync(run.log, "utf8"), "");
});

test("without FOREMAN_OUT the log goes to the temp dir", () => {
  const lock = tmp();
  const e = env(lock, "");
  delete e.FOREMAN_OUT;
  const r = foreman(["--", process.execPath, "-e", "0"], e, tmp());
  assert.equal(r.status, 0);
  const m = /foreman_test_run: log (\S+\.log)/.exec(r.stderr);
  assert.ok(m, r.stderr);
  assert.ok(m[1].startsWith(path.join(os.tmpdir(), "pi-foreman-test-runs")), m[1]);
  fs.rmSync(m[1], { force: true });
  try {
    fs.rmdirSync(path.dirname(m[1]));
  } catch {}
});

test("--detach returns at once with the log path; --wait collects it", () => {
  const lock = tmp();
  const out = tmp();
  const e = env(lock, out);
  // The command ends only after this test made the gate, so a detach call that waits for it comes back with a finished run (exit 9 after 40 s, below the limit of `foreman()`).
  const gate = path.join(tmp(), "gate");
  const command = `const fs = require("node:fs"); const end = Date.now() + 40_000; setInterval(() => { if (fs.existsSync(process.argv[1])) { console.log("late done"); process.exit(0); } if (Date.now() > end) process.exit(9); }, 20)`;
  try {
    const r = foreman(["--detach", "--", process.execPath, "-e", command, gate], e, tmp());
    assert.equal(r.status, 0, r.stderr);
    const m = /run (\S+) detached; log (\S+\.log); collect with: foreman test-run --wait (\S+)/.exec(r.stdout);
    assert.ok(m, r.stdout);
    assert.ok(!fs.existsSync(path.join(lock, "test-history", `${m[1]}.done.json`)), "detach returned only after the run ended");
    assert.ok(m[2].startsWith(path.join(out, "test-runs")));
    fs.writeFileSync(gate, "");
    const w = foreman(["--wait", m[1], "--max", "30"], e, tmp());
    assert.equal(w.status, 0, w.stdout + w.stderr);
    assert.match(w.stdout, /late done/);
    assert.match(w.stdout, /run \S+ done, exit 0/);
  } finally {
    fs.writeFileSync(gate, "");
  }
});

test("--stop finds a detached generic run by id", () => {
  const lock = tmp();
  const out = tmp();
  const e = env(lock, out);
  const r = foreman(["--detach", "--", process.execPath, "-e", "setTimeout(()=>{},60000)"], e, tmp());
  const id = /run (\S+) detached/.exec(r.stdout)[1];
  const deadline = Date.now() + 10_000;
  while (!fs.existsSync(path.join(lock, "test-runs", `${id}.json`)) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  const s = foreman(["--stop", id], e, tmp());
  assert.equal(s.status, 0, s.stdout + s.stderr);
  assert.match(s.stdout, /stopped/);
});

test("an inner runner under a live outer generic run does not wait on the lock", () => {
  const lock = tmp();
  const out = tmp();
  const repo = tmp();
  // the inner command is what `npm test` would do: call the runner again
  const inner = `const r=require('child_process').spawnSync(process.execPath,[${JSON.stringify(SCRIPT)},'--exec','--',process.execPath,'-e','console.log("inner ran")'],{stdio:'inherit'});process.exit(r.status)`;
  const r = foreman(["--", process.execPath, "-e", inner], env(lock, out, { FOREMAN_TEST_LOCK_WAIT_MINUTES: "1" }), repo);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /inner ran/);
  assert.match(r.stderr, /running without the lock/);
  const hist = fs.readFileSync(path.join(lock, "test-history", "history.jsonl"), "utf8").trim().split("\n");
  assert.equal(hist.length, 1);
});

test("a node-mode inner run under a live direct --exec holder does not queue or write history", () => {
  const lock = tmp();
  const repo = tmp();
  const marker = path.join(repo, "ran");
  const file = path.join(repo, "inner.test.mjs");
  fs.writeFileSync(file, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'yes');`);
  const inner = `const r = require('node:child_process').spawnSync(process.execPath, ${JSON.stringify([SCRIPT, "--timeout", "5", file])}, { stdio: 'inherit' }); process.exitCode = r.status ?? 1;`;
  const r = spawnSync(process.execPath, [SCRIPT, "--exec", "--", process.execPath, "-e", inner], {
    env: env(lock, tmp()), cwd: repo, encoding: "utf8", timeout: 60_000,
  });
  assert.equal(r.status, 0, `wrapper exit ${r.status}\n${r.stdout}${r.stderr}`);
  assert.equal(fs.readFileSync(marker, "utf8"), "yes");
  assert.match(r.stderr, /running without the lock/);
  assert.equal(fs.readFileSync(path.join(lock, "test-history", "history.jsonl"), "utf8").trim().split("\n").length, 1);
});

const invoke = (args, e, cwd) => spawnSync(process.execPath, [SCRIPT, ...args], { env: e, cwd, encoding: "utf8", timeout: 45_000 });
const exec = (...args) => ["--exec", "--", ...args];
const node = (body) => [process.execPath, "-e", body];
const syncInner = (args, extra = {}) => `require('node:child_process').spawnSync(process.execPath, ${JSON.stringify([SCRIPT, ...args])}, { env: {...process.env, ...${JSON.stringify(extra)}}, encoding: 'utf8' })`;
const reportInner = (expression) => `const r = ${expression}; console.log(JSON.stringify({ code: r.status, out: r.stdout, err: r.stderr }));`;
const outerArgs = (mode, command) => mode === "generic" ? ["--generic", "--", ...command] : exec(...command);
const reports = (r) => {
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return r.stdout.trim().split("\n").map((line) => JSON.parse(line));
};

test("a marker without a live holder still queues and writes its own history", () => {
  const lock = tmp();
  const r = invoke(exec(...node(`console.log(require('node:fs').existsSync(${JSON.stringify(path.join(lock, "test-lock"))}))`)),
    env(lock, tmp(), { FOREMAN_TEST_OUTER_RUN: "no-such-run" }), tmp());
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^true\s*$/);
  assert.doesNotMatch(r.stderr, /running without the lock/);
  assert.equal(fs.readFileSync(path.join(lock, "test-history", "history.jsonl"), "utf8").trim().split("\n").length, 1);
});

for (const lane of ["--targeted", "--light"]) {
  test(`direct ${lane} --exec shares its live slot with an inner run`, () => {
    const inner = syncInner(["--timeout", "3", ...exec(...node("console.log('ran')"))]);
    const r = invoke([lane, ...exec(...node(reportInner(inner)))], env(tmp(), tmp()), tmp());
    const [result] = reports(r);
    assert.equal(result.code, 0, result.err);
    assert.match(result.err, /running without the lock/);
    assert.match(result.out, /^ran\s*$/);
  });
}

for (const mode of ["direct", "generic"]) {
  test(`${mode} holder: inner validation matches standalone validation`, () => {
    const repo = tmp();
    const file = path.join(repo, "never.test.mjs");
    const marker = path.join(repo, "ran");
    const body = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'yes')`;
    fs.writeFileSync(file, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'yes');`);
    const cmd = exec(...node(body));
    const cases = [
      [["--light", file], {}, /--light needs a command after --/],
      [["--light"], {}, /--light needs a command after --/],
      [["--targeted"], {}, /usage: .* --targeted/],
      [["--exec"], {}, /usage: .* --exec/],
      [["--exec", "--"], {}, /usage: .* --exec/],
      [["--light", "--timeout", "1", ...cmd], {}, /--timeout goes before --light/],
      [["--targeted", "--timeout", "1", ...cmd], {}, /--timeout goes before --targeted/],
      [["--timeout", "0", ...cmd], {}, /--timeout needs a positive number/],
      [["--timeout", "x", ...cmd], {}, /--timeout needs a positive number/],
      [[...cmd], { FOREMAN_TEST_TIMEOUT: "0" }, /FOREMAN_TEST_TIMEOUT needs a positive number/],
    ];
    const standalone = cases.map(([args, extra]) => invoke(args, env(tmp(), tmp(), extra), repo));
    const r = invoke(outerArgs(mode, node(cases.map(([args, extra]) => `{${reportInner(syncInner(args, extra))}}`).join("\n"))), env(tmp(), tmp()), repo);
    const inner = reports(r);
    const refused = (code, err, message) => {
      assert.equal(code, 2, err);
      assert.match(err, message);
      assert.doesNotMatch(err, /run \S+ \(pid/);
    };
    for (const [i, [args, , message]] of cases.entries()) {
      const a = standalone[i];
      const b = inner[i];
      refused(a.status, a.stderr, message);
      assert.equal(b.code, 2, `${args.join(" ")}: ${b.err}`);
      refused(b.code, b.err, message);
      assert.equal(a.stderr, b.err);
    }
    assert.equal(fs.existsSync(marker), false);
  });

  test(`${mode} holder: inner detach by flag or environment starts nothing`, () => {
    const lock = tmp();
    const repo = tmp();
    const marker = path.join(repo, "ran");
    const cmd = exec(...node(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'yes')`));
    const cases = [syncInner(["--detach", ...cmd]), syncInner(cmd, { FOREMAN_TEST_DETACH: "1" })];
    const r = invoke(outerArgs(mode, node(cases.map((expr) => `{${reportInner(expr)}}`).join("\n"))), env(lock, tmp()), repo);
    for (const i of reports(r)) {
      assert.equal(i.code, 2, i.out + i.err);
      assert.match(i.err, /a run inside another run cannot be detached; drop --detach or detach the outer run/);
      assert.doesNotMatch(i.out + i.err, /run \S+ (?:detached|\(pid)/);
    }
    assert.equal(fs.existsSync(marker), false);
    assert.deepEqual(fs.readdirSync(path.join(lock, "test-runs")), []);
  });

  for (const limit of ["flag", "env"]) {
    test(`${mode} holder: an inner ${limit} timeout stops its started command with 124`, () => {
      const repo = tmp();
      const pidFile = path.join(repo, "pid");
      const cmd = exec(...node(`require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 8000)`));
      const expr = limit === "flag" ? syncInner(["--timeout", "1", ...cmd]) : syncInner(cmd, { FOREMAN_TEST_TIMEOUT: "1" });
      const r = invoke(outerArgs(mode, node(reportInner(expr))), env(tmp(), tmp()), repo);
      const [inner] = reports(r);
      assert.equal(inner.code, 124, inner.out + inner.err);
      assert.match(inner.err, /time limit of 1 s reached after .*; stopped the run/);
      assert.equal(alive(Number(fs.readFileSync(pidFile, "utf8"))), false, "inner command is gone");
    });
  }

  test(`${mode} holder: neither overridden nor detached outer FOREMAN_TEST_TIMEOUT reaches an inner run`, () => {
    const repo = tmp();
    const e = env(tmp(), tmp(), { FOREMAN_TEST_TIMEOUT: "0" });
    const probe = 'console.log(JSON.stringify([Object.hasOwn(process.env, "FOREMAN_TEST_TIMEOUT"), process.env.FOREMAN_TEST_OUTER_RUN]))';
    const cmd = node(reportInner(syncInner(exec(...node(probe)))));
    const args = (flag) => mode === "generic" ? ["--generic", ...flag, "--", ...cmd] : [...flag, ...exec(...cmd)];
    const foreground = invoke(args(["--timeout", "15"]), e, repo);
    const detached = invoke(args(["--detach"]), e, repo);
    assert.equal(detached.status, 0, detached.stdout + detached.stderr);
    const id = /run (\S+) detached/.exec(detached.stdout)?.[1];
    assert.ok(id, detached.stdout);
    const collected = invoke(["--wait", id, "--max", "20"], e, repo);
    assert.equal(collected.status, 0, collected.stdout + collected.stderr);
    const detachedReport = collected.stdout.split("\n").find((line) => line.startsWith('{"code":'));
    assert.ok(detachedReport, collected.stdout);
    const [fg] = reports(foreground);
    for (const result of [fg, JSON.parse(detachedReport)]) {
      assert.equal(result.code, 0, result.err);
      const [hasLimit, marker] = JSON.parse(result.out);
      assert.equal(hasLimit, false);
      assert.match(marker, /^[a-z0-9]+-\d+$/);
    }
  });

  test(`${mode} holder: inner session-path flag is scrubbed but the marker reaches deeper runs`, () => {
    const probe = 'console.log(JSON.stringify([Object.hasOwn(process.env, "FOREMAN_TEST_SESSION_PATHS"), process.env.FOREMAN_TEST_OUTER_RUN]))';
    const deeper = reportInner(syncInner(["--timeout", "2", ...exec(...node(probe))]));
    const cmd = exec(...node(deeper));
    const expr = syncInner(["--targeted", ...cmd], { FOREMAN_TEST_SESSION_PATHS: "1" });
    const exclus = syncInner(["--timeout", "2", ...cmd], { FOREMAN_TEST_SESSION_PATHS: "1" });
    const r = invoke(outerArgs(mode, node(`{${reportInner(expr)}} {${reportInner(exclus)}}`)), env(tmp(), tmp()), tmp());
    const [shared, exclusive] = reports(r);
    assert.match(exclusive.err, /--session-paths counts only with --targeted or --light; ignored in the exclusive lane/);
    for (const result of [shared, exclusive]) {
      assert.equal(result.code, 0, result.err);
      const [deeperResult] = reports({ status: result.code, stdout: result.out, stderr: result.err });
      assert.equal(deeperResult.code, 0, deeperResult.err);
      const [hasFlag, marker] = JSON.parse(deeperResult.out);
      assert.equal(hasFlag, false);
      assert.match(marker, /^[a-z0-9]+-\d+$/);
      assert.match(deeperResult.err, /running without the lock/);
    }
  });

  test(`${mode} holder: inner command spawn failure exits 127`, () => {
    const repo = tmp();
    const expr = syncInner(["--timeout", "2", ...exec(path.join(repo, "does-not-exist"))]);
    const [result] = reports(invoke(outerArgs(mode, node(reportInner(expr))), env(tmp(), tmp()), repo));
    assert.equal(result.code, 127, result.err);
    assert.match(result.err, /ENOENT/);
  });
}

function alive(pid) {
  try { process.kill(pid, 0); } catch { return false; }
  if (process.platform !== "win32") {
    const ps = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
    if (ps.status === 0 && /^Z/.test(ps.stdout.trim())) return false;
  }
  return true;
}

const POSIX_ONLY = { skip: process.platform === "win32" && "POSIX signals" };
for (const mode of ["direct", "generic"]) {
  for (const how of ["SIGTERM", "caller gone with closed pipes"]) {
    test(`${mode} holder: inner wrapper stops its command on ${how}`, POSIX_ONLY, () => {
      const repo = tmp();
      const pidFile = path.join(repo, "cmd.pid");
      const wrapperFile = path.join(repo, "wrapper.pid");
      const exitFile = path.join(repo, "exit");
      const preload = path.join(repo, "exit.mjs");
      // When the launcher dies there is no parent to collect the inner wrapper's exit status.
      fs.writeFileSync(preload, `import { writeFileSync } from 'node:fs';
        writeFileSync(${JSON.stringify(wrapperFile)}, String(process.pid));
        process.on('exit', code => writeFileSync(${JSON.stringify(exitFile)}, String(code)));`);
      const child = exec(...node(`process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 12000)`));
      const launch = `const c = require('node:child_process').spawn(process.execPath, ${JSON.stringify(["--import", pathToFileURL(preload).href, SCRIPT, "--timeout", "11", ...child])});
        c.stdout.resume(); c.stderr.resume();`;
      const body = `const {spawn} = require('node:child_process'); const fs = require('node:fs');
        const l = spawn(process.execPath, ${JSON.stringify(["-e", launch])}, {stdio:'inherit'});
        const at = Date.now(); const read = p => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
        let sent = false; const ticker = setInterval(() => {
          const pid = read(${JSON.stringify(pidFile)}); const w = read(${JSON.stringify(wrapperFile)});
          if (!sent && pid && w) { ${how === "SIGTERM" ? 'process.kill(Number(w), "SIGTERM")' : 'l.kill("SIGKILL")'}; sent = true; }
          if (read(${JSON.stringify(exitFile)}) || Date.now() - at > 24000) clearInterval(ticker);
        }, 20);`;
      const r = invoke(outerArgs(mode, node(body)), env(tmp(), tmp()), repo);
      try {
        assert.equal(r.status, 0, r.stdout + r.stderr);
        assert.equal(fs.readFileSync(exitFile, "utf8"), how === "SIGTERM" ? "143" : "125");
        assert.equal(alive(Number(fs.readFileSync(pidFile, "utf8"))), false, "inner command is gone");
        assert.equal(alive(Number(fs.readFileSync(wrapperFile, "utf8"))), false, "inner wrapper is gone");
      } finally {
        for (const file of [pidFile, wrapperFile]) {
          try { process.kill(Number(fs.readFileSync(file, "utf8")), "SIGKILL"); } catch {}
        }
      }
    });
  }
}

for (const state of ["agent dir", "relative override"]) {
  test(`a generic run with a custom ${state} pins the absolute lock dir for its inner runner`, () => {
    const repo = tmp();
    const start = fs.mkdtempSync(path.join(repo, "subfolder-"));
    const agent = tmp();
    const home = tmp();
    const e = env("", tmp(), { PI_CODING_AGENT_DIR: agent, HOME: home, USERPROFILE: home });
    fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
    const relative = state === "relative override";
    if (relative) e.FOREMAN_TEST_LOCK_DIR = "state";
    else delete e.FOREMAN_TEST_LOCK_DIR;
    const lock = relative ? path.join(start, "state") : path.join(agent, "pi-foreman", "state");
    const probe = 'console.log("STATE=" + process.env.FOREMAN_TEST_LOCK_DIR)';
    const inner = `const r = require('node:child_process').spawnSync(process.execPath, ${JSON.stringify([SCRIPT, "--exec", "--", process.execPath, "-e", probe])}, { cwd: ${JSON.stringify(repo)}, stdio: 'inherit' }); process.exitCode = r.status ?? 1;`;
    const r = foreman(["--", process.execPath, "-e", inner], e, start);
    const out = r.stdout + r.stderr;
    assert.equal(r.status, 0, out);
    const ids = [...out.matchAll(/foreman_test_run: run (\S+) \(pid/g)].map((m) => m[1]);
    assert.equal(ids.length, 1, out);
    assert.ok(out.includes(`inside run ${ids[0]}, which holds the lock`), out);
    assert.equal(/^STATE=(.*)$/m.exec(out)?.[1], lock);
  });
}
