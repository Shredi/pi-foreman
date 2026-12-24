import assert from "node:assert/strict";
import cp, { execFile, execFileSync, spawnSync, type ExecFileException } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { fixedGitNoRepo } from "./_fixed-git.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const helper = new URL("./_fixed-git.ts", import.meta.url).href;
const counter = new URL("./_spawn-count.mjs", import.meta.url).href;
const checkout = fs.realpathSync.native(fileURLToPath(new URL("../../../", import.meta.url)));
const gitEnv = { ...process.env, LC_ALL: "C" };
for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) Reflect.deleteProperty(gitEnv, key);
const top = ["rev-parse", "--show-toplevel"];
const diff = ["diff", "--no-color", "--no-ext-diff", "--unified=0", "-M", "HEAD", "--"];
const questions = [
  top, [...top, "--git-path", "index"], ["rev-parse", "--show-superproject-working-tree"], ["rev-parse", "--git-common-dir"],
  ["rev-parse", "-q", "--verify", "HEAD"], ["rev-parse", "--verify", "-q", "refs/heads/topic"], ["rev-parse", "--verify", "--quiet", "@{upstream}"],
  ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "HEAD"], ["symbolic-ref", "--short", "-q", "HEAD"],
  ["remote"], ["remote", "-v"], ["remote", "get-url", "a b"], ["worktree", "list", "--porcelain"],
  ["ls-files", "-z"], ["ls-files", "--others", "--exclude-standard", "-z"], ["ls-files", "--error-unmatch", "--", "-a b"],
  ["ls-files", "-s", "-v", "-z", "--", "a b", "--help"], ["check-ignore", "-q", "--", "a b", "second"],
  ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=no", "--ignore-submodules=all", "--", "--help"], diff,
];
const noRepo = /not a git repository/i;

// The contract compares only the stable words of stderr. Buffer/string/null are checked separately from the wording.
function stderrShape(value: string | Buffer | null) {
  return value == null ? null : [typeof value, noRepo.test(String(value)), String(value).length === 0];
}

const plain = fs.realpathSync.native(mkTestTmp("pf-fixed-git-"));
const emptyGit = path.join(plain, "empty git");
const missing = path.join(plain, "missing");
fs.mkdirSync(path.join(emptyGit, ".git"), { recursive: true });
const noHead = path.join(plain, "no HEAD");
const common = path.join(plain, "common");
for (const name of ["objects", "refs"]) fs.mkdirSync(path.join(noHead, name), { recursive: true });
fs.mkdirSync(common);
const initCommon = spawnSync("git", ["init", "--bare", "--quiet"], { cwd: common, env: gitEnv, encoding: "utf8" });
assert.equal(initCommon.status, 0, initCommon.stderr);
fs.writeFileSync(path.join(noHead, "commondir"), "../common\n");
after(() => rmTestTmp(plain));

const proto = cp.ChildProcess.prototype as cp.ChildProcess & { spawn: unknown };
const originals = { execFile, execFileSync, spawnSync, spawn: proto.spawn, custom: promisify(execFile) };

function syncShape(r: ReturnType<typeof spawnSync>) {
  return {
    status: r.status, signal: r.signal, stdout: r.stdout, stderr: stderrShape(r.stderr),
    output: [r.output?.[0], r.output?.[1], stderrShape(r.output?.[2])],
    error: (r.error as NodeJS.ErrnoException | undefined)?.code,
    hasPid: typeof r.pid === "number" && r.pid > 0,
  };
}

function execSyncShape(args: string[], encoding?: "utf8") {
  try {
    execFileSync("git", args, { cwd: plain, env: gitEnv, encoding, stdio: ["ignore", "pipe", encoding ? "ignore" : "pipe"] });
    assert.fail("git should fail");
  } catch (error) {
    const e = error as Error & ReturnType<typeof spawnSync>;
    assert.ok(e.message.startsWith(`Command failed: git ${args.join(" ")}`), e.message);
    return syncShape(e);
  }
}

function asyncShape(e: ExecFileException, stdout: string | Buffer, stderr: string | Buffer, args: string[]) {
  assert.ok(e.message.startsWith(`Command failed: git ${args.join(" ")}\n`), e.message);
  assert.match(e.message, noRepo);
  return { code: e.code, killed: e.killed, signal: e.signal, cmd: e.cmd, stdout, stderr: stderrShape(stderr) };
}

async function execShape(args: string[], encoding: "utf8" | "buffer") {
  let returned = false;
  const result = new Promise((resolve, reject) => {
    execFile("git", args, { cwd: plain, env: gitEnv, encoding }, (e, stdout, stderr) => {
      try {
        assert.ok(returned, "execFile callback ran synchronously");
        assert.ok(e);
        resolve(asyncShape(e, stdout, stderr, args));
      } catch (error) {
        reject(error instanceof Error ? error : new Error("execFile callback failed", { cause: error }));
      }
    });
  });
  returned = true;
  return result;
}

async function promiseShape(args: string[], encoding: "utf8" | "buffer") {
  try {
    const pending = promisify(execFile)("git", args, { cwd: plain, env: gitEnv, encoding });
    assert.ok(pending.child instanceof cp.ChildProcess);
    await pending;
    assert.fail("git should fail");
  } catch (error) {
    const e = error as ExecFileException & { stdout: string | Buffer; stderr: string | Buffer };
    return asyncShape(e, e.stdout, e.stderr, args);
  }
}

// Collect the real answers first, before installing the declared answers or replacing any named imports.
const variants = [[], ["-c", "core.quotepath=off"], ["-c", "core.fsmonitor=false"]];
const realAnswers = [plain, emptyGit, noHead, missing].flatMap((cwd) => variants.flatMap((prefix) => questions.map((question) => {
  const args = [...prefix, ...question];
  const options = { cwd, env: gitEnv, encoding: "utf8" as const };
  const real = spawnSync("git", args, options);
  if (cwd === missing) assert.equal((real.error as NodeJS.ErrnoException)?.code, "ENOENT");
  else {
    assert.equal(real.status, question === diff ? 129 : 128, JSON.stringify(args));
    assert.match(real.stderr, noRepo);
  }
  return { args, options, real: syncShape(real) };
})));
const realShapes = await Promise.all([top, diff].map(async (args) => ({
  args,
  syncBuffer: execSyncShape(args),
  syncIgnored: execSyncShape(args, "utf8"),
  spawnBuffer: syncShape(spawnSync("git", args, { cwd: plain, env: gitEnv })),
  spawnIgnored: syncShape(spawnSync("git", args, { cwd: plain, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })),
  asyncString: await execShape(args, "utf8"),
  asyncBuffer: await execShape(args, "buffer"),
  promiseString: await promiseShape(args, "utf8"),
  promiseBuffer: await promiseShape(args, "buffer"),
})));
const realCheckout = spawnSync("git", ["rev-parse", "HEAD"], { cwd: checkout, env: gitEnv, encoding: "utf8" });

fixedGitNoRepo();
assert.notEqual(execFile, originals.execFile);
assert.notEqual(execFileSync, originals.execFileSync);
assert.notEqual(spawnSync, originals.spawnSync);
assert.notEqual(proto.spawn, originals.spawn);
assert.notEqual(promisify(execFile), originals.custom);
after(() => {
  assert.equal(execFile, originals.execFile);
  assert.equal(execFileSync, originals.execFileSync);
  assert.equal(spawnSync, originals.spawnSync);
  assert.equal(proto.spawn, originals.spawn);
  assert.equal(promisify(execFile), originals.custom);
});

test("fixed git matches real git's complete question table in plain, empty .git, no HEAD, and missing folders", () => {
  for (const { args, options, real } of realAnswers) {
    assert.deepEqual(syncShape(spawnSync("git", args, options)), real, JSON.stringify([args, options.cwd]));
  }
});

test("fixed git matches real sync, callback and promisified result shapes", async () => {
  for (const real of realShapes) {
    const { args } = real;
    assert.deepEqual(execSyncShape(args), real.syncBuffer);
    assert.deepEqual(execSyncShape(args, "utf8"), real.syncIgnored);
    assert.deepEqual(syncShape(spawnSync("git", args, { cwd: plain, env: gitEnv })), real.spawnBuffer);
    assert.deepEqual(syncShape(spawnSync("git", args, { cwd: plain, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })), real.spawnIgnored);
    assert.deepEqual(await execShape(args, "utf8"), real.asyncString);
    assert.deepEqual(await execShape(args, "buffer"), real.asyncBuffer);
    assert.deepEqual(await promiseShape(args, "utf8"), real.promiseString);
    assert.deepEqual(await promiseShape(args, "buffer"), real.promiseBuffer);
  }
});

test("fixed git resolves Buffer and URL cwd, default cwd, and successive -C; checkout and non-git stay real", () => {
  for (const cwd of [Buffer.from(plain), pathToFileURL(plain)]) {
    const args = ["-C", path.basename(emptyGit), "-c", "core.fsmonitor=false", "-C", "..", ...top];
    // Node's types omit Buffer cwd, but libuv accepts it for spawnSync.
    const r = spawnSync("git", args, { cwd: cwd as URL, env: gitEnv, encoding: "utf8" });
    assert.equal(r.status, 128);
    assert.match(r.stderr, noRepo);
  }
  assert.equal(spawnSync("git", ["-C", plain, ...top], { env: gitEnv }).status, 128);
  const checkoutArgs = ["-C", checkout, "rev-parse", "HEAD"];
  const actual = spawnSync("git", checkoutArgs, { cwd: plain, env: gitEnv, encoding: "utf8" });
  assert.equal(realCheckout.status, 0, realCheckout.stderr);
  assert.equal(actual.status, 0, actual.stderr);
  assert.equal(actual.stdout, realCheckout.stdout);
  assert.equal(execFileSync(process.execPath, ["-e", 'process.stdout.write("real child")'], { encoding: "utf8" }), "real child");
});
const loudCases = [
  { name: "unknown subcommand", args: ["unknown-subcommand"], reason: "unknown git arguments" },
  { name: "diff a b", args: ["diff", "a", "b"], setup: "files", reason: "unknown git arguments" },
  { name: "rev-parse --resolve-git-dir", args: ["rev-parse", "--resolve-git-dir", "repo/.git"], setup: "nested", reason: "unknown git arguments" },
  { name: "diff --no-index", args: ["diff", "--no-index", "a", "b"], setup: "files", reason: "unknown git arguments" },
  { name: "rev-parse --parseopt", args: ["rev-parse", "--parseopt"], reason: "unknown git arguments" },
  { name: "option in REV position", args: ["rev-parse", "--verify", "--quiet", "--help"], reason: "unknown git arguments" },
  { name: "unknown leading option", args: ["--no-pager", ...top], reason: "unknown git arguments" },
  ...([
    ["--no-pager -C", ["--no-pager", "-C", "<plain>", "diff", "a", "b"]],
    ["--git-dir=", ["--git-dir=<repo>", ...top]],
    ["--git-dir", ["--git-dir", "<repo>", ...top]],
    ["unknown -c", ["-c", "other.key=x", "-C", "<plain>", ...top]],
    ["-C without a value", ["-C"]],
    ["unknown option after missing -C", ["-C", "<plain>/absent", "--no-pager", ...top]],
  ] satisfies [string, string[]][]).flatMap(([name, args]) => ["sync", "spawn"].map((mode) => ({
    name: `${name} from the checkout via ${mode}`, args, checkoutCwd: true, mode, setup: "checkout", reason: "unknown git arguments",
  }))),
  { name: "real repository above cwd", args: top, setup: "repo", reason: "repository on disk" },
  { name: ".git file", args: top, setup: "gitfile", reason: "repository on disk" },
  { name: "bare repository", args: top, setup: "bare", reason: "repository on disk" },
  { name: "HEAD plus commondir", args: ["rev-parse", "--git-common-dir"], setup: "common", reason: "repository on disk" },
  { name: ".git link to a repository", args: top, setup: "link", reason: "repository on disk" },
  { name: "dangling .git link", args: top, setup: "dangling", reason: "repository on disk" },
  { name: "repository created after declaration", args: top, setup: "late", reason: "repository on disk" },
  ...["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"].flatMap((key) => [
    { name: key, args: top, key, reason: key },
    ...["callback", "promisified", "sync", "spawnSync"].map((mode) => ({ name: `inherited ${key} via ${mode}`, args: top, key, inherited: true, mode, reason: key })),
  ]),
  ...["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"].map((name) => ({
    name: `serialized environment key ${name}=x`, args: top, key: `${name}=x`, value: "y", reason: name,
  })),
  ...["Git_Dir", "Git_Work_Tree", "Git_Common_Dir"].map((key) => ({
    name: `mixed-case environment key ${key}`, args: top, key, reason: "Git environment override:",
  })),
  ...["GIT_DIR=x", "Git_Dir"].map((key) => ({
    name: `direct-spawn environment key ${key}`, args: top, key, value: "y", mode: "spawn", reason: "Git environment override:",
  })),
  { name: "GIT_DIR from the checkout", args: top, key: "GIT_DIR", checkoutCwd: true, reason: "GIT_DIR" },
  ...["sync", "spawnSync", "spawn"].map((mode) => ({
    name: `Git dispatch through argv0 via ${mode}`, args: ["remote"], mode, argv0: "git-version", reason: "Git subcommand selected by argv0",
  })),
  { name: "spawn bypass", args: top, mode: "spawn", reason: "bypassed fixed git answers" },
  { name: "captured promisified execFile bypass", args: top, mode: "captured", reason: "bypassed fixed git answers" },
];

// Each child has its own file-level declaration/hook and a private count directory. A missing hook cannot be hidden by test isolation.
function runChild(name: string, script: string, data: { args?: string[]; [key: string]: unknown }) {
  const dir = fs.mkdtempSync(path.join(plain, "child-"));
  const countDir = path.join(dir, "counts");
  fs.mkdirSync(countDir);
  const file = path.join(dir, `${name}.test.mjs`);
  const args = data.args?.map((arg) => arg.replace("<plain>", dir).replace("<repo>", path.join(dir, "repo", ".git")));
  fs.writeFileSync(file, `const data = ${JSON.stringify({ ...data, args, checkout })};\n${script}`);
  const env = { ...gitEnv, FOREMAN_SPAWN_COUNT_DIR: countDir };
  for (const key of ["NODE_OPTIONS", "NODE_TEST_CONTEXT", "FOREMAN_SPAWN_GUARD_EXEMPT", "FOREMAN_TEST_WRAPPER_PID"]) Reflect.deleteProperty(env, key);
  const run = spawnSync(process.execPath, ["--import", counter, "--test", "--test-reporter=tap", file], { cwd: dir, env, encoding: "utf8" });
  assert.ifError(run.error);
  const rows = fs.readdirSync(countDir).map((entry) => JSON.parse(fs.readFileSync(path.join(countDir, entry), "utf8")) as { file: string; git?: number });
  return { status: run.status, text: run.stdout + run.stderr, count: rows.find((row) => row.file === path.basename(file)), dir, args };
}

const loudScript = `
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { fixedGitNoRepo } from ${JSON.stringify(helper)};
const captured = promisify(execFile);
const dir = fs.realpathSync.native(process.cwd());
let cwd = data.checkoutCwd ? data.checkout : dir;
const init = (root, bare = false) => {
  fs.mkdirSync(root, { recursive: true });
  const r = spawnSync("git", ["init", ...(bare ? ["--bare"] : [])], { cwd: root });
  assert.equal(r.status, 0, String(r.stderr));
};
if (data.setup === "files") for (const f of ["a", "b"]) fs.writeFileSync(f, "equal\\n");
if (data.setup === "nested" || data.setup === "checkout") init(path.join(dir, "repo"));
if (data.setup === "checkout") for (const f of ["a", "b"]) fs.writeFileSync(f, "equal\\n");
if (data.setup === "repo") { init(dir); cwd = path.join(dir, "nested"); fs.mkdirSync(cwd); }
if (data.setup === "gitfile") fs.writeFileSync(".git", "gitdir: absent\\n");
if (data.setup === "bare") init(dir, true);
if (data.setup === "common" || data.setup === "link") init(path.join(dir, "common"), true);
if (data.setup === "common") {
  fs.writeFileSync("HEAD", "ref: refs/heads/main\\n");
  fs.writeFileSync("commondir", "common\\n");
}
if (data.setup === "link" || data.setup === "dangling") {
  if (data.refuseLink) fs.symlinkSync = () => { throw Object.assign(new Error("fixture link refused"), { code: "EPERM" }); };
  const target = path.join(dir, "common");
  if (data.setup === "dangling") fs.mkdirSync(target);
  fs.symlinkSync(target, path.join(dir, ".git"), process.platform === "win32" ? "junction" : "dir");
  if (data.setup === "dangling") fs.rmdirSync(target);
}
fixedGitNoRepo();
test("product swallows the call error", async () => {
  if (data.setup === "late") {
    // Ask once while it is plain, then add a repository marker before the same question.
    try { execFileSync("git", data.args, { cwd, stdio: "pipe" }); } catch { /* expected */ }
    fs.mkdirSync(path.join(cwd, ".git"));
    fs.writeFileSync(path.join(cwd, ".git", "HEAD"), "ref: refs/heads/topic\\n");
  }
  const overrides = data.key ? { [data.key]: data.value ?? path.join(dir, "elsewhere") } : {};
  const env = data.inherited ? Object.assign(Object.create(overrides), process.env) : { ...process.env, ...overrides };
  const options = { cwd, env, argv0: data.argv0 };
  try {
    if (data.mode === "spawn") await once(spawn("git", data.args, options), "close");
    else if (data.mode === "captured") await captured("git", data.args, { cwd, env });
    else if (data.mode === "callback") await new Promise((resolve) => execFile("git", data.args, { cwd, env }, resolve));
    else if (data.mode === "promisified") await promisify(execFile)("git", data.args, { cwd, env });
    else if (data.mode === "spawnSync") spawnSync("git", data.args, options);
    else execFileSync("git", data.args, { ...options, stdio: "pipe" });
  } catch (error) {
    console.log("swallowed:", error.message);
  }
  console.log("finished call:", JSON.stringify(fs.realpathSync.native(cwd)));
});
`;

for (const row of loudCases) {
  test(`fixed git reports swallowed ${row.name}`, { skip: !!process.versions.bun }, () => {
    const result = runChild("loud", loudScript, row);
    assert.equal(result.status, 1, result.text);
    assert.match(result.text, /swallowed: fixed git/);
    assert.match(result.text, /finished call:/);
    const diagnostic = result.text.slice(result.text.indexOf("failureType: 'hookFailed'"));
    assert.match(diagnostic, /fixed git answers/);
    assert.ok(diagnostic.includes(JSON.stringify(result.args)), result.text);
    const cwd = "checkoutCwd" in row && row.checkoutCwd ? checkout : fs.realpathSync.native(path.join(result.dir, ...("setup" in row && row.setup === "repo" ? ["nested"] : [])));
    assert.ok(diagnostic.includes(JSON.stringify(cwd)), result.text);
    assert.ok(diagnostic.includes(row.reason), result.text);
    assert.match(diagnostic, /remove fixedGitNoRepo\(\)/);
  });
}

test("fixed git link fixture fails if creating the link is refused", { skip: !!process.versions.bun }, () => {
  const result = runChild("refused-link", loudScript, { setup: "link", refuseLink: true, args: top });
  assert.equal(result.status, 1, result.text);
  assert.match(result.text, /fixture link refused/);
});

test("fixed git answers for an undefined override or an unrelated environment name", () => {
  for (const entry of [{ GIT_DIR: undefined }, { GIT_DIRECTORY: "x" }, { "X=GIT_DIR": "y" }]) {
    const result = spawnSync("git", top, { cwd: plain, env: { ...gitEnv, ...entry }, encoding: "utf8" });
    assert.equal(result.pid, process.pid, JSON.stringify(entry));
    assert.equal(result.status, 128);
    assert.match(result.stderr, noRepo);
  }
});

test("fixed git uses own enumerable child process options", async () => {
  const options = Object.assign(Object.create({ cwd: plain, env: { GIT_DIR: missing } }) as object, { encoding: "utf8" as const });
  assert.equal(fs.realpathSync.native(spawnSync("git", top, options).stdout.trim()), checkout);
  assert.equal(fs.realpathSync.native(execFileSync("git", top, options).trim()), checkout);
  const promised = await promisify(execFile)("git", top, options);
  assert.equal(fs.realpathSync.native(promised.stdout.trim()), checkout);
  const callback = await new Promise<string>((resolve, reject) => {
    execFile("git", top, options, (error, stdout) => error ? reject(new Error("real Git callback failed", { cause: error })) : resolve(stdout));
  });
  assert.equal(fs.realpathSync.native(callback.trim()), checkout);
});

test("fixed Git execFile ignores argv0 like real execFile", async () => {
  const query = (cwd: string) => new Promise<readonly string[]>((resolve) => {
    const options = { cwd, argv0: "custom-name" };
    const child = execFile("git", top, options, () => resolve(child.spawnargs));
  });
  assert.deepEqual(await query(plain), await query(checkout));
});

test("fixed git lists every recorded call in the same after hook", { skip: !!process.versions.bun }, () => {
  const args = ["another-unknown-subcommand"];
  const result = runChild("multiple", `${loudScript}
    test("product swallows another call error", () => {
      try { spawnSync("git", ${JSON.stringify(args)}); } catch { /* expected */ }
    });
  `, loudCases[0]);
  assert.equal(result.status, 1, result.text);
  const diagnostic = result.text.slice(result.text.indexOf("failureType: 'hookFailed'"));
  assert.match(diagnostic, /fixed git answers refused 2 call\(s\)/);
  for (const list of [loudCases[0].args, args]) assert.ok(diagnostic.includes(JSON.stringify(list)), result.text);
});

const repeatScript = `
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fixedGitNoRepo } from ${JSON.stringify(helper)};
if (data.declare) fixedGitNoRepo();
test("151 identical questions", () => {
  for (let i = 0; i < 151; i++) assert.equal(spawnSync("git", data.args).status, 128);
});
`;

test("151 fixed answers start no git; 151 real starts fail the repeat check", { skip: !!process.versions.bun }, () => {
  const fixed = runChild("repeat", repeatScript, { declare: true, args: top });
  assert.equal(fixed.status, 0, fixed.text);
  assert.ok(fixed.count, fixed.text);
  assert.equal(fixed.count.git ?? 0, 0);
  const real = runChild("repeat", repeatScript, { declare: false, args: top });
  assert.equal(real.status, 1, real.text);
  assert.match(real.text, /spawn repeats: .* started the same command 151 times/);
  assert.equal(real.count?.git, 151);
});
