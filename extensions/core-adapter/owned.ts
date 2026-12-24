// Owned paths outside the workspace (harness-friction, ledger items 1, 2, 12; docs/permissions.md,
// "Owned paths"). One pure source for the dirs the foreman session owns, shared by the overlay
// (children are kept out), the shell write guard (`--allow-dir`), `foreman_wait` file paths and
// the read-budget exemptions. The gate's rules that grant the same dirs (docs/permissions.md,
// "Owned paths") must stay in step with it.
import * as fs from "node:fs";
import * as path from "node:path";
import { SCRATCH_DIR_NAME } from "./childscratch.ts";
import { longForm, type Resolver } from "./pathnorm.ts";
import { updatesDir } from "./pkgupdates.ts";
import type { Spawner } from "./spawn.ts";

/** True when the session cwd is the package root or inside it (a dev checkout). Paths are resolved through symlinks; case-insensitive on win32/darwin. */
export function isSelfHost(cwd: string, pkgRoot: string, platform: string = process.platform): boolean {
  const real = (p: string): string => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };
  const fold = platform === "win32" || platform === "darwin";
  const norm = (p: string): string => (fold ? p.toLowerCase() : p);
  const rel = (platform === "win32" ? path.win32 : path.posix).relative(norm(real(pkgRoot)), norm(real(cwd)));
  return rel === "" || (!rel.startsWith("..") && !(platform === "win32" ? path.win32 : path.posix).isAbsolute(rel));
}

export interface OwnedRoots {
  /** Read and write for the foreman. `sessions/*` is a wildcard segment (one dir per session). */
  readWrite: string[];
  /** Read only (reads of any role). */
  readOnly: string[];
  /** The session's scratch base (`<worktree root>/.foreman/scratch`, else `<tmpRoot>/pi-foreman-scratch`): each child owns only its own subdir (`$FOREMAN_SCRATCH`). */
  childScratchRoot: string;
  /** `<tmpRoot>/pi-foreman-scratch`, where lanes of older runs may still lie. */
  tmpScratchRoot: string;
  /** The global npm root when resolved (also the last `readOnly` entry). */
  npmRoot?: string;
  /** Block globs of a custom worktree root (worktreeroot.ts rootTemplateGlobs); the overlay adds them to the child block. */
  worktreeGlobs?: string[];
}

export interface OwnedInput {
  agentDir: string;
  /** Root of the workspace (worktree root for a worktree). */
  workspaceRoot: string;
  /** The OS temp dir, resolved the way childscratch.ts resolves it (realpath). */
  tmpRoot: string;
  /** The session's worktree-side scratch base (`<root>/.foreman/scratch`); absent: the temp folder. */
  scratchBase?: string;
  npmRoot?: string | null;
  /** A custom worktree root (spelled and real) for a session whose workspace is the main checkout: owned instead of `<ws>.worktrees`. */
  worktreeRoot?: string[];
  /** Block globs of the custom root (all repos under it). */
  worktreeGlobs?: string[];
}

/** The agent state dir: read-only for every session, see `ledgerClosedRoots` for the one exception. */
const stateRoot = (agentDir: string): string => path.join(agentDir, "pi-foreman");

export function ownedRoots(i: OwnedInput): OwnedRoots {
  const ws = path.resolve(i.workspaceRoot);
  const readWrite = [
    path.join(i.agentDir, "pi-foreman", "handoffs"),
    path.join(i.agentDir, "sessions", "*", "subagent-artifacts"),
    ...(i.worktreeRoot?.length ? [...new Set(i.worktreeRoot.map((r) => path.resolve(r)))] : [path.join(path.dirname(ws), `${path.basename(ws)}.worktrees`)]),
  ];
  const readOnly = [stateRoot(i.agentDir), path.join(i.agentDir, "foreman.json"), path.join(i.agentDir, "settings.json")];
  if (i.npmRoot) readOnly.push(path.resolve(i.npmRoot));
  const tmpScratchRoot = path.join(i.tmpRoot, SCRATCH_DIR_NAME);
  return { readWrite, readOnly, childScratchRoot: i.scratchBase ?? tmpScratchRoot, tmpScratchRoot, ...(i.npmRoot ? { npmRoot: path.resolve(i.npmRoot) } : {}), ...(i.worktreeGlobs?.length ? { worktreeGlobs: i.worktreeGlobs } : {}) };
}

/**
 * The owned read-write roots as literal dirs: the `*` segment (one dir per session) is expanded from disk. A root that holds the child scratch base
 * `exclude` (`<root>/.foreman/scratch`) is replaced by the directories beside the path down to it, so no shell write reaches the scratch lanes.
 */
export function literalOwnedDirs(roots: string[], exclude?: string, platform: string = process.platform): string[] {
  const out: string[] = [];
  const fold = (x: string): string => (platform === "win32" || platform === "darwin" ? x.toLowerCase() : x);
  const real = (p: string): string => {
    try {
      return fs.realpathSync(p);
    } catch {
      return p;
    }
  };
  for (const r of roots) {
    const i = r.split(path.sep).indexOf("*");
    if (i < 0) {
      const rel = exclude ? path.relative(fold(real(r)), fold(exclude)) : "";
      if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
        out.push(r);
        continue;
      }
      let cur = r;
      for (const seg of rel.split(path.sep)) {
        try {
          for (const e of fs.readdirSync(cur, { withFileTypes: true })) if (e.isDirectory() && fold(e.name) !== seg) out.push(path.join(cur, e.name));
        } catch {
          // the dir does not exist yet: nothing to allow
        }
        cur = path.join(cur, seg);
      }
      continue;
    }
    const parts = r.split(path.sep);
    const parent = parts.slice(0, i).join(path.sep) || path.sep;
    try {
      for (const e of fs.readdirSync(parent, { withFileTypes: true })) if (e.isDirectory()) out.push(path.join(parent, e.name, ...parts.slice(i + 1)));
    } catch {
      // the parent does not exist yet: nothing to allow
    }
  }
  return out;
}

/** The handoffs root (`<agentDir>/pi-foreman/handoffs`) among the read-write roots, if any. */
export const handoffsRootOf = (readWrite: string[]): string | undefined => readWrite.find((r) => path.basename(r) === "handoffs");

/**
 * The handoff dirs under `root` that belong to the session with intercom id `id`: the `parent` file (the
 * opener's id) or the `child` file (the opened session's id) of the dir holds it (scripts/foreman_session.py).
 * Empty without an id or a root.
 */
export function ownHandoffDirs(root: string | undefined, id: string | null | undefined): string[] {
  if (!root || !id) return [];
  const out: string[] = [];
  try {
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const dir = path.join(root, e.name);
      for (const f of ["parent", "child"]) {
        try {
          if (fs.readFileSync(path.join(dir, f), "utf8").split(/\r?\n/)[0].trim() === id) {
            out.push(dir);
            break;
          }
        } catch {
          // absent
        }
      }
    }
  } catch {
    // no handoffs dir
  }
  return out;
}

/** The handoff dirs under `root` whose `parent` file names session `id`: the dirs of sessions `id` opened. */
export function openedHandoffDirs(root: string | undefined, id: string | null | undefined): string[] {
  if (!root || !id) return [];
  return ownHandoffDirs(root, id).filter((dir) => {
    try {
      return fs.readFileSync(path.join(dir, "parent"), "utf8").split(/\r?\n/)[0].trim() === id;
    } catch {
      return false;
    }
  });
}

/**
 * The handoff dirs under `root` whose `child` file names session `id`: the dirs where this session is the opened
 * (child) side. Dirs where it is the parent never count: the ask state and the parent-ruling gate read only these.
 */
export function childHandoffDirs(root: string | undefined, id: string | null | undefined): string[] {
  if (!root || !id) return [];
  const out: string[] = [];
  try {
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const dir = path.join(root, e.name);
      try {
        if (fs.readFileSync(path.join(dir, "child"), "utf8").split(/\r?\n/)[0].trim() === id) out.push(dir);
      } catch {
        // absent
      }
    }
  } catch {
    // no handoffs dir
  }
  return out;
}

/** `p` is `root` or below it; `root` may carry `*` segments (matching one path segment). */
export function underOwned(root: string, p: string, platform: string = process.platform): boolean {
  const impl = platform === "win32" ? path.win32 : path.posix;
  const fold = (x: string): string => (platform === "win32" || platform === "darwin" ? x.toLowerCase() : x);
  const r = fold(impl.resolve(root)).split(impl.sep);
  const t = fold(impl.resolve(p)).split(impl.sep);
  if (t.length < r.length) return false;
  return r.every((seg, n) => (seg === "*" ? t[n] !== "" : seg === t[n]));
}

export interface LedgerTarget {
  agentDir: string;
  /** Root of the session's workspace. */
  workspaceRoot: string;
  file: string;
  /** The realpath of an existing path, null for a missing one (pathnorm.ts nativeResolver). */
  real: Resolver;
  platform: string;
}

/**
 * The owned roots in which `file` is no ledger of this session: all of them, but without `<agentDir>/pi-foreman` when the workspace root is one update
 * folder (`<agentDir>/pi-foreman/updates/<name>`, pkghandover.ts) and `file` lies in it. Real paths decide, so any spelling matches and a link out does not.
 */
export function ledgerClosedRoots(owned: OwnedRoots, i: LedgerTarget): string[] {
  const impl = i.platform === "win32" ? path.win32 : path.posix;
  const realOf = (p: string): string => longForm(i.platform, impl.resolve(p), i.real);
  const ws = realOf(i.workspaceRoot);
  const parent = impl.dirname(ws);
  const updates = realOf(updatesDir(i.agentDir));
  const ownFolder = underOwned(updates, parent, i.platform) && underOwned(parent, updates, i.platform) && underOwned(ws, realOf(i.file), i.platform);
  return [...owned.readWrite, ...owned.readOnly.filter((r) => !ownFolder || r !== stateRoot(i.agentDir))];
}

export interface NpmRootInput {
  spawn: Spawner;
  env: Record<string, string | undefined>;
  platform: string;
  execPath: string;
}

export const NPM_ROOT_TIMEOUT_MS = 4000;

/**
 * The global npm root: `npm root -g` (4 s cap), else `npm_config_prefix`, else the prefix of the
 * running node binary, POSIX `<prefix>/lib/node_modules`, Windows `<prefix>\node_modules` or
 * `%AppData%\npm\node_modules`. Null when nothing resolves. No environment override of the
 * result. Callers go through `npmRootOnce`, which runs it once per process.
 */
export async function resolveNpmRoot(i: NpmRootInput): Promise<string | null> {
  const win = i.platform === "win32";
  const impl = win ? path.win32 : path.posix;
  try {
    const r = await i.spawn(win ? "npm.cmd" : "npm", ["root", "-g"], { timeoutMs: NPM_ROOT_TIMEOUT_MS });
    const lines = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const last = lines[lines.length - 1];
    if (!r.error && !r.timedOut && r.code === 0 && last && impl.isAbsolute(last)) return last;
  } catch {
    // fall through to the prefix
  }
  const prefix = i.env.npm_config_prefix || i.env.NPM_CONFIG_PREFIX;
  if (win) {
    if (prefix) return impl.join(prefix, "node_modules");
    return i.env.APPDATA ? impl.join(i.env.APPDATA, "npm", "node_modules") : null;
  }
  const base = prefix || (i.execPath ? impl.dirname(impl.dirname(i.execPath)) : "");
  return base ? impl.join(base, "lib", "node_modules") : null;
}

/** Process-wide npm-root state on `globalThis[Symbol.for("pi-foreman.npm-root")]`; see `npmRootOnce`. */
interface NpmRootSlot {
  /** Test seam: the root every lookup of this process answers with (null = none); set only by the test preload (_hermetic-env.mjs). */
  seed?: string | null;
  pending?: Promise<string | null>;
  /** The raw answer of `npm root -g` in this process: the absolute path npm printed, "" when it failed, timed out or printed nothing usable; unset until known. */
  npmAnswer?: string;
}

/**
 * `resolveNpmRoot`, run at most once per process: every session shares the one promise. The sync model-data lookup of
 * pi-model-data.mjs shares the one `npm root -g` answer through `npmAnswer` in a slot on `globalThis` under
 * `Symbol.for("pi-foreman.npm-root")`: a known answer is reused (a known "" goes on to the prefix fallback like a failed npm), and
 * this function records the answer it gets. The one case that cannot share is a sync model-data lookup while the first session's
 * lookup is still in flight (at most 4 s): it cannot wait, so it starts its own npm. The slot also carries, as the test seam, `seed`,
 * set by the test preload so that no test session starts `npm`. There is no environment override of the result.
 */
export function npmRootOnce(i: NpmRootInput): Promise<string | null> {
  const g = globalThis as Record<symbol, NpmRootSlot | undefined>;
  const key = Symbol.for("pi-foreman.npm-root");
  const slot = (g[key] ??= {});
  if (slot.seed !== undefined) return Promise.resolve(slot.seed);
  if (slot.pending) return slot.pending;
  const win = i.platform === "win32";
  const known = slot.npmAnswer;
  const spawn: Spawner =
    known !== undefined
      ? async () => (known ? { code: 0, stdout: `${known}\n`, stderr: "", timedOut: false } : { code: 1, stdout: "", stderr: "", timedOut: false })
      : async (command, args, options) => {
          const r = await i.spawn(command, args, options);
          const last = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop();
          const ok = !r.error && !r.timedOut && r.code === 0 && !!last && (win ? path.win32 : path.posix).isAbsolute(last);
          slot.npmAnswer ??= ok ? last : "";
          return r;
        };
  return (slot.pending = resolveNpmRoot({ ...i, spawn }));
}
