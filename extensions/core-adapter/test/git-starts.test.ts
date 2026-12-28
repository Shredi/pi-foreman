import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { nextGitStartRecord } from "./_git-starts-record.mjs";
import { gitStartLimit, readGitStarts } from "./_git-starts.mjs";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const ROOT = fileURLToPath(new URL(".", import.meta.url));
const DATA = path.join(ROOT, "git-starts.json");
const COUNTER = new URL("./_spawn-count.mjs", import.meta.url).href;
const RECORD = new URL("./_git-starts-record.mjs", import.meta.url).href;
const START = `import cp from "node:child_process";\nfunction git(n) { for (let i = 0; i < n; i++) { const r = cp.spawnSync("git", ["--version"]); if (r.status !== 0) throw r.error ?? new Error(String(r.stderr)); } }\n`;
const TEST = `import { test } from "node:test";\ntest("runs git", () => git(1));\n`;
const REPEAT = `import { allowSpawnRepeats } from ${JSON.stringify(COUNTER)}; allowSpawnRepeats("fixture");`;

type Records = { default: number; files: Record<string, number> };
function fixture(t: { after: (fn: () => void) => void }, records: Records = { default: 2, files: {} }) {
  const dir = mkTestTmp("pf-git-starts-");
  t.after(() => rmTestTmp(dir));
  const root = path.join(dir, "scope"), data = path.join(dir, "limits.json");
  fs.mkdirSync(root);
  fs.writeFileSync(data, JSON.stringify(records));
  const env: NodeJS.ProcessEnv = { ...process.env, FOREMAN_TEST_LOCK: "0" }; // fixture wrapper need not take the enclosing suite's lock
  for (const k of ["FOREMAN_SPAWN_COUNT_DIR", "FOREMAN_TEST_WRAPPER_PID", "FOREMAN_SPAWN_GUARD_EXEMPT", "NODE_TEST_CONTEXT", "NODE_OPTIONS"]) delete env[k];
  if (process.platform !== "win32") {
    fs.writeFileSync(path.join(dir, "git"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    env.PATH = `${dir}${path.delimiter}${env.PATH ?? ""}`;
  }
  const write = (file: string, code: string) => {
    const script = path.resolve(root, file);
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, START + code);
    return script;
  };
  const child = (args: string[], extraEnv: NodeJS.ProcessEnv = {}) => {
    const r = spawnSync(process.execPath, args, { cwd: dir, env: { ...env, ...extraEnv }, encoding: "utf8" });
    if (r.error) throw r.error;
    return { status: r.status, out: r.stdout + r.stderr };
  };
  const run = (code: string, file = "small.test.mjs", flags: string[] = [], replay = false, platform?: NodeJS.Platform) => {
    const preload = new URL("./_spawn-repeat-fixture.mjs", import.meta.url);
    preload.searchParams.set("gitRoot", root);
    preload.searchParams.set("gitData", data);
    if (platform !== undefined) preload.searchParams.set("gitPlatform", platform);
    if (replay) preload.searchParams.set("replay", "1");
    return child(["--import", preload.href, "--import", COUNTER, ...flags, write(file, code)]);
  };
  const record = (args: string[] = [], setup = "", extraEnv?: NodeJS.ProcessEnv) => child([write("../record.mjs", `import { recordGitStarts } from ${JSON.stringify(RECORD)};\n${setup}\nprocess.exitCode = recordGitStarts(${JSON.stringify({ root, data })}, process.argv.slice(2));`), ...args], extraEnv);
  return { dir, root, data, run, write, child, record, records: () => JSON.parse(fs.readFileSync(data, "utf8")) as Records };
}

test("committed git-start data is sorted and lists only existing test files with limits above the default", () => {
  const data = JSON.parse(fs.readFileSync(DATA, "utf8")) as Records;
  assert.equal(data.default, 300);
  assert.deepEqual(Object.keys(data.files), Object.keys(data.files).sort());
  for (const [file, count] of Object.entries(data.files)) {
    assert.ok(Number.isSafeInteger(count) && gitStartLimit(count) > data.default, file);
    assert.match(file, /^(?:[^/\\]+\/)*[^/\\]+\.test\.(?:ts|mjs)$/);
    assert.ok(fs.statSync(path.join(ROOT, file)).isFile(), file);
  }
});

test("a record is valid only when its rounded limit exceeds the default", (t) => {
  const { data } = fixture(t);
  for (const count of [240, 240.5, 241, 300, 301]) {
    const records = { default: 300, files: { "small.test.mjs": count } };
    fs.writeFileSync(data, JSON.stringify(records));
    if (count < 241) assert.throws(() => readGitStarts(data), /invalid default or file counts/);
    else assert.deepEqual(readGitStarts(data), records);
  }
});

test("unlisted test over the default fails without a count directory and names both remedies", (t) => {
  const r = fixture(t).run("git(3)");
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /small\.test\.mjs started 3 git children \(limit 2\)/);
  for (const part of ['"files"', "shared setup", "noRepo", "_git-starts-record.mjs", "--raise"]) assert.ok(r.out.includes(part), r.out);
});

test("listed test above the rounded limit fails with a slash-separated nested key", (t) => {
  const r = fixture(t, { default: 2, files: { "retired/small.test.mjs": 5 } }).run("git(8)", "retired/small.test.mjs");
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /retired\/small\.test\.mjs started 8 git children \(limit 7\)/);
});

test("listed test at the rounded limit passes", (t) => {
  const r = fixture(t, { default: 2, files: { "small.test.mjs": 5 } }).run("git(7)");
  assert.equal(r.status, 0, r.out);
  assert.equal(r.out, "");
});

test("refused, failed-to-start and exempt git calls do not count", (t) => {
  const r = fixture(t).run(`
try { cp.spawnSync("git", { cwd: 8 }); throw new Error("did not reject"); } catch (e) { if (e.code !== "ERR_INVALID_ARG_TYPE") throw e; }
if (cp.spawnSync("./absent/git").error?.code !== "ENOENT") throw new Error("did not get ENOENT");
process.env.FOREMAN_SPAWN_GUARD_EXEMPT = "1";
git(2);
delete process.env.FOREMAN_SPAWN_GUARD_EXEMPT;
git(2);`);
  assert.equal(r.status, 0, r.out);
  assert.equal(r.out, "");
});

test("git limit preserves an existing nonzero exit code", (t) => {
  const r = fixture(t).run("git(3); process.exitCode = 7;");
  assert.equal(r.status, 7, r.out);
  assert.match(r.out, /git children \(limit 2\)/);
});

test("repeat and git limits both print when both break", (t) => {
  const r = fixture(t).run("git(151)", undefined, [], true);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /spawn repeats: .*151 times/);
  assert.match(r.out, /151 git children \(limit 2\)/);
});

test("allowSpawnRepeats does not lift the git limit", (t) => {
  const r = fixture(t).run(`${REPEAT}\ngit(151);`, undefined, [], true);
  assert.equal(r.status, 1, r.out);
  assert.doesNotMatch(r.out, /spawn repeats:/);
  assert.match(r.out, /151 git children \(limit 2\)/);
});

test("unreadable git-start data fails loudly only inside the test root", (t) => {
  const f = fixture(t);
  fs.unlinkSync(f.data);
  const outside = f.run("git(3)", "../scope-other/small.test.mjs");
  assert.equal(outside.status, 0, outside.out);
  const inside = f.run("");
  assert.equal(inside.status, 1, inside.out);
  assert.match(inside.out, /small\.test\.mjs: cannot read git-start data .*ENOENT/);
});

test("invalid git-start data fails loudly", (t) => {
  const f = fixture(t, { default: 2, files: { "small.test.mjs": 1 } });
  const r = f.run("");
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /small\.test\.mjs: cannot read git-start data .*invalid/);
});

test("the default scope reads the actual adapter data without a slot", (t) => {
  const { child } = fixture(t);
  const preload = new URL("./_spawn-repeat-fixture.mjs", import.meta.url);
  preload.searchParams.set("watchGitData", DATA);
  const r = child(["--import", preload.href, "--import", COUNTER, "--test", "--test-name-pattern=^no matching test$", fileURLToPath(import.meta.url)]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /read actual git-start data/);
});

test("a passing Linux test below half its record prints a single note", (t) => {
  const r = fixture(t, { default: 2, files: { "small.test.mjs": 5 } }).run(TEST, undefined, ["--test"], false, "linux");
  assert.equal(r.status, 0, r.out);
  assert.equal(r.out.match(/git starts note: .*small\.test\.mjs.*1 git children.*record 5.*_git-starts-record\.mjs/g)?.length, 1, r.out);
});

test("Windows suppresses the low-count note but still enforces the limit", (t) => {
  const f = fixture(t, { default: 2, files: { "small.test.mjs": 5 } });
  const low = f.run(TEST, undefined, ["--test"], false, "win32");
  assert.equal(low.status, 0, low.out);
  assert.doesNotMatch(low.out, /git starts note:/);
  const over = f.run("git(8);", undefined, ["--test"], false, "win32");
  assert.equal(over.status, 1, over.out);
  assert.match(over.out, /8 git children \(limit 7\)/);
});

test("the note is silent for name, skip and only filters and for failed tests", (t) => {
  const f = fixture(t, { default: 2, files: { "small.test.mjs": 5 } });
  for (const flag of ["--test-name-pattern=runs", "--test-skip-pattern=other", "--test-only"]) {
    const r = f.run(TEST, undefined, ["--test", flag], false, "linux");
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /git starts note:/);
  }
  const r = f.run(TEST + 'test("fails", () => { throw new Error("fixture failed"); });', undefined, ["--test"], false, "linux");
  assert.equal(r.status, 1, r.out);
  assert.doesNotMatch(r.out, /git starts note:/);
});

for (const [mode, previous, count, expected] of [
  // Mode, previous record, measured count, next record (undefined means unlisted).
  ["plain", undefined, 240, undefined],
  ["plain", undefined, 241, undefined],
  ["plain", undefined, 300, undefined],
  ["plain", undefined, 301, undefined],
  ["plain", undefined, 304, undefined],
  ["plain", undefined, 600, undefined],
  ["plain", 304, 240, undefined],
  ["plain", 304, 241, 241],
  ["plain", 304, 300, 300],
  ["plain", 304, 301, 301],
  ["plain", 304, 304, 304],
  ["plain", 304, 600, 304],
  ["plain", 500, 240, undefined],
  ["plain", 500, 241, 241],
  ["plain", 500, 300, 300],
  ["plain", 500, 301, 301],
  ["plain", 500, 304, 304],
  ["plain", 500, 600, 500],
  ["raise", undefined, 240, undefined],
  ["raise", undefined, 241, undefined],
  ["raise", undefined, 300, undefined],
  ["raise", undefined, 301, 301],
  ["raise", undefined, 304, 304],
  ["raise", undefined, 600, 600],
  ["raise", 304, 240, 304],
  ["raise", 304, 241, 304],
  ["raise", 304, 300, 304],
  ["raise", 304, 301, 304],
  ["raise", 304, 304, 304],
  ["raise", 304, 600, 600],
  ["raise", 500, 240, 500],
  ["raise", 500, 241, 500],
  ["raise", 500, 300, 500],
  ["raise", 500, 301, 500],
  ["raise", 500, 304, 500],
  ["raise", 500, 600, 600],
  ["raise-named", undefined, 240, undefined],
  ["raise-named", undefined, 241, 241],
  ["raise-named", undefined, 300, 300],
  ["raise-named", undefined, 301, 301],
  ["raise-named", undefined, 304, 304],
  ["raise-named", undefined, 600, 600],
  ["raise-named", 304, 240, 304],
  ["raise-named", 304, 241, 304],
  ["raise-named", 304, 300, 304],
  ["raise-named", 304, 301, 304],
  ["raise-named", 304, 304, 304],
  ["raise-named", 304, 600, 600],
  ["raise-named", 500, 240, 500],
  ["raise-named", 500, 241, 500],
  ["raise-named", 500, 300, 500],
  ["raise-named", 500, 301, 500],
  ["raise-named", 500, 304, 500],
  ["raise-named", 500, 600, 600],
] as const) {
  test(`record decision: ${mode}, ${previous ?? "unlisted"}, ${count} starts`, () => {
    assert.equal(nextGitStartRecord(mode, previous, count, 300), expected);
  });
}

test("recording lowers useful records, removes the rest and only reports growth by default", (t) => {
  const f = fixture(t, { default: 6, files: { "down.test.mjs": 8, "gone.test.mjs": 7, "up.test.mjs": 7 } });
  for (const [file, n] of [["down", 5], ["gone", 4], ["new-useful", 6], ["new", 7], ["up", 8]]) f.write(`${file}.test.mjs`, `git(${n});`);
  const r = f.record();
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /up\.test\.mjs.*8.*record 7/);
  assert.match(r.out, /new\.test\.mjs.*7.*default 6/);
  assert.deepEqual(f.records().files, { "down.test.mjs": 5, "up.test.mjs": 7 });
});

test("only --raise with selected files adds useful counts at or below the default", (t) => {
  const f = fixture(t, { default: 6, files: {} });
  const selected = [["below", 5], ["default", 6], ["not-useful", 4]].map(([file, n]) => f.write(`${file}.test.mjs`, `git(${n});`));
  f.write("above.test.mjs", "git(7);");
  const all = f.record(["--raise"]);
  assert.equal(all.status, 0, all.out);
  assert.deepEqual(f.records().files, { "above.test.mjs": 7 });
  const named = f.record(["--raise", ...selected]);
  assert.equal(named.status, 0, named.out);
  assert.deepEqual(f.records().files, { "above.test.mjs": 7, "below.test.mjs": 5, "default.test.mjs": 6 });
});

test("all-files --raise keeps lower counts from replacing or dropping records", (t) => {
  const records = { default: 6, files: { "down.test.mjs": 8, "gone.test.mjs": 7 } };
  const f = fixture(t, records);
  f.write("down.test.mjs", "git(5);");
  f.write("gone.test.mjs", "git(4);");
  const r = f.record(["--raise"]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /9 .*across 2 test files.*\(0 failed;/);
  assert.deepEqual(f.records(), records);
});

test("named --raise keeps a record of 304 at local counts of 300 and 1", (t) => {
  const records = { default: 300, files: { "low.test.mjs": 304, "pressure.test.mjs": 304 } };
  const f = fixture(t, records);
  const pressure = f.write("pressure.test.mjs", `${REPEAT}\ngit(300);`);
  const low = f.write("low.test.mjs", "git(1);");
  const r = f.record(["--raise", pressure, low]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /301 .*across 2 test files.*\(0 failed;/);
  assert.deepEqual(f.records(), records);
});

test("--raise records growth without hiding real failures or changing unrun files", (t) => {
  const f = fixture(t, { default: 2, files: { "failed.test.mjs": 3, "unrun.test.mjs": 3, "up.test.mjs": 3 } });
  const failed = f.write("failed.test.mjs", 'git(1); throw new Error("real test failure");');
  const added = f.write("new.test.mjs", "git(3);");
  const up = f.write("up.test.mjs", "git(5);");
  f.write("unrun.test.mjs", "git(1);");
  const r = f.record(["--raise", failed, added, up]);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /real test failure/);
  assert.doesNotMatch(r.out, /git children \(limit /);
  assert.deepEqual(f.records().files, { "failed.test.mjs": 3, "new.test.mjs": 3, "unrun.test.mjs": 3, "up.test.mjs": 5 });
});

// A child inherits the wrapper's recording preload and runs the same test file as its parent.
function twoProcesses(parent: string, child: string) {
  return `if (process.argv[2] === "nested") {
  ${child}
} else {
  const r = cp.spawnSync(process.execPath, [...process.execArgv, process.argv[1], "nested"], { stdio: "inherit" });
  if (r.error) throw r.error;
  ${parent}
}`;
}

// Exercise both enumeration orders independently of how the filesystem orders PID filenames.
function tallyOrder(ascending: boolean) {
  return `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
const readDir = fs.readdirSync;
fs.readdirSync = (dir, ...args) => {
  const names = readDir(dir, ...args);
  if (typeof dir !== "string" || !path.basename(dir).startsWith("pf-git-starts-record-")) return names;
  const count = (name) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")).count;
  return names.sort((a, b) => ${ascending ? "count(a) - count(b)" : "count(b) - count(a)"});
};
syncBuiltinESMExports();`;
}

for (const raise of [false, true]) {
  for (const ascending of [false, true]) {
    test(`recording takes the higher count (${ascending ? "low first" : "high first"}${raise ? ", --raise" : ""})`, (t) => {
      const f = fixture(t, { default: 2, files: { "multi.test.mjs": raise ? 4 : 10 } });
      const file = f.write("multi.test.mjs", twoProcesses("git(6);", "git(3);"));
      const r = f.record([...(raise ? ["--raise"] : []), file], tallyOrder(ascending));
      assert.equal(r.status, 0, r.out);
      assert.deepEqual(f.records().files, { "multi.test.mjs": 6 }, r.out);
      if (raise) assert.match(r.out, /multi\.test\.mjs: 6 git starts \(was record 4\)/);
    });
  }
}

test("recording counts a failed and passing sibling as one failed file and keeps its record", (t) => {
  const f = fixture(t, { default: 2, files: { "multi.test.mjs": 10 } });
  const file = f.write("multi.test.mjs", twoProcesses('git(6); throw new Error("parent failed");', "git(1);"));
  const r = f.record([file]);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /parent failed/);
  assert.deepEqual(f.records().files, { "multi.test.mjs": 10 }, r.out);
  assert.match(r.out, /6 .*across 1 test file.*\(1 failed;/);
});

test("recording summary sums per-file maxima rather than process counts", (t) => {
  const f = fixture(t);
  const file = f.write("multi.test.mjs", twoProcesses("git(6);", "git(3);"));
  const r = f.record([file]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /6 .*across 1 test file.*\(0 failed;/);
});

test("two recording processes with a reused pid keep separate tallies", (t) => {
  const f = fixture(t);
  const recording = path.join(f.dir, "tallies");
  fs.mkdirSync(recording);
  const preload = new URL(RECORD);
  preload.search = new URLSearchParams({ root: f.root, data: f.data, recording }).toString();
  for (const count of [1, 2]) {
    const file = f.write(`${count}.test.mjs`, `Object.defineProperty(process, "pid", { value: 12345 });\nawait import(${JSON.stringify(COUNTER)});\ngit(${count});`);
    const r = f.child(["--import", preload.href, file]);
    assert.equal(r.status, 0, r.out);
  }
  const names = fs.readdirSync(recording);
  assert.equal(names.length, 2);
  assert.deepEqual(names.map((name) => JSON.parse(fs.readFileSync(path.join(recording, name), "utf8")).count).sort((a, b) => a - b), [1, 2]);
});

test("recording keeps the record when a process is killed even if its sibling passes", (t) => {
  const f = fixture(t, { default: 2, files: { "multi.test.mjs": 10 } });
  const file = f.write("multi.test.mjs", twoProcesses('if (r.status !== 0) throw new Error("child should have passed");\nprocess.kill(process.pid, "SIGKILL");', "git(1);"));
  const r = f.record([file]);
  assert.equal(r.status, 1, r.out);
  assert.doesNotMatch(r.out, /child should have passed/);
  assert.deepEqual(f.records().files, { "multi.test.mjs": 10 }, r.out);
  assert.match(r.out, /across 1 test file.*\(1 failed;/);
});

test("recording a run with no adapter tallies leaves records untouched", (t) => {
  const f = fixture(t, { default: 2, files: { "unrun.test.mjs": 10 } });
  const file = f.write("../outside.test.mjs", "git(1);");
  const before = fs.readFileSync(f.data, "utf8");
  const r = f.record([file]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /0 .*across 0 test files/);
  assert.equal(fs.readFileSync(f.data, "utf8"), before);
});

test("recording runs tests afresh even if the wrapper sees the same recording directory again", (t) => {
  const f = fixture(t, { default: 2, files: { "same.test.mjs": 3 } });
  const file = f.write("same.test.mjs", 'console.log("actual test ran"); git(3);');
  // Use real Git and keep the checkout and command stable across runs so the wrapper can find its first pass.
  for (const args of [["init", "-q"], ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "fixture"]]) {
    const r = spawnSync("git", args, { cwd: f.dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.error?.message ?? r.stderr);
  }
  const setup = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
fs.mkdtempSync = () => fs.mkdirSync(path.join(${JSON.stringify(f.dir)}, ".git", "recording"), { recursive: true });
syncBuiltinESMExports();`;
  const env = { PATH: process.env.PATH, FOREMAN_TEST_LOCK_DIR: path.join(f.dir, ".git"), FOREMAN_TEST_OUTER_RUN: undefined, FOREMAN_TEST_REUSE: "1" };
  for (let i = 0; i < 2; i++) {
    const r = f.record([file], setup, env);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /actual test ran/);
    assert.doesNotMatch(r.out, /reused run/);
  }
});
