import { test } from "node:test";
import "./_sandbox-home.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../scripts/foreman_test_map.mjs", import.meta.url));
const dir = "extensions/core-adapter/test";
const direct = `${dir}/direct.test.ts`;
const other = `${dir}/other.test.ts`;
const added = `${dir}/added.test.ts`;
const rig = `${dir}/_rig.ts`;
const mod = "integrations/herdr-app/pi-foreman/model.js";
const modTest = "integrations/herdr-app/pi-foreman/model.test.mjs";
const tests = [direct, other, modTest];
const source = [
  'const nonAscii: string = "🧪é";',
  'export function run(flag: boolean) {',
  '  if (flag) {',
  '    function nested() {',
  '      return "uncalled";',
  '    }',
  '    return nonAscii;',
  '  } else {',
  '    return "untaken";',
  '  }',
  '}',
  '',
].join("\n");

// Stand-in at the queue boundary; the argv starts real Node test processes and the resulting coverage is not mocked.
const runner = `import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import assert from "node:assert/strict";
const args = process.argv.slice(2);
assert.ok(args.includes("extensions/core-adapter/test/*.test.ts"));
assert.equal(process.env.FOREMAN_TEST_DETACH, undefined);
const dir = process.env.NODE_V8_COVERAGE;
assert.ok(dir);
fs.appendFileSync(process.env.COVERAGE_PATH_LOG, dir + "\\n");
const scenario = process.env.SCENARIO;
if (scenario === "fail") process.exit(1);
if (scenario === "dirty") fs.appendFileSync("source.ts", "// dirty\\n");
if (scenario === "head") {
  const git = spawnSync("git", ["commit", "--allow-empty", "-qm", "other HEAD"], { windowsHide: true });
  assert.equal(git.status, 0);
}
const result = spawnSync(process.execPath, ["--test", ...args], { stdio: "inherit", windowsHide: true });
assert.equal(result.status, 0);
if (scenario === "missing" || scenario === "duplicate") {
  for (const file of fs.readdirSync(dir)) {
    const p = path.join(dir, file);
    if (!JSON.parse(fs.readFileSync(p, "utf8")).result.some(({ url }) => url.endsWith("/other.test.ts"))) continue;
    if (scenario === "missing") fs.unlinkSync(p);
    else fs.copyFileSync(p, path.join(dir, "coverage-copy.json"));
    break;
  }
}
if (scenario === "write-error") console.error("ENOSPC: Failed to write file " + path.join(dir, "coverage-123-1234567890123-0.json"));
`;

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-map-test-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "repo");
  const tmp = path.join(root, "tmp");
  const state = path.join(root, "state");
  const coverageLog = path.join(root, "coverage-paths.log");
  const env = { ...process.env, FOREMAN_TEST_LOCK_DIR: state, FOREMAN_TEST_DETACH: "1", COVERAGE_PATH_LOG: coverageLog, TMPDIR: tmp, TMP: tmp, TEMP: tmp };
  delete env.NODE_V8_COVERAGE;
  delete env.NODE_TEST_CONTEXT;
  fs.mkdirSync(tmp);
  const put = (p, value) => {
    const name = path.join(cwd, p);
    fs.mkdirSync(path.dirname(name), { recursive: true });
    fs.writeFileSync(name, value);
  };
  const read = (p) => fs.readFileSync(path.join(cwd, p), "utf8");
  const change = (p, before, after) => {
    const text = read(p);
    assert.ok(text.includes(before));
    put(p, text.replace(before, after));
  };
  const run = (cmd, argv, options = {}) => spawnSync(cmd, argv, { cwd, env, encoding: "utf8", windowsHide: true, ...options });
  const git = (...args) => {
    const r = run("git", args);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  put("package.json", JSON.stringify({ type: "module", scripts: { "test:node": `node scripts/foreman_test_run.mjs "${dir}/*.test.ts" "integrations/herdr-app/pi-foreman/*.test.mjs"` } }));
  put("scripts/foreman_test_run.mjs", runner);
  put("source.ts", source);
  put("child.ts", 'export const mixed = "mixed";\nexport function childOnly() {\n  return "child only";\n}\n');
  put("child-entry.ts", 'import { childOnly } from "./child.ts";\nchildOnly();\n');
  put(rig, 'export const rig = "rig";\n');
  put(direct, 'import { run } from "../../../source.ts";\nimport { mixed } from "../../../child.ts";\nimport { rig } from "./_rig.ts";\nimport { test } from "node:test";\ntest("direct", () => { run(true); void mixed; void rig; });\n');
  put(other, 'import { test } from "node:test";\nimport { spawn } from "node:child_process";\nimport { once } from "node:events";\nimport assert from "node:assert/strict";\ntest("child", async () => {\n  const child = spawn(process.execPath, ["child-entry.ts"], { windowsHide: true });\n  assert.deepEqual(await once(child, "exit"), [0, null]);\n});\n');
  put(mod, 'export const model = "model";\n');
  put(modTest, 'import "./model.js";\n');
  put("tests/installer/example.test.mjs", "// installer\n");
  put("unmapped.txt", "unmapped\n");
  git("init", "-q");
  git("config", "user.name", "Foreman Test");
  git("config", "user.email", "foreman-test@example.invalid");
  git("config", "core.autocrlf", "false");
  git("add", ".");
  git("commit", "-qm", "fixture");
  const head = git("rev-parse", "HEAD");
  const common = fs.realpathSync.native(path.join(cwd, ".git"));
  const key = createHash("sha256").update(process.platform === "win32" ? common.toLowerCase() : common).digest("hex");
  const map = path.join(state, "test-map", `${key}.json`);
  const cli = (verb, options) => run(process.execPath, [script, verb], options);
  const record = () => {
    const r = cli("record");
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.ok(fs.existsSync(map));
    assert.deepEqual(fs.readdirSync(path.dirname(map)), [path.basename(map)]);
    assert.deepEqual(fs.readdirSync(tmp), []);
  };
  const pick = (expected, why, options, total = 3) => {
    const r = cli("pick", options);
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.trimEnd().split(/\r?\n/);
    assert.ok(lines.pop().startsWith(`picked ${expected.length} of ${total}; map ${head} recorded `), r.stdout);
    assert.deepEqual(lines, expected);
    if (why) assert.ok(r.stderr.includes(why), r.stderr);
    else assert.equal(r.stderr, "");
  };
  return { root, tmp, env, put, change, git, map, cli, record, pick, coverageLog };
}

test("records real nested ranges with TS and UTF-16 offsets; picks only executed old-side lines", (t) => {
  const f = fixture(t);
  f.record();
  f.change("source.ts", "return nonAscii", 'return "changed"');
  f.pick([direct]);
  f.put("source.ts", source);
  f.change("source.ts", "uncalled", "changed");
  f.change("source.ts", "untaken", "changed");
  f.pick([]);
});

test("pure insertion uses both adjacent old-side lines", (t) => {
  const f = fixture(t);
  f.record();
  f.change("source.ts", '    return "untaken";', '    // inserted after a covered line\n    return "untaken";');
  f.pick([direct]);
  f.put("source.ts", source);
  f.change("source.ts", '    return nonAscii;', '    // inserted before a covered line\n    return nonAscii;');
  f.pick([direct]);
});

test("changed tracked and new untracked node test files are picked", (t) => {
  const f = fixture(t);
  f.record();
  f.change(direct, '"direct"', '"edited"');
  f.put(added, "// added\n");
  f.pick([added, direct], undefined, undefined, 4);
});

test("a covered adapter rig picks all, but herdr-app production picks its test only", (t) => {
  const f = fixture(t);
  f.record();
  f.change(mod, '"model"', '"edited"');
  f.pick([modTest]);
  f.change(rig, '"rig"', '"edited"');
  f.pick(tests, rig);
});

test("child-only and mixed direct/child hits each pick all, naming the source path", (t) => {
  const f = fixture(t);
  f.record();
  const row = JSON.parse(fs.readFileSync(f.map, "utf8")).files["child.ts"];
  const covers = (intervals, line) => intervals.some(([lo, hi]) => lo <= line && line <= hi);
  assert.ok(covers(row.child, 1) && covers(row.tests[direct], 1));
  assert.ok(covers(row.child, 3) && !covers(row.tests[direct], 3));
  f.change("child.ts", '"child only"', '"changed"');
  f.pick(tests, "child.ts");
  f.change("child.ts", '"changed"', '"child only"');
  f.change("child.ts", '"mixed"', '"changed"');
  f.pick(tests, "child.ts");
});

test("installer and unmapped changes pick all and name their paths", (t) => {
  const f = fixture(t);
  f.record();
  f.put("tests/installer/example.test.mjs", "// edited\n");
  f.pick(tests, "tests/installer/example.test.mjs");
  f.put("unmapped.txt", "edited\n");
  f.pick(tests, "unmapped.txt");
});

test("deletion and rename pick all even for a test path", (t) => {
  const f = fixture(t);
  f.record();
  f.git("rm", "-q", direct);
  f.pick([other, modTest], direct, undefined, 2);
  f.git("restore", "--source=HEAD", "--staged", "--worktree", "--", direct);
  f.git("mv", direct, `${dir}/renamed.test.ts`);
  const r = f.cli("pick");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^picked 3 of 3;/m);
  assert.match(r.stdout, /renamed\.test\.ts/);
  assert.ok(r.stderr.includes(direct));
});

test("missing map exits 2 and gives the record command", (t) => {
  const r = fixture(t).cli("pick");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /node scripts\/foreman_test_map\.mjs record/);
});

for (const [scenario, error] of [
  ["fail", /exited 1/], ["dirty", /changed/], ["head", /changed/],
  ["missing", /missing.*other\.test\.ts/], ["duplicate", /duplicate.*other\.test\.ts/],
  ["write-error", /coverage.*write|write.*coverage/i], ["dirty-start", /dirty/],
]) {
  test(`${scenario} recording preserves the old map and cleans up`, (t) => {
    const f = fixture(t);
    f.record();
    const before = fs.readFileSync(f.map, "utf8");
    if (scenario === "dirty-start") f.put("untracked.txt", "dirty\n");
    const r = f.cli("record", { env: { ...f.env, SCENARIO: scenario } });
    assert.equal(r.status, 1, r.stderr || r.stdout);
    assert.match(r.stderr, error);
    assert.equal(fs.readFileSync(f.map, "utf8"), before);
    assert.deepEqual(fs.readdirSync(path.dirname(f.map)), [path.basename(f.map)]);
    assert.deepEqual(fs.readdirSync(f.tmp), []);
  });
}

test("recordings reuse the same coverage path so a retry can adopt a parked ticket", (t) => {
  const f = fixture(t);
  f.record();
  f.record();
  const paths = fs.readFileSync(f.coverageLog, "utf8").trimEnd().split(/\r?\n/);
  assert.equal(paths.length, 2);
  assert.equal(paths[0], paths[1]);
  assert.equal(fs.existsSync(paths[0]), false);
});

test("record refuses an occupied coverage directory without removing its data", (t) => {
  const f = fixture(t);
  f.record();
  const coverage = fs.readFileSync(f.coverageLog, "utf8").trimEnd();
  fs.mkdirSync(coverage);
  const marker = path.join(coverage, "coverage-active.json");
  fs.writeFileSync(marker, "active");
  const r = f.cli("record");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /another recording owns/);
  assert.equal(fs.readFileSync(marker, "utf8"), "active");
});

test("linked worktrees share the recorded map", (t) => {
  const f = fixture(t);
  f.record();
  const cwd = path.join(f.root, "linked");
  f.git("worktree", "add", "--detach", cwd);
  fs.writeFileSync(path.join(cwd, "source.ts"), source.replace("return nonAscii", 'return "changed"'));
  f.pick([direct], undefined, { cwd });
});
