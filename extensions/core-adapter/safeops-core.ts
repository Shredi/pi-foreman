// The base of the safe_ops.py port (step 09 of the ts move): errors, redaction, path rules, `Paths`, `ops_config` and the git runner. A git call needs a context,
// and only `withGitContext` gives one: it holds what Python keeps in a ContextVar (preview mode) and in a module global (the empty hooks folder). Everything goes
// through `io`. Three things are never turned into an answer about the repository: a path outside the file root (thrown as it is), a cancel (`SafeOpsAbort`) and a
// git call that cannot be made or whose output is over the cap (`ActionError`, never an exit code or a `Precondition`).
import { randomInt } from "node:crypto";
import { isDirStrictP, isFileStrictP, isDict, openName, realpathStrictP, type D, type V } from "./configvalue.ts";
import { lexists as rootLexists, lstat, mkdirExclusive, realpathRaw, rmdirEntry } from "./fsroot-compat.ts";
import type { EntryStat } from "./fsroot-ops.ts";
import { isSandboxRefusal, memoTempdir, pyFsError, pyPathPredicate } from "./hookio.ts";
import { programLaunch, whichProgram } from "./npmlaunch.ts";
import { fsdecode, LoneSurrogatePathError, refuseLoneSurrogate, type PortIo } from "./paritykit.ts";
import { isCaseInsensitive, norm as pyNorm, pyPathFor as pathText } from "./pynorm.ts";
import { pyJoin, pyPathFor } from "./pypath.ts";
import { PY_SPACE_CLASS, pyLstrip, PyOSError, pyRepr, pyStrip, PyUncaught } from "./pytext.ts";

const PLATFORM: string = process.platform;

export const DEFAULT_COPY_MAX_BYTES = 100n * 1024n * 1024n;
export const DEFAULT_DISPOSABLE: readonly string[] = [
  "node_modules/", "target/", "dist/", "build/", "__pycache__/", ".venv/", ".pi/tasks/", ".pi-tmp/", ".DS_Store", "Thumbs.db", "gpui-kit.d.ts", ".pytest_cache/",
  ".mypy_cache/", ".ruff_cache/", ".tox/", ".nox/", ".coverage", ".coverage.*", "htmlcov/", "*.egg-info/", "*.tsbuildinfo", ".eslintcache", ".nyc_output/", ".next/",
  ".nuxt/", ".svelte-kit/", ".turbo/", ".parcel-cache/", ".parity-cover/",
];
export const GIT_TIMEOUT = 60; // s
/** The most UTF-16 units git may write to one stream. */
export const GIT_MAX_OUTPUT = 256 * 1024 * 1024;

const S = PY_SPACE_CLASS;
const TOKEN = String.raw`(?<![A-Za-z0-9_])(?:ghp_|gho_|ghs_|ghu_|ghr_|AIza|github_pat_|npm_|glpat-|sk-ant-|xox[bap]-|xoxe[.\-])[A-Za-z0-9_\-]{16,}`;
const REDACT: readonly (readonly [RegExp, string])[] = [
  [new RegExp(String.raw`([\p{L}\p{N}_][\p{L}\p{N}_+.\-]*://)[^\/@${S}]+@`, "gu"), "$1***@"],
  [new RegExp(TOKEN, "gu"), "***"],
  [/(?<![A-Z0-9])AKIA[0-9A-Z]{16}(?![A-Z0-9])/gu, "***"],
];

export const redact = (text: string): string => REDACT.reduce((t, [rx, sub]) => t.replace(rx, sub), text);

// ------------------------------------------------------------------ errors

/** A check that failed: nothing was changed. */
export class Precondition extends Error {
  override name: string;
  readonly detail: string;
  /** ignored_files: cleaned offending paths, not all of them; `total` counts all. */
  readonly files: string[];
  readonly total: number;
  constructor(name: string, detail = "", files: string[] = [], total = 0) {
    super(name);
    this.name = name;
    this.detail = detail;
    this.files = files;
    this.total = total;
  }
}

/** The action itself failed. */
export class ActionError extends Error {
  override name: string;
  readonly detail: string;
  constructor(name: string, detail: string) {
    super(name);
    this.name = name;
    this.detail = detail;
  }
}

/** Git deregistered a worktree whose folder still needs manual cleanup. */
export class WorktreeRemains extends ActionError {
  constructor(detail: string) {
    super("worktree_remains", detail);
  }
  override toString(): string {
    return `${this.name}: ${this.detail}`;
  }
}

/** `io.signal` was aborted. Python has no cancel, only a killed process. A remaining worktree folder still needs to be reported after deregistration. */
export class SafeOpsAbort extends Error {
  override name = "SafeOpsAbort";
}

/** `subprocess.TimeoutExpired` of a git call. */
export class GitTimeout extends Error {
  override name = "GitTimeout";
}

/** `except OSError`. A path outside the file root is none; the plain error with an `[Errno N]` text is `gettempdir`'s FileNotFoundError. */
export const isOSError = (e: unknown): boolean =>
  e instanceof PyOSError || /^E[A-Z0-9]+$/.test((e as NodeJS.ErrnoException | undefined)?.code ?? "") || (e instanceof Error && !(e instanceof PyUncaught) && /^\[Errno \d+\] /.test(e.message));

export function checkAbort(io: Pick<PortIo, "signal">): void {
  if (io.signal?.aborted) throw new SafeOpsAbort("aborted");
}

export type Step = () => Promise<void>;

/** Called before each entry of a long loop: every 256 entries the event loop runs, so that a cancel can arrive. */
export function stepper(io: Pick<PortIo, "signal">): Step {
  let n = 0;
  return async () => {
    if (++n % 256 === 0) await new Promise((done) => setImmediate(done));
    checkAbort(io);
  };
}

// ------------------------------------------------------------------ paths

export type PathIo = Pick<PortIo, "fs" | "cwd">;

/** An `os.path` question: false for a path no system call takes (a NUL character, a lone surrogate). */
function ask(io: PathIo, p: string, member: (p: string) => boolean): boolean {
  return !p.includes("\0") && pyPathPredicate(() => member(openName(io.fs, p)), false);
}
/** The answer of a `...StrictP` helper, whose null is a path the file root refuses. */
function placed<T>(p: string, answer: T | null): T {
  if (answer === null) throw new Error(`file access outside the sandbox: ${p}`);
  return answer;
}

/**
 * Does the last name of `p` name a device of Windows (`nul`, `COM1.`)? Python hands such a path to the system, which opens the device: it is there, is no folder, and its
 * full name lies in no folder either. Node goes past devices to a file of that name, so each question that decides asks here first. Whether the device is
 * there is not asked, nor a name with an extension (`aux.c`): that depends on the version of Windows.
 */
export const isDevice = (p: string, platform: string = PLATFORM): boolean => platform === "win32" && /(?:^|[\\/:])(?:con|prn|aux|nul|com[1-9]|lpt[1-9])[ .]*$/i.test(p);
export const abspath = (io: PathIo, p: string): string => pathText(PLATFORM).abspath(p, io.cwd);
export const isDir = (io: PathIo, p: string): boolean => !isDevice(p) && placed(p, isDirStrictP(io.fs, p));
export const isFile = (io: PathIo, p: string): boolean => placed(p, isFileStrictP(io.fs, p));
export const exists = (io: PathIo, p: string): boolean => ask(io, p, (q) => io.fs.exists(q));
export const lexists = (io: PathIo, p: string): boolean => isDevice(p) || ask(io, p, (q) => rootLexists(io.fs, q));

/** `os.path.realpath(p)`. */
export function realpath(io: PathIo, p: string): string {
  if (PLATFORM === "win32") return placed(p, realpathStrictP(io.fs, p, (q) => abspath(io, q), PLATFORM));
  if (p.includes("\0")) throw new PyUncaught("ValueError", "lstat: embedded null character in path");
  try {
    return realpathRaw(io.fs, p);
  } catch (e) {
    if (!(e instanceof LoneSurrogatePathError)) throw e;
    // Python meets the name on its way down: the text of its error counts from the start of the resolved folder.
    const at = p.search(/[\ud800-\udc7f\udd00-\udfff]/u);
    const from = p.lastIndexOf("/", at) + 1;
    const name = p.slice(from).split("/")[0]!;
    throw pyFsError(new LoneSurrogatePathError(join(realpath(io, p.slice(0, from) || "."), name), p.codePointAt(at)!), [], PLATFORM);
  }
}

/**
 * The look at the folder that holds `path`, or null unless it is a plain folder at its own real path: no link took its place or that of a folder above it. Only for
 * a path whose parent was resolved before.
 */
export function realParent(io: PathIo, path: string): EntryStat | null {
  const parent = pyPathFor(PLATFORM).dirname(path);
  try {
    if (norm(io, realpath(io, parent)) !== norm(io, parent)) return null;
    const st = lstat(io.fs, parent);
    return st.kind === "dir" ? st : null;
  } catch (e) {
    if (isOSError(e) || isSandboxRefusal(e)) return null;
    throw e;
  }
}

/** Symlink or (Windows) junction or other reparse point. */
export function isLink(io: PathIo, p: string): boolean {
  if (p.includes("\0")) throw new PyUncaught("ValueError", "lstat: embedded null character in path");
  try {
    return lstat(io.fs, p).kind === "link";
  } catch (e) {
    if (isOSError(e)) return false;
    throw e instanceof LoneSurrogatePathError ? pyFsError(e, [], PLATFORM) : e;
  }
}

/** Comparable form of an absolute path (case folded where the file system usually is). */
export const norm = (io: Pick<PortIo, "cwd">, p: string, platform: string = PLATFORM): string => pyNorm(p, { cwd: io.cwd, platform });

/** `os.path.commonpath([a, b])`; null where Python raises ValueError (two drives, absolute with relative). */
export function commonpath(a: string, b: string, platform: string = PLATFORM): string | null {
  const win = platform === "win32";
  const sep = win ? "\\" : "/";
  const flat = (p: string): string => (win ? p.replaceAll("/", "\\") : p);
  const names = (p: string): string[] => p.split(sep).filter((c) => c && c !== ".");
  const [x, y] = [a, b].map((p) => pathText(platform).splitroot(win ? flat(p).toLowerCase() : p)) as [[string, string, string], [string, string, string]];
  if (x[0] !== y[0] || (x[1] === "") !== (y[1] === "")) return null;
  const [drive, root, tail] = pathText(platform).splitroot(flat(a));
  const [p, q, common] = [names(x[2]), names(y[2]), names(tail)];
  let same = 0;
  while (same < p.length && same < q.length && p[same] === q[same]) same++;
  return drive + (root && sep) + common.slice(0, same).join(sep);
}

export function isInside(io: Pick<PortIo, "cwd">, root: string, p: string, allowEqual = false, platform: string = PLATFORM): boolean {
  const [r, q] = [norm(io, root, platform), norm(io, p, platform)];
  return r === q ? allowEqual : !isDevice(q, platform) && commonpath(r, q, platform) === r;
}

/** `os.path.relpath(p, start)`. */
export function relpath(io: Pick<PortIo, "cwd">, p: string, start: string, platform: string = PLATFORM): string {
  const text = pathText(platform);
  const [s, q] = [start, p].map((x) => text.splitroot(text.abspath(platform === "win32" ? text.normpath(x) : x, io.cwd))) as [[string, string, string], [string, string, string]];
  if (platform === "win32" && text.normcase(s[0]) !== text.normcase(q[0])) {
    throw new PyUncaught("ValueError", `path is on mount ${pyRepr(q[0])}, start on mount ${pyRepr(s[0])}`);
  }
  const sep = platform === "win32" ? "\\" : "/";
  const [from, to] = [s[2], q[2]].map((t) => t.split(sep).filter(Boolean)) as [string[], string[]];
  let same = 0;
  while (same < from.length && same < to.length && text.normcase(from[same]!) === text.normcase(to[same]!)) same++;
  return [...from.slice(same).map(() => ".."), ...to.slice(same)].join(sep) || ".";
}

export const hasGitComponent = (p: string, platform: string = PLATFORM): boolean =>
  p.split(/[\\/]+/).some((part) => (isCaseInsensitive(platform) ? part.toLowerCase() : part) === ".git");

/** `os.path.join(a, ...rest)` of this system. */
export const join = (a: string, ...rest: string[]): string => pyJoin(PLATFORM, a, ...rest);

// ------------------------------------------------------------------ git

export type GitIo = Pick<PortIo, "spawn" | "fs" | "env" | "cwd" | "signal" | "now">;

export interface GitResult {
  code: number;
  /** A byte that is not UTF-8 is the lone surrogate U+DC00 + byte. */
  out: string;
  err: string;
}

export interface GitContext {
  readonly io: GitIo;
  /** Runs git with the hardening options; `check` makes a non-zero exit an ActionError. */
  git(args: readonly string[], cwd: string, check?: boolean): Promise<GitResult>;
}

/** `_git_env()`; Windows names variables without regard to letter case. */
function gitEnv(env: Record<string, string>): Record<string, string> {
  const set: Record<string, string> = { GIT_LITERAL_PATHSPECS: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1" };
  const gone = new Set([...Object.keys(set), "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]);
  return { ...Object.fromEntries(Object.entries(env).filter(([k]) => !gone.has(PLATFORM === "win32" ? k.toUpperCase() : k))), ...set };
}

/** Refuses an argument or folder no process can be given: Python fails on the first two too, but passes a raw byte on. */
function checkArg(arg: string): void {
  if (arg.includes("\0")) throw new PyUncaught("ValueError", PLATFORM === "win32" ? "embedded null character" : "embedded null byte");
  try {
    refuseLoneSurrogate(arg);
  } catch (e) {
    throw PLATFORM === "win32" ? rawName() : pyFsError(e, [], PLATFORM);
  }
  if (/[\ud800-\udfff]/u.test(arg)) throw rawName();
}
const rawName = (): ActionError => new ActionError("raw_name", "a name that is not valid UTF-8 cannot be given to git");

/** Refuses before a change what a later git call would refuse after it. */
export const checkRawNames = (...names: (string | null)[]): void => names.forEach((name) => name !== null && checkArg(name));

const NAME_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789_";

/** `tempfile.mkdtemp(prefix="pf-nohooks-")`. */
function makeHooksDir(io: GitIo, tempdir: () => string): string {
  for (let tries = 0; ; tries++) {
    const dir = join(tempdir(), `pf-nohooks-${Array.from({ length: 8 }, () => NAME_CHARS[randomInt(NAME_CHARS.length)]).join("")}`);
    try {
      mkdirExclusive(io.fs, dir, 0o700);
      return dir;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || tries >= 100) throw pyFsError(e, [dir], PLATFORM);
    }
  }
}

/** What the lookup of git asks. A PATH entry the file root refuses (on Windows any other drive) stops no operation: nothing is there. */
function pathLookup(io: GitIo): Parameters<typeof whichProgram>[1] {
  const isExecutable = (p: string): boolean => {
    try {
      return io.fs.isExecutable?.(p) ?? false;
    } catch (e) {
      if (!isSandboxRefusal(e)) throw e;
      return false;
    }
  };
  return { env: io.env, fs: { isExecutable } };
}

/** The OSError Python raises when git cannot be started. */
function startError(io: GitIo, e: Error, exe: string, cwd: string): unknown {
  if (!isDir(io, cwd)) return pyFsError(PLATFORM === "win32" ? { code: "ENOTDIR" } : e, PLATFORM === "win32" ? [] : [cwd], PLATFORM);
  return pyFsError(e, PLATFORM === "win32" ? [] : [exe], PLATFORM);
}

/**
 * Runs `fn` with a git context. The `-c` options of every call keep a planted config from acting: no fsmonitor program, no `ext::` transport, and an empty hooks
 * folder of our own, made at the first call and removed at the end. `preview` is for preview decisions: neither refresh the index nor create a hooks folder.
 */
export async function withGitContext<T>(io: GitIo, opts: { preview?: boolean }, fn: (ctx: GitContext) => Promise<T>): Promise<T> {
  const tempdir = memoTempdir(io.fs, io.env, io.cwd, PLATFORM);
  let hooks: string | undefined;
  const run = async (args: readonly string[], cwd: string, check = false): Promise<GitResult> => {
    checkAbort(io);
    const exe = whichProgram("git", pathLookup(io), PLATFORM);
    if (exe === null) throw new Precondition("git_missing", "git is not on PATH");
    const all = opts.preview ? ["--no-pager", "--no-optional-locks", ...args] : [...args];
    const hooksPath = opts.preview ? (PLATFORM === "win32" ? "nul" : "/dev/null") : (hooks ??= makeHooksDir(io, tempdir));
    const argv = ["-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never", "-c", `core.hooksPath=${hooksPath}`, ...all];
    const folder = join(io.cwd, cwd);
    for (const arg of [...argv, folder]) checkArg(arg);
    const env = gitEnv(io.env);
    const { command, args: words, windowsVerbatimArguments } = programLaunch(exe, argv, env, PLATFORM as NodeJS.Platform);
    const r = await io.spawn(command, words, {
      cwd: folder, env, input: "", timeoutMs: GIT_TIMEOUT * 1000, maxOutput: GIT_MAX_OUTPUT,
      ...(windowsVerbatimArguments ? { windowsVerbatimArguments } : {}), ...(io.signal ? { signal: io.signal } : {}),
    });
    if (r.timedOut) throw new GitTimeout(`git did not answer within ${GIT_TIMEOUT} s`);
    if (r.error) {
      checkAbort(io);
      if ((r.error as NodeJS.ErrnoException).code === "output_cap") throw new ActionError("output_cap", `git wrote more than ${GIT_MAX_OUTPUT} characters`);
      throw startError(io, r.error, exe, folder);
    }
    if (check && r.code !== 0) throw new ActionError("git_failed", `git ${all[0]}: ${pyStrip(r.stderr)}`);
    return { code: r.code ?? -1, out: r.rawStdout ? fsdecode(r.rawStdout) : r.stdout, err: r.stderr };
  };
  try {
    return await fn({ io, git: run });
  } finally {
    if (hooks !== undefined) {
      try {
        rmdirEntry(io.fs, hooks);
      } catch {
        // as in Python: only an empty folder goes, and the answer stands
      }
    }
  }
}

// ------------------------------------------------------------------ request values

export async function workspaceRoot(ctx: GitContext, cwd: V | undefined): Promise<string> {
  if (!isCwd(ctx.io, cwd)) throw new Precondition("bad_request", "cwd is not a directory");
  const { code, out } = await ctx.git(["rev-parse", "--show-toplevel"], cwd);
  if (code !== 0 || !pyStrip(out)) throw new Precondition("not_a_git_repo", "cwd is not inside a git work tree");
  return realpath(ctx.io, pyStrip(out));
}

/** `cwd and os.path.isdir(cwd)`. A number is a file descriptor there, never one of a folder. */
function isCwd(io: PathIo, cwd: V | undefined): cwd is string {
  if (typeof cwd === "string") return cwd !== "" && isDir(io, cwd);
  if (typeof cwd === "bigint" && BigInt.asIntN(32, cwd) !== cwd) throw new PyUncaught("OverflowError", `fd is ${cwd > 0n ? "greater than maximum" : "less than minimum"}`);
  const type = Array.isArray(cwd) && cwd.length > 0 ? "list" : isDict(cwd) && cwd.size > 0 ? "dict" : typeof cwd === "number" && cwd !== 0 ? "float" : null;
  if (type) throw new PyUncaught("TypeError", `${PLATFORM === "win32" ? "_path_isdir" : "stat"}: path should be string, bytes, os.PathLike or integer, not ${type}`);
  return false;
}

export function resolveArg(cwd: string, value: V | undefined, what: string): { full: string; parent: string; name: string } {
  if (typeof value !== "string" || !pyStrip(value) || value.includes("\0")) throw new Precondition("bad_request", `${what} must be a non-empty path`);
  const full = join(cwd, value);
  const cut = full.replace(/[\\/]+$/, "") || full;
  const path = pyPathFor(PLATFORM);
  const name = path.basename(cut);
  if (["", ".", ".."].includes(name)) throw new Precondition("bad_request", `${what} must name a file or directory`);
  return { full, parent: path.dirname(cut), name };
}

/** Checked source and destination for move and copy (the shared path rules). */
export interface Paths {
  root: string;
  src: string;
  dst: string;
  relSrc: string;
  relDst: string;
}

/** The root of a move or copy. Without git at all, the session's working folder; a folder git does know (inside `.git`, a bare repository, a refused owner) keeps the refusal. */
async function pathsRoot(ctx: GitContext, cwd: V | undefined): Promise<string> {
  try {
    return await workspaceRoot(ctx, cwd);
  } catch (e) {
    if (!(e instanceof Precondition) || e.name !== "not_a_git_repo") throw e;
    const { code, err } = await ctx.git(["rev-parse", "--git-dir"], cwd as string);
    if (code === 0 || !err.toLowerCase().includes("not a git repository")) throw e;
    return realpath(ctx.io, cwd as string);
  }
}

/** `srcRoots`, `dstRoots`: extra real roots a copy's source or destination may sit under. */
export async function checkedPaths(ctx: GitContext, req: D, srcRoots: readonly string[] = [], dstRoots: readonly string[] = []): Promise<Paths> {
  const { io } = ctx;
  const cwd = req.get("cwd");
  const given = req.get("args");
  const args: D = isDict(given) ? given : new Map();
  const root = await pathsRoot(ctx, cwd);
  const from = resolveArg(cwd as string, args.get("src"), "src");
  const to = resolveArg(cwd as string, args.get("dst"), "dst");
  const inGit = (): Precondition => new Precondition("inside_git_dir", "neither path may be inside .git");
  if (hasGitComponent(args.get("src") as string) || hasGitComponent(args.get("dst") as string)) throw inGit();
  if (!lexists(io, from.full)) throw new Precondition("src_missing", `${args.get("src") as string} does not exist`);
  // The place of the source (its folder resolved, the entry itself not followed) and, for a link, its target must both be inside the workspace.
  const src = join(realpath(io, from.parent), from.name);
  const srcReal = realpath(io, from.full);
  if (!isDir(io, to.parent)) throw new Precondition("dst_parent_missing", "the destination's parent directory does not exist");
  const dst = join(realpath(io, to.parent), to.name);
  const baseOf = (p: string, more: readonly string[]): string | undefined => [root, ...more].find((r) => isInside(io, r, p));
  const srcBase = baseOf(src, srcRoots);
  if (srcBase === undefined || !isInside(io, srcBase, srcReal)) throw new Precondition("outside_workspace", "src resolves outside the workspace root");
  const dstBase = baseOf(dst, dstRoots);
  if (dstBase === undefined) throw new Precondition("outside_workspace", "dst resolves outside the workspace root");
  for (const [p, base] of [[src, srcBase], [srcReal, srcBase], [dst, dstBase]] as const) if (hasGitComponent(relpath(io, p, base))) throw inGit();
  if (lexists(io, dst)) throw new Precondition("dst_exists", `${args.get("dst") as string} already exists`);
  const rel = (p: string, base: string): string => (base === root ? relpath(io, p, root) : p);
  return { root, src, dst, relSrc: rel(src, srcBase), relDst: rel(dst, dstBase) };
}

const noRecords = (out: string): boolean => out.replaceAll("\0", "") === "";

export async function tracked(ctx: GitContext, root: string, rel: string): Promise<boolean> {
  const { code, out } = await ctx.git(["ls-files", "-z", "--", rel], root);
  return code === 0 && !noRecords(out);
}

export async function clean(ctx: GitContext, root: string, rel: string): Promise<boolean> {
  const { code, out } = await ctx.git(["status", "--porcelain", "-z", "--untracked-files=all", "--", rel], root);
  return code === 0 && noRecords(out);
}

export interface OpsConfig {
  copyMaxBytes: bigint;
  worktreeDisposable: string[];
  baseBranch: string | null;
}

/** The `safety.ops` object; a whole config with `safety.ops` inside is accepted too. A value of the wrong type is the default. */
export function opsConfig(given: V | undefined): OpsConfig {
  let cfg: D = isDict(given) ? given : new Map();
  const safety = cfg.get("safety");
  const ops = isDict(safety) ? safety.get("ops") : undefined;
  if (isDict(ops)) cfg = ops;
  const [cap, disposable, base] = [cfg.get("copyMaxBytes"), cfg.get("worktreeDisposable"), cfg.get("baseBranch")];
  return {
    copyMaxBytes: typeof cap === "bigint" && cap >= 0n ? cap : DEFAULT_COPY_MAX_BYTES,
    worktreeDisposable: Array.isArray(disposable) && disposable.every((x) => typeof x === "string") ? disposable : [...DEFAULT_DISPOSABLE],
    baseBranch: typeof base === "string" && pyLstrip(base) ? base : null,
  };
}

/** The base branch as [ref, sha]: the configured one, else the remote's default, `main` or `master`. */
export async function resolveBase(ctx: GitContext, cwd: string, configured: string | null): Promise<[ref: string, sha: string]> {
  const shaOf = async (ref: string): Promise<string | null> => {
    const { code, out } = await ctx.git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd);
    return code === 0 ? pyStrip(out) : null;
  };
  if (configured) {
    const sha = await shaOf(configured);
    if (sha === null) throw new Precondition("base_branch_unknown", `safety.ops.baseBranch ${pyRepr(configured)} does not resolve`);
    return [configured, sha];
  }
  const { code, out } = await ctx.git(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], cwd);
  for (const ref of [...(code === 0 && pyStrip(out) ? [pyStrip(out)] : []), "refs/heads/main", "refs/heads/master"]) {
    const sha = await shaOf(ref);
    if (sha !== null) return [ref, sha];
  }
  throw new Precondition("base_branch_unknown", "no origin HEAD, main or master; set safety.ops.baseBranch");
}
