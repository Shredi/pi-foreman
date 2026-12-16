// The pi-subagents post-create hook (scripts/foreman_worktree_setup.py), before launcher cutover.
import { constants } from "node:os";
import * as path from "node:path";
import { chmod, isDir, lexists, mode, symlink } from "./fsroot-compat.ts";
import { envGet, isSandboxRefusal, pyTextLines } from "./hookio.ts";
import type { PortIo, PortOutput } from "./paritykit.ts";
import { isDict, pyJsonParse, pyTruthy, type PyDict } from "./pyjson.ts";
import { pyOSError } from "./pytext.ts";

export const LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json"] as const;
export const NPM_TIMEOUT = 540;

export function isLink(p: string, io: PortIo): boolean {
  return io.fs.readlink?.(p) != null;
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
  const exts = win ? (envGet(io.env, "PATHEXT", platform) || ".COM;.EXE;.BAT;.CMD;.VBS;.JS;.WS;.MSC").split(";").filter(Boolean) : [""];
  for (const dir of dirs) for (const ext of exts) {
    const candidate = path.join(dir, `npm${ext}`);
    if (io.fs.isExecutable?.(candidate)) return io.fs.resolve(candidate);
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

function copyTree(src: string, dst: string, io: PortIo, links: QueuedLink[], dirModes: [string, number][], visited: ReadonlySet<string>, onCreate?: () => void): void {
  const fs = io.fs;
  const srcMode = mode(fs, src);
  fs.mkdir(dst, { recursive: false });
  onCreate?.();
  if (srcMode !== null) dirModes.push([dst, srcMode]);
  for (const name of fs.readdir(src)) {
    const from = path.join(src, name), to = path.join(dst, name);
    const link = fs.readlink?.(from);
    if (link != null) links.push([link, from, to, visited]);
    else if (isDir(fs, from)) copyTree(from, to, io, links, dirModes, visited);
    else {
      const bits = mode(fs, from);
      fs.copyFile(from, to);
      if (bits !== null) copyMode(fs, to, bits);
    }
  }
}

export async function materialise(worktree: string, repoRoot: string | null, io: PortIo, platform = process.platform): Promise<string> {
  const fs = io.fs;
  const nm = path.join(worktree, "node_modules");
  if (!isLink(nm, io)) return `node_modules is not a link in ${worktree}: nothing to do`;
  if (!LOCKFILES.some((f) => fs.isFile(path.join(worktree, f)))) return `no lockfile in ${worktree}: node_modules link kept`;
  let target: string | null = null;
  try {
    target = fs.realpath(nm);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException | undefined)?.code;
    if (isSandboxRefusal(e) || (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ELOOP")) throw e;
  }
  if ((!target || !isDir(fs, target)) && repoRoot) target = path.join(repoRoot, "node_modules");
  if (target && isDir(fs, target)) {
    const tmp = nm + ".foreman-tmp";
    // Probe the entry itself before any following probe, including lexists on a guarded root.
    if (isLink(tmp, io)) throw fileExists(tmp, platform);
    if (lexists(fs, tmp)) {
      if (!isDir(fs, tmp)) throw fileExists(tmp, platform);
      fs.remove(tmp, { recursive: true });
    }
    let created = false;
    try {
      const links: QueuedLink[] = [];
      const dirModes: [string, number][] = [];
      copyTree(target, tmp, io, links, dirModes, new Set(), () => { created = true; });
      // Windows parity exception: node:fs cannot tell a junction from a directory symlink. Python copies nested junctions;
      // this port recreates them as symlinks when allowed, and copies directory targets when the OS denies link creation.
      for (const [link, from, dest, visited] of links) {
        try {
          symlink(fs, link, dest);
        } catch (e) {
          const code = (e as NodeJS.ErrnoException | undefined)?.code;
          if (isSandboxRefusal(e) || (code !== "EPERM" && code !== "EACCES") || !isDir(fs, from)) throw e;
          const source = fs.realpath(from);
          if (visited.has(source)) throw e;
          // Track only this branch: different links may legitimately point to the same directory.
          copyTree(source, dest, io, links, dirModes, new Set([...visited, source]));
        }
      }
      // Fallbacks can append children to an earlier directory. Set modes child-first, after all copies and links are done.
      for (const [dir, bits] of dirModes.reverse()) copyMode(fs, dir, bits);
    } catch (e) {
      try {
        if (created && !isLink(tmp, io) && isDir(fs, tmp)) fs.remove(tmp, { recursive: true });
      } catch (cleanup) {
        if (isSandboxRefusal(cleanup)) throw cleanup;
      }
      if (!created && !isSandboxRefusal(e) && (e as NodeJS.ErrnoException | undefined)?.code === "EEXIST") throw fileExists(tmp, platform);
      throw e;
    }
    fs.remove(nm);
    fs.rename(tmp, nm);
    return `node_modules copied from ${target} into ${worktree}`;
  }
  fs.remove(nm);
  const npm = whichNpm(io, platform);
  if (!npm) return `node_modules link removed in ${worktree} but the target has none and npm is missing`;
  const batch = platform === "win32" && /\.(cmd|bat)$/i.test(npm);
  if (batch && /["<>|&^%!\r\n]/.test(npm)) throw new Error("unsafe metacharacter in npm batch path");
  const res = await io.spawn(batch ? envGet(io.env, "ComSpec", platform) || "cmd.exe" : npm,
    batch ? ["/d", "/s", "/c", `""${npm}" ci"`] : ["ci"],
    { cwd: worktree, timeoutMs: NPM_TIMEOUT * 1000, env: io.env, ...(batch ? { windowsVerbatimArguments: true } : {}) });
  if (res.timedOut) throw new Error(`npm ci timed out after ${NPM_TIMEOUT} seconds`);
  if (res.error) throw res.error;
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
    line = await materialise(io.fs.resolve(raw), typeof repoRoot === "string" ? repoRoot : null, io, platform);
  } catch (e) {
    if (isSandboxRefusal(e)) throw e;
    line = `failed: ${e instanceof Error ? e.message : String(e)}`;
  }
  return { exit: 0, stdout: pyTextLines("{}\n", platform), stderr: pyTextLines(`foreman-worktree-setup: ${line}\n`, platform) };
}
