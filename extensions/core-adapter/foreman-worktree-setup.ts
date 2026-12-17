// The pi-subagents post-create hook (scripts/foreman_worktree_setup.py), before launcher cutover.
import { constants } from "node:os";
import { chmod, isDir, lexists, mode, realpathRaw, symlink } from "./fsroot-compat.ts";
import { envGet, isSandboxRefusal, pyFsError, pyOutput, pyPathPredicate } from "./hookio.ts";
import type { PortIo, PortOutput } from "./paritykit.ts";
import { isDict, pyJsonParse, pyTruthy, type PyDict } from "./pyjson.ts";
import { pyAbspath, pyPathFor } from "./pypath.ts";
import { PyOSError, pyOSError, pyRepr } from "./pytext.ts";

const pyPath = pyPathFor(process.platform);

export const LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json"] as const;
export const NPM_TIMEOUT = 540;

export function isLink(p: string, io: PortIo): boolean {
  return pyPathPredicate(() => io.fs.readlink?.(p) != null, false);
}

export function readInput(io: PortIo): PyDict {
  // The runner supplies only bytes already ready to read (on Windows, only regular-file stdin).
  try {
    const value = pyJsonParse(io.stdin);
    if (isDict(value)) return value;
  } catch {
    // Empty, malformed or unreadable input is not a reason to skip the worktree.
  }
  return new Map();
}

export function whichNpm(io: PortIo, platform = process.platform): string | null {
  const win = platform === "win32";
  const search = envGet(io.env, "PATH", platform) ?? (win ? ".;C:\\bin" : "/bin:/usr/bin");
  if (!search) return null;
  const dirs = search.split(win ? ";" : ":");
  if (win && envGet(io.env, "NoDefaultCurrentDirectoryInExePath", platform) === undefined) dirs.unshift(".");
  const exts = win ? (envGet(io.env, "PATHEXT", platform) || ".COM;.EXE;.BAT;.CMD;.VBS;.JS;.WS;.MSC").split(";").filter(Boolean).map((ext) => ext.replace(/\.+$/, "")) : [""];
  const seen = new Set<string>();
  for (const dir of dirs) {
    const key = pyPathFor(platform).normcase(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    for (const ext of exts) {
      const candidate = pyPath.join(dir, `npm${ext}`);
      if (pyPathPredicate(() => io.fs.isExecutable?.(candidate) ?? false, false)) return candidate;
    }
  }
  return null;
}

function fileExists(p: string, platform: NodeJS.Platform): Error {
  const error = Object.assign(new Error(), { code: "EEXIST" });
  return Object.assign(pyOSError(error, [p], platform) as Error, { code: error.code });
}

function copyMode(fs: PortIo["fs"], dst: string, bits: number): void {
  try {
    chmod(fs, dst, bits);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException | undefined)?.code;
    if (isSandboxRefusal(e) || (code !== "EPERM" && code !== "EACCES")) throw e;
  }
}

type QueuedLink = [target: string, from: string, dest: string, visited: ReadonlySet<string>];
type CopyError = [src: string, dst: string, why: string];
type Copy = { fs: PortIo["fs"]; platform: NodeJS.Platform; links: QueuedLink[]; dirs: [src: string, dst: string, mode: number | null][]; errors: CopyError[] };

function collectCopyError(copy: Copy, e: unknown, from: string, to: string): void {
  if (isSandboxRefusal(e)) throw e;
  const file = (e as NodeJS.ErrnoException | undefined)?.path;
  const why = pyFsError(e, [typeof file === "string" ? file : from], copy.platform);
  if (!(why instanceof PyOSError)) throw e;
  // shutil.Error holds str(error), including a SpecialFileError's backtick-quoted name.
  copy.errors.push([from, to, why.message]);
}

function copyTree(src: string, dst: string, copy: Copy, visited: ReadonlySet<string>, onCreate?: () => void): void {
  const { fs, platform, links, dirs } = copy;
  let names: string[];
  try {
    names = fs.readdir(src);
  } catch (e) {
    // copytree scans before mkdir. A failed scan at the top is a direct OSError; a parent collects it for a child.
    if (isSandboxRefusal(e)) throw e;
    throw pyFsError(e, [src], platform);
  }
  const srcMode = mode(fs, src);
  try {
    fs.mkdir(dst, { recursive: false });
  } catch (e) {
    if (isSandboxRefusal(e)) throw e;
    if ((e as NodeJS.ErrnoException | undefined)?.code === "EEXIST") throw fileExists(dst, platform);
    throw pyFsError(e, [dst], platform);
  }
  onCreate?.();
  dirs.push([src, dst, srcMode]);
  for (const name of names) {
    const from = pyPath.join(src, name), to = pyPath.join(dst, name);
    try {
      const link = pyPathPredicate(() => fs.readlink?.(from), null);
      if (link != null) links.push([link, from, to, visited]);
      else if (pyPathPredicate(() => isDir(fs, from), false)) copyTree(from, to, copy, visited);
      else {
        const bits = mode(fs, from);
        // copytree's DirEntry stat is cached before reading the file (which can advance the source atime).
        if (fs.copyTimes) fs.copyTimes(from, to, { copyFile: true });
        else fs.copyFile(from, to);
        if (bits !== null) copyMode(fs, to, bits);
      }
    } catch (e) {
      collectCopyError(copy, e, from, to);
    }
  }
}

export async function materialise(worktree: string, repoRoot: string | null, io: PortIo, platform = process.platform): Promise<string> {
  const fs = io.fs;
  const nm = pyPath.join(worktree, "node_modules");
  const removeLink = (): void => {
    try { fs.remove(nm); }
    catch (e) { throw pyFsError(e, [nm], platform); }
  };
  if (!isLink(nm, io)) return `node_modules is not a link in ${worktree}: nothing to do`;
  if (!LOCKFILES.some((f) => pyPathPredicate(() => fs.isFile(pyPath.join(worktree, f)), false))) return `no lockfile in ${worktree}: node_modules link kept`;
  let target: string | null = null;
  try {
    target = realpathRaw(fs, nm);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException | undefined)?.code;
    if (isSandboxRefusal(e) || (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ELOOP")) throw e;
  }
  const directory = (p: string) => pyPathPredicate(() => isDir(fs, p), false);
  if ((!target || !directory(target)) && repoRoot) target = pyPath.join(repoRoot, "node_modules");
  if (target && directory(target)) {
    const tmp = nm + ".foreman-tmp";
    // Probe the entry itself before any following probe, including lexists on a guarded root.
    if (isLink(tmp, io)) throw fileExists(tmp, platform);
    if (pyPathPredicate(() => lexists(fs, tmp), false)) {
      if (!directory(tmp)) throw fileExists(tmp, platform);
      try {
        fs.remove(tmp, { recursive: true });
      } catch (e) {
        // shutil.rmtree(ignore_errors=True) lets copytree attempt its own mkdir. Never ignore containment refusals.
        const code = (e as NodeJS.ErrnoException | undefined)?.code;
        if (isSandboxRefusal(e) || !code || !Object.hasOwn(constants.errno, code)) throw e;
      }
    }
    let created = false;
    try {
      const copy: Copy = { fs, platform, links: [], dirs: [], errors: [] };
      copyTree(target, tmp, copy, new Set(), () => { created = true; });
      // Windows parity exception: node:fs cannot tell a junction from a directory symlink. Python copies nested junctions;
      // this port recreates them as symlinks when allowed, and copies directory targets when the OS denies link creation.
      for (const [link, from, dest, visited] of copy.links) {
        try {
          symlink(fs, link, dest);
        } catch (e) {
          const code = (e as NodeJS.ErrnoException | undefined)?.code;
          if (isSandboxRefusal(e) || (code !== "EPERM" && code !== "EACCES") || !directory(from)) throw e;
          const source = realpathRaw(fs, from);
          if (visited.has(source)) throw e;
          // Track only this branch: different links may legitimately point to the same directory.
          try {
            copyTree(source, dest, copy, new Set([...visited, source]));
          } catch (error) {
            collectCopyError(copy, error, from, dest);
          }
          continue;
        }
        try { fs.copyTimes?.(from, dest, { followSymlinks: false }); }
        catch (e) { collectCopyError(copy, e, from, dest); }
      }
      // Link fallbacks can append children. Set times and then modes child-first after all entries are in place.
      for (const [from, to, bits] of copy.dirs.reverse()) {
        try {
          fs.copyTimes?.(from, to);
          if (bits !== null) copyMode(fs, to, bits);
        } catch (e) { collectCopyError(copy, e, from, to); }
      }
      if (copy.errors.length) throw new Error(`[${copy.errors.map((row) => `(${row.map(pyRepr).join(", ")})`).join(", ")}]`);
    } catch (e) {
      try {
        if (created && !isLink(tmp, io) && directory(tmp)) fs.remove(tmp, { recursive: true });
      } catch (cleanup) {
        if (isSandboxRefusal(cleanup)) throw cleanup;
      }
      throw e;
    }
    removeLink();
    try {
      fs.rename(tmp, nm);
    } catch (e) {
      throw pyFsError(e, [tmp, nm], platform);
    }
    return `node_modules copied from ${target} into ${worktree}`;
  }
  removeLink();
  const npm = whichNpm(io, platform);
  if (!npm) return `node_modules link removed in ${worktree} but the target has none and npm is missing`;
  // Unlike POSIX, CreateProcess locates the executable before switching the child's cwd.
  const command = platform === "win32" ? fs.resolve(npm) : npm;
  const batch = platform === "win32" && /\.(cmd|bat)$/i.test(command);
  if (batch && /["<>|&^%!\r\n]/.test(command)) throw new Error("unsafe metacharacter in npm batch path");
  const res = await io.spawn(batch ? envGet(io.env, "ComSpec", platform) || "cmd.exe" : command,
    batch ? ["/d", "/s", "/c", `""${command}" ci"`] : ["ci"],
    { cwd: worktree, timeoutMs: NPM_TIMEOUT * 1000, env: io.env, discardOutput: true, ...(batch ? { windowsVerbatimArguments: true } : {}) });
  if (res.timedOut) throw new Error(`Command '[${pyRepr(npm)}, 'ci']' timed out after ${NPM_TIMEOUT} seconds`);
  if (res.error) {
    if (platform !== "win32" && (res.error as NodeJS.ErrnoException).code === "ENOEXEC") {
      throw new PyOSError(`[Errno ${constants.errno.ENOEXEC}] Exec format error: ${pyRepr(npm)}`);
    }
    throw pyOSError(res.error, [npm], platform);
  }
  const code = res.code ?? (res.signal ? -constants.signals[res.signal] : null);
  if (code === null || !Number.isFinite(code)) throw new Error("npm ci returned no exit status");
  return `npm ci in ${worktree} exited ${code}`;
}

export async function main(argv: string[], io: PortIo, { platform = process.platform }: { platform?: NodeJS.Platform } = {}): Promise<PortOutput> {
  let line: string;
  try {
    const info = readInput(io);
    const fromInput = info.get("worktreePath");
    const raw = argv.length > 0 ? argv[0] : (pyTruthy(fromInput) ? fromInput : io.cwd);
    if (typeof raw !== "string") {
      const kind = { boolean: "bool", number: "float", bigint: "int", object: Array.isArray(raw) ? "list" : "dict" };
      const type = kind[typeof raw as keyof typeof kind];
      throw new TypeError(platform === "win32" ? `_getfullpathname: path should be string, bytes or os.PathLike, not ${type}`
        : `expected str, bytes or os.PathLike object, not ${type}`);
    }
    const repoRoot = info.get("repoRoot");
    line = await materialise(pyAbspath(process.platform, io.cwd, raw), typeof repoRoot === "string" ? repoRoot : null, io, platform);
  } catch (e) {
    if (isSandboxRefusal(e)) throw e;
    const { path, dest } = (e ?? {}) as NodeJS.ErrnoException & { dest?: string };
    const names = [path, dest].filter((p): p is string => typeof p === "string");
    const formatted = pyFsError(e, names, platform);
    line = `failed: ${formatted instanceof Error ? formatted.message : String(formatted)}`;
  }
  return pyOutput({ exit: 0, stdout: "{}\n", stderr: `foreman-worktree-setup: ${line}\n` }, platform, [], Boolean(io.stdoutSurrogateEscape));
}
