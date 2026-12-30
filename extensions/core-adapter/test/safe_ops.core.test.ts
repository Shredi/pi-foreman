// The git runner and the context of the safe_ops.py port (safeops-core.ts): what has no Python counterpart to compare with (cancel, refused names, the output cap) or
// needs a failing git (time limit, start error), the preview mode, and the texts of a refusal.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { boardIo } from "../board.ts";
import { pyFsError, pyOpenError } from "../hookio.ts";
import { guardedIo, type PortIo } from "../paritykit.ts";
import { PyOSError } from "../pytext.ts";
import { main } from "../safe-ops.ts";
import { ActionError, GIT_MAX_OUTPUT, type GitContext, GitTimeout, isDevice, isInside, Precondition, SafeOpsAbort, withGitContext } from "../safeops-core.ts";
import { ignoredInfo, ignoredText } from "../safeops-nested.ts";
import { defaultSpawner, type SpawnOptions, type SpawnResult, type Spawner } from "../spawn.ts";
import { git, initRepo } from "./_safeops.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const win = process.platform === "win32";
const RESULT: SpawnResult = { code: 0, stdout: "", stderr: "", timedOut: false };

interface Rig {
  cwd: string;
  tmp: string;
  io: PortIo;
  calls: { args: string[]; options: SpawnOptions; hooks: string[] }[];
}
/** A repository with its own temp folder; `answer` replaces git from its nth call on. */
function rig(t: TestContext, answer?: (n: number) => Partial<SpawnResult> | undefined, more: Partial<PortIo> = {}): Rig {
  const dir = fs.realpathSync.native(mkTestTmp("pf-safeops-core-"));
  t.after(() => rmTestTmp(dir));
  const [cwd, tmp] = [path.join(dir, "cwd"), path.join(dir, "tmp")];
  fs.mkdirSync(cwd);
  fs.mkdirSync(tmp);
  initRepo(cwd);
  const calls: Rig["calls"] = [];
  const spawner: Spawner = (command, args, options) => {
    calls.push({ args: [...args], options, hooks: fs.readdirSync(tmp) });
    const fixed = answer?.(calls.length);
    return fixed ? Promise.resolve({ ...RESULT, ...fixed }) : defaultSpawner(command, args, options);
  };
  const io = { ...boardIo({ spawner, cwd, env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp } }), ...more };
  return { cwd, tmp, io, calls };
}
const ask = async (r: Rig, request: object): Promise<Record<string, any>> => JSON.parse((await main([], { ...r.io, stdin: JSON.stringify(request) })).stdout);
const run = <T>(r: Rig, fn: (ctx: GitContext) => Promise<T>, preview = false): Promise<T> => withGitContext(r.io, { preview }, fn);

test("initRepo matches the repository made directly by git", (t) => {
  const top = mkTestTmp("pf-safeops-init-");
  t.after(() => rmTestTmp(top));
  const copy = path.join(top, "copy");
  const direct = path.join(top, "direct");
  for (const dir of [copy, direct]) fs.mkdirSync(dir);
  initRepo(copy);
  git(direct, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(direct, "tracked.txt"), "one\n");
  fs.writeFileSync(path.join(direct, ".gitignore"), "*.log\nnode_modules/\n");
  git(direct, "add", "tracked.txt", ".gitignore");
  git(direct, "commit", "-q", "-m", "init");
  for (const args of [["rev-parse", "HEAD"], ["show-ref"], ["config", "--local", "--list"], ["ls-files", "--stage"]]) {
    assert.equal(git(copy, ...args), git(direct, ...args), args.join(" "));
  }
  for (const file of git(direct, "ls-files", "-z").split("\0").filter(Boolean)) {
    assert.deepEqual(fs.readFileSync(path.join(copy, file)), fs.readFileSync(path.join(direct, file)), file);
  }
});

test("one empty hooks folder serves all calls of a context and is gone after it, also after an error", async (t) => {
  const r = rig(t);
  await run(r, async (ctx) => {
    assert.deepEqual(fs.readdirSync(r.tmp), [], "none before the first call");
    await ctx.git(["status"], r.cwd);
    await ctx.git(["status"], r.cwd);
  });
  assert.equal(r.calls.length, 2);
  assert.equal(r.calls[0]!.hooks.length, 1);
  assert.match(r.calls[0]!.hooks[0]!, /^pf-nohooks-[a-z0-9_]{8}$/);
  assert.deepEqual(r.calls[1]!.hooks, r.calls[0]!.hooks);
  assert.ok(r.calls[1]!.args.includes(`core.hooksPath=${path.join(r.tmp, r.calls[0]!.hooks[0]!)}`));
  assert.deepEqual(fs.readdirSync(r.tmp), []);
  await assert.rejects(run(r, async (ctx) => { await ctx.git(["status"], r.cwd); throw new Error("mine"); }), /mine/);
  assert.deepEqual(fs.readdirSync(r.tmp), []);
});

test("a hooks folder that is not empty stays, and the answer stands", async (t) => {
  const r = rig(t);
  const code = await run(r, async (ctx) => {
    await ctx.git(["status"], r.cwd);
    fs.writeFileSync(path.join(r.tmp, fs.readdirSync(r.tmp)[0]!, "x"), "");
    return (await ctx.git(["status"], r.cwd)).code;
  });
  assert.equal(code, 0);
  assert.equal(fs.readdirSync(r.tmp).length, 1);
});

test("preview mode makes no hooks folder, takes no optional lock and leaves the index as it is", async (t) => {
  const r = rig(t);
  const index = path.join(r.cwd, ".git", "index");
  const old = new Date("2026-01-01T00:00:00Z");
  fs.utimesSync(path.join(r.cwd, "tracked.txt"), old, old); // git would refresh the index
  const before = fs.readFileSync(index);
  await run(r, (ctx) => ctx.git(["status"], r.cwd), true);
  assert.deepEqual(r.calls[0]!.hooks, []);
  assert.deepEqual(r.calls[0]!.args, ["-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never", "-c", `core.hooksPath=${win ? "nul" : "/dev/null"}`, "--no-pager", "--no-optional-locks", "status"]);
  assert.deepEqual(fs.readFileSync(index), before);
  await run(r, (ctx) => ctx.git(["status"], r.cwd));
  assert.notDeepEqual(fs.readFileSync(index), before, "without preview mode it does");
});

test("every call has the time limit, the output cap and an empty stdin", async (t) => {
  const r = rig(t);
  await run(r, (ctx) => ctx.git(["status"], r.cwd));
  const { timeoutMs, maxOutput, input } = r.calls[0]!.options;
  assert.deepEqual([timeoutMs, maxOutput, input], [60_000, 268_435_456, ""]);
  assert.equal(GIT_MAX_OUTPUT, 268_435_456);
});

test("a git that does not answer is `timeout`", async (t) => {
  const r = rig(t, () => ({ code: null, timedOut: true }));
  await assert.rejects(run(r, (ctx) => ctx.git(["status"], r.cwd)), GitTimeout);
  assert.deepEqual(await ask(r, { op: "status", cwd: r.cwd }), { ok: false, error: "timeout", message: "git did not answer within 60 s" });
  assert.deepEqual(fs.readdirSync(r.tmp), []);
});

test("output over the cap is an ActionError at every call, never an exit code or a precondition", async (t) => {
  const error = Object.assign(new Error("over"), { code: "output_cap" });
  for (const at of [1, 2, 3, 4, 5, 6, 7]) {
    const r = rig(t, (n) => (n === at ? { code: null, error } : undefined));
    const answer = await ask(r, { op: "branch_state", cwd: r.cwd });
    assert.deepEqual([answer.ok, answer.error, r.calls.length], [false, "output_cap", at], `call ${at}`);
  }
});

test("the cap holds for a real git", async (t) => {
  const r = rig(t);
  const spawn: Spawner = (c, a, o) => defaultSpawner(c, a, { ...o, maxOutput: 10 });
  const answer = await ask({ ...r, io: { ...r.io, spawn } }, { op: "log", cwd: r.cwd });
  assert.equal(answer.error, "output_cap");
});

test("a git that cannot be started is `os_error`", async (t) => {
  const r = rig(t, () => ({ code: null, error: Object.assign(new Error("spawn"), { code: "EACCES", errno: -13 }) }));
  const answer = await ask(r, { op: "status", cwd: r.cwd });
  assert.equal(answer.error, "os_error");
  assert.match(answer.message, win ? /^\[WinError 5\]/ : /^\[Errno 13\] Permission denied: '.*git'$/);
});

test("a temp folder that cannot be used is `os_error`, as Python's FileNotFoundError", { skip: win && "Windows has more places to try" }, async (t) => {
  const r = rig(t);
  const refuse = (): never => { throw Object.assign(new Error("full"), { code: "ENOSPC", errno: -28 }); };
  const answer = await ask({ ...r, io: { ...r.io, fs: { ...r.io.fs, mkdirExclusive: refuse } } }, { op: "status", cwd: r.cwd });
  assert.equal(answer.error, "os_error");
  assert.match(answer.message, /^\[Errno 28\] No space left on device: '/);
  assert.equal(r.calls.length, 0);
});

test("`check` makes a non-zero exit an ActionError with git's text, else the code is the answer", async (t) => {
  const r = rig(t);
  assert.notEqual((await run(r, (ctx) => ctx.git(["rev-parse", "--verify", "nope"], r.cwd))).code, 0);
  await assert.rejects(run(r, (ctx) => ctx.git(["rev-parse", "--verify", "nope"], r.cwd, true)), (e: unknown) => e instanceof ActionError && e.name === "git_failed" && e.detail.startsWith("git rev-parse: fatal: "));
});

test("a name that is not valid UTF-8 is refused before git starts", { skip: win && "POSIX names" }, async (t) => {
  const r = rig(t);
  const raw = "caf\udce9";
  // no path.join: Bun's node:path writes U+FFFD for the raw byte
  for (const [args, cwd] of [[["ls-files", "--", raw], r.cwd], [["status"], `${r.cwd}/${raw}`]] as const) {
    await assert.rejects(run(r, (ctx) => ctx.git(args, cwd)), (e: unknown) => e instanceof ActionError && e.name === "raw_name");
  }
  const answers = [await ask(r, { op: "log", cwd: r.cwd, args: { path: raw } }), await ask(r, { op: "branch_state", cwd: r.cwd, config: { baseBranch: raw } })];
  assert.deepEqual(answers.map((a) => [a.ok, a.error]), [[false, "raw_name"], [false, "raw_name"]]);
  assert.ok(r.calls.every((c) => c.args.every((a) => !a.includes("\udce9"))));
});

test("a cancel before a call starts nothing more and rejects", async (t) => {
  const stop = new AbortController();
  const r = rig(t, undefined, { signal: stop.signal });
  await assert.rejects(run(r, async (ctx) => {
    await ctx.git(["status"], r.cwd);
    stop.abort();
    await ctx.git(["status"], r.cwd);
  }), SafeOpsAbort);
  assert.equal(r.calls.length, 1);
  assert.deepEqual(fs.readdirSync(r.tmp), [], "the hooks folder is removed after a cancel too");
});

test("a cancel during a call: main rejects and no catch makes an answer of it", async (t) => {
  for (const at of [1, 2, 3, 4, 5, 6, 7]) {
    const stop = new AbortController();
    const r = rig(t, (n) => {
      if (n !== at) return undefined;
      stop.abort();
      return { code: null, error: new Error("aborted") };
    }, { signal: stop.signal });
    await assert.rejects(ask(r, { op: "branch_state", cwd: r.cwd }), SafeOpsAbort, `call ${at}`);
    assert.equal(r.calls.length, at);
    assert.deepEqual(fs.readdirSync(r.tmp), []);
  }
});

test("a planted reference-transaction hook does not run", { skip: win && "POSIX shell script" }, async (t) => {
  const r = rig(t);
  const mark = path.join(r.tmp, "ran");
  fs.mkdirSync(path.join(r.cwd, ".git", "hooks"), { recursive: true });
  fs.writeFileSync(path.join(r.cwd, ".git", "hooks", "reference-transaction"), `#!/bin/sh\ntouch '${mark}'\n`, { mode: 0o755 });
  await run(r, (ctx) => ctx.git(["branch", "x"], r.cwd, true));
  assert.equal(fs.existsSync(mark), false);
  git(r.cwd, "branch", "y");
  assert.equal(fs.existsSync(mark), true, "the hook itself works");
});

test("the texts of an ignored_files refusal", () => {
  const e = (files: string[], total = 0): Precondition => new Precondition("ignored_files", "", files, total);
  assert.equal(ignoredText(new Precondition("dirty")), "dirty");
  assert.equal(ignoredText(e([])), "ignored_files");
  assert.equal(ignoredText(e(["a", "b"])), "ignored_files (a, b)");
  assert.equal(ignoredText(e(["a", "b", "c", "d"], 60)), "ignored_files (a, b, c, +57 more)");
  assert.deepEqual(ignoredInfo(e(["a", "b", "c", "d"])), [["files", ["a", "b", "c"]], ["filesMore", 1n]]);
  assert.deepEqual(ignoredInfo(e(["a"])), [["files", ["a"]], ["filesMore", 0n]]);
  assert.ok(!(new Precondition("x") instanceof PyOSError));
});

/** A folder with an executable file `git` in it, which only a stand-in spawner starts. */
function gitFolder(dir: string, name: string): string {
  const folder = path.join(dir, name);
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, win ? "git.exe" : "git"), "", { mode: 0o755 });
  return folder;
}

test("the lookup of git goes past a PATH entry outside the file root: another git is used, or git is missing", async (t) => {
  const dir = fs.realpathSync.native(mkTestTmp("pf-safeops-which-"));
  t.after(() => rmTestTmp(dir));
  const root = path.join(dir, "root");
  fs.mkdirSync(root);
  const [inside, outside, bare] = [gitFolder(root, "in"), gitFolder(dir, "out"), path.join(dir, "bare")];
  fs.mkdirSync(bare);
  const started = async (dirs: string[]): Promise<string> => {
    let command = "";
    const spawn: Spawner = (c) => ((command = c), Promise.resolve(RESULT));
    const io = guardedIo(root, { spawn, env: { PATH: dirs.join(path.delimiter), PATHEXT: ".COM;.EXE" } });
    await withGitContext(io, { preview: true }, (ctx) => ctx.git(["status"], root));
    return path.dirname(command);
  };
  const missing = (e: unknown): boolean => e instanceof Precondition && e.name === "git_missing";
  assert.equal(await started([bare, outside, inside]), inside);
  await assert.rejects(started([bare, outside]), missing);
  await assert.rejects(started([bare]), missing);
});

test("a path that ends in a device name of Windows is the device, in no folder; elsewhere the name is an ordinary one", () => {
  const devices = ["nul", "con", "prn", "aux", ...[1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap((n) => [`com${n}`, `lpt${n}`])];
  const other = ["", "nul.txt", "aux.c", "nu", "null", "xnul", "nul x", "com", "com0", "com10", "lpt", "lpt0", " nul", ".nul", "nul/x", "nul\\x", "nul/", "c:/ws/nul/."];
  const spelled = devices.flatMap((d) => [d, d.toUpperCase(), `${d}.`, `${d} `, `${d}. .`, `sub/${d}`, `C:\\ws\\${d}`, `C:${d}`]);
  assert.deepEqual(spelled.filter((p) => !isDevice(p, "win32")), []);
  assert.deepEqual(other.filter((p) => isDevice(p, "win32")), []);
  for (const platform of ["linux", "darwin"]) assert.deepEqual([...spelled, ...other].filter((p) => isDevice(p, platform)), []);
  const inside = (p: string, platform = "win32"): boolean => isInside({ cwd: "C:\\ws" }, platform === "win32" ? "C:\\ws" : "/ws", p, false, platform);
  assert.deepEqual(["C:\\ws\\nul", "C:\\ws\\sub\\COM1.", "C:\\ws\\nul\\x", "C:\\ws\\aux.c", "C:\\ws\\x"].map((p) => inside(p)), [false, false, true, true, true]);
  assert.equal(inside("/ws/nul", "linux"), true);
});

test("a file that cannot be opened: on Windows Python gives the errno of the C runtime, for other calls the WinError", () => {
  const text = (code: string, platform: string): string => (pyOpenError({ code }, ["a"], platform) as Error).message;
  assert.deepEqual(["ENOENT", "ENOTDIR", "EPERM", "EACCES", "EBUSY", "EISDIR", "EEXIST"].map((code) => text(code, "win32")), [
    ...Array<string>(2).fill("[Errno 2] No such file or directory: 'a'"), ...Array<string>(4).fill("[Errno 13] Permission denied: 'a'"), "[Errno 17] File exists: 'a'",
  ]);
  assert.equal(text("EPERM", "linux"), "[Errno 1] Operation not permitted: 'a'");
  assert.match((pyFsError({ code: "ENOENT" }, ["a"], "win32") as Error).message, /^\[WinError 2\]/);
});

test("a folder renamed into itself: Python on Windows gives the WinError of the rename; the C runtime keeps its errno", () => {
  const e = { code: "EINVAL", errno: -4071, syscall: "rename" };
  assert.equal((pyFsError(e, ["a", "a\\b"], "win32") as Error).message, "[WinError 87] The parameter is incorrect: 'a' -> 'a\\\\b'");
  assert.match((pyFsError(e, ["a"], "linux") as Error).message, /^\[Errno 22\] Invalid argument: 'a'$/);
  assert.match((pyFsError({ ...e, syscall: "open" }, ["a"], "win32") as Error).message, /^\[Errno 22\] Invalid argument: 'a'$/);
});

test("a folder made below a missing folder or a file: Python on Windows gives the WinError of the path, for other calls that of the entry", () => {
  const e = { code: "ENOENT", errno: -4058, syscall: "mkdir" };
  assert.equal((pyFsError(e, ["f\\w"], "win32") as Error).message, "[WinError 3] The system cannot find the path specified: 'f\\\\w'");
  assert.match((pyFsError({ ...e, syscall: "unlink" }, ["a"], "win32") as Error).message, /^\[WinError 2\] The system cannot find the file specified/);
  assert.match((pyFsError(e, ["a"], "linux") as Error).message, /^\[Errno 2\] No such file or directory/);
});
