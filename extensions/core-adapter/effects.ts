// Effect classes for a child's bash ask (ladder-polish item 8, docs/permissions.md). `classify`
// sorts a command by what it does, not by a name list:
//   read        ls cat head tail cut wc stat file tree diff grep rg find, print-only sed, read-only git
//               (status log diff show; add/clean/mv/rm only with -n/--dry-run), npm/cargo/make dry runs
//   build-test  the project's own test/build commands, taken from its manifest at the worktree root
//               (package.json scripts test/build/lint, Makefile test targets, Cargo.toml, go.mod,
//               pytest config) and run from that root
//   write-in    mkdir touch cp mv rm tee, `sed -i '' -e` with one plain s/// script, the test restore
//   write-out   one of those writes (or a redirect) that reaches outside the allowed places
//   unknown     everything else, and anything the chain splitter (shellchain.ts) refuses
// Every path argument of a read or a write must resolve inside the worktree (git top level of the
// cwd), a live $FOREMAN_SCRATCH dir of the asking role, or /tmp (POSIX), and for reads also a
// read root (pathrules.ts readRootsOfGate): no `~`, no `..`, no drive-relative `C:x`, and the realpath of
// the nearest existing ancestor must stay inside (no symlink out). Writes must lie strictly below
// such a place and never under `.git`. A chain takes the class of its worst segment; `cd <dir>`
// moves the cwd the later segments resolve against; a path under an earlier segment's write
// destination is unknown (ChainWrites).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isTestPath } from "./diffscan.ts";
import { workspaceTop } from "./gitdrift.ts";
import { insideScratch, expandScratchVar, scratchScriptRun } from "./childscratch.ts";
import { isReadOnlySed } from "./sedread.ts";
import { mkdirModeWords } from "./fastallow.ts";
import { harnessRebound } from "./shellast.ts";
import { splitChain } from "./shellchain.ts";
import type { Redirect, Segment } from "./shellchain.ts";
import { tmpDest } from "./tmpscratch.ts";
import { unwrapTimeout } from "./timeoutallow.ts";
import { netReadSegment } from "./netread.ts";
import { firstMissing, foldCase, longForm, memoLookup, nativeResolver, nullDevice } from "./pathnorm.ts";
import type { NetRole } from "./netread.ts";

/** `net-read` (netread.ts: gh / npm / curl / wget reads) is never in SAFE_CLASSES: it composes only with `read` segments. */
export type EffectClass = "read" | "net-read" | "build-test" | "write-in" | "write-out" | "unknown";

export interface EffectCtx {
  /** The asking process's cwd (a child runs in the foreman's cwd). */
  cwd: string;
  /** Git top level of the cwd; null outside a repo (then only scratch and /tmp count). */
  root: string | null;
  scratch?: string[];
  /** /tmp is not a write target here (the owned-roots path: every write target must be an owned root). */
  noTmp?: boolean;
  /** The asking session is a child (a `mkdir [-p] <root>` of its own write root counts as inside). */
  child?: boolean;
  /** The read roots (pathrules.ts readRootsOfGate; the 4th `effectCtx` parameter goes through `readRootsOf`): extra places for reads only. */
  readRoots?: string[];
  /** Parts of the read roots (and of `readAny`) a read never opens (the page server's secrets and `state/share`, `stateReadExcepts`). */
  readExclude?: string[];
  platform?: string;
  /** Injectable for tests: realpath of an existing path, lstat existence, a file below root. */
  realpath?: (p: string) => string | null;
  exists?: (p: string) => boolean;
  /** lstat says a regular file (not a symlink); injectable for tests. */
  isFile?: (p: string) => boolean;
  /** lstat says a symlink / stat says a directory (follows links); injectable for tests. */
  isLink?: (p: string) => boolean;
  isDir?: (p: string) => boolean;
  readFile?: (p: string) => string | null;
  /** Who asks: the session's own ask ("orchestrator") or a forwarded child's. A missing role counts as a child (fail closed): wget and every output file are for the orchestrator's named dirs only. */
  role?: NetRole;
  /** The dirs a network read may write an output file into (`curl -o`, `>`): the orchestrator's ceremony scratch dir, a child's role scratch. None = no output. */
  netOut?: string[];
  /** win32 foreman only: the temp dirs (real and long spelling) as write targets, since `/tmp` is no write base there. */
  tmpWrite?: string[];
  /** Work folders (auto mode) as extra places for writes only; set only by the folder-aware evaluation (defaults.ts). */
  extraWriteRoots?: string[];
  /** The foreman's `.workflow/` dir in its worktree: a write redirect into it is the session's own folder (the floors for the policy files ran before); a child gets none. */
  workflowDir?: string;
  /** True for a path under an extra write root that must stay refused (protected places); consulted by `contained`. */
  extraWriteGuard?: (abs: string) => boolean;
  /** A child only: `abs` (and its real spelling) names a child-written file of its own handoff dir (pathrules.ts childHandoffWrite); a write there is contained. */
  handoffWrite?: (abs: string, real: string) => boolean;
  /** A `cp` source is a read for the write-outside check (defaults.ts): it need not lie in an allowed place; only the destination does. */
  cpSourceRead?: boolean;
  /** Reads anywhere (defaults.ts fast allow): a read path need not lie in an allowed place; the secret floors and the protected targets run before and stay. Never set for a write. */
  readAny?: boolean;
}

export function effectCtx(cwd: string, scratch: string[] = [], platform: string = process.platform, readRoots: unknown = [], role?: NetRole, netOut?: string[]): EffectCtx {
  return { cwd: path.resolve(cwd), root: workspaceTop(cwd), scratch, platform, readRoots: readRootsOf(readRoots, platform), ...(role ? { role } : {}), ...(netOut ? { netOut } : {}) };
}

/** Programs that run other commands or change who/how they run: the whole command is refused. */
export const RUNNERS = new Set(["eval", "exec", "source", ".", "xargs", "sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh", "env", "sudo", "doas", "su", "nohup", "nice", "ionice", "time", "command", "builtin", "stdbuf", "setsid", "chroot", "script", "watch", "parallel", "busybox", "toybox", "pwsh", "powershell", "cmd", "unbuffer", "trap"]);

/** True when `words` must not be judged deterministically at all (a runner or an `X=y` prefix). */
export function refusedProgram(words: string[]): boolean {
  const w = words[0] ?? "";
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || RUNNERS.has(w.replace(/^.*\//, "").toLowerCase());
}

/** Programs whose effects the classification reads by name: the read class, `sed`, the write verbs and `git` (a program run from a cwd outside the allowed places is then not read). */
export const knownProgram = (prog: string): boolean => READ.has(prog) || prog === "sed" || prog in WRITE_FLAGS || prog === "git";

/** The read-only programs the floors and the rulings treat as readers of their path operands. */
export const READ_PROGS = new Set(["cat", "head", "tail", "less", "more", "ls", "stat", "file", "wc", "grep", "egrep", "fgrep", "rg", "diff", "cmp", "echo", "printf", "cd", "pushd", "popd", "pwd", "test", "[", "realpath", "readlink", "basename", "dirname", "md5sum", "shasum", "sha256sum", "nl", "od", "hexdump", "strings", "tree", "du", "df", "which", "type", "true", "false", "jq", "sort", "uniq", "cut", "tr"]);

const RANK: Record<EffectClass, number> = { read: 0, "net-read": 1, "build-test": 2, "write-in": 3, "write-out": 4, unknown: 5 };
export const SAFE_CLASSES: readonly EffectClass[] = ["read", "build-test", "write-in"];

// ------------------------------------------------------------------ paths

const realDefault = nativeResolver;
const existsDefault = (p: string): boolean =>
  memoLookup(`e:${p}`, () => {
    try {
      fs.lstatSync(p);
      return true;
    } catch {
      return false;
    }
  });

/** `r` is `h` or one of its ancestors (`/Users`, `~/..`, `/private`): it would cover all of `h`. Case-folded on win32 and darwin. */
export function holdsHome(platform: string, r: string, h: string): boolean {
  const x = platform === "win32" ? path.win32 : path.posix;
  const f = (s: string): string => x.resolve(platform === "win32" || platform === "darwin" ? s.toLowerCase() : s);
  const rel = x.relative(f(r), f(h));
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + x.sep) && !x.isAbsolute(rel));
}

/** The extra read roots as real absolute dirs: `~` and `%USERPROFILE%` mean the home dir; empty, relative or missing roots are dropped, and so are a filesystem root (`/`, `C:\`, a UNC share root) and the home dir or any dir that contains it (raw and realpath). */
export function readRootsOf(roots: unknown, platform: string = process.platform, real: (p: string) => string | null = realDefault, home: string = os.homedir()): string[] {
  if (!Array.isArray(roots)) return [];
  const x = platform === "win32" ? path.win32 : path.posix;
  const out: string[] = [];
  for (const r of roots) {
    if (typeof r !== "string" || !r.trim()) continue;
    let p = r.trim().replace(/^%USERPROFILE%(?=$|[\\/])/i, home);
    if (p === "~" || /^~[\\/]/.test(p)) p = home + p.slice(1);
    if (!x.isAbsolute(p) || (platform === "win32" && !/^([A-Za-z]:[\\/]|\\\\)/.test(p))) continue;
    const rp = real(x.resolve(p));
    if (!rp || x.dirname(rp) === rp || x.dirname(x.resolve(p)) === x.resolve(p)) continue;
    const rh = real(home) ?? home;
    // the root is the home dir or one of its ancestors: it would cover all of home
    if ([rp, x.resolve(p)].some((r) => holdsHome(platform, r, home) || holdsHome(platform, r, rh))) continue;
    out.push(rp);
  }
  return out;
}

const plat = (c: EffectCtx): string => c.platform ?? process.platform;
const px = (c: EffectCtx): path.PlatformPath => (plat(c) === "win32" ? path.win32 : path.posix);
const fold = (c: EffectCtx, s: string): string => foldCase(plat(c), s);

/** `p` lies inside `base` (equal allowed unless `strict`), same drive. */
function within(c: EffectCtx, base: string, p: string, strict: boolean): boolean {
  const x = px(c);
  // a drive-less root (`/tmp`) takes the drive of the session cwd on both sides
  const rel = x.relative(fold(c, x.resolve(c.cwd, base)), fold(c, x.resolve(c.cwd, p)));
  if (rel === "") return !strict;
  return rel !== ".." && !rel.startsWith(".." + x.sep) && !x.isAbsolute(rel);
}

/** A path component that is or may alias `name` (`.git`, `.pi`): case-folded per platform, on win32 also an 8.3 short name (`GIT~1`) or a trailing dot or space (`.git.`). */
export function segmentAlias(platform: string, name: string, part: string): boolean {
  return (platform === "darwin" ? part.toLowerCase() : foldCase(platform, part)) === name || (platform === "win32" && (/[. ]$/.test(part) || /~\d/.test(part)));
}
function gitAlias(c: EffectCtx, part: string): boolean {
  return segmentAlias(plat(c), ".git", part);
}
const hasGitPart = (c: EffectCtx, rel: string): boolean => rel.split(/[\\/]/).some((p) => gitAlias(c, p));

/** The deepest existing ancestor of `abs` (itself included) resolves inside realpath(base); with `noGit` not under its `.git` either. */
function realInside(c: EffectCtx, base: string, abs: string, strict: boolean, noGit = false, link = false): boolean {
  const x = px(c);
  const real = c.realpath ?? realDefault;
  const exists = c.exists ?? existsDefault;
  // both sides canonical: a missing base (a scratch run dir not created yet) resolves by its deepest existing ancestor, like the target
  const rb = longForm(plat(c), base, real);
  // a link is judged by its directory (`realpath(dirname) + name`): the name itself is never resolved
  let e = link ? x.dirname(abs) : abs;
  if (link && e === abs) return false;
  const cut = plat(c) === process.platform && !c.realpath && !c.exists ? firstMissing(e) : null;
  const tail: string[] = cut ? [cut.tail] : [];
  e = cut?.head ?? e;
  while (!exists(e)) {
    const d = x.dirname(e);
    if (d === e) return false;
    tail.push(x.basename(e));
    e = d;
  }
  const r = real(e);
  if (!r) return false;
  const full = x.join(r, ...tail.reverse());
  if (noGit && hasGitPart(c, x.relative(rb, full))) return false;
  return within(c, rb, full, strict && tail.length === 0 && !link);
}

/** `word` as an absolute path against `cwd`, or null for `~`, `..`, drive-relative or an unknown cwd. */
function resolveWord(c: EffectCtx, cwd: string | null, word: string): string | null {
  // bash expands `~` after `=` or `:` too (`a=~/x`, `--file=~/x`)
  if (cwd === null || !word || word.startsWith("~") || /[=:]~/.test(word)) return null;
  if (plat(c) === "win32" && /^[A-Za-z]:(?![\\/])/.test(word)) return null;
  if (word.split(/[\\/]/).includes("..")) return null;
  return px(c).resolve(cwd, word);
}

function bases(c: EffectCtx, write: boolean): string[] {
  return [...(c.root ? [c.root] : []), ...(c.scratch ?? []), ...(write && !c.noTmp ? (plat(c) !== "win32" ? ["/tmp"] : (c.tmpWrite ?? [])) : []), ...(write ? (c.extraWriteRoots ?? []) : (c.readRoots ?? []))];
}

/** A read (`write` false) or write path inside the worktree or a scratch dir; writes also under /tmp, reads also under read roots (see the header). */
export function contained(c: EffectCtx, cwd: string | null, word: string, write: boolean, only?: string[], link = false): boolean {
  return containedIn(c, cwd, word, write, only, link, false);
}

/** The absolute word lies in a part of the read roots that stays closed (`readExclude`), in its lexical or real spelling. */
function readExcluded(c: EffectCtx, abs: string): boolean {
  if (!c.readExclude?.length) return false;
  const alt = realSpelling(c, abs);
  return c.readExclude.some((e) => within(c, e, abs, false) || (alt !== null && within(c, e, alt, false)));
}

/**
 * `resolveWord` gave no path for `word` (a `..` part, a drive-relative word) yet it may still name a withheld part: a `..` word is resolved lexically, and on win32 the
 * word bash makes of a backslash path (it eats the backslashes: `C:\\s\\pages\\roots` -> `C:spagesroots`) is compared with the withheld path in that spelling.
 */
function unresolvedExcluded(c: EffectCtx, cwd: string, word: string): boolean {
  const x = px(c);
  const win = plat(c) === "win32";
  if (!(win && /^[A-Za-z]:(?![\\/])/.test(word)) && word.split(/[\\/]/).includes("..") && readExcluded(c, x.resolve(cwd, word))) return true;
  return win && (c.readExclude ?? []).some((e) => fold(c, word).startsWith(fold(c, e.replace(/\\/g, ""))));
}

function containedIn(c: EffectCtx, cwd: string | null, word: string, write: boolean, only: string[] | undefined, link: boolean, rootSelf: boolean): boolean {
  if (!write && c.readAny && !only && cwd !== null && word && !word.startsWith("~") && !/[=:]~/.test(word)) {
    const abs = resolveWord(c, cwd, word);
    if (abs ? !readExcluded(c, abs) : !unresolvedExcluded(c, cwd, word)) return true;
  }
  const abs = resolveWord(c, cwd, word);
  if (!abs) return false;
  if (!write && readExcluded(c, abs)) return false;
  const x = px(c);
  const alt = realSpelling(c, abs);
  const real = c.realpath ?? realDefault;
  if (write && !only && c.handoffWrite?.(abs, alt ?? abs)) return true;
  for (const b of only ?? bases(c, write)) {
    // win32: the word and the base may spell one dir differently (8.3 `RUNNER~1` vs `runneradmin`): compare the real spellings too
    const rb = alt ? longForm(plat(c), x.resolve(c.cwd, b), real) : b;
    // rootSelf (`mkdir [-p] <root>`): a write that only creates the root itself is inside
    const strict = write && !rootSelf;
    const [base, p] = within(c, b, abs, strict) ? [b, abs] : alt && within(c, rb, alt, strict) ? [rb, alt] : [null, null];
    if (base === null || p === null) continue;
    if (write && hasGitPart(c, x.relative(x.resolve(c.cwd, base), p))) return false;
    if (write && c.extraWriteGuard && (c.extraWriteRoots ?? []).includes(b) && c.extraWriteGuard(p)) return false;
    if (realInside(c, base, p, strict, write, link)) return true;
  }
  return false;
}

/** `word` (run from `cwd`) names a child-written file of the session's own handoff dir (`handoffWrite`); false without that root. */
export function handoffTarget(c: EffectCtx, cwd: string | null, word: string): boolean {
  if (!c.handoffWrite) return false;
  const abs = resolveWord(c, cwd, word);
  return !!abs && c.handoffWrite(abs, realSpelling(c, abs) ?? abs);
}

/**
 * `abs` with its deepest existing ancestor through the native realpath (win32: 8.3 short names expanded; posix: a symlinked dir such as `/var` -> `/private/var`), else null.
 * posix never resolves the final component: it may be a link an `rm` / `mv` acts on (`OUT/lnk` -> `WT/file` is still a write outside); realInside judges what a write goes through.
 */
function realSpelling(c: EffectCtx, abs: string): string | null {
  const x = px(c);
  const real = c.realpath ?? realDefault;
  const exists = c.exists ?? existsDefault;
  const tail: string[] = [];
  let e = plat(c) === "win32" ? abs : x.dirname(abs);
  if (e !== abs) tail.push(x.basename(abs));
  const cut = plat(c) === process.platform && !c.realpath && !c.exists ? firstMissing(e) : null;
  if (cut) {
    tail.push(cut.tail);
    e = cut.head;
  }
  while (!exists(e)) {
    const d = x.dirname(e);
    if (d === e) return null;
    tail.push(x.basename(e));
    e = d;
  }
  const r = real(e);
  return r ? x.join(r, ...tail.reverse()) : null;
}

/** Options that name a program to run (`rg --hostname-bin`, `go test -exec`, `npm --script-shell`, `--*-command`, `--exec*`). */
const PROGRAM_OPT = /^--?([\w-]*-command|exec[\w-]*|toolexec|vettool|hostname-bin|pre|script-shell)(=|$)/;

/** An option word: `--x=value` checks the value as a path; a bare option must not hold a path or name a program. */
function optionOk(c: EffectCtx, cwd: string | null, w: string, write: boolean): boolean {
  if (PROGRAM_OPT.test(w)) return false;
  const eq = w.indexOf("=");
  if (eq >= 0) {
    const v = w.slice(eq + 1);
    return v === "" || contained(c, cwd, v, write);
  }
  return !/[\\/]/.test(w);
}

/** Every option and operand of `args` passes (operands as read paths); `skip` operand indexes are not paths. */
function argsOk(c: EffectCtx, cwd: string | null, args: string[], skip: Set<number> = new Set()): boolean {
  let opts = true;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (opts && a === "--") opts = false;
    else if (opts && a.startsWith("-") && a !== "-") {
      if (!optionOk(c, cwd, a, false)) return false;
    } else if (a !== "-" && !skip.has(k) && !contained(c, cwd, a, false)) return false;
  }
  return true;
}

// ------------------------------------------------------------------ segments

export interface SegmentEffect {
  cls: EffectClass;
  /** True when the class is authoritative; false lets the permission rules decide (an unknown program). */
  known: boolean;
  /** Deterministic label for a safe class: sed-read, test-restore, effect-<class>, cd. */
  label?: string;
  /** The cwd for the following segments. */
  cwd: string | null;
  /** The command text without a `timeout N` wrapper, for the permission rules. */
  unit: string;
  wrapped?: boolean;
}

const READ_FLOORS = new Set(["ls", "cat", "head", "tail", "cut", "wc", "stat", "file", "tree", "diff", "grep", "egrep", "fgrep", "rg", "find"]);
/** The programs of the read class (floors.ts reads a line as read-looking by them); `LIST_A` is not in it, so no floor loosens. */
export const READ_CLASS: ReadonlySet<string> = READ_FLOORS;
/** Data programs: their words are text, not paths (`echo`, `printf`, `tr`, `jq` filters, `test` operands). */
const LIST_A_DATA = ["echo", "printf", "tr", "basename", "dirname", "true", "false", "pwd", "test", "[", "which", "jq"];
/** File readers: their operands are read as paths like `cat`'s. */
const LIST_A_FILES = ["od", "fold", "nl", "realpath", "cmp", "du", "df", "strings", "hexdump", "md5sum", "shasum", "sha256sum"];
/** List A of the gate-verify plan (D2): programs the classifier reads as a read, together with `READ_CLASS`. */
export const LIST_A: ReadonlySet<string> = new Set([...LIST_A_DATA, ...LIST_A_FILES]);
const LIST_A_TEXT: ReadonlySet<string> = new Set(LIST_A_DATA);
const READ = new Set([...READ_FLOORS, ...LIST_A]);
/** The classifier's read set: `READ_CLASS` and List A. */
export const LIST_READ: ReadonlySet<string> = READ;
export const FIND_BAD = new Set(["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls", "-L", "-H", "-follow"]);

function shortHas(a: string, ch: string): boolean {
  return /^-[A-Za-z0-9]+$/.test(a) && a.slice(1).includes(ch);
}

function readVerb(c: EffectCtx, cwd: string | null, prog: string, args: string[]): boolean {
  const opts = args.slice(0, args.indexOf("--") < 0 ? args.length : args.indexOf("--"));
  if (prog === "find" && args.some((a) => FIND_BAD.has(a))) return false;
  if (prog === "rg" && opts.some((a) => /^--(pre|pre-glob|follow)(=|$)/.test(a) || shortHas(a, "L"))) return false;
  if (/^[ef]?grep$/.test(prog) && opts.some((a) => a === "--dereference-recursive" || shortHas(a, "R"))) return false;
  // GNU diff -r follows symlinks below its operands
  if (prog === "diff" && opts.some((a) => a === "--recursive" || shortHas(a, "r"))) return false;
  if (prog === "tree" && opts.some((a) => shortHas(a, "o") || shortHas(a, "l") || /^--(output|fromfile)(=|$)/.test(a))) return false;
  if (prog === "diff" && opts.some((a) => a === "-o" || /^--output(=|$)/.test(a))) return false;
  if (prog === "file" && opts.some((a) => shortHas(a, "C") || a === "--compile")) return false;
  const skip = new Set<number>();
  // List A text programs: the words are data; an option must not name a program or hold a path outside
  if (LIST_A_TEXT.has(prog)) return opts.every((a) => !a.startsWith("-") || a === "-" || optionOk(c, cwd, a, false));
  if (prog === "rg" || /^[ef]?grep$/.test(prog)) {
    // the first operand is the pattern unless -e/-f (or --regexp/--file) gave one
    const given = opts.some((a) => /^--(regexp|file)(=|$)/.test(a) || (/^-[A-Za-z]+$/.test(a) && /[ef]/.test(a.slice(1))));
    let o = true;
    for (let k = 0; !given && k < args.length; k++) {
      if (o && args[k] === "--") o = false;
      else if (!o || !args[k].startsWith("-") || args[k] === "-") {
        skip.add(k);
        break;
      }
    }
  }
  return argsOk(c, cwd, args, skip);
}

/**
 * Positional file operands of a sed call (the script operand dropped), or null on an option it does
 * not know. GNU and BSD sed must read the call the same way: no option after the first operand (GNU
 * permutes, BSD stops), and a bare `-i` only as `-i ''` (BSD takes the next word as the backup
 * suffix, GNU as the script). `explicit` is true when every script came through `-e`/`--expression`.
 */
function sedFiles(args: string[]): { files: string[]; scripts: string[]; inPlace: boolean; explicit: boolean } | null {
  const files: string[] = [];
  const scripts: string[] = [];
  let inPlace = false;
  let opts = true;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (!opts || a === "-" || !a.startsWith("-")) files.push(a);
    else if (files.length) return null;
    else if (a === "--") opts = false;
    else if (a === "-i") {
      if (args[k + 1] !== "") return null;
      inPlace = true;
      k++; // `sed -i '' ...`: BSD reads '' as the suffix, GNU as a missing file
    } else if (/^-i[A-Za-z0-9._~-]+$/.test(a) || /^--in-place(=[A-Za-z0-9._~-]*)?$/.test(a)) inPlace = true;
    else if (a === "-e" || a === "--expression") {
      if (++k >= args.length) return null;
      scripts.push(args[k]);
    } else if (a.startsWith("--expression=")) scripts.push(a.slice("--expression=".length));
    else if (/^--(quiet|silent|regexp-extended|separate|unbuffered|null-data)$/.test(a)) continue;
    else if (/^-[nErsuz]+e$/.test(a)) {
      if (++k >= args.length) return null;
      scripts.push(args[k]);
    } else if (/^-[nErsuz]+$/.test(a)) continue;
    else return null;
  }
  const explicit = scripts.length > 0;
  if (!scripts.length) {
    if (!files.length) return null;
    scripts.push(files.shift()!);
  }
  return { files, scripts, inPlace, explicit };
}

const isFileDefault = (p: string): boolean => {
  try {
    return fs.lstatSync(p).isFile();
  } catch {
    return false;
  }
};
const isLinkDefault = (p: string): boolean => {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};
const isDirDefault = (p: string): boolean => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** One plain substitution: `[addr]s<d>re<d>repl<d>[gIiMmp0-9]`, nothing after it (no e or w flag). */
export function plainSubst(script: string): boolean {
  const s = script;
  let i = /^(?:\d+(?:,(?:\d+|\$))?|\$)?/.exec(s)![0].length;
  if (s[i] !== "s") return false;
  const d = s[i + 1];
  if (!d || /[\w\s\\]/.test(d)) return false;
  i += 2;
  for (let part = 0; part < 2; part++) {
    while (i < s.length && s[i] !== d) i += s[i] === "\\" ? 2 : 1;
    if (i >= s.length) return false;
    i++;
  }
  return /^[gIiMmp0-9]*$/.test(s.slice(i));
}

const quoteWord = (w: string): string | null => (!w.includes("'") ? `'${w}'` : null);

function sedEffect(c: EffectCtx, cwd: string | null, words: string[]): { cls: EffectClass; label?: string } {
  const parsed = sedFiles(words.slice(1));
  if (!parsed) return { cls: "unknown" };
  if (parsed.inPlace) {
    // the script only through -e; every file an existing regular file (lstat) with no blank in its name
    if (!parsed.explicit || !parsed.files.length || !parsed.scripts.every(plainSubst)) return { cls: "unknown" };
    if (parsed.files.some((f) => f === "-" || /\s/.test(f))) return { cls: "unknown" };
    if (!parsed.files.every((f) => contained(c, cwd, f, true))) return { cls: "write-out" };
    const isFile = c.isFile ?? isFileDefault;
    return parsed.files.every((f) => isFile(px(c).resolve(cwd!, f))) ? { cls: "write-in", label: "effect-write-in" } : { cls: "unknown" };
  }
  const quoted = words.map(quoteWord);
  if (quoted.some((q) => q === null) || !isReadOnlySed(quoted.join(" "))) return { cls: "unknown" };
  return parsed.files.every((f) => f === "-" || contained(c, cwd, f, false)) ? { cls: "read", label: "sed-read" } : { cls: "unknown" };
}

export const WRITE_FLAGS: Record<string, RegExp> = { mkdir: /^-[pv]+$/, touch: /^-[acm]+$/, cp: /^-[Rapfnv]+$/, mv: /^-[fnv]+$/, rm: /^-[rRfdv]+$/, tee: /^-[aip]+$/ };

const SCREEN_SINKS: ReadonlySet<string> = new Set(["/dev/null", "/dev/stdout", "/dev/stderr"]);

function writeVerb(c: EffectCtx, cwd: string | null, prog: string, args: string[]): EffectClass {
  const ops: string[] = [];
  let opts = true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (opts && a === "--") opts = false;
    else if (opts && a.startsWith("-") && a !== "-") {
      // mkdir's mode option takes a value that is no path
      const mode = prog === "mkdir" ? mkdirModeWords(args, i) : 0;
      if (mode) i += mode - 1;
      else if (!WRITE_FLAGS[prog].test(a)) return "unknown";
    } else ops.push(a);
  }
  if (prog !== "tee" && ops.length < (prog === "cp" || prog === "mv" ? 2 : 1)) return "unknown";
  if (ops.includes("-")) return "unknown";
  // -R/-a keep the symlinks of the source tree on GNU and BSD (lowercase -r is refused above: BSD
  // `cp -r` follows them); the source only from the worktree (shared /tmp can be planted)
  const recursive = prog === "cp" && args.some((a) => /^-[A-Za-z]*[rRa]/.test(a));
  if (recursive && !c.cpSourceRead && !ops.slice(0, -1).every((o) => c.root !== null && contained(c, cwd, o, false, [c.root]))) return "write-out";
  const reads = prog === "cp" ? ops.slice(0, -1) : [];
  // cp into the discard device or a screen output reads its source only (`cp x -` writes a real file named `-`, so only these three); an mv into one
  // replaces or destroys the device node (`mv x /dev/null`), so it stays a write target there
  const writes = (prog === "cp" ? ops.slice(-1) : ops).filter((o) => prog === "mv" || !SCREEN_SINKS.has(o));
  // rm and mv never reach into the shared /tmp (`rm -rf /tmp/...` stays reviewed)
  const where = prog === "rm" || prog === "mv" ? [...(c.root ? [c.root] : []), ...(c.scratch ?? [])] : undefined;
  // mv or cp into an existing dir: every moved or copied name was judged above (`dest/<name>`), so the dir itself needs no check of its own
  let movedIntoDir = false;
  if (prog === "cp" || prog === "mv") {
    // the path really written: the destination itself, or `dest/<basename of src>` in an existing dir,
    // and neither may be a symlink (cp writes through it; `d/f -> outside` may be committed)
    const dest = prog !== "mv" && SCREEN_SINKS.has(ops[ops.length - 1]) ? null : resolveWord(c, cwd, ops[ops.length - 1]);
    const isLink = c.isLink ?? isLinkDefault;
    if (dest && isLink(dest)) return "write-out";
    if (dest && (c.isDir ?? isDirDefault)(dest)) {
      if (recursive) return "unknown"; // `cp -R src d` into an existing dir: the tree below d is not walked
      const x = px(c);
      for (const s of ops.slice(0, -1)) {
        const t = x.join(dest, x.basename(s));
        // an mv destination may be a child-written handoff name (`where` skips the handoff exemption of `contained`); the source rule stays
        if (!(contained(c, cwd, t, true, where) || (prog === "mv" && handoffTarget(c, cwd, t))) || isLink(t)) return "write-out";
      }
      movedIntoDir = true;
    }
  }
  return (c.cpSourceRead || reads.every((o) => contained(c, cwd, o, false))) && writes.every((o, i) => containedIn(c, cwd, o, true, where, prog === "rm" && !args.some((a) => /^-[A-Za-z]*[rR]/.test(a)) && !/[\\/]$/.test(o), prog === "mkdir" && !!c.child) || ((prog === "mv" || prog === "cp") && i === writes.length - 1 && movedIntoDir) || (prog === "mv" && i === writes.length - 1 && handoffTarget(c, cwd, o))) ? "write-in" : "write-out";
}

export const GIT_READ = new Set(["status", "log", "diff", "show"]);

/** The long options that name an output file or run a program. */
const GIT_PROGRAM_OPTS = ["--output", "--exec", "--upload-pack", "--ext-diff", "--textconv"];

/**
 * A word that is a write or program option of git, by any prefix of it (`--ext-d`, `--outp=x`, `--upl=touch`): git accepts a unique prefix, and an ambiguous one is an error,
 * so every prefix counts as the option. Not: `--text` (git's own `-a`) and `--output-indicator-new|old|context` (they only change the display).
 */
export function gitWriteOption(word: string): boolean {
  const name = word.split("=")[0];
  if (!/^--[A-Za-z]/.test(name) || name === "--text" || /^--output-indicator-(?:new|old|context)$/.test(name)) return false;
  return name.startsWith("--output") || GIT_PROGRAM_OPTS.some((o) => o.startsWith(name));
}

/** An option of a GIT_READ subcommand that runs a program or names an output file: the call is not read-only. */
export function gitReadWrites(rest: string[]): boolean {
  // a brace word with a leading `-` expands to options (`--{output=F,stat}`)
  if (rest.some((a) => /[{}]/.test(a) && a.startsWith("-"))) return true;
  return rest.some((a) => a === "-c" || a === "-o" || gitWriteOption(a));
}
const GIT_DRY = new Set(["add", "clean", "mv", "rm"]);

function gitEffect(c: EffectCtx, cwd: string | null, args: string[]): { cls: EffectClass; known: boolean } {
  const sub = args[0];
  if (!sub || sub.startsWith("-")) return { cls: "unknown", known: true }; // git global options (-c, -C, ...)
  const rest = args.slice(1);
  if (GIT_READ.has(sub)) {
    if (gitReadWrites(rest)) return { cls: "unknown", known: true };
    return { cls: argsOk(c, cwd, rest) ? "read" : "unknown", known: true };
  }
  if (GIT_DRY.has(sub) && gitDryRun(sub, rest)) return { cls: argsOk(c, cwd, rest) ? "read" : "unknown", known: true };
  if (sub === "commit") return { cls: "unknown", known: true }; // `commit -n` is --no-verify, not a dry run
  return { cls: "unknown", known: false };
}

/** Long options of git add/clean/mv/rm that take a value (also by a unique prefix): `-n` after them may be that value. */
const GIT_VALUE_OPTS = ["exclude", "chmod", "pathspec-from-file"];

/** `-n`/`--dry-run` before `--`, with no value-taking option that could swallow it (`git clean -fdx -e -n`). */
function gitDryRun(sub: string, rest: string[]): boolean {
  const dd = rest.indexOf("--");
  const opts = (dd < 0 ? rest : rest.slice(0, dd)).filter((a) => a.startsWith("-"));
  for (const a of opts) {
    const name = a.startsWith("--") ? a.slice(2).split("=")[0] : null;
    if (name && GIT_VALUE_OPTS.some((v) => v.startsWith(name))) return false;
    if (!name && sub === "clean" && /^-[A-Za-z]*e/.test(a)) return false; // -e<pattern> / -e <pattern>
  }
  return opts.some((a) => a === "--dry-run" || /^-[A-Za-z]*n[A-Za-z]*$/.test(a));
}

/** The path words of `git restore [--worktree|-W]... [--] <paths>` / `git checkout -- <paths>` (`words` include the program), or null for any other shape. */
function restorePaths(words: string[]): string[] | null {
  if (words[0] !== "git") return null;
  if (words[1] === "restore") {
    let k = 2;
    while (words[k] === "--worktree" || words[k] === "-W") k++;
    if (words[k] === "--") k++;
    return words.slice(k);
  }
  return words[1] === "checkout" && words[2] === "--" ? words.slice(3) : null;
}

/** Each restore path is a plain relative word that resolves inside `c.root`; `each` adds a check on the resolved path. */
function restoreOk(c: EffectCtx, cwd: string | null, words: string[], each: (abs: string) => boolean, noBackslash = false): boolean {
  const paths = restorePaths(words);
  if (!paths || !c.root) return false;
  const x = px(c);
  return (
    paths.length > 0 &&
    paths.every((p) => {
      if (!p || p.startsWith("-") || p.startsWith(":") || /[*?[\]]/.test(p) || (noBackslash && p.includes("\\")) || x.isAbsolute(p) || /^[A-Za-z]:/.test(p)) return false;
      const abs = resolveWord(c, cwd, p);
      if (!abs || !contained(c, cwd, p, true, [c.root!])) return false;
      return each(abs);
    })
  );
}

/** `git restore [--worktree|-W] [--] <paths>` / `git checkout -- <paths>`, every path a test file inside the worktree. */
export function testRestore(c: EffectCtx, cwd: string | null, words: string[]): boolean {
  return restoreOk(c, cwd, words, (abs) => isTestPath(px(c).relative(px(c).resolve(c.root!), abs)));
}

/** The same shapes as `testRestore` (a path with a backslash is refused too: git reads it as a pathspec escape), every path a file inside the worktree: an existing path must be a regular file (no folder, no link), a missing one (a deleted file) is allowed, the root itself never. */
export function ownRestore(c: EffectCtx, cwd: string | null, words: string[]): boolean {
  return restoreOk(c, cwd, words, (abs) => {
    if (px(c).resolve(abs) === px(c).resolve(c.root!)) return false;
    try {
      return fs.lstatSync(abs).isFile();
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ENOENT";
    }
  }, true);
}

// ------------------------------------------------------------------ manifest (build-test)

interface Manifest {
  pkg: boolean;
  scripts: Set<string>;
  cargo: boolean;
  gomod: boolean;
  pytest: boolean;
  makefile: boolean;
  makeTests: Set<string>;
}

const manifests = new WeakMap<EffectCtx, Manifest>();

function manifestOf(c: EffectCtx): Manifest {
  const hit = manifests.get(c);
  if (hit) return hit;
  const read = (f: string): string | null => {
    if (c.readFile) return c.readFile(f);
    try {
      return fs.readFileSync(px(c).join(c.root!, f), "utf8");
    } catch {
      return null;
    }
  };
  const pkgText = read("package.json");
  const scripts = new Set<string>();
  try {
    const sc = pkgText ? (JSON.parse(pkgText) as { scripts?: Record<string, unknown> }).scripts : undefined;
    if (sc && typeof sc === "object") for (const k of ["test", "build", "lint"]) if (typeof sc[k] === "string" && (sc[k] as string).trim()) scripts.add(k);
  } catch {
    // not JSON: no scripts
  }
  const make = read("Makefile") ?? read("makefile") ?? read("GNUmakefile");
  const makeTests = new Set<string>();
  for (const m of (make ?? "").matchAll(/^(test[A-Za-z0-9_.-]*)\s*:(?!=)/gm)) makeTests.add(m[1]);
  const m: Manifest = {
    pkg: pkgText !== null,
    scripts,
    cargo: read("Cargo.toml") !== null,
    gomod: read("go.mod") !== null,
    pytest: read("pytest.ini") !== null || /^\[pytest\]/m.test(read("tox.ini") ?? "") || /^\[tool:pytest\]/m.test(read("setup.cfg") ?? "") || /^\[tool\.pytest/m.test(read("pyproject.toml") ?? ""),
    makefile: make !== null,
    makeTests,
  };
  manifests.set(c, m);
  return m;
}

const BUILD_TOOLS = new Set(["npm", "cargo", "go", "make", "pytest", "python", "python3", "node", "npx"]);

/** A program the effect classification names: `knownProgram`, or a build and test tool. */
export const effectsNames = (prog: string): boolean => knownProgram(prog) || BUILD_TOOLS.has(prog);
// publish and pack run the prepack/prepare scripts even with --dry-run: not a read
const NPM_DRY = new Set(["install", "i", "ci", "uninstall", "update", "dedupe", "prune"]);
/** Build options that write where they choose or name a program to run: refused outright (model review). */
const BUILD_BAD = /^--?(o|exec|toolexec|basetemp|junit-?xml|result-?log|report-log|target-dir|out-dir|artifact-dir|manifest-path|prefix|script-shell|directory|C|f|file|makefile|config|userconfig|globalconfig|node-options|init-module|cache|cache-dir|modfile|overlay|pkgdir|outputdir|(cover|cpu|mem|block|mutex)profile|trace|override-ini|rootdir|log-file|html|cov-report)(=|$)/;

/** The python run's arguments after its leading `-I`, `-B` or `-u` flags (isolated, no bytecode, unbuffered), or null for another program. */
function pyArgs(prog: string, args: string[]): string[] | null {
  if (prog !== "python" && prog !== "python3") return null;
  let i = 0;
  while (i < args.length && ["-I", "-B", "-u"].includes(args[i])) i++;
  return args.slice(i);
}

/** `unittest [discover] [-v] [-s <contained dir>] [-p <pattern>]`: no other option, no module name. */
function unittestRun(c: EffectCtx, cwd: string | null, rest: string[]): boolean {
  const r = rest[0] === "discover" ? rest.slice(1) : rest;
  for (let i = 0; i < r.length; i++) {
    if (r[i] === "-v") continue;
    if (r[i] === "-s" && i + 1 < r.length && contained(c, cwd, r[i + 1], false)) i++;
    else if (r[i] === "-p" && i + 1 < r.length && !r[i + 1].startsWith("-")) i++;
    else return false;
  }
  return true;
}

/** `--noEmit` (a type check writes nothing) with an optional `-p <contained file>`; the args after `tsc`. */
function tscCheck(c: EffectCtx, cwd: string | null, rest: string[]): boolean {
  if (rest[0] !== "--noEmit") return false;
  const more = rest.slice(1);
  return more.length === 0 || (more.length === 2 && (more[0] === "-p" || more[0] === "--project") && contained(c, cwd, more[1], false));
}

/** "build-test" / "read" (a dry run) for a manifest command run from the worktree root, "unknown" for a refused option, else null. */
function buildTest(c: EffectCtx, cwd: string | null, prog: string, args: string[]): EffectClass | null {
  const py = pyArgs(prog, args);
  const pytest = prog === "pytest" || (py !== null && py[0] === "-m" && py[1] === "pytest");
  const checked = prog === "npm" || prog === "cargo" || prog === "go" || pytest;
  if (checked && args.some((a) => BUILD_BAD.test(a) || PROGRAM_OPT.test(a) || (pytest && /^-[op]/.test(a)))) return "unknown";
  if (!c.root || cwd === null || !within(c, c.root, cwd, false) || !within(c, cwd, c.root, false)) return null;
  if (!argsOk(c, cwd, args)) return null;
  const m = manifestOf(c);
  const [sub, ...rest] = args;
  const positional = rest.filter((a) => !a.startsWith("-"));
  if (prog === "npm") {
    if (args.includes("--dry-run") && NPM_DRY.has(sub)) return "read";
    if (!m.pkg) return null;
    if (sub === "test") return m.scripts.has("test") ? "build-test" : null;
    if (sub === "run" || sub === "run-script") return m.scripts.has(rest[0]) ? "build-test" : null;
    if (sub === "ci") return "build-test";
    if (sub === "install" || sub === "i") return !positional.length && !rest.some((a) => /^(-g|--global|--location)/.test(a)) ? "build-test" : null;
    return null;
  }
  if (prog === "cargo") {
    if (sub === "publish") return "unknown"; // --dry-run still runs build.rs and reaches the registry
    if (!m.cargo) return null;
    if (sub === "test" || sub === "build" || sub === "clippy") return "build-test";
    return sub === "fmt" && rest.includes("--check") ? "build-test" : null;
  }
  if (prog === "go") return m.gomod && (sub === "test" || sub === "build" || sub === "vet") ? "build-test" : null;
  if (prog === "make") {
    if (args.some((a) => a.startsWith("--eval") || /^-[A-Za-z]*E/.test(a))) return "unknown";
    if (!m.makefile) return null;
    const targets = args.filter((a) => !a.startsWith("-") && !/^\d+$/.test(a));
    if (!targets.length || !targets.every((t) => m.makeTests.has(t))) return null;
    // GNU make takes unique abbreviations of long options (`--eva=`, `--fil=`): an exact option list only
    if (args.some((a) => a === "-n" || a === "--dry-run" || a === "--just-print" || a === "--recon")) return args.every((a) => !a.startsWith("-") || /^(-n|--dry-run|--just-print|--recon|-s|--silent|-k|--keep-going|-j\d*)$/.test(a)) ? "read" : "unknown";
    return args.every((a) => !a.startsWith("-") || /^(-j\d*|-k|-s|--keep-going|--silent)$/.test(a)) ? "build-test" : null;
  }
  if (prog === "pytest" || (py !== null && py[0] === "-m" && py[1] === "pytest")) return m.pytest ? "build-test" : null;
  if (py !== null && py[0] === "-m" && py[1] === "unittest") return unittestRun(c, cwd, py.slice(2)) ? "build-test" : null;
  // the built-in runner over contained test files: an option (a loader, an eval) is not a test run
  if (prog === "node") return args[0] === "--test" && args.length > 1 && args.slice(1).every((a) => !a.startsWith("-") && contained(c, cwd, a, false)) ? "build-test" : null;
  if (prog === "npx") return args[0] === "tsc" && tscCheck(c, cwd, args.slice(1)) ? "build-test" : null;
  return null;
}

// ------------------------------------------------------------------ redirects, segments, chains

/** A redirect the deterministic allow accepts: an fd dup, /dev/null, /dev/stdout, /dev/stderr, output into a scratch dir or /tmp, input from a contained path. */
export function redirectOk(r: Redirect, c: EffectCtx | null, cwd: string | null, scratch: string[], platform: string): boolean {
  if (r.op === "dup") return /^(\d+|-)$/.test(r.target); // `2>&-` closes an fd; it writes nothing
  if (nullDevice(platform, r.target)) return true;
  if (r.op !== "<" && SCREEN_SINKS.has(r.target)) return true; // the standard outputs of the process itself
  if (r.op === "<") return c !== null && contained(c, cwd, r.target, false);
  if (scratch.length && insideScratch(r.target, scratch, platform)) return true;
  // the `auto` work folders (defaults.ts folderCtxOf) are extra write roots, with their protected places guarded
  if (c?.extraWriteRoots?.length && contained(c, cwd, r.target, true, c.extraWriteRoots)) return true;
  // only when the target is also inside the worktree: a `.workflow` linked outside (or a path reached through it) takes the normal rules
  if (c?.workflowDir && contained(c, cwd, r.target, true, [c.workflowDir]) && contained(c, cwd, r.target, true)) return true;
  if (platform === "win32") return !!c && !c.noTmp && !!c.tmpWrite?.length && insideScratch(r.target, c.tmpWrite, platform);
  return !c?.noTmp && tmpDest(r.target);
}

/** A write redirect (not `<`, not an fd dup) into a child-written name of the session's own handoff dir. */
export function handoffRedirect(r: Redirect, c: EffectCtx | null, cwd: string | null): boolean {
  return !!c && r.op !== "<" && r.op !== "dup" && handoffTarget(c, cwd, r.target);
}

/**
 * The effect of one segment of a split chain (shellchain.ts), with `cwd` the cwd it runs in. A redirect into a handoff name is accepted like one into
 * scratch; the segment is then a write (a `cat f > result.md` is never a read).
 */
export function segmentEffect(c: EffectCtx, cwd: string | null, seg: Segment): SegmentEffect {
  const e = segmentEffectBase(c, cwd, seg);
  if (e.cls === "read" && seg.redirects.some((r) => handoffRedirect(r, c, cwd))) return { ...e, cls: "write-in" };
  return e;
}

function segmentEffectBase(c: EffectCtx, cwd: string | null, seg: Segment): SegmentEffect {
  const no = (cls: EffectClass, known: boolean, unit = seg.text): SegmentEffect => ({ cls, known, cwd, unit });
  if (refusedProgram(seg.words)) return no("unknown", true);
  // R31c: a network read has its own redirect rules (netread.ts), so it is judged before the generic redirect check
  if (netReadSegment(seg, c.role, c.netOut ?? [], cwd)) return { cls: "net-read", known: true, label: "net-read", cwd, unit: seg.text };
  for (const r of seg.redirects) if (!redirectOk(r, c, cwd, c.scratch ?? [], plat(c)) && !handoffRedirect(r, c, cwd)) return no(r.op === "<" ? "unknown" : "write-out", true);
  let words = seg.words;
  let unit = seg.text;
  let wrapped = false;
  if (words[0] === "timeout") {
    const inner = unwrapTimeout(seg.text);
    const sub = inner ? splitChain(inner) : null;
    if (!inner || !sub || sub.segments.length !== 1 || sub.segments[0].redirects.length || sub.segments[0].words[0] === "timeout" || refusedProgram(sub.segments[0].words)) return no("unknown", true);
    words = sub.segments[0].words;
    unit = inner;
    wrapped = true;
  }
  const out = (cls: EffectClass, known: boolean, label?: string, next: string | null = cwd): SegmentEffect => ({ cls, known, cwd: next, unit, wrapped, ...(label && SAFE_CLASSES.includes(cls) ? { label } : {}) });
  const [prog, ...args] = words;
  if (prog === "cd") {
    // `cd`, `cd -P`, `cd --`, `cd -`, `cd ~` go to $HOME or $OLDPWD: refused, the later cwd is unknown
    if (wrapped || args.length !== 1 || args[0].startsWith("-") || args[0].startsWith("~")) return out("unknown", true, undefined, null);
    const abs = resolveWord(c, cwd, args[0]);
    if (abs && contained(c, cwd, args[0], false)) return out("read", true, "cd", abs);
    return out("unknown", false, undefined, abs);
  }
  // a program run from a cwd outside the allowed places reads or writes there (`cd /etc && ls`)
  const known = knownProgram(prog);
  if (known && !contained(c, cwd, ".", false)) return out("unknown", true);
  if (READ.has(prog)) return readVerb(c, cwd, prog, args) ? out("read", true, "effect-read") : out("unknown", true);
  if (prog === "sed") {
    const e = sedEffect(c, cwd, words);
    return out(e.cls, true, e.label);
  }
  if (prog in WRITE_FLAGS) {
    const cls = writeVerb(c, cwd, prog, args);
    return out(cls, true, "effect-write-in");
  }
  if (prog === "git") {
    if (testRestore(c, cwd, words)) return out("write-in", true, "test-restore");
    const g = gitEffect(c, cwd, args);
    return out(g.cls, g.known, "effect-read");
  }
  // a script the child wrote into its own scratch dir (childscratch.ts scratchScriptRun)
  if (c.scratch?.length && scratchScriptRun(words, c.scratch, plat(c))) return out("write-in", true, "child-scratch");
  if (BUILD_TOOLS.has(prog)) {
    // a build or test run from a cwd a `cd` moved away from the worktree root: not judged by the rules either
    if (cwd !== c.cwd && (!c.root || cwd === null || !within(c, c.root, cwd, false) || !within(c, cwd, c.root, false))) return out("unknown", true);
    const b = buildTest(c, cwd, prog, args);
    return b ? out(b, true, b === "read" ? "effect-read" : b === "build-test" ? "effect-build-test" : undefined) : out("unknown", false);
  }
  return out("unknown", false);
}

/**
 * The destinations earlier segments of a chain wrote (cp/mv/ln/install/rsync/tee targets, output
 * redirects): a later segment's path at or below one may run through a symlink the copy planted
 * (`cp -R /tmp/pkg vendor && cat vendor/link`), which the review-time realpath check cannot see.
 */
export class ChainWrites {
  private readonly dests: string[] = [];
  private readonly c: EffectCtx;
  constructor(c: EffectCtx) {
    this.c = c;
  }

  /** False when `seg`, run in `cwd`, names a path at or below an earlier destination; else records its own. */
  pass(cwd: string | null, seg: Segment): boolean {
    const x = px(this.c);
    const abs = (w: string): string | null => (cwd === null && !x.isAbsolute(w) ? null : x.resolve(cwd ?? "", w));
    const value = (w: string): string => (!w.startsWith("-") ? w : w.includes("=") ? w.slice(w.indexOf("=") + 1) : "");
    const named = [...seg.words.slice(1).map(value), ...seg.redirects.filter((r) => r.op !== "dup").map((r) => r.target)].filter(Boolean);
    for (const w of named) {
      const a = abs(w);
      if (a && this.dests.some((d) => within(this.c, d, a, false))) return false;
    }
    let words = seg.words;
    if (words[0] === "timeout") {
      const inner = unwrapTimeout(seg.text);
      words = (inner ? splitChain(inner)?.segments[0]?.words : null) ?? [];
    }
    const ops = words.slice(1).filter((w) => !w.startsWith("-"));
    const prog = (words[0] ?? "").replace(/^.*\//, "");
    const out = prog === "tee" ? ops : ["cp", "mv", "ln", "install", "rsync"].includes(prog) ? ops.slice(-1) : [];
    for (const w of [...out, ...seg.redirects.filter((r) => r.op !== "dup" && r.op !== "<").map((r) => r.target)]) {
      const a = abs(w);
      if (a && w !== "/dev/null") this.dests.push(a);
    }
    return true;
  }
}

/** `command` with $FOREMAN_SCRATCH resolved once per scratch dir (the command itself when there is none). */
export function scratchExpansions(command: string, scratch: string[], platform: string = process.platform): string[] {
  // a line that may have rebound the variable (judge-first-unknown round: `harnessRebound`) does not hold the scratch dir in it: the text stays unresolved
  if (scratch.length && harnessRebound(command).some((u) => u.includes("FOREMAN_SCRATCH"))) return [command];
  const out = scratch.map((d) => expandScratchVar(command, d, platform)).filter((t): t is string => t !== null);
  return out.length ? out : [command];
}

/** The effect class of a whole command (see the header): its worst segment, the best reading over the scratch dirs. */
export function classify(command: string, c: EffectCtx): EffectClass {
  let best: EffectClass = "unknown";
  for (const text of scratchExpansions(command, c.scratch ?? [], plat(c))) {
    const chain = splitChain(text);
    if (!chain) continue;
    let worst: EffectClass = "read";
    let cwd: string | null = c.cwd;
    const writes = new ChainWrites(c);
    for (const seg of chain.segments) {
      const e = segmentEffect(c, cwd, seg);
      const cls = writes.pass(cwd, seg) ? e.cls : "unknown";
      if (RANK[cls] > RANK[worst]) worst = cls;
      cwd = e.cwd;
    }
    if (RANK[worst] < RANK[best]) best = worst;
  }
  return best;
}
