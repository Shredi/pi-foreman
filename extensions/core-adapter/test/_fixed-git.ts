// Opt-in for files whose projects have no repository. Do not use in tests of Git or tests that create repositories.
import cp, { type SpawnSyncOptions } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const immediate = setImmediate;
const checkout = fs.realpathSync.native(fileURLToPath(new URL("../../../", import.meta.url)));
const gitEnvNames = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"];
const noRepo = "fatal: not a git repository (or any of the parent directories): .git\n";
const diffNoRepo = "warning: Not a git repository. Use --no-index to compare two paths outside a working tree\n";
const REV = Symbol("one revision argument");
const PATHS = Symbol("one or more path arguments");
const questions = [
  ["rev-parse", "--show-toplevel"],
  ["rev-parse", "--show-toplevel", "--git-path", "index"],
  ["rev-parse", "--show-superproject-working-tree"],
  ["rev-parse", "--git-common-dir"],
  ["rev-parse", "-q", "--verify", REV],
  ["rev-parse", "--verify", "-q", REV],
  ["rev-parse", "--verify", "--quiet", REV],
  ["rev-parse", "--abbrev-ref", "--symbolic-full-name", REV],
  ["symbolic-ref", "--short", "-q", REV],
  ["remote"], ["remote", "-v"], ["remote", "get-url", REV],
  ["worktree", "list", "--porcelain"],
  ["ls-files", "-z"], ["ls-files", "--others", "--exclude-standard", "-z"],
  ["ls-files", "--error-unmatch", "--", PATHS], ["ls-files", "-s", "-v", "-z", "--", PATHS],
  ["check-ignore", "-q", "--", PATHS],
  ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=no", "--ignore-submodules=all", "--", PATHS],
];
const diff = ["diff", "--no-color", "--no-ext-diff", "--unified=0", "-M", "HEAD", "--"];

function matches(args: readonly string[], pattern: readonly (string | symbol)[]) {
  if (pattern.at(-1) === PATHS ? args.length < pattern.length : args.length !== pattern.length) return false;
  return pattern.every((part, i) => part === PATHS || (part === REV ? !!args[i] && !args[i].startsWith("-") : part === args[i]));
}

function isGit(file: string) {
  const name = path.basename(file);
  return process.platform === "win32" ? /^git(?:\.exe)?$/i.test(name) : name === "git";
}

function directory(cwd: NonNullable<SpawnSyncOptions["cwd"]>) {
  try {
    const folder = fs.realpathSync.native(cwd instanceof URL ? fileURLToPath(cwd) : cwd);
    if (fs.statSync(folder).isDirectory()) return folder;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
  return null;
}

function locate(args: readonly string[], cwd: SpawnSyncOptions["cwd"]) {
  let folder = directory(cwd ?? process.cwd());
  let lastFolder = folder;
  let i = 0;
  for (; args[i]?.startsWith("-"); i += 2) {
    const value = args[i + 1];
    if (args[i] === "-C" && value !== undefined) {
      // Do not collapse .. before the filesystem follows links.
      if (value && folder) {
        folder = directory(path.isAbsolute(value) ? value : folder + path.sep + value);
        lastFolder = folder ?? lastFolder;
      }
    } else if (args[i] !== "-c" || (value !== "core.quotepath=off" && value !== "core.fsmonitor=false")) {
      return { folder: lastFolder, question: null };
    }
  }
  return { folder, question: args.slice(i) };
}

function repositoryAbove(folder: string): string | undefined {
  for (let at = folder; ; at = path.dirname(at)) {
    if (fs.lstatSync(path.join(at, "HEAD"), { throwIfNoEntry: false })) return at;
    const dotGit = path.join(at, ".git");
    const entry = fs.lstatSync(dotGit, { throwIfNoEntry: false });
    if (entry) {
      let isDir = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        try { isDir = fs.statSync(dotGit, { throwIfNoEntry: false })?.isDirectory() ?? false; }
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "ELOOP" && code !== "ENOTDIR") throw error;
          // A cyclic or broken target is not a directory without a HEAD entry.
        }
      }
      if (!isDir || fs.lstatSync(path.join(dotGit, "HEAD"), { throwIfNoEntry: false })) return at;
    }
    if (at === path.dirname(at)) return undefined;
  }
}

function display(text: string, encoding: SpawnSyncOptions["encoding"]) {
  const bytes = Buffer.from(text);
  return encoding && encoding !== "buffer" ? bytes.toString(encoding) : bytes;
}

type Answer = { status: 128 | 129; stderr: string };
type Callback = (error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => void;
type CallArgs = [file: string, args?: readonly string[] | SpawnSyncOptions | Callback | null, options?: SpawnSyncOptions | Callback | null, callback?: Callback];
type SpawnOptions = { file: string; args: string[]; cwd?: string; envPairs?: string[]; env?: NodeJS.ProcessEnv };

// Node copies only own enumerable options, but passes inherited enumerable entries of options.env.
function envNames(env: NodeJS.ProcessEnv = process.env) {
  const names: string[] = [];
  for (const name in env) {
    if (gitEnvNames.includes(process.platform === "win32" ? name.toUpperCase() : name)) names.push(name);
  }
  if (process.platform !== "win32") return names.filter((name) => env[name] !== undefined);
  const seen = new Set<string>();
  return names.sort((a, b) => a < b ? -1 : a > b ? 1 : 0).filter((name) => {
    const upper = name.toUpperCase();
    if (seen.has(upper)) return false;
    seen.add(upper);
    return env[name] !== undefined;
  });
}

function unpack([file, second, third, fourth]: CallArgs) {
  const hasArgs = Array.isArray(second);
  const options = (second != null && typeof second === "object" && !hasArgs ? second : typeof third === "object" ? third : null) as SpawnSyncOptions | null;
  return { file, args: hasArgs ? second as readonly string[] : [], options: options ?? {}, callback: typeof second === "function" ? second : typeof third === "function" ? third : fourth };
}

function syncResult(answer: Answer, options: SpawnSyncOptions) {
  const pipe = (i: number) => {
    const stdio = options.stdio;
    if (typeof stdio === "string") return stdio === "pipe" || stdio === "overlapped";
    return stdio?.[i] == null || stdio[i] === "pipe" || stdio[i] === "overlapped";
  };
  const stdout = pipe(1) ? display("", options.encoding) : null;
  const stderr = pipe(2) ? display(answer.stderr, options.encoding) : null;
  return { status: answer.status, signal: null, pid: process.pid, stdout, stderr, output: [null, stdout, stderr] };
}

export function fixedGitNoRepo() {
  const { execFile, execFileSync, spawnSync } = cp;
  // ChildProcess.spawn receives Node's normalized options but is not in the public TypeScript interface.
  const proto = cp.ChildProcess.prototype as cp.ChildProcess & { spawn: (this: cp.ChildProcess, options: SpawnOptions) => number };
  const spawn = proto.spawn;
  const failures: string[] = [];

  function fail(args: readonly string[], folder: string, reason: string): never {
    const detail = `git ${JSON.stringify(args)} in ${JSON.stringify(folder)}: ${reason}; remove fixedGitNoRepo() to use real Git, or add a contract-tested question if this is a no-repository query`;
    failures.push(detail);
    throw new Error(`fixed git answers: ${detail}`);
  }

  function answer(args: readonly string[], cwd: SpawnSyncOptions["cwd"], envKeys: string[], argv0?: string, bypass = false): Answer | null {
    const { folder, question } = locate(args, cwd);
    const reportFolder = folder ?? (cwd instanceof URL ? fileURLToPath(cwd) : String(cwd ?? process.cwd()));
    // Git dispatches by basename for git-<subcommand>, even with otherwise recognized args.
    if (argv0 && path.basename(argv0).startsWith("git-")) fail(args, reportFolder, `Git subcommand selected by argv0 ${JSON.stringify(argv0)}`);
    if (question === null) fail(args, reportFolder, "unknown git arguments (unresolved leading option)");
    if (folder === null) return null;
    const overrides = envKeys.filter((k) => gitEnvNames.includes(process.platform === "win32" ? k.toUpperCase() : k));
    if (overrides.length) fail(args, folder, `Git environment override: ${overrides.join(", ")}`);
    const relative = path.relative(checkout, folder);
    if (!relative || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative))) return null;
    const repo = repositoryAbove(folder);
    if (repo) fail(args, folder, `repository on disk at ${JSON.stringify(repo)}`);
    if (bypass) fail(args, folder, "bypassed fixed git answers");
    if (matches(question, diff)) return { status: 129, stderr: diffNoRepo };
    if (questions.some((pattern) => matches(question, pattern))) return { status: 128, stderr: noRepo };
    return fail(args, folder, "unknown git arguments");
  }

  function decide(call: ReturnType<typeof unpack>, forwardsArgv0: boolean) {
    if (!isGit(call.file)) return null;
    const options = { __proto__: null, ...call.options };
    call.options = options;
    return !options.shell ? answer(call.args, options.cwd, envNames(options.env ?? undefined), forwardsArgv0 ? options.argv0 : undefined) : null;
  }

  function fakeExecFile(...input: CallArgs) {
    const call = unpack(input);
    const fixed = decide(call, false);
    if (!fixed) return Reflect.apply(execFile, cp, input) as cp.ChildProcess;
    const { file, args, options, callback } = call;
    const out = new PassThrough();
    const err = new PassThrough();
    // Unlike the sync APIs, execFile does not forward argv0 to spawn.
    const child = Object.assign(new cp.ChildProcess(), { spawnfile: file, spawnargs: [file, ...args] });
    // Bun exposes these as getter-only properties on the prototype.
    Object.defineProperties(child, { stdout: { value: out }, stderr: { value: err }, stdin: { value: new PassThrough() } });
    const encoding = options.encoding ?? "utf8";
    const stdout = display("", encoding);
    const stderr = display(fixed.stderr, encoding);
    const cmd = [file, ...args].join(" ");
    const error = Object.assign(new Error(`Command failed: ${cmd}\n${String(stderr)}`), { code: fixed.status, killed: false, signal: null, cmd });
    immediate(() => {
      out.end();
      err.end(fixed.stderr);
      Object.assign(child, { exitCode: fixed.status });
      child.emit("exit", fixed.status, null);
      child.emit("close", fixed.status, null);
      callback?.(error, stdout, stderr);
    });
    return child;
  }

  Object.defineProperty(fakeExecFile, promisify.custom, { value: (...input: CallArgs) => {
    const { file, args, options } = unpack(input);
    let child: cp.ChildProcess | undefined;
    const result = new Promise((resolve, reject) => {
      child = fakeExecFile(file, args, options, (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stdout, stderr }));
        else resolve({ stdout, stderr });
      });
    });
    return Object.assign(result, { child });
  } });

  cp.execFile = fakeExecFile as typeof cp.execFile;
  cp.execFileSync = ((...input: CallArgs) => {
    const call = unpack(input);
    const fixed = decide(call, true);
    if (!fixed) return Reflect.apply(execFileSync, cp, input) as string | Buffer;
    const { file, args, options } = call;
    const result = syncResult(fixed, options);
    if (!options.stdio && result.stderr) process.stderr.write(result.stderr);
    const cmd = [options.argv0 || file, ...args].join(" ");
    throw Object.assign(new Error(`Command failed: ${cmd}${result.stderr ? `\n${String(result.stderr)}` : ""}`), result);
  }) as typeof cp.execFileSync;
  cp.spawnSync = ((...input: CallArgs) => {
    const call = unpack(input);
    const fixed = decide(call, true);
    return fixed ? syncResult(fixed, call.options) : Reflect.apply(spawnSync, cp, input) as ReturnType<typeof cp.spawnSync>;
  }) as typeof cp.spawnSync;
  proto.spawn = function (options) {
    if (isGit(options.file)) {
      // Node supplies envPairs; Bun supplies the environment object.
      const keys = options.envPairs?.map((pair) => pair.slice(0, pair.indexOf("="))) ?? envNames(options.env ?? undefined);
      answer(options.args.slice(1), options.cwd, keys, options.args[0], true);
    }
    return spawn.call(this, options);
  };
  syncBuiltinESMExports();
  after(() => {
    cp.execFile = execFile;
    cp.execFileSync = execFileSync;
    cp.spawnSync = spawnSync;
    proto.spawn = spawn;
    syncBuiltinESMExports();
    if (failures.length) throw new Error(`fixed git answers refused ${failures.length} call(s):\n${failures.join("\n")}`);
  });
}
