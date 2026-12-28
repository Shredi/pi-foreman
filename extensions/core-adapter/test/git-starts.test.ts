import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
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
  const child = (args: string[]) => {
    const r = spawnSync(process.execPath, args, { cwd: dir, env, encoding: "utf8" });
    if (r.error) throw r.error;
    return { status: r.status, out: r.stdout + r.stderr };
  };
  const run = (code: string, file = "small.test.mjs", flags: string[] = []) => {
    const preload = new URL("./_spawn-repeat-fixture.mjs", import.meta.url);
    preload.searchParams.set("gitRoot", root);
    preload.searchParams.set("gitData", data);
    return child(["--import", preload.href, "--import", COUNTER, ...flags, write(file, code)]);
  };
  const record = (args: string[] = []) => child([write("../record.mjs", `import { recordGitStarts } from ${JSON.stringify(RECORD)};\nprocess.exitCode = recordGitStarts(${JSON.stringify({ root, data })}, process.argv.slice(2));`), ...args]);
  return { data, run, write, child, record, records: () => JSON.parse(fs.readFileSync(data, "utf8")) as Records };
}

test("committed git-start data is sorted and lists only existing test files with counts above 300", () => {
  const data = JSON.parse(fs.readFileSync(DATA, "utf8")) as Records;
  assert.equal(data.default, 300);
  assert.deepEqual(Object.keys(data.files), Object.keys(data.files).sort());
  for (const [file, count] of Object.entries(data.files)) {
    assert.ok(Number.isSafeInteger(count) && count > data.default, file);
    assert.match(file, /^(?:[^/\\]+\/)*[^/\\]+\.test\.(?:ts|mjs)$/);
    assert.ok(fs.statSync(path.join(ROOT, file)).isFile(), file);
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
  const r = fixture(t).run("git(151)");
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /spawn repeats: .*151 times/);
  assert.match(r.out, /151 git children \(limit 2\)/);
});

test("allowSpawnRepeats does not lift the git limit", (t) => {
  const r = fixture(t).run(`${REPEAT}\ngit(3);`);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /git children \(limit 2\)/);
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

test("a passing test below half its record prints a single note", (t) => {
  const r = fixture(t, { default: 2, files: { "small.test.mjs": 5 } }).run(TEST, undefined, ["--test"]);
  assert.equal(r.status, 0, r.out);
  assert.equal(r.out.match(/git starts note: .*small\.test\.mjs.*1 git children.*record 5.*_git-starts-record\.mjs/g)?.length, 1, r.out);
});

test("the note is silent for name, skip and only filters and for failed tests", (t) => {
  const f = fixture(t, { default: 2, files: { "small.test.mjs": 5 } });
  for (const flag of ["--test-name-pattern=runs", "--test-skip-pattern=other", "--test-only"]) {
    const r = f.run(TEST, undefined, ["--test", flag]);
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /git starts note:/);
  }
  const r = f.run(TEST + 'test("fails", () => { throw new Error("fixture failed"); });', undefined, ["--test"]);
  assert.equal(r.status, 1, r.out);
  assert.doesNotMatch(r.out, /git starts note:/);
});

test("recording lowers and removes at the default but only reports growth by default", (t) => {
  const f = fixture(t, { default: 2, files: { "down.test.mjs": 5, "gone.test.mjs": 4, "up.test.mjs": 3 } });
  for (const [file, n] of [["down", 3], ["gone", 2], ["new", 3], ["up", 5]]) f.write(`${file}.test.mjs`, `git(${n});`);
  const r = f.record();
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /up\.test\.mjs.*5.*record 3/);
  assert.match(r.out, /new\.test\.mjs.*3.*default 2/);
  assert.deepEqual(f.records().files, { "down.test.mjs": 3, "up.test.mjs": 3 });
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
