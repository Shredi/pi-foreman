// The spawn guard of scripts/foreman_test_run.mjs: summing, the summary line, both failure modes (any npm, a titled node process), and the
// counter preload (_spawn-count.mjs) run in a child process.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { leftoverLines, npmCountsByFile, readSpawnCounts, spawnGuardFailures, spawnSummaryLine, sumSpawnCounts, titledFiles } from "../../../scripts/foreman_test_run.mjs";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";
import { posixOnly } from "./_platform.ts";

// `node --import` takes a URL or a bare specifier; a Windows drive path would read as a URL scheme, so pass file URLs.
const HERMETIC = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "_hermetic-env.mjs")).href;
const COUNTER = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "_spawn-count.mjs")).href;

// Env of a counted child: the outer run's wrapper pid, file label, watch and exempt flag are dropped, so only this test's settings reach it.
function countedEnv(dir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra, FOREMAN_SPAWN_COUNT_DIR: dir };
  for (const k of ["FOREMAN_SPAWN_GUARD_EXEMPT", "FOREMAN_TEST_FILE", "FOREMAN_TEST_WRAPPER_PID", "NODE_OPTIONS"]) delete env[k];
  // A plain env object can otherwise carry both Path and PATH on Windows.
  if (process.platform === "win32") {
    for (const k of Object.keys(env)) if (k.toUpperCase() === "PATH") delete env[k];
    env.PATH = extra.PATH ?? process.env.PATH;
  }
  return env;
}

test("sumSpawnCounts adds the per-process counts by kind; unknown kinds and bad numbers are handled", () => {
  const t = sumSpawnCounts([{ git: 2, python: 1 }, { git: 1, npm: 3, node: 4 }, { zsh: 5, git: -1, node: 1.5 }, null, {}]);
  assert.deepEqual(t, { git: 3, python: 1, node: 4, npm: 3, other: 5, total: 16 });
  assert.deepEqual(sumSpawnCounts([]), { git: 0, python: 0, node: 0, npm: 0, other: 0, total: 0 });
});

test("spawnSummaryLine names every kind", () => {
  assert.equal(spawnSummaryLine({ git: 3, python: 1, node: 4, npm: 0, other: 2, total: 10 }), "child processes: 10 (git 3, python 1, node 4, npm 0, other 2)");
});

test("spawnGuardFailures: a passed run with any npm fails", () => {
  const f = spawnGuardFailures(0, { git: 0, python: 0, node: 0, npm: 1, other: 0, total: 1 });
  assert.equal(f.length, 1);
  assert.match(f[0], /started npm 1 time/);
});

test("spawnGuardFailures: a large total passes; there is no limit on the count", () => {
  assert.deepEqual(spawnGuardFailures(0, { git: 90000, python: 0, node: 0, npm: 0, other: 0, total: 90000 }), []);
});

test("spawnGuardFailures: a titled record fails a passed run and names its file", () => {
  const t = { git: 0, python: 0, node: 0, npm: 0, other: 0, total: 0 };
  const f = spawnGuardFailures(0, t, [], titledFiles([{ titled: true, file: "a.test.ts" }, { titled: true, file: "b.test.ts" }, { git: 1 }]));
  assert.equal(f.length, 3);
  assert.match(f[0], /2 file\(s\) with a node process that changed its process title/);
  assert.equal(f[1], "  titled node process in a.test.ts");
  assert.equal(f[2], "  titled node process in b.test.ts");
});

test("spawnGuardFailures: a failed run returns no reasons; npm and titled can fire together; leftovers never add one", () => {
  const t = { git: 9, python: 0, node: 0, npm: 2, other: 0, total: 11 };
  assert.deepEqual(spawnGuardFailures(1, t, [], ["a.test.ts"]), []);
  assert.equal(spawnGuardFailures(0, t, [], ["a.test.ts"]).length, 3);
  const clean = { git: 1, python: 0, node: 0, npm: 0, other: 0, total: 1 };
  assert.deepEqual(spawnGuardFailures(0, clean, [], titledFiles([{ file: "a.test.ts", leftovers: ["other"] }])), []);
});

test("sumSpawnCounts ignores the titled, leftovers and file fields", () => {
  assert.deepEqual(sumSpawnCounts([{ titled: true, file: "a.test.ts" }, { file: "b.test.ts", git: 1, leftovers: ["other", "git"] }]), { git: 1, python: 0, node: 0, npm: 0, other: 0, total: 1 });
});

test("leftoverLines: none gives no lines; one file and several kinds are counted per file", () => {
  assert.deepEqual(leftoverLines([{ file: "a.test.ts", git: 2 }, null, { file: "b.test.ts", leftovers: [] }]), []);
  assert.deepEqual(leftoverLines([{ file: "a.test.ts", leftovers: ["other"] }]), ["warning: child processes still running when a test process ended:", "  a.test.ts: 1 (other)"]);
  const lines = leftoverLines([
    { file: "b.test.ts", leftovers: ["node", "other"] },
    { file: "a.test.ts", leftovers: ["other", "other"] },
    { file: "b.test.ts", leftovers: ["git"] },
  ]);
  assert.deepEqual(lines.slice(1), ["  a.test.ts: 2 (other)", "  b.test.ts: 3 (git, node, other)"]);
});

test("sumSpawnCounts ignores the file label of a count file, so a file-labelled record sums like the older shape", () => {
  assert.deepEqual(sumSpawnCounts([{ file: "a.test.ts", git: 2, npm: 1 }]), { git: 2, python: 0, node: 0, npm: 1, other: 0, total: 3 });
});

test("npmCountsByFile lists the npm starts per file, largest first; older records count as no file; zero and bad counts are left out", () => {
  const records = [
    { file: "b.test.ts", npm: 1, git: 4 },
    { file: "a.test.ts", npm: 2 },
    { file: "c.test.ts", npm: 0, git: 3 },
    { npm: 3, git: 1 },
    { file: "d.test.ts", npm: -1 },
    null,
  ];
  assert.deepEqual(npmCountsByFile(records), [["(no file)", 3], ["a.test.ts", 2], ["b.test.ts", 1]]);
  assert.deepEqual(npmCountsByFile([{ git: 2 }]), []);
});

test("spawnGuardFailures names each file with its npm starts under the npm failure; without the list it stays one line", () => {
  const t = { git: 0, python: 0, node: 0, npm: 3, other: 0, total: 3 };
  const f = spawnGuardFailures(0, t, [["a.test.ts", 2], ["b.test.ts", 1]]);
  assert.equal(f.length, 3);
  assert.match(f[0], /started npm 3 time/);
  assert.equal(f[1], "  npm 2 in a.test.ts");
  assert.equal(f[2], "  npm 1 in b.test.ts");
  assert.equal(spawnGuardFailures(0, t).length, 1);
});

test("the counter preload labels each count file with its script: relative to the cwd, the basename outside it, '-' for -e", () => {
  const dir = mkTestTmp("pf-spawn-label-");
  const outside = mkTestTmp("pf-spawn-outside-");
  try {
    fs.writeFileSync(path.join(dir, "probe-label.mjs"), "export {};\n");
    fs.writeFileSync(path.join(outside, "probe-outside.mjs"), "export {};\n");
    const env = countedEnv(dir);
    const runs = [
      ["probe-label.mjs"],
      [path.join(outside, "probe-outside.mjs")],
      ["-e", "0"],
    ];
    for (const args of runs) {
      const r = spawnSync(process.execPath, ["--import", COUNTER, ...args], { cwd: dir, env, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
    }
    assert.deepEqual(readSpawnCounts(dir).map((c) => c.file).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), ["-", "probe-label.mjs", "probe-outside.mjs"]);
  } finally {
    rmTestTmp(dir);
    rmTestTmp(outside);
  }
});

function npmCountOf(code: string): number {
  const dir = mkTestTmp("pf-spawn-npm-");
  try {
    const env = countedEnv(dir);
    const r = spawnSync(process.execPath, ["--import", HERMETIC, "-e", code], { env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readdirSync(dir).length, 1);
    return sumSpawnCounts(readSpawnCounts(dir)).npm;
  } finally {
    rmTestTmp(dir);
  }
}

function npmProbeEnv(dir: string, extra: NodeJS.ProcessEnv = {}) {
  const bin = path.join(dir, "bin");
  const cwd = path.join(dir, "cwd");
  const counts = path.join(dir, "counts");
  for (const d of [bin, cwd, counts]) fs.mkdirSync(d);
  const log = path.join(dir, "fallback.log");
  const npm = path.join(bin, "npm");
  fs.writeFileSync(npm, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$FOREMAN_NPM_PROBE_LOG"\nexit 1\n', { mode: 0o755 });
  const env = countedEnv(counts, { ...extra, PATH: bin, FOREMAN_TEST_REAL_NPM: npm, FOREMAN_NPM_PROBE_LOG: log });
  return { cwd, env, counts, log };
}

test("the adapter preload handles a temp path containing the PATH delimiter", () => {
  const dir = mkTestTmp("pf-fake-npm-delimiter-");
  try {
    const tmp = path.join(dir, `bad${path.delimiter}tmp`);
    fs.mkdirSync(tmp);
    const { cwd, env, log } = npmProbeEnv(dir, { FOREMAN_TEST_TMP_ROOT: dir });
    // os.tmpdir() reads TEMP on Windows and TMPDIR on POSIX. Avoid case-insensitive duplicates on Windows.
    for (const k of Object.keys(env)) if (["TMPDIR", "TEMP", "TMP"].includes(k.toUpperCase())) delete env[k];
    Object.assign(env, { TMPDIR: tmp, TEMP: tmp, TMP: tmp });
    const code = 'console.log(JSON.stringify({ tmp: require("node:os").tmpdir(), path: process.env.PATH }))';
    const r = spawnSync(process.execPath, ["--import", HERMETIC, "-e", code], { cwd, env, encoding: "utf8" });
    if (process.platform === "win32") {
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), { tmp, path: env.PATH });
    } else {
      assert.notEqual(r.status, 0, r.stdout + r.stderr);
      assert.equal(r.stdout, "");
      assert.match(r.stderr, /PATH delimiter.*use a temp directory without/i);
      assert.ok(r.stderr.includes(JSON.stringify(path.delimiter)));
    }
    assert.deepEqual(fs.readdirSync(tmp), []);
    assert.equal(fs.existsSync(log), false);
  } finally {
    rmTestTmp(dir);
  }
});

test("an npm started through a shell is counted from the fake npm log", { skip: posixOnly }, () => {
  const dir = mkTestTmp("pf-fake-npm-ci-");
  try {
    const { cwd, env, counts, log: fallbackLog } = npmProbeEnv(dir);
    const code = `const { spawnSync } = require("node:child_process"), fs = require("node:fs");
const viaShell = spawnSync("/bin/sh", ["-c", "npm root -g"], { encoding: "utf8" });
const ci = spawnSync("npm", ["ci"], { encoding: "utf8" });
const other = spawnSync("npm", ["--version"], { encoding: "utf8" });
console.log(JSON.stringify({ viaShell, ci, other, log: fs.readFileSync(process.env.FOREMAN_FAKE_NPM_LOG, "utf8") }));`;
    const r = spawnSync(process.execPath, ["--import", HERMETIC, "-e", code], { cwd, env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const { viaShell, ci, other, log } = JSON.parse(r.stdout);
    assert.equal(viaShell.status, 1);
    assert.equal(viaShell.stderr, "");
    assert.equal(ci.status, 1);
    assert.match(ci.stderr, /node_modules is missing or older than package-lock\.json \(for example after a merge\).*If node_modules is a symlink or junction, remove the link \(not its target\) first\. Run `npm ci` in this worktree, then run the tests again/is);
    assert.equal(other.status, 1);
    assert.equal(other.stderr, "");
    assert.equal(log, "root -g\nci\n--version\n");
    assert.equal(sumSpawnCounts(readSpawnCounts(counts)).npm, 3);
    assert.equal(fs.existsSync(fallbackLog), false);
  } finally {
    rmTestTmp(dir);
  }
});

test("the adapter preload preserves quoted temp paths in its fake commands", () => {
  const dir = mkTestTmp("pf-fake-quoted-");
  try {
    const win = process.platform === "win32";
    const tmp = path.join(dir, win ? "tmp with ' quote" : "tmp with ' \" $HOME `tick` \\ quotes");
    fs.mkdirSync(tmp);
    const { cwd, env, log: fallbackLog } = npmProbeEnv(dir, { FOREMAN_TEST_TMP_ROOT: dir });
    for (const k of Object.keys(env)) if (["TMPDIR", "TEMP", "TMP"].includes(k.toUpperCase())) delete env[k];
    Object.assign(env, { TMPDIR: tmp, TEMP: tmp, TMP: tmp });
    // The adapter does not install these stand-ins on Windows; check that it leaves PATH alone there.
    const code = win ? 'console.log(JSON.stringify({ tmp: require("node:os").tmpdir(), path: process.env.PATH }))' : `
const { spawnSync } = require("node:child_process"), fs = require("node:fs");
const run = (cmd, ...args) => spawnSync(cmd, args, { encoding: "utf8" });
console.log(JSON.stringify({
  gh: run("gh", "pr", "list"), ci: run("npm", "ci"), npx: run("npx", "--version"),
  ghLog: fs.readFileSync(process.env.FOREMAN_FAKE_GH_LOG, "utf8"),
  npmLog: fs.readFileSync(process.env.FOREMAN_FAKE_NPM_LOG, "utf8"),
}));`;
    const r = spawnSync(process.execPath, ["--import", HERMETIC, "-e", code], { cwd, env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const seen = JSON.parse(r.stdout);
    if (win) {
      assert.deepEqual(seen, { tmp, path: env.PATH });
    } else {
      const results = [seen.gh, seen.ci, seen.npx];
      assert.deepEqual(results.map((result) => result.status), [1, 1, 1], results.map((result) => result.stderr).join("\n"));
      assert.equal(seen.ghLog, "pr list\n");
      assert.equal(seen.npmLog, "ci\nnpx --version\n");
      assert.match(seen.ci.stderr, /remove the link \(not its target\) first\. Run `npm ci` in this worktree, then run the tests again\./);
    }
    assert.equal(fs.existsSync(fallbackLog), false);
  } finally {
    rmTestTmp(dir);
  }
});

test("an npx started through a shell is counted from the fake npm log", { skip: posixOnly }, () => {
  const n = npmCountOf(`require("node:child_process").spawnSync("sh", ["-c", "npx -v"]);`);
  assert.ok(n >= 1, `npm count ${n}`);
});

test("npx counts as npm, through the fake npx on PATH", { skip: posixOnly }, () => {
  const dir = mkTestTmp("pf-spawn-npx-");
  try {
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "npx"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const env = countedEnv(dir, { PATH: `${bin}${path.delimiter}${process.env.PATH}` });
    const code = `require("node:child_process").spawnSync("npx", ["--version"]);`;
    const r = spawnSync(process.execPath, ["--import", COUNTER, "-e", code], { env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(sumSpawnCounts(readSpawnCounts(dir)).npm, 1);
  } finally {
    rmTestTmp(dir);
  }
});

test("a direct npm spawn that hits the fake counts once", { skip: posixOnly }, () => {
  assert.equal(npmCountOf(`require("node:child_process").spawnSync("npm", ["root", "-g"]);`), 1);
});

// The repeat check of _spawn-count.mjs, in a child process with a small test file.
const COUNTER_IMPORT = `import { allowSpawnRepeats } from ${JSON.stringify(COUNTER)};`;
const CP_IMPORT = `import cp from "node:child_process";`;
/** `n` starts of a cheap command (real unless runScript replays them). */
const starts = (n: number, options = "{}"): string => `for (let i = 0; i < ${n}; i++) { const r = cp.spawnSync("git", ["--version"], ${options}); if (r.status !== 0) throw r.error ?? new Error(String(r.stderr)); }`;

/** Runs `code` under the repeat check. The fixture preload, not the counter's attempt tally, reports real nested starts. */
function runScript(code: string, { name = "small.test.mjs", runner = false, env = {}, replay = false }: { name?: string; runner?: boolean; env?: NodeJS.ProcessEnv; replay?: boolean } = {}) {
  const dir = mkTestTmp("pf-spawn-repeat-");
  try {
    fs.writeFileSync(path.join(dir, name), [CP_IMPORT, code].join("\n"));
    const full = { ...countedEnv(dir), ...env };
    delete full.FOREMAN_SPAWN_COUNT_DIR;
    delete full.NODE_TEST_CONTEXT; // else a nested `node --test` reports to the outer runner
    const countDir = process.env.FOREMAN_SPAWN_COUNT_DIR;
    const fixture = new URL("./_spawn-repeat-fixture.mjs", import.meta.url);
    if (replay) fixture.searchParams.set("replay", "1");
    if (countDir) fixture.searchParams.set("countDir", countDir);
    const preloads = replay || countDir ? ["--import", fixture.href] : [];
    const r = spawnSync(process.execPath, [...preloads, "--import", COUNTER, ...(runner ? ["--test"] : []), name], { cwd: dir, env: full, encoding: "utf8" });
    return { status: r.status, out: r.stdout + r.stderr, dir };
  } finally {
    rmTestTmp(dir);
  }
}

test("repeat check: 151 identical starts fail a test file, without a count directory, and name the file, the command, the folder and both ways out", () => {
  const r = runScript(starts(151));
  assert.equal(r.status, 1, r.out);
  for (const part of ["small.test.mjs", "151 times", "git --version", path.basename(r.dir), "once per file", 'allowSpawnRepeats("<reason>")']) assert.ok(r.out.includes(part), `${part} in: ${r.out}`);
});

test("repeat check: 150 identical starts pass", () => {
  const r = runScript(starts(150));
  assert.equal(r.status, 0, r.out);
  assert.equal(r.out, "");
});

test("repeat fixtures report only real starts to the outer count directory", () => {
  const dir = mkTestTmp("pf-spawn-real-count-");
  const previous = process.env.FOREMAN_SPAWN_COUNT_DIR;
  try {
    process.env.FOREMAN_SPAWN_COUNT_DIR = dir;
    const r = runScript([
      starts(4),
      `cp.execFileSync(process.execPath, ["--version"]);`,
      `cp.spawnSync("./pf-no-such-command");`,
    ].join("\n"), { replay: true });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(sumSpawnCounts(readSpawnCounts(dir)), { git: 1, python: 0, node: 1, npm: 0, other: 0, total: 2 });
  } finally {
    if (previous === undefined) delete process.env.FOREMAN_SPAWN_COUNT_DIR;
    else process.env.FOREMAN_SPAWN_COUNT_DIR = previous;
    rmTestTmp(dir);
  }
});

test("F3: 150 starts with a Buffer cwd pass; 151 fail", () => {
  const options = "{ cwd: Buffer.from(process.cwd()) }";
  const ok = runScript(starts(150, options), { replay: true });
  assert.equal(ok.status, 0, ok.out);
  assert.equal(ok.out, "");
  const over = runScript(starts(151, options), { replay: true });
  assert.equal(over.status, 1, over.out);
  assert.match(over.out, /151 times/);
});

test("F3: string, URL, Buffer and omitted cwd share the repeat count", () => {
  const r = runScript([
    'import { pathToFileURL } from "node:url";',
    "const cwd = process.cwd();",
    starts(38, "{ cwd }"), starts(38, "{ cwd: pathToFileURL(cwd) }"), starts(38, "{ cwd: Buffer.from(cwd) }"), starts(37),
  ].join("\n"), { replay: true });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /151 times/);
});

test("F3: sync and async starts share string and non-string args", () => {
  const r = runScript([
    'import assert from "node:assert/strict";',
    'for (let i = 0; i < 74; i++) assert.equal(cp.spawnSync(process.execPath, ["-e", 0n]).status, 0);',
    'for (let i = 0; i < 75; i++) assert.equal(cp.spawnSync(process.execPath, ["-e", "0"]).status, 0);',
    'for (let i = 0; i < 2; i++) await new Promise((resolve, reject) => cp.spawn(process.execPath, ["-e", 0], { stdio: "ignore" }).on("error", reject).on("close", resolve));',
  ].join("\n"), { replay: true });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /151 times/);
});

test("F3: a successful start with an unnameable cwd still counts", () => {
  const r = runScript(starts(151, "{ get cwd() { return process.cwd(); } }"), { replay: true });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /151 times/);
  assert.match(r.out, /<unknown cwd>/);
});

test("repeat check: a long command is cut to 200 characters", () => {
  const r = runScript(`for (let i = 0; i < 151; i++) cp.spawnSync("git", ["--version", "y".repeat(5000)]);`, { replay: true });
  assert.equal(r.status, 1);
  assert.ok(r.out.includes("y".repeat(150)) && !r.out.includes("y".repeat(201)), r.out);
});

test("repeat check: a reason lifts it, also when another instance of the module holds it; an empty reason throws", () => {
  const ok = runScript(`${COUNTER_IMPORT}\nallowSpawnRepeats("each line needs its own start");\n${starts(151)}`, { replay: true });
  assert.equal(ok.status, 0, ok.out);
  const second = runScript(`import { allowSpawnRepeats } from ${JSON.stringify(`${COUNTER}?second`)};\nallowSpawnRepeats("each line needs its own start");\n${starts(151)}`, { replay: true });
  assert.equal(second.status, 0, second.out);
  for (const empty of [`""`, `"  "`, ""]) {
    const r = runScript(`${COUNTER_IMPORT}\nallowSpawnRepeats(${empty});`);
    assert.equal(r.status, 1);
    assert.match(r.out, /allowSpawnRepeats needs a reason/);
  }
});

test("repeat check: starts in different folders are different commands", () => {
  const r = runScript(`import fs from "node:fs";\nfs.mkdirSync("a");\nfs.mkdirSync("b");\n${starts(100, `{ cwd: "a" }`)}\n${starts(100, `{ cwd: "b" }`)}`, { replay: true });
  assert.equal(r.status, 0, r.out);
});

test("repeat check: a script that is no test file is not failed; every test file ending is", () => {
  assert.equal(runScript(starts(151), { name: "fuzz.mjs", replay: true }).status, 0);
  for (const name of ["a.test.ts", "a.test.mts", "a.test.js"]) assert.equal(runScript(starts(151), { name, replay: true, env: { NODE_NO_WARNINGS: "1" } }).status, 1, name);
});

test("repeat check: execFile, spawn, spawnSync and execFileSync of one command share one count, whatever the spelling of the folder or the program", () => {
  const code = [
    `import { pathToFileURL } from "node:url";`,
    `import path from "node:path";`,
    `const cwd = process.cwd(), argv = ["--version"], node = path.basename(process.execPath);`,
    `process.env.PATH = path.dirname(process.execPath) + path.delimiter + process.env.PATH;`,
    `for (let i = 0; i < 2; i++) {`,
    `  await new Promise((resolve, reject) => cp.execFile(node, argv, (e) => e ? reject(e) : resolve()));`,
    `  await new Promise((resolve, reject) => cp.spawn(node, argv, { cwd, stdio: "ignore" }).on("error", reject).on("close", resolve));`,
    `}`,
    `for (let i = 0; i < 78; i++) {`,
    `  cp.spawnSync(node, argv, { cwd: pathToFileURL(cwd) });`,
    `  cp.execFileSync(process.execPath, argv);`,
    `}`,
  ].join("\n");
  const r = runScript(code, { replay: true });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /160 times/);
  const bare = runScript([
    `for (let i = 0; i < 158; i++) cp.spawnSync(process.execPath, { cwd: "." });`,
    `for (let i = 0; i < 2; i++) await new Promise((resolve, reject) => { const child = cp.spawn(process.execPath).on("error", reject).on("close", resolve); child.stdin.end(); });`,
  ].join("\n"), { replay: true });
  assert.match(bare.out, /160 times/, "a call without args");
});

test("repeat check: execSync counts per command string; an exempt call is not counted", () => {
  const shell = runScript(`for (let i = 0; i < 151; i++) cp.execSync("exit 0");`, { replay: true });
  assert.equal(shell.status, 1, shell.out);
  assert.match(shell.out, /exit 0/);
  const exempt = runScript(starts(151), { replay: true, env: { FOREMAN_SPAWN_GUARD_EXEMPT: "1" } });
  assert.equal(exempt.status, 0, "FOREMAN_SPAWN_GUARD_EXEMPT=1 skips the count");
});

test("repeat check: another exit code is kept", () => {
  const exited = runScript(`${starts(151)}\nprocess.exit(3);`, { replay: true });
  assert.equal(exited.status, 3);
  assert.match(exited.out, /151 times/);
  assert.equal(runScript(`${starts(151)}\nprocess.exitCode = 4;`, { replay: true }).status, 4);
});

test("repeat check: a passing test file fails through node --test, with the hint in the output", () => {
  const body = (n: number): string => `import { test } from "node:test";\ntest("passes", () => { ${starts(n)} });`;
  const r = runScript(body(151), { runner: true, replay: true });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /allowSpawnRepeats/);
  const ok = runScript(body(150), { runner: true, replay: true });
  assert.equal(ok.status, 0, ok.out);
});

const rejectedCalls = [
  ["spawn", `cp.spawn(file, [], mode === "refused" ? { stdio: {} } : {}).on("error", reject);`, "ERR_INVALID_ARG_VALUE"],
  ["execFile", `cp.execFile(file, [], mode === "refused" ? { timeout: -1 } : {}, reject);`, "ERR_OUT_OF_RANGE"],
  ["spawnSync", `reject(cp.spawnSync(file, [], mode === "refused" ? { timeout: -1 } : {}).error);`, "ERR_OUT_OF_RANGE"],
  ["execFileSync", `cp.execFileSync(file, [], mode === "refused" ? { timeout: -1 } : {});`, "ERR_OUT_OF_RANGE"],
  ["execSync", `cp.execSync("exit 0", mode === "refused" ? { timeout: -1 } : { shell: file });`, "ERR_OUT_OF_RANGE"],
] as const;
for (const [kind, call, invalidCode] of rejectedCalls) {
  for (const mode of ["refused", "ENOENT"]) {
    test(`revision 6: 151 ${mode} calls to ${kind} do not count as repeats`, () => {
      const code = [
        `import assert from "node:assert/strict";`,
        `const mode = ${JSON.stringify(mode)}, file = mode === "refused" ? process.execPath : ${JSON.stringify(path.join(".", "pf-no-such-command"))};`,
        `let rejected = 0;`,
        `const expected = mode === "refused" ? ${JSON.stringify(invalidCode)} : "ENOENT";`,
        `const reject = (error) => { assert.equal(error?.code, expected); rejected++; };`,
        `for (let i = 0; i < 151; i++) { try { ${call} } catch (e) { reject(e); } }`,
        `process.on("beforeExit", () => assert.equal(rejected, 151));`,
      ].join("\n");
      const r = runScript(code);
      assert.equal(r.status, 0, r.out);
      assert.doesNotMatch(r.out, /spawn repeats/);
    });
  }
}

test("revision 6: a started process that times out or exits non-zero still counts", () => {
  const timedOut = runScript(`for (let i = 0; i < 151; i++) { try { cp.execFileSync(process.execPath, ["-e", "setTimeout(() => {}, 1000)"], { timeout: 1 }); } catch (e) { if (e.code !== "ETIMEDOUT") throw e; } }`, { replay: true });
  assert.equal(timedOut.status, 1, timedOut.out);
  assert.match(timedOut.out, /151 times/);
  const failed = runScript(`for (let i = 0; i < 151; i++) { try { cp.execSync("exit 2"); } catch (e) { if (e.status !== 2) throw e; } }`, { replay: true });
  assert.equal(failed.status, 1, failed.out);
  assert.match(failed.out, /151 times/);
});

test("the counter preload writes per-kind counts on exit and skips exempt spawns", () => {
  const dir = mkTestTmp("pf-spawn-count-");
  try {
    const code = [
      `const cp = require("node:child_process");`,
      `cp.spawnSync(process.execPath, ["-e", "0"]);`,
      `cp.execFileSync(process.execPath, ["-e", "0"]);`,
      `cp.spawnSync("git", ["--version"]);`,
      `cp.spawnSync("npm-does-not-exist-pf", ["x"]);`,
      `process.env.FOREMAN_SPAWN_GUARD_EXEMPT = "1";`,
      `cp.spawnSync(process.execPath, ["-e", "0"]);`,
    ].join("\n");
    const env = countedEnv(dir);
    const r = spawnSync(process.execPath, ["--import", COUNTER, "-e", code], { env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readdirSync(dir).length, 1);
    assert.deepEqual(sumSpawnCounts(readSpawnCounts(dir)), { git: 1, python: 0, node: 2, npm: 0, other: 1, total: 4 });
  } finally {
    rmTestTmp(dir);
  }
});
