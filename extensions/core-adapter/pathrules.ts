// R41 path rules (ledger item 5): the default allow of the path tools (read, write, edit, grep, find, ls, foreman_move, foreman_copy),
// computed at runtime from the session's roots. Floors (secret paths) run before this; a path outside every root is no allow and
// falls through to the review (`undefined`). Rule names are `path-<read|write>-<class>`.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { comparableFs, firstMissing, lexUnder, longForm, memoLookup, nativeResolver, nativeWinDotPath, normPath, type Resolver, walkWinDotAncestors, winEntry } from "./pathnorm.ts";
import { readFieldOf, type ReadToolMap } from "./rulecall.ts";

/** The roots of one session, resolved by index.ts at call time. All paths absolute. */
export interface GateRoots {
  /** The worktree (workspace top) the call runs in. */
  worktree: string;
  /** The session's live scratch dirs (a child: its own `$FOREMAN_SCRATCH`). */
  scratch: string[];
  /** A child's kept output dir (`$FOREMAN_OUT`, launch binding `out`); also the second entry of `scratch`, so every scratch rule covers it. */
  out?: string;
  /** The OS temp dirs (real spelling) and `/tmp`. */
  tmp: string[];
  /** `<tmp>/pi-foreman-scratch`: other sessions' scratch dirs live below it and are never a tmp default. */
  scratchBase?: string;
  /** More scratch bases kept out of the defaults (the temp base next to a worktree-side `scratchBase`): older lanes lie there. */
  scratchBases?: string[];
  /** Owned roots (agent dir state, handoffs, sibling worktrees, `additionalDirectories`); `*` stands for one path segment. Reads only; a child reads none of them but `readDirs`. */
  owned: string[];
  /** The user's `additionalDirectories` (permconfig.ts, real dirs): read roots of main and child sessions alike, never written. */
  readDirs?: string[];
  /** The roots the main session only reads: `additionalDirectories` and the owned read roots (hub `.workflow`, npm root, async-run folders; sessionOwnedSplit `read`). The gate defaults cut git writes there. */
  readOnlyRoots?: string[];
  /** The Pi install root, the global npm root, the pi-foreman package root and the bundled package roots (reads only). */
  install: string[];
  /** The registered round-parent `.workflow` dirs of this session (reads only). */
  roundFlow: string[];
  /** A child only: the repository's report folder (`<main checkout>/.workflow/reports`, reports.ts storeFor); a read root, never written. */
  reportStore?: string;
  /** The session's own handoff dirs: `plan.md` and `result.md` may be written, the dir read (the other child-written names come from `ownHandoff` / `childHandoff`). */
  handoffs: string[];
  /** Handoff dirs of sessions this session opened (its id is in the dir's `parent` file): `ruling*.md` and `brief*.md` may be written there. */
  openedHandoffs?: string[];
  /** The handoff dir where this session is the child side (a subagent child: the launch binding's `handoffDir`): the names of `HANDOFF_CHILD_NAMES` and anything below `work/` may be written there. */
  childHandoff?: string;
  /** The handoff dir where this session (not a subagent child) is the child side (owned.ts childHandoffDirs, else `PI_FOREMAN_HANDOFF_DIR`): the same names as `childHandoff` may be written there. */
  ownHandoff?: string;
  /** Every dir where this session is the child side (owned.ts childHandoffDirs): a ruling or brief is never written there, whatever else lists it. */
  childHandoffs?: string[];
  child: boolean;
  /** The child is a builder from a single launch (its launch binding names the role `builder`); false for every other child, a missing binding included. A builder pushes like the main session. */
  builder?: boolean;
  /** A child that reads its round worktree and has no write root on it (a reviewer or explorer in a round): the gate refuses its named writes there (gate.ts childDenied). */
  roundReadOnly?: boolean;
  /** `gate.readTools`: extension tools judged like read/grep on their path field. */
  readTools?: ReadToolMap;
  role: string;
  /** `gate.tmpAccess` (default true): writes (and for the owner reads) under the OS temp dirs. */
  tmpAccess: boolean;
  /** The Pi agent dir (settings.json, pi-foreman/state); the self-modification rules read it. */
  agentDir?: string;
  /** The user's home folder; the self-modification rules for the user git config, the Claude folder and `~` words need it (absent: they do not fire). */
  home?: string;
  /** `$XDG_CONFIG_HOME` when set; its `git/` folder is the user git config. */
  configHome?: string;
  /** The dir of the session's own Pi session file (moving it, or an ancestor up to `<agentDir>/sessions`, is a self-modification ask). */
  sessionDir?: string;
  /** Work folders of the user file (permconfig.ts), each as written and in its real spelling. Foreman only; a child gets none. Reads in them are allowed; writes relax only in `auto` ones (`workFolderOf`). */
  workFolders?: { path: string; mode: "auto" | "read" }[];
  /** The pi-foreman package root; `install` holds only the roots below it. A work folder never relaxes writes under it. */
  pkgRoot?: string;
  /** The harness state dir (`<agentDir>/pi-foreman/state`), main session only: reads below it are allowed except `pages/roots` and `share` (`stateReadExcepts`). A child keeps `selfmod-state-read`. */
  state?: string;
  /** Injectable for tests: realpath of an existing path, null when it does not exist. */
  realpath?: (p: string) => string | null;
}

/** The part of the harness state dir no default read opens: the page server's link secrets (docs/pages.md). */
export const stateReadExcept = (platform: string, state: string): string => px(platform).join(state, "pages", "roots");

/** All parts of the harness state dir no default read opens: `pages/roots` and `share` (PIN, comments, control key; the judge decides those reads). */
export const stateReadExcepts = (platform: string, state: string): string[] => [stateReadExcept(platform, state), px(platform).join(state, "share")];

/**
 * The one read-roots list of a session (docs/permissions.md "Read roots"): the worktree, scratch and out dirs, the install roots, the round flow, handoffs and
 * `additionalDirectories` (`readDirs`); the main session also has the owned roots, the temp dirs, its work folders and the harness state dir. It feeds
 * the effect context (`effectCtxOf`), the path rules (`classOf`) and the judge read scope (`judgeReadScope`). `state` is cut by `stateReadExcepts`.
 */
export function readRootsOfGate(r: GateRoots): string[] {
  const all = [r.worktree, ...r.scratch, ...(r.out ? [r.out] : []), ...r.install, ...r.roundFlow, ...(r.child && r.reportStore ? [r.reportStore] : []), ...r.handoffs, ...(r.readDirs ?? []), ...(r.child ? [] : [...r.owned, ...r.tmp, ...(r.workFolders ?? []).map((f) => f.path), ...(r.state ? [r.state] : [])])];
  return [...new Set(all.filter((d) => !!d && !d.includes("*")))];
}

export type PathVerdict = { allow: true; rule: string } | undefined;

const px = (platform: string): typeof path.posix => (platform === "win32" ? path.win32 : path.posix);

/** A win32 path segment that is `name` (`.git`) as Windows spells it: trailing dots and spaces dropped, or the 8.3 short name `git~N`. */
const winAlias = (s: string, name: string): boolean => {
  const bare = s.replace(/[. ]+$/, "").toLowerCase();
  return bare === name || new RegExp(`^${name.slice(1)}~\\d+$`).test(bare);
};
const parts = (platform: string, p: string, base?: string): string[] => px(platform).resolve(...(base ? [base, p] : [p])).split(/[\\/]+/).filter(Boolean).map((s) => (platform === "win32" ? s.toLowerCase() : s));

/** `p` at or below `root` (`*` segments of the root match any one segment). Lexical. */
export function under(platform: string, root: string, p: string, base?: string): boolean {
  const rs = parts(platform, root, base);
  const ps = parts(platform, p, base);
  if (rs.length === 0 || ps.length < rs.length) return false;
  return rs.every((s, i) => s === "*" || s === ps[i]);
}

/**
 * The temp roots for the foreman: the real tmpdir, `/tmp` off win32; on win32 also the long-form spelling (`realpathSync.native`
 * expands an 8.3 `RUNNER~1` that `os.tmpdir()` and the JS realpath keep). Child scratch exclusion works on every spelling (classOf).
 */
export function tmpRoots(tmpdir: string, platform: string, real: (p: string) => string, native: (p: string) => string | null = realDefault): string[] {
  const cur = real(tmpdir);
  if (platform !== "win32") return [cur, "/tmp"];
  const long = native(tmpdir);
  return long && long !== cur ? [cur, long] : [cur];
}

export function realDefault(p: string): string | null {
  return nativeResolver(p);
}

export const slash = (p: string): string => p.replace(/\\/g, "/").replace(/\/+/g, "/");
export const foldFor = (env: { platform?: string }): boolean => (env.platform ?? process.platform) === "win32" || (env.platform ?? process.platform) === "darwin";

/** realpath of the deepest existing ancestor with the missing tail re-appended. */
export function realDeep(abs: string): string | null {
  const tail: string[] = [];
  let cur = abs;
  for (let n = 0; n < 64; n++) {
    // win32: the native realpath expands 8.3 short names (RUNNER~1), so a floored path in short form still meets its long-form floor
    const real = memoLookup<string | null>(`d:${cur}`, () => {
      try {
        return process.platform === "win32" ? fs.realpathSync.native(cur) : fs.realpathSync(cur);
      } catch {
        return null;
      }
    });
    if (real !== null) return tail.length ? path.join(real, ...tail.reverse()) : real;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    tail.push(path.basename(cur));
    cur = parent;
  }
  return null;
}

interface FormEnv { cwd: string; platform?: string; resolver?: Resolver }
const envIds = new WeakMap<object, number>();
let envSerial = 0;

/** The comparable spellings of an absolute path: lexical and symlink-resolved, slashes unified, case-folded where the file system is. Remembered per path and environment while a gate call's look-up scope is open (a line that repeats its words asks again and again). */
export function formsOf(abs: string, env: FormEnv): string[] {
  let id = envIds.get(env);
  if (id === undefined) envIds.set(env, (id = ++envSerial));
  return memoLookup(`f:${id}:${abs}`, () => formsUncached(abs, env));
}

/** Every path is below the child's scratch root (`env.scratch`) or the scratch base `<OS temp dir>/pi-foreman-scratch` (or the session's `env.scratchBase`), in any spelling; at least one path. */
export function inOwnTemp(paths: string[], env: FormEnv & { scratch?: string[]; scratchBase?: string }): boolean {
  if (!paths.length) return false;
  const plat = env.platform ?? process.platform;
  const roots = [...(env.scratch ?? []), path.join(os.tmpdir(), "pi-foreman-scratch"), ...(env.scratchBase ? [env.scratchBase] : [])].filter(Boolean);
  const rootForms = roots.flatMap((r) => formsOf(r, env));
  return paths.every((p) => formsOf(p, env).every((f) => rootForms.some((r) => lexUnder(plat, r, f))));
}

/** `p` is `root` or below it (lexical; the slash and case rules are pathnorm.ts's: case-folded on win32 only, r79 item 16). */
export function insideRoot(p: string, root: string, platform: string = process.platform): boolean {
  return lexUnder(platform, root, p);
}

/** A write spelling is inside a write root or own scratch, counting aliases such as macOS /var and /private/var. */
export function insideWriteRoots(p: string, env: FormEnv & { writeRoots?: string[]; scratch?: string[] }): boolean {
  const roots = [...(env.writeRoots ?? []), ...(env.scratch ?? [])];
  if (roots.some((r) => insideRoot(p, r, env.platform))) return true;
  const mine = formsOf(p, env);
  return roots.some((r) => formsOf(r, env).some((rf) => mine.some((f) => lexUnder(env.platform ?? process.platform, rf, f))));
}

function formsUncached(abs: string, env: FormEnv): string[] {
  const fold = foldFor(env);
  const real = realDeep(abs);
  const plat = env.platform ?? process.platform;
  // Resolve the lexical spelling directly; only the long-name form needs an ancestor walk.
  const norm = [px(plat).resolve(env.cwd, abs), normPath(plat, abs, env.cwd, env.resolver)];
  return [...new Set([abs, ...(real ? [real] : []), ...norm].map((p) => {
    const s = slash(p).replace(/(.)\/$/, "$1");
    return fold ? s.toLowerCase() : s;
  }))];
}

/** `longForm` of `abs`; a leaf that is a dangling link is followed by reading its target (at most 8 hops; the target read on the last hop is the answer, a loop ends at the bound). */
function followDangling(platform: string, abs: string, hops = 8): string {
  const real = nativeResolver;
  const x = px(platform);
  // `real(cur)` is already null here: resolve only the directory and append the leaf (a not normalised spelling takes the full `longForm`)
  const missing = (p: string): string => {
    const dir = x.dirname(p);
    return dir === p || x.join(dir, x.basename(p)) !== p ? longForm(platform, p, real) : x.join(longForm(platform, dir, real), x.basename(p));
  };
  let cur = abs;
  for (let hop = 0; hop < hops; hop++) {
    const r = real(cur);
    if (r !== null) return r;
    try {
      if (!fs.lstatSync(cur).isSymbolicLink()) return missing(cur);
      cur = x.resolve(longForm(platform, x.dirname(cur), real), fs.readlinkSync(cur));
    } catch {
      return missing(cur);
    }
  }
  return longForm(platform, cur, real);
}

/**
 * The real spelling of `abs`: its deepest existing ancestor through realpath, the rest appended. `link`: the path names a link itself (a plain `rm link`
 * removes the link, not its target), so only the directory is resolved: `realpath(dirname) + basename`.
 */
export function realSpelling(platform: string, abs: string, real: (p: string) => string | null, link = false): string {
  const disk = real === realDefault && platform === process.platform;
  if (!link) return disk ? followDangling(platform, abs) : longForm(platform, abs, real);
  const x = px(platform);
  const dir = x.dirname(abs);
  return dir === abs ? abs : x.join(longForm(platform, dir, disk ? nativeResolver : real), x.basename(abs));
}

/** `word` without its outer quotes, a leading `~` or `$HOME` expanded; null when the home folder is not known. */
export function expandHome(word: string, env: { home?: string }, win: boolean, preserveParents: boolean): string | null {
  const px = win ? path.win32 : path.posix;
  const v = word.replace(/^(["'])(.*)\1$/, "$2");
  const home = env.home ?? "";
  if (v === "~" || v.startsWith("~/") || v.startsWith("~\\")) {
    if (!home) return null;
    return preserveParents ? home + v.slice(1) : px.join(home, v.slice(1));
  }
  if (v === "$HOME" || v.startsWith("$HOME/") || v === "${HOME}" || v.startsWith("${HOME}/")) {
    if (!home) return null;
    const tail = v.replace(/^\$\{?HOME\}?/, "");
    return preserveParents ? home + tail : px.join(home, tail);
  }
  return v;
}

/** `word` with `~` and `$HOME` expanded and a glob or variable tail cut to its literal directory prefix; not yet made absolute. */
export function expandWord(word: string, env: { home?: string; platform?: string }, win: boolean = (env.platform ?? process.platform) === "win32", keepGlob = false, preserveParents = false): string | null {
  const v = expandHome(word, env, win, preserveParents);
  if (v === null) return null;
  // a glob or variable tail: judge the literal directory prefix
  const cut = v.search(keepGlob ? /[$`{]/ : /[$`*?[{]/);
  if (cut < 0) return v;
  const pre = v.slice(0, cut);
  if (pre === "") return null;
  return pre.endsWith("/") || pre.endsWith("\\") ? pre : (win ? path.win32 : path.posix).dirname(pre);
}

/**
 * The paths `word` may name, for the link check: every character as part of the name (a folder really called `[id]` or `$x`), the same with the home folder expanded, and
 * the literal folder before a wildcard or a variable (`prefix`: the path only passes through it).
 */
export function wordPaths(word: string, env: { home?: string }, win: boolean): { path: string; prefix: boolean }[] {
  const whole = [word.replace(/^(["'])(.*)\1$/, "$2"), expandHome(word, env, win, true)];
  const cut = expandWord(word, env, win, false, true);
  return [...[...new Set(whole)].map((p) => ({ path: p, prefix: false })), ...(whole.includes(cut) ? [] : [{ path: cut, prefix: true }])].filter((x): x is { path: string; prefix: boolean } => !!x.path);
}

/**
 * The real path of the folder `at` when it lies in the session folder `cwd`, with the part below the session folder as written, so a link in that part shows; null: `at` lies outside.
 * `at` may spell the session folder in any way (letter case, a system link, a short name, a link from elsewhere): its topmost ancestor that is really `cwd` or a folder below it counts.
 */
export function realPlace(platform: string, cwd: string, at: string, spell: (p: string) => string, disk = false): string | null {
  const x = px(platform);
  const root = spell(cwd);
  if (lexUnder(platform, cwd, at)) return x.resolve(root, x.relative(cwd, at));
  const top = comparableFs(platform, root);
  const within = (p: string): boolean => {
    const c = comparableFs(platform, p);
    return c === top || c.startsWith(top.endsWith("/") ? top : `${top}/`);
  };
  let found: string | null = null;
  if (disk && nativeWinDotPath(platform, at)) {
    // Containment depends only on the exact text and this call's fixed top.
    const knownPaths = new Map<string, boolean>();
    const directlyWithin = (p: string): boolean => {
      let hit = knownPaths.get(p);
      if (hit === undefined) knownPaths.set(p, (hit = within(p)));
      return hit;
    };
    const knownTails = new WeakMap<object, boolean>();
    const links = new Map<string, string | null>(); // exact spelling that succeeded in lstat
    const targets = new Map<string, string>(); // exact absolute target after resolving from this visit's parent
    let rawWithin: boolean | undefined;
    walkWinDotAncestors(at, nativeResolver, winEntry, (end, real, unresolved, linkAt, parentLong) => {
      const a = at.slice(0, end);
      if (linkAt !== undefined) {
        let link = links.get(linkAt);
        if (link === undefined) {
          try { link = fs.readlinkSync(linkAt); } catch { link = null; }
          links.set(linkAt, link);
        }
        if (link !== null) {
          // `.` and `..` can name the same link with different raw parent spellings; resolve a relative target from that parent.
          const target = x.resolve(parentLong(), link);
          real = targets.get(target) ?? followDangling(platform, target, 7);
          targets.set(target, real);
        }
      }
      if (real !== null) {
        if (!directlyWithin(real)) return;
      } else if (!unresolved) {
        // No resolved ancestor: the old walk returns the raw prefix. Slash folding only shortens it,
        // but lowercase can expand a UTF-16 unit (e.g. İ -> i + combining dot).
        if (!(rawWithin ??= within(at)) || 2 * end < top.length || !within(a)) return;
      } else {
        // These tails already have normalized separators. Folding can remove a final slash, so
        // only inherit containment if the parent is long enough even without it.
        const pending = [];
        let p = unresolved;
        while (!knownTails.has(p) && p.parent && p.parent.text.length - Number(p.parent.trailingSlash) >= top.length) {
          pending.push(p);
          p = p.parent;
        }
        const hit = knownTails.get(p) ?? within(p.text);
        knownTails.set(p, hit);
        for (const q of pending) knownTails.set(q, hit);
        if (!hit) return;
      }
      found = x.resolve(real ?? unresolved?.text ?? a, x.relative(a, at));
      return true; // root first: the first match is the last one the original leaf-first loop would keep
    });
    return found;
  }
  const cut = disk && platform === process.platform ? firstMissing(at) : null;
  for (let a = cut?.head ?? at; ; a = x.dirname(a)) {
    const real = spell(a);
    if (within(real)) found = x.resolve(real, x.relative(a, at));
    if (x.dirname(a) === a) break;
  }
  if (found !== null || !cut) return found;
  const real = spell(at);
  return within(real) ? x.resolve(real) : null;
}

/** The absolute form of a path word, or null (empty, `~`, NUL, a drive-relative `C:x`). */
export function resolveWord(platform: string, cwd: string, w: unknown): string | null {
  if (typeof w !== "string" || !w || w.includes("\0") || w.startsWith("~")) return null;
  if (platform === "win32" && /^[A-Za-z]:(?![\\/])/.test(w)) return null;
  return px(platform).resolve(cwd, w);
}

/** A second spelling of a shell word: follow links before each `..`. Leave the tail to the caller's existing rules (e.g. unlink names the link itself). */
export function physicalTarget(platform: string, cwd: string | null, word: string, real: (p: string) => string | null = platform === process.platform ? realDefault : () => null): string | null {
  if (!word.includes("..") || word.includes("\0") || word.startsWith("~")) return null;
  const win = platform === "win32";
  const x = px(platform);
  const w = win ? word.replaceAll("/", "\\") : word;
  const root = x.parse(w).root;
  const pieces = w.slice(root.length).split(x.sep);
  const last = pieces.lastIndexOf("..");
  if (last < 0 || (root && !x.isAbsolute(w))) return null; // win32 drive-relative (C:x)
  const at = win ? cwd?.replaceAll("/", "\\") : cwd;
  // A Windows root without a drive (`\x`) uses the known cwd's drive or share, not the process's current drive.
  const start = win && root === x.sep ? (at ? x.parse(at).root : null) : root || at;
  if (!start || !x.isAbsolute(start) || (win && x.parse(start).root === x.sep)) return null;
  let cur = real(start);
  for (let i = 0; i <= last; i++) {
    if (cur === null) return null;
    const part = pieces[i];
    if (part === "..") cur = x.dirname(cur);
    else if (part !== "." && part !== "") cur = real(x.join(cur, part));
  }
  return cur === null ? null : x.join(cur, ...pieces.slice(last + 1));
}

type Dir = "read" | "write";

/** The files of its handoff dir the child side writes (everything else there is the parent's: brief*, ruling*, steer*, close.json, parent, child). */
export const HANDOFF_CHILD_NAMES: readonly string[] = ["plan.md", "result.md", "ask.md", ".steer-last-read.json"];

/**
 * `abs` (and its real spelling `ra`) names a child-written file of the handoff dir `root`: a top-level allow-list name, `ask-<n>.md`, or anything below `work/`.
 * Both spellings must lie inside `root` (or its real spelling). win32: case-folded, trailing dots and spaces stripped, a `:` (ADS) or an 8.3 `~N` part refused.
 */
export function childHandoffWrite(root: string, abs: string, ra: string, platform: string, real: (p: string) => string | null): boolean {
  // a `.git` segment is never writable: matched as `folderProtected` matches it (without case on every platform, win32 trailing dots and spaces dropped)
  const x = px(platform);
  const win = platform === "win32";
  const fold = (s: string): string => (win || platform === "darwin" ? s.toLowerCase() : s);
  // the real spelling of `ra` resolves the deepest existing ancestor (8.3 `RUNNER~1` -> long form) even when the handoff dir is not created yet, so the root needs that long form too
  const roots = [x.resolve(root), real(root), longForm(platform, x.resolve(root), real)].filter((s): s is string => !!s);
  const relOf = (p: string): string[] | null => {
    for (const r of roots) {
      const rel = x.relative(r, x.resolve(p));
      if (rel && !rel.startsWith("..") && !x.isAbsolute(rel)) return rel.split(/[\\/]+/).filter(Boolean);
    }
    return null;
  };
  const ok = (p: string): boolean => {
    const segs = relOf(p);
    if (!segs) return false;
    const s = segs.map((g) => (win ? g.replace(/[. ]+$/, "") : g));
    if (s.some((g) => g === "" || g === ".." || (win && (g.includes(":") || /~\d/.test(g))))) return false;
    if (s.some((g) => g.toLowerCase() === ".git" || (win && winAlias(g, ".git")))) return false;
    const f = s.map(fold);
    // below work/ only: the bare entry stays parent-protected (rm -rf / mv of it would remove or replace it)
    if (f[0] === "work") return f.length > 1;
    return f.length === 1 && (HANDOFF_CHILD_NAMES.includes(f[0]) || /^ask-\d+\.md$/.test(f[0]));
  };
  return ok(abs) && ok(ra);
}

/** The parent's notes to a session it opened: `ruling*.md`, `brief*.md` (a plain file name, no separator). */
const HANDOFF_NOTE = /^(?:ruling|brief)[A-Za-z0-9._-]*\.md$/;

/**
 * `abs` lies inside `root` (`*` segments match one segment): lexical on the given spelling, then the real spelling must stay inside the same root
 * (no symlink out). Relative roots resolve against `base`. win32: a root and a path may spell one dir differently (8.3 `RUNNER~1`, case, a drive-less `/tmp`),
 * so long forms count too.
 */
export function rootHolds(root: string, abs: string, platform: string, realpath?: (p: string) => string | null, base?: string, link = false): boolean {
  const real = realpath ?? (platform === process.platform ? realDefault : () => null);
  const ra = realSpelling(platform, abs, real, link);
  const win = platform === "win32";
  const longRoot = (r: string): string => realSpelling(platform, base ? px(platform).resolve(base, r) : px(platform).resolve(r), real);
  if (!under(platform, root, abs, base)) {
    if (win) return !root.includes("*") && under(platform, longRoot(root), ra, base);
    // posix: `abs` spelled through a link to the root (`/var` -> `/private/var`). The real directory plus the unresolved last component must lie under the real root;
    // the fully resolved target must too, unless the path names a link itself.
    const rr = root.includes("*") ? null : longRoot(root);
    return !!rr && under(platform, rr, realSpelling(platform, abs, real, true), base) && (link || under(platform, rr, ra, base));
  }
  if (ra === abs) return true;
  return under(platform, root, ra, base) || (!root.includes("*") && under(platform, longRoot(root), ra, base));
}

/**
 * Protected places inside a work folder, in either spelling of `abs`: a `.git` segment, a `.pi` segment outside its `scratch` and `tasks` subtrees
 * (selfmod.ts), the Pi agent dir, any install root and the package root. One predicate for path tools and, through `extraWriteGuard`, the shell.
 */
export function folderProtected(r: GateRoots, platform: string, abs: string): boolean {
  const real = r.realpath ?? (platform === process.platform ? realDefault : () => null);
  // `.git` and `.pi` match case-insensitively on every platform: a `.GIT` on Linux is a distinct dir, but the protection must not be weaker there.
  // The `scratch`/`tasks` exception stays per platform (folded only where the file system folds), so `.pi/SCRATCH` on Linux is still protected.
  // win32: a trailing dot or space, or the 8.3 short name of `name` (`GIT~1`, `PI~1`). Any other `~N` (the CI temp base `RUNNER~1`) is no alias of it.
  const named = (s: string, name: string): boolean => s.toLowerCase() === name || (platform === "win32" && winAlias(s, name));
  const fold = (s: string): string => (platform === "win32" || platform === "darwin" ? s.toLowerCase() : s);
  for (const p of new Set([abs, realSpelling(platform, abs, real)])) {
    const segs = p.split(/[\\/]+/).filter(Boolean);
    if (segs.some((s) => named(s, ".git"))) return true;
    if (segs.some((s, i) => named(s, ".pi") && !(i + 1 < segs.length && ["scratch", "tasks"].includes(fold(segs[i + 1]))))) return true;
    const guarded = [r.agentDir, r.pkgRoot, ...r.install].filter((x): x is string => !!x);
    if (guarded.some((g) => [g, real(g)].some((x) => !!x && rootHolds(x, p, platform, r.realpath, r.worktree)))) return true;
  }
  return false;
}

/** The innermost work folder `abs` lies in, or undefined when none does or `abs` is a protected place. The only entry point for write relaxation. */
export function workFolderOf(r: GateRoots, platform: string, abs: string): { path: string; mode: "auto" | "read" } | undefined {
  let best: { path: string; mode: "auto" | "read" } | undefined;
  for (const f of r.workFolders ?? []) {
    if (!rootHolds(f.path, abs, platform, r.realpath, r.worktree)) continue;
    if (!best || px(platform).resolve(f.path).length > px(platform).resolve(best.path).length) best = f;
  }
  return best && !folderProtected(r, platform, abs) ? best : undefined;
}

/** `abs` (or its real spelling `ra`) lies in a dir where this session is the child side: spelled as given or through the real path of either. */
function inChildDir(r: GateRoots, platform: string, abs: string, ra: string, real: (p: string) => string | null): boolean {
  for (const d of [r.ownHandoff, ...(r.childHandoffs ?? [])]) {
    if (!d) continue;
    const rd = realSpelling(platform, px(platform).resolve(r.worktree, d), real);
    if ([d, rd].some((root) => under(platform, root, abs, r.worktree) || under(platform, root, ra, r.worktree))) return true;
  }
  return false;
}

/** The class of root `abs` lies in for `dir`, or null. The real spelling must stay inside the same root (no symlink out). */
function classOf(r: GateRoots, platform: string, abs: string, dir: Dir, link = false): string | null {
  const real = r.realpath ?? (platform === process.platform ? realDefault : () => null);
  const ra = realSpelling(platform, abs, real, link);
  const win = platform === "win32";
  // win32: a root and a path may spell one dir differently (8.3 `RUNNER~1`, case, a drive-less `/tmp`): resolve both against the worktree and compare long forms too
  const longRoot = (root: string): string => realSpelling(platform, px(platform).resolve(r.worktree, root), real);
  const inside = (root: string): boolean => rootHolds(root, abs, platform, r.realpath, r.worktree, link);
  const dotGit = (rel: string): boolean => rel.split(/[\\/]/).some((g) => g.toLowerCase() === ".git" || (win && winAlias(g, ".git")));
  // each spelling is compared with the root in its own spelling, so a real ancestor of the root named `.git` does not count; only segments below the root do
  const gitFree = (root: string): boolean => {
    return !dotGit(px(platform).relative(root, abs)) && !dotGit(px(platform).relative(longRoot(root), ra));
  };
  const noWrite = dir === "write";
  if (inside(r.worktree) && (!noWrite || gitFree(r.worktree))) return "worktree";
  if (r.scratch.some((d) => inside(d) && (!noWrite || gitFree(d)))) return "scratch";
  if (dir === "read" && r.roundFlow.some(inside)) return "round-workflow";
  if (dir === "read" && r.child && r.reportStore && inside(r.reportStore)) return "report-store";
  if (dir === "read" && r.install.some(inside)) return "install";
  if (dir === "read" && r.handoffs.some(inside)) return "handoff";
  if (dir === "write") {
    const base = win ? px(platform).basename(abs).toLowerCase() : px(platform).basename(abs);
    // win32: the directory may be spelled short (`RUNNER~1`) or in another case, so its long form counts too
    const sameDir = (h: string, d: string): boolean => under(platform, d, h, r.worktree) && under(platform, h, d, r.worktree);
    const dirs = win ? [px(platform).dirname(abs), px(platform).dirname(ra)] : [px(platform).dirname(abs)];
    if (r.handoffs.some((h) => dirs.some((d) => sameDir(h, d) || (win && !h.includes("*") && sameDir(longRoot(h), d))) && inside(h)) && (base === "plan.md" || base === "result.md")) return "handoff";
    if (r.child && r.childHandoff && childHandoffWrite(r.childHandoff, abs, ra, platform, real)) return "handoff";
    if (!r.child && r.ownHandoff && childHandoffWrite(r.ownHandoff, abs, ra, platform, real)) return "handoff";
    // never a ruling or brief into a dir where this session is the child, even when an opened root lists it too
    if (!r.child && HANDOFF_NOTE.test(base) && !inChildDir(r, platform, abs, ra, real) && (r.openedHandoffs ?? []).some((h) => dirs.some((d) => sameDir(h, d) || (win && !h.includes("*") && sameDir(longRoot(h), d))) && inside(h))) return "handoff-ruling";
  }
  // other sessions' scratch dirs are never a default, also not as part of an owned root (the worktree root holds `.foreman/scratch`)
  const inScratchBase = [r.scratchBase, ...(r.scratchBases ?? [])].some((b) => !!b && inside(b));
  // a child reads only the user's `additionalDirectories`
  if (r.child) return dir === "read" && !inScratchBase && (r.readDirs ?? []).some(inside) ? "owned" : null;
  if (r.tmpAccess && r.tmp.some(inside) && !inScratchBase) return "tmp";
  if (dir === "read" && !inScratchBase && [...r.owned, ...(r.readDirs ?? [])].some(inside)) return "owned";
  if (dir === "read" && !inScratchBase && (r.workFolders ?? []).some((f) => inside(f.path))) return "owned";
  if (dir === "read" && r.state && inside(r.state)) {
    const cuts = stateReadExcepts(platform, r.state);
    if (!cuts.some((cut) => inside(cut) || under(platform, cut, ra, r.worktree))) return "state";
  }
  return null;
}

const GLOBBED = (w: unknown): boolean => typeof w === "string" && (px("posix").isAbsolute(w) || /^[A-Za-z]:|^[\\/]|^~/.test(w) || w.split(/[\\/]/).includes(".."));

/** The path operations of a path tool call: [path word, direction]; null when the input names none this module understands. */
export function opsOf(tool: string, inp: Record<string, unknown>, readTools?: ReadToolMap): Array<[unknown, Dir]> | null {
  const p = inp.path ?? inp.file_path ?? inp.filePath;
  switch (tool) {
    case "read":
      return p === undefined ? null : [[p, "read"]];
    case "write":
    case "edit":
      return p === undefined ? null : [[p, "write"]];
    case "ls":
      return [[p ?? ".", "read"]];
    case "grep":
    case "find":
      // a glob that is absolute or climbs out names files beyond the path root: no default
      if (GLOBBED(inp.glob) || (tool === "find" && GLOBBED(inp.pattern))) return null;
      return [[p ?? ".", "read"]];
    case "foreman_move":
      return [[inp.src, "write"], [inp.dst, "write"]];
    case "foreman_copy":
      return [[inp.src, "read"], [inp.dst, "write"]];
    default: {
      const f = readFieldOf(readTools, tool);
      return f === undefined ? null : [[(f === null ? undefined : inp[f]) ?? ".", "read"]];
    }
  }
}

export const PATH_TOOL_NAMES: ReadonlySet<string> = new Set(["read", "write", "edit", "grep", "find", "ls", "foreman_move", "foreman_copy"]);

/** The write target `w` (run from `cwd`) lies in an `auto` work folder outside every protected place. */
export function inAutoFolder(env: { roots: GateRoots; platform: string }, w: string, cwd: string): boolean {
  const abs = resolveWord(env.platform, cwd, w);
  return !!abs && workFolderOf(env.roots, env.platform, abs)?.mode === "auto";
}

/** A path tool that writes where no path rule allows (`pathDecide` found no root that covers it): the path it names (absolute when it resolves), else null. */
export function pathOutsideTarget(c: { tool: string; input: unknown }, env: { roots: GateRoots; platform: string; cwd: string }): string | null {
  if (!["write", "edit", "foreman_move", "foreman_copy"].includes(c.tool)) return null;
  const i = (c.input && typeof c.input === "object" ? c.input : {}) as Record<string, unknown>;
  if (!["path", "file_path", "filePath", "dst"].some((k) => typeof i[k] === "string")) return null;
  if (pathDecide(c.tool, c.input, env.cwd, env.roots, env.platform) !== undefined) return null;
  // a copy's source is only read: the secret floors judge it; the write area is checked on the destination alone
  if (c.tool === "foreman_copy" && typeof i.dst === "string" && pathDecide("write", { path: i.dst }, env.cwd, env.roots, env.platform) !== undefined) return null;
  const ops = c.tool === "foreman_copy" ? opsOf("write", { path: i.dst }) : opsOf(c.tool, i);
  const covered = ([w, dir]: [unknown, "read" | "write"]): boolean => {
    const abs = resolveWord(env.platform, env.cwd, w);
    if (!abs) return false;
    return dir === "write" ? pathDecide("write", { path: abs }, env.cwd, env.roots, env.platform) !== undefined || inAutoFolder(env, abs, env.cwd) : pathDecide("read", { path: abs }, env.cwd, env.roots, env.platform) !== undefined;
  };
  if (!env.roots.child && ops && ops.every(covered)) return null;
  const bad = ops?.find((o) => !covered(o))?.[0] ?? ["path", "file_path", "filePath", "dst"].map((k) => i[k]).find((v) => typeof v === "string");
  return typeof bad === "string" ? (resolveWord(env.platform, env.cwd, bad) ?? bad) : "";
}

/** The default allow of a path tool call, or undefined (review decides). */
export function pathDecide(tool: string, input: unknown, cwd: string, roots: GateRoots, platform: string = process.platform): PathVerdict {
  const inp = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const ops = opsOf(tool, inp, roots.readTools);
  if (!ops) return undefined;
  let rule: string | undefined;
  for (const [w, dir] of ops) {
    const abs = resolveWord(platform, cwd, w);
    if (!abs) return undefined;
    // `link`: the operand of a plain rm / unlink / rmdir is judged on the link itself (writes only)
    const cls = classOf(roots, platform, abs, dir, inp.link === true && dir === "write");
    if (!cls) return undefined;
    rule ??= `path-${dir}-${cls}`;
  }
  return rule ? { allow: true, rule } : undefined;
}

/** True when every path operation of a path tool call lies in one and the same `auto` work folder, outside every protected place (the mode step's relaxation). */
export function inOneAutoFolder(tool: string, input: unknown, cwd: string, roots: GateRoots, platform: string = process.platform): boolean {
  const ops = opsOf(tool, (input && typeof input === "object" ? input : {}) as Record<string, unknown>, roots.readTools);
  if (!ops || ops.length === 0 || roots.child) return false;
  let folder: string | undefined;
  for (const [w] of ops) {
    const abs = resolveWord(platform, cwd, w);
    const f = abs ? workFolderOf(roots, platform, abs) : undefined;
    if (!f || f.mode !== "auto" || (folder !== undefined && folder !== f.path)) return false;
    folder = f.path;
  }
  return true;
}
