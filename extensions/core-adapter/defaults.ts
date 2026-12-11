// R41 defaults (ledger item 4): named allow rules, evaluated per shell segment. A line is a default allow only when the floors
// found nothing (the caller ran lineFloors first), no segment is opaque and every segment matches a rule below. Anything else
// returns null and falls through to the review. Rule names: `default-<name>`.
import * as fs from "node:fs";
import * as path from "node:path";
import { contained, effectCtx, WRITE_FLAGS, gitReadWrites, GIT_READ, LIST_READ, handoffRedirect, redirectOk, segmentEffect } from "./effects.ts";
import { SKIP_ONLY, mkdirModeWords, readGlobSegment, skipOnlyOk } from "./fastallow.ts";
import { webReadAllow } from "./webread.ts";
import { GIT_GREP_PAGER } from "./patternargs.ts";
import type { EffectCtx } from "./effects.ts";
import { BRACE_LIMIT, lineFloors, ownStdinText, braceVariants, gitGlobalWidth, gitOptSpellings, injection, nestedSegments as nestedSegmentsOf, remoteCommand, unknownTargetDelete } from "./floors.ts";
import type { FloorEnv } from "./floors.ts";
import { protectedMatch } from "./protectedmatch.ts";
import { childHandoffWrite, folderProtected, inOneAutoFolder, opsOf, PATH_TOOL_NAMES, pathDecide, realDefault, readRootsOfGate, realSpelling, resolveWord, rootHolds, stateReadExcepts, under, workFolderOf } from "./pathrules.ts";
import type { GateRoots } from "./pathrules.ts";
import { nullDevice } from "./pathnorm.ts";
import { carryFacts, type ShellSegment } from "./shellast.ts";
import type { Redirect, Segment } from "./shellchain.ts";

/** Git facts the push and switch rules need; injected so tests stay hermetic. */
export interface GitFacts {
  currentBranch: (cwd: string) => string | null;
  /** Branches a push must never target: `main`, `master`, the remote HEAD, `safety.git.protectedBranches`. */
  protectedBranches: (cwd: string) => string[];
  /** True when `remote.*.push`, `remote.pushDefault` or `branch.*.pushRemote` is set (a push would not go where it says). */
  pushConfigured: (cwd: string) => boolean;
  /** r79: the branch has an upstream (a `commit --amend` rewrites published history). Absent: no amend is held back. */
  hasUpstream?: (cwd: string) => boolean;
  /** `branch` is merged: its tip is in `origin/<default>`, or its PR is MERGED at that tip. A lookup of what index.ts computed before the call (the gate never runs gh); absent: false. */
  branchMerged?: (cwd: string, branch: string) => boolean;
  /** r79 item 3: branches checked out in the other (linked) worktrees of the repo; a plain push of one from a second worktree is as routine as the cwd branch. */
  ownBranches?: (cwd: string) => string[];
  /** The session's own checkout or a worktree it created holds `dir`. Absent: no worktree is held back (the plain git lookups). A push from any other worktree is no default. */
  isOwnWorktree?: (dir: string) => boolean;
}

export interface DefaultCtx {
  roots: GateRoots;
  facts: GitFacts;
  platform: string;
  cwd: string;
  /** The gate's floor env (home, agent dir); the `danger-harness-folder` label fires only when it is set. */
  floor?: FloorEnv;
}

/** pi-foreman's own tools that carry no file path and no shell payload (plan Addendum 2, "B, own-tools default"). `foreman_share` carries text to people outside (its `reply` action): its owner dialogs and the data framing of what comes back are its controls (docs/share.md). `foreman_share_remote` reads and comments in a colleague's share the user joined by typing `/foreman share join`: its only target is that one pinned share, and what comes back is data (docs/share.md). */
export const OWN_TOOLS: ReadonlySet<string> = new Set([
  "plan_mode_question", "plan_mode_complete", "ask_user_question", "foreman_ledger", "review_verdict", "work_report", "foreman_triage", "foreman_checkpoint", "foreman_dialogs", "foreman_script", "foreman_share", "foreman_share_remote", "foreman_wait", "foreman_hold", "foreman_protect", "foreman_report", "foreman_reports",
  "contact_supervisor", "subagent_supervisor", "bg_wait", "bg_status", "bg_logs", "bg_kill",
  "pr_status", "pr_checks", "pr_comments", "pr_watch", "pr_unwatch",
  "git_status", "git_log", "git_diff_stat", "git_branch_state", "subagents_enable",
]);

/**
 * Tools without a shell line: the own-tools enumeration. `fetch` has no default here (its built-in allow is `webReadAllow`). Undefined = no default.
 * r79 item 3: a role launch is a default only inside the owned roots; a `cwd` / `worktree` the roots do not cover (or any, when `roots` is not passed) is
 * `danger-launch-outside`.
 */
export function toolDefault(tool: string, input: unknown, opts: { child?: boolean; roots?: GateRoots; cwd?: string; platform?: string } = {}): string | undefined {
  if (OWN_TOOLS.has(tool)) return "default-own-tool";
  if (tool === "subagent" && opts.child === false && isRoleLaunch(input) && launchInside(input, opts.roots, opts.cwd, opts.platform)) return "default-role-launch";
  return undefined;
}

const LAUNCH_DIR_KEYS = ["cwd", "worktree", "workdir"] as const;

/** The `cwd` / `worktree` strings of a subagent launch. */
function launchDirs(input: unknown): string[] {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  return LAUNCH_DIR_KEYS.map((k) => i[k]).filter((v): v is string => typeof v === "string" && v !== "");
}

/** Every named launch directory is in an owned root: the worktree, owned roots (sibling worktrees, state), scratch dirs, handoff dirs. No dir named = the session's own. */
function launchInside(input: unknown, roots: GateRoots | undefined, cwd: string = roots?.worktree ?? "", platform: string = process.platform): boolean {
  const dirs = launchDirs(input);
  if (dirs.length === 0) return true;
  if (!roots) return false;
  const owned = [roots.worktree, ...roots.owned, ...roots.scratch, ...roots.handoffs, ...(roots.openedHandoffs ?? [])];
  return dirs.every((d) => owned.some((r) => under(platform, r, d, cwd)));
}

/** The roles the foreman launches (ledger item 26). */
export const LAUNCH_ROLES: ReadonlySet<string> = new Set(["explorer", "builder", "reviewer"]);

/** A single launch of one named role: no `action` (management), no tasks / chain / workflow form. The adapter's role, ceremony and spawn gates run after the gate and can still refuse it. */
function isRoleLaunch(input: unknown): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const i = input as Record<string, unknown>;
  if (i.action !== undefined && i.action !== null && !(typeof i.action === "string" && i.action.trim() === "")) return false;
  if (i.tasks !== undefined || i.chain !== undefined || i.workflow !== undefined) return false;
  return typeof i.agent === "string" && LAUNCH_ROLES.has(i.agent);
}

const quote = (w: string): string => (/^[A-Za-z0-9_./,:@%+=^-]+$/.test(w) ? w : `'${w.replace(/'/g, "'\\''")}'`);

/** The effect context of the session: the worktree root, scratch, tmp (when allowed) and the extra read roots of its role. */
export function effectCtxOf(c: Pick<DefaultCtx, "roots" | "platform" | "cwd">): EffectCtx {
  const r = c.roots;
  const ec = effectCtx(c.cwd, r.scratch, c.platform);
  ec.root = r.worktree;
  ec.noTmp = r.child || !r.tmpAccess;
  ec.child = r.child;
  if (!r.child) {
    const wf = (c.platform === "win32" ? path.win32 : path.posix).join(r.worktree, ".workflow");
    // a linked `.workflow` (even into the worktree) is not the foreman's own folder, as in editmode.ts
    let real = false;
    try { real = fs.lstatSync(wf).isDirectory(); } catch { /* absent: no own folder */ }
    if (real) ec.workflowDir = wf;
  }
  if (!ec.noTmp && c.platform === "win32") ec.tmpWrite = r.tmp;
  if (r.realpath) {
    const real = r.realpath;
    ec.realpath = real;
    ec.exists = (p) => real(p) !== null;
  }
  // a subagent child writes its launch binding's handoff dir, a session-level child the dir where it is the child side
  const handoff = r.child ? r.childHandoff : r.ownHandoff;
  if (handoff) {
    const root = handoff;
    const real = r.realpath ?? realDefault;
    ec.handoffWrite = (abs, ra) => childHandoffWrite(root, abs, ra, c.platform, real);
  }
  ec.readRoots = readRootsOfGate(r);
  if (!r.child && r.state) ec.readExclude = stateReadExcepts(c.platform, r.state);
  return ec;
}

/** `effectCtxOf` with the `auto` work folders as extra write roots (guarded by `folderProtected`), or null when the session has none. */
function folderCtxOf(c: DefaultCtx): EffectCtx | null {
  const r = c.roots;
  const dirs = r.child ? [] : (r.workFolders ?? []).filter((f) => f.mode === "auto").map((f) => f.path);
  if (dirs.length === 0) return null;
  const ec = effectCtxOf(c);
  ec.extraWriteRoots = dirs;
  ec.extraWriteGuard = (abs) => folderProtected(r, c.platform, abs);
  return ec;
}

/** The folder-aware context when every live segment of the call is a built-in default under it (decision 9 rule), else null. */
function folderAware(c: DangerCall, env: DangerEnv): { ctx: DefaultCtx; ec: EffectCtx } | null {
  if (!env.facts || env.roots.child) return null;
  const ctx: DefaultCtx = { roots: env.roots, facts: env.facts, platform: env.platform, cwd: env.cwd, floor: env.floor };
  const ec = folderCtxOf(ctx);
  const segs = (c.segments ?? []).filter((s) => s.opaque === null && s.program !== "");
  if (!ec || segs.length === 0) return null;
  return segs.every((s) => segmentDefault(s, c.text ?? "", ctx, ec) !== null) ? { ctx, ec } : null;
}

/** The write target `w` (run from `cwd`) lies in an `auto` work folder outside every protected place. */
function inAutoFolder(env: DangerEnv, w: string, cwd: string): boolean {
  const abs = resolveWord(env.platform, cwd, w);
  return !!abs && workFolderOf(env.roots, env.platform, abs)?.mode === "auto";
}

/** The mode step's relaxation: a path tool whose operands all lie in one `auto` work folder, or a shell call the folders make a built-in default. Foreman only. */
export function folderRelaxes(call: DangerCall, env: DangerEnv): boolean {
  if (env.roots.child) return false;
  if (PATH_TOOL_NAMES.has(call.tool)) return inOneAutoFolder(call.tool, call.input, env.cwd, env.roots, env.platform);
  return call.tool !== "powershell" && BASH_TOOL_NAMES.has(call.tool) && folderShellRelaxes(call, env);
}

/** A shell call the work folders relax: every live segment is a built-in default with the folders as extra write roots, and one writes into an `auto` folder. */
export function folderShellRelaxes(c: DangerCall, env: DangerEnv): boolean {
  const fa = folderAware(c, env);
  if (!fa) return false;
  return (c.segments ?? []).some((s) => s.opaque === null && s.program !== "" && writeTargets(s).some((w) => !SINK.has(w) && !nullDevice(env.platform, w) && s.cwd !== null && inAutoFolder(env, w, s.cwd)));
}

/**
 * The gate's unclassified fallback only: like `folderRelaxes`, but a write redirect (`> file`) into an `auto` folder counts as the folder write too, so such a line is decided by the
 * folder rule and does not go to the judge. `folderRelaxes` itself leaves redirects as danger. Exported for gate.ts only.
 */
export function folderOwnsUnclassified(call: DangerCall, env: DangerEnv): boolean {
  if (folderRelaxes(call, env)) return true;
  if (env.roots.child || call.tool === "powershell" || !BASH_TOOL_NAMES.has(call.tool) || !folderAware(call, env)) return false;
  return (call.segments ?? []).some((s) => s.opaque === null && s.program !== "" && s.redirects.filter((r) => r.op !== "<" && r.op !== "dup").some((r) => !SINK.has(r.target) && !nullDevice(env.platform, r.target) && s.cwd !== null && inAutoFolder(env, r.target, s.cwd)));
}

const NAME = /^[A-Za-z0-9._/-]+$/;
const noDots = (w: string): boolean => !w.startsWith("-") && !w.includes("..") && !w.includes("//");

/** Operands of fetch and pull: nothing, `origin`, or `origin <name>` (no colon refspec). */
function remoteOperands(rest: string[]): boolean {
  return rest.length <= 2 && (rest.length === 0 || (rest[0] === "origin" && (rest.length === 1 || (NAME.test(rest[1]) && noDots(rest[1])))));
}

/** The arguments of a plain `git fetch`: a few flags and operands none, `origin` or `origin <name>`: no colon refspec (no local branch as a target), no `--update-head-ok`, no `--upload-pack`. */
function fetchFormOk(rest: string[]): boolean {
  return rest.filter((w) => w.startsWith("-")).every((w) => ["-q", "--quiet", "-p", "--prune", "--tags", "--no-tags", "-v", "--verbose"].includes(w)) && remoteOperands(rest.filter((w) => !w.startsWith("-")));
}

const ADD_FLAGS = new Set(["-A", "--all", "-u", "--update", "-n", "--dry-run", "-v", "--verbose", "-N", "--intent-to-add"]);

function addOk(ec: EffectCtx, cwd: string, rest: string[]): boolean {
  let opts = true;
  for (const w of rest) {
    if (opts && w === "--") opts = false;
    else if (opts && w.startsWith("-")) {
      if (!ADD_FLAGS.has(w)) return false;
    } else if (!contained(ec, cwd, w, false)) return false;
  }
  return true;
}

/** `git commit` with a message (`-m`, `--message`), `-a`, `--amend`, `--allow-empty`; no `--no-verify`, `-F`, `-c`, author or date override. */
function commitOk(rest: string[]): boolean {
  let msg = false;
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i];
    if (w === "-m" || w === "--message") {
      if (i + 1 >= rest.length) return false;
      msg = true;
      i++;
    } else if (w.startsWith("--message=")) msg = true;
    else if (w === "-am" || w === "-ma") {
      if (i + 1 >= rest.length) return false;
      msg = true;
      i++;
    } else if (!["-a", "--all", "--amend", "--allow-empty", "--no-edit", "-q", "--quiet"].includes(w)) return false;
  }
  return msg || rest.includes("--no-edit");
}

const BRANCH_LIST = new Set(["-a", "--all", "-r", "--remotes", "-v", "-vv", "--list", "--show-current"]);
const GIT_READ_MORE = new Set(["rev-parse", "ls-files", "rev-list", "describe", "blame", "show-ref", "merge-base", "ls-tree", "name-rev", "reflog", "show-branch", "check-ignore", "var", "ls-remote", "whatchanged", "verify-commit", "grep"]);
const REFLOG_WRITE = new Set(["expire", "delete", "drop"]);

/**
 * A read-table subcommand (`GIT_READ`, `GIT_READ_MORE`) in a form that writes or runs a program: a long output or program option (`gitWriteOption`: `--output*`, `--exec`,
 * `--upload-pack`, `--ext-diff`, `--textconv`, by any prefix), `reflog expire|delete|drop`, `ls-remote -u`. A short `-o` or `-c` is no write here (`ls-files -o`, `log -c` mean other things).
 */
export function gitReadSubWrite(sub: string | undefined, rest: string[]): boolean {
  if (sub === undefined || !(GIT_READ.has(sub) || GIT_READ_MORE.has(sub))) return false;
  return (
    gitReadWrites(rest.filter((w) => w !== "-c" && w !== "-o")) ||
    (sub === "reflog" && rest.some((w) => REFLOG_WRITE.has(w))) ||
    // `ls-remote -u <cmd>` is the short form of `--upload-pack`, as for `clone`
    (sub === "ls-remote" && gitProgOpt(rest, "--upload-pack", "u"))
  );
}

/** The push shape: `git push [-u|--set-upstream] origin <own branch>|HEAD`, nothing else, never a protected branch. Own = the cwd branch or a branch of a linked worktree of the same repo. */
function pushOk(rest: string[], text: string, cwd: string, c: DefaultCtx): boolean {
  if (c.roots.child && !c.roots.builder) return false;
  if (c.facts.isOwnWorktree && !c.facts.isOwnWorktree(cwd)) return false;
  // a harmless env prefix is dropped by the walker; the push default wants none at all
  if (/(?:^|[\s;&|(])[A-Za-z_][A-Za-z0-9_]*=/.test(text)) return false;
  const a = [...rest];
  if (a[0] === "-u" || a[0] === "--set-upstream") a.shift();
  if (a.length !== 2 || a[0] !== "origin") return false;
  const cur = c.facts.currentBranch(cwd);
  const ref = a[1];
  if (!cur) return false;
  const target = ref === "HEAD" ? cur : ref;
  if (target !== cur && !(c.facts.ownBranches?.(cwd) ?? []).includes(target)) return false;
  if (!NAME.test(target)) return false;
  if (protectedMatch(c.facts.protectedBranches(cwd), target, { ignoreCase: true }) !== undefined || /^(?:main|master)$/.test(target)) return false;
  return !c.facts.pushConfigured(cwd);
}

const GIT_READ_ONLY_SUBS: ReadonlySet<string> = new Set(["branch", "remote"]);

/** The words of a git argv after its leading `-C <dir>` options; `cwd` already carries them (shellast moves the segment's cwd by every `-C`). */
function gitC(argv: string[]): string[] {
  let i = 0;
  while (argv[i] === "-C") i += 2;
  return argv.slice(i);
}

/** `dir` lies in the session's read roots (`readRootsOfGate`, the one list). */
function gitDirReadable(r: GateRoots, dir: string, platform: string): boolean {
  return readRootsOfGate(r).some((d) => rootHolds(d, dir, platform, r.realpath, r.worktree));
}

/** `cd <dir>` into the session's own checkout or a worktree it created: a read, so a following push in that worktree can be a default. */
function cdIntoOwn(argv: string[], cwd: string, c: DefaultCtx): boolean {
  if (c.roots.child || argv.length !== 1 || argv[0].startsWith("-") || !c.facts.isOwnWorktree) return false;
  const abs = resolveWord(c.platform, cwd, argv[0]);
  return abs !== null && c.facts.isOwnWorktree(abs);
}

/** A git path line as git reads it: only a trailing `\r`/`\n` is dropped; empty, leading or trailing whitespace and an inner newline give null. */
function gitPathLine(raw: string): string | null {
  const t = raw.replace(/[\r\n]+$/, "");
  return t === "" || /^\s|\s$|[\r\n\0]/.test(t) ? null : t;
}

/**
 * The repository git uses for `-C <dir>` (`dir`: the real path git chdirs into) cannot lie outside the work folder `folder`, read from the filesystem only, failing closed:
 * outer guard: no ancestor of the folder root (up to the filesystem root) has a `.git` entry of any kind, so git's walk-up cannot leave the folder;
 * inner guard: `dir` has a `.git` (a git directory with HEAD, `objects/` and `refs/`, or a file holding exactly `gitdir: <path>`), and every `.git` from `dir` up to the folder root is such a directory or file whose target (real path) and any `commondir` (read the same exact way) lie in the folder.
 * Anything unreadable or of another shape: false.
 */
function repoInFolder(c: DefaultCtx, dir: string, folder: string): boolean {
  const inside = (p: string): boolean => rootHolds(folder, p, c.platform, c.roots.realpath, c.roots.worktree);
  const isKind = (p: string, wantDir: boolean): boolean => {
    const s = fs.lstatSync(p);
    return wantDir ? s.isDirectory() : s.isFile();
  };
  const realIn = (p: string): boolean => {
    const real = fs.realpathSync.native(p);
    return fs.statSync(real).isDirectory() && inside(real);
  };
  /** One `.git` of a directory of the walk: its git directory and `commondir` lie in the folder. */
  const dotGitOk = (d: string, needShape: boolean): boolean => {
    const dot = path.join(d, ".git");
    const st = fs.lstatSync(dot);
    let gitDir = dot;
    if (st.isFile()) {
      const raw = fs.readFileSync(dot, "utf8");
      const target = raw.startsWith("gitdir: ") ? gitPathLine(raw.slice(8)) : null;
      if (target === null) return false;
      gitDir = path.resolve(d, target);
      if (!realIn(gitDir)) return false;
    } else if (st.isDirectory()) {
      if (needShape && (!isKind(path.join(dot, "HEAD"), false) || !isKind(path.join(dot, "objects"), true) || !isKind(path.join(dot, "refs"), true))) return false;
    } else return false;
    let common: string | null = null;
    try {
      common = gitPathLine(fs.readFileSync(path.join(gitDir, "commondir"), "utf8"));
      if (common === null) return false;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
    return common === null || realIn(path.resolve(gitDir, common));
  };
  const has = (d: string): boolean => {
    try {
      fs.lstatSync(path.join(d, ".git"));
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") return false;
      throw e;
    }
  };
  try {
    if (!inside(dir) || !has(dir)) return false;
    let top = dir;
    for (let cur = dir; ; ) {
      if (has(cur) && !dotGitOk(cur, cur === dir)) return false;
      const up = path.dirname(cur);
      if (up === cur || !inside(up)) break;
      top = cur = up;
    }
    for (let cur = path.dirname(top); ; cur = path.dirname(cur)) {
      if (has(cur)) return false;
      if (path.dirname(cur) === cur) break;
    }
    return true;
  } catch {
    return false;
  }
}

/** The directory git really chdirs into for the leading `-C` words of `argv`: the words joined to `base` without textual `..` normalization (the OS resolves links before `..`), then its real path (`realpathSync.native`: the JS one folds `..` by text). Null when it does not match the gate's own resolution `cwd` or cannot be resolved. */
function realCDir(argv: string[], base: string, cwd: string): string | null {
  let at = base;
  for (let i = 0; argv[i] === "-C"; i += 2) {
    const w = argv[i + 1];
    if (typeof w !== "string" || w === "") return null;
    at = path.isAbsolute(w) ? w : `${at}/${w}`;
  }
  try {
    if (path.normalize(at) !== path.normalize(cwd)) return null;
    return fs.realpathSync.native(at);
  } catch {
    return null;
  }
}

/** A fetch into `dir` may run by default (`default-git-fetch-own-repo`): the main session, `dir` lies in an `auto` work folder (`workFolderOf`: not a protected place), it is neither the worktree, scratch nor an own worktree (those keep today's path), not under the package root, an install root or the state dir, and in no read-only root. */
function fetchOwnRepoDir(c: DefaultCtx, dir: string, real: string | null): boolean {
  const r = c.roots;
  const folder = workFolderOf(r, c.platform, dir);
  if (r.child || folder?.mode !== "auto" || ownGitRoot(c, dir) || c.facts.isOwnWorktree?.(dir) || real === null || !repoInFolder(c, real, folder.path)) return false;
  if ([r.pkgRoot, ...r.install, ...(r.state ? [r.state] : [])].some((d) => !!d && rootHolds(d, dir, c.platform, r.realpath, r.worktree))) return false;
  return !foreignReadRoot(c, dir);
}

/** `cwd` lies in a work folder (the session is not a child). */
function inWorkFolder(c: DefaultCtx, cwd: string): boolean {
  return !c.roots.child && (c.roots.workFolders ?? []).some((f) => rootHolds(f.path, cwd, c.platform, c.roots.realpath, c.roots.worktree));
}

/** A git write in `dir` is no default: it lies in a work folder but not in the worktree or scratch. */
function workFolderBarred(c: DefaultCtx, dir: string): boolean {
  return inWorkFolder(c, dir) && ![c.roots.worktree, ...c.roots.scratch].some((d) => rootHolds(d, dir, c.platform, c.roots.realpath, c.roots.worktree));
}

/** `cwd` lies in the worktree or a scratch dir: the only places (besides read-only roots' reads) where a git write keeps a default. */
function ownGitRoot(c: DefaultCtx, cwd: string): boolean {
  return [c.roots.worktree, ...c.roots.scratch].some((d) => rootHolds(d, cwd, c.platform, c.roots.realpath, c.roots.worktree));
}

/** `cwd` lies in a read-only root (`readOnlyRoots`: `additionalDirectories` and the owned read roots; also the state dir) and in none of the session's own places (worktree, own round worktree, scratch, handoffs, install root). The `owned` list is no exclusion: it holds the read roots as well. */
function foreignReadRoot(c: DefaultCtx, cwd: string): boolean {
  const r = c.roots;
  const holds = (d: string): boolean => rootHolds(d, cwd, c.platform, r.realpath, r.worktree);
  if (![...(r.readOnlyRoots ?? []), ...(r.readDirs ?? []), ...(r.state ? [r.state] : [])].some(holds)) return false;
  return !([r.worktree, ...r.scratch, ...r.handoffs, ...r.install].some(holds) || c.facts.isOwnWorktree?.(cwd));
}

function gitDefault(argv: string[], text: string, cwd: string, c: DefaultCtx, ec: EffectCtx, chain: Segment): string | null {
  const sub = argv[0];
  const rest = argv.slice(1);
  if (sub === "-C") {
    // `git -C <dir> <sub> ...`: <dir> (the segment's cwd) inside the read roots classifies like the plain form; any other dir is judged first (`danger-git`)
    const after = gitC(argv);
    if (after[0] !== "push") {
      if (!gitDirReadable(c.roots, cwd, c.platform)) return null;
      // a plain fetch (remote-tracking refs and tags only) into a repository of an auto work folder: its own default; no other write form gets one there
      if (after[0] === "fetch" && fetchFormOk(after.slice(1)) && fetchOwnRepoDir(c, cwd, realCDir(argv, c.cwd, cwd))) return "default-git-fetch-own-repo";
      const plain = gitDefault(after, text, cwd, c, ec, { ...chain, words: [chain.words[0], ...after] });
      // a read-only root (`additionalDirectories`, an install root) is no place for a git write: only the worktree and scratch dirs keep a write default
      return plain === null || plain === "default-git-read" || ownGitRoot(c, cwd) ? plain : null;
    }
    // a push: the branch, protected and push-config facts are those of <dir>
    if (workFolderBarred(c, cwd)) return null;
    // without the session's worktree list, only the session's checkout is known to be own
    if (!(c.facts.isOwnWorktree ? c.facts.isOwnWorktree(cwd) : rootHolds(c.roots.worktree, cwd, c.platform, c.roots.realpath, c.roots.worktree))) return null;
    return pushOk(after.slice(1), text, cwd, c) ? "default-git-push" : null;
  }
  if (!sub || sub.startsWith("-")) return null; // global options (-C, -c, --git-dir ...) are never a default
  if (GIT_READ.has(sub)) return segmentEffect(ec, cwd, chain).cls === "read" && !gitReadWrites(rest) ? "default-git-read" : null;
  // `git grep -O<cmd>` / `--open-files-in-pager` runs a program on the matched files
  if (GIT_READ_MORE.has(sub)) return !gitReadWrites(rest) && !gitReadSubWrite(sub, rest) && !(sub === "grep" && rest.some((a) => GIT_GREP_PAGER.test(a))) ? "default-git-read" : null;
  // work folders relax reads only: no git write by default in a repo that is not the worktree or scratch
  if (!GIT_READ_ONLY_SUBS.has(sub) && workFolderBarred(c, cwd)) return null;
  // the same for a `cd` into a read-only root (`additionalDirectories`, an owned read root, the state dir): a git write there is no default
  if (!GIT_READ_ONLY_SUBS.has(sub) && foreignReadRoot(c, cwd)) return null;
  switch (sub) {
    case "config":
      // a single-key read of a key on the exact list (`CONFIG_READ_KEYS`, `branch.<name>.merge`); effects.ts gives `git config` no effect class, so the form itself is the check (a redirect was checked above).
      // Every other read form (a list, a regexp, a url match, any other key) can print a stored token and keeps the base outcome (the judge).
      return gitConfigKeyRead(rest) ? "default-git-read" : null;
    case "branch":
      if (branchDeleteMerged(rest, cwd, { roots: c.roots, platform: c.platform, cwd: c.cwd, facts: c.facts })) return "default-git-branch-merged";
      return rest.every((w) => BRANCH_LIST.has(w)) ? "default-git-read" : null;
    case "remote":
      return rest.length === 0 || (rest.length === 1 && rest[0] === "-v") ? "default-git-read" : null;
    case "add":
      return addOk(ec, cwd, rest) ? "default-git-add" : null;
    case "commit":
      return commitOk(rest) && !(rest.includes("--amend") && c.facts.hasUpstream?.(cwd)) ? "default-git-commit" : null;
    case "fetch":
      return fetchFormOk(rest) ? "default-git-fetch" : null;
    case "pull": {
      const opts = rest.filter((w) => w.startsWith("-"));
      return opts.includes("--ff-only") && opts.every((w) => ["--ff-only", "-q", "--quiet", "-v", "--verbose"].includes(w)) && remoteOperands(rest.filter((w) => !w.startsWith("-"))) ? "default-git-pull" : null;
    }
    case "switch":
    case "checkout": {
      const cur = c.facts.currentBranch(cwd);
      return cur !== null && rest.length === 1 && rest[0] === cur ? "default-git-switch" : null;
    }
    case "push":
      return pushOk(rest, text, cwd, c) ? "default-git-push" : null;
    default:
      return null;
  }
}

// ------------------------------------------------------------------ gh / glab

const GH_CMDS: Record<string, ReadonlySet<string>> = {
  gh: new Set(["run view", "run list", "run download", "pr view", "pr checks", "pr diff", "pr list", "pr status", "issue view", "issue list", "issue status", "repo view", "search prs", "search issues", "search repos", "search commits", "search code", "release view", "release list", "label list", ...["run", "pr", "issue", "repo", "release", "workflow"].flatMap((g) => ["view", "list", "checks", "status"].map((v) => `${g} ${v}`))]),
  glab: new Set(["mr view", "mr list", "mr diff", "ci status", "ci list", "ci view", "issue view", "issue list", "repo view", "release view", "release list", "label list", ...["run", "pr", "mr", "issue", "repo", "release", "workflow"].flatMap((g) => ["view", "list", "checks", "status"].map((v) => `${g} ${v}`))]),
};
const GH_FLAGS = new Set(["--log", "--log-failed", "--name-only", "--paginate", "-i", "--include", "--comments"]);
const GH_VALUES = new Set(["-R", "--repo", "--json", "-q", "--jq", "-L", "--limit", "-b", "--branch", "-s", "--state", "--author", "--job", "-j", "-n", "--name", "-D", "--dir", "--page", "--per-page"]);
const JQ_BAD = /env|import|include|input/i;
const POSITIONAL = /^[A-Za-z0-9_./#:@-]+$/;
const API_FIELD_OPTS = new Set(["-f", "-F", "--field", "--raw-field"]);
const API_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const API_VALUE = /^[A-Za-z0-9_.,:/#-]*$/;
const API_QUERY = /^[A-Za-z0-9_ {}():,"]+$/;
const API_WRITE_WORD = /mutation|subscription/i;

/** Read-only gh/glab: a listed command, listed options (no input or header option; `api` takes `-X GET` and plain `key=value` fields only with `-X GET` or a literal graphql query without mutation), `run download` only into scratch. */
function ghDefault(prog: string, argv: string[], cwd: string, ec: EffectCtx): boolean {
  const api = argv[0] === "api";
  const key = api ? "api" : `${argv[0]} ${argv[1]}`;
  if (!api && !GH_CMDS[prog]?.has(key)) return false;
  const rest = argv.slice(api ? 1 : 2);
  const pos: string[] = [];
  let dir: string | null = null;
  let get = false;
  let query: string | null = null;
  let fields = 0;
  for (let i = 0; i < rest.length; i++) {
    let w = rest[i];
    let val: string | null = null;
    const eq = w.startsWith("--") ? w.indexOf("=") : -1;
    if (eq > 0) {
      val = w.slice(eq + 1);
      w = w.slice(0, eq);
    }
    if (GH_FLAGS.has(w) && val === null) continue;
    if (api && (w === "-X" || w === "--method")) {
      if (val === null) val = rest[++i] ?? null;
      if (val !== "GET") return false;
      get = true;
      continue;
    }
    if (api && API_FIELD_OPTS.has(w)) {
      if (val === null) val = rest[++i] ?? null;
      const kv = val === null ? -1 : val.indexOf("=");
      if (val === null || kv < 0) return false;
      const k = val.slice(0, kv);
      const v = val.slice(kv + 1);
      if (!API_KEY.test(k) || API_WRITE_WORD.test(v)) return false;
      if (k === "query") {
        if (query !== null || !API_QUERY.test(v) || !/^\s*(?:\{|query\b)/.test(v)) return false;
        query = v;
      } else if (!API_VALUE.test(v)) return false;
      fields++;
      continue;
    }
    if (GH_VALUES.has(w)) {
      if (val === null) val = rest[++i] ?? null;
      if (val === null) return false;
      if ((w === "-q" || w === "--jq") && JQ_BAD.test(val)) return false;
      if (w === "-D" || w === "--dir") dir = val;
      else if (w !== "-q" && w !== "--jq" && !/^[A-Za-z0-9_.,/:@#-]*$/.test(val)) return false;
      continue;
    }
    if (w.startsWith("-") || !POSITIONAL.test(w)) return false;
    pos.push(w);
  }
  if (api) {
    const f = apiFlags(rest);
    if (pos.length !== 1 || (f.method !== null && f.method !== "GET") || f.override !== null) return false;
    const gql = /^graphql$/i.test(pos[0]);
    if (/graphql/i.test(pos[0]) && !gql) return false;
    // a field makes gh send a POST unless the method is GET; graphql is a POST that is a read only for a literal query operation
    if (gql ? query === null : fields > 0 && !get) return false;
    if (query !== null && !gql) return false;
  }
  if (key === "run download") return dir !== null && contained(ec, cwd, dir, true, ec.scratch ?? []);
  return dir === null;
}

// ------------------------------------------------------------------ segments

export function toChain(seg: ShellSegment): Segment | null {
  if (seg.redirects.some((r) => r.op === ">|" || r.op === "<>")) return null;
  const words = [seg.program, ...seg.argv];
  return { words, redirects: seg.redirects as Redirect[], text: words.map(quote).join(" ") };
}

const RULING_PROGRAMS: ReadonlySet<string> = new Set(["echo", "printf", "cat", "cp", "mv"]);

/**
 * A parent session's shell write of a ruling or brief: an `echo`, `printf`, `cat`, `cp` or `mv` segment whose every write target (redirect, cp/mv destination,
 * `dest/<name>` for an existing dir) is one the path rule allows as `path-write-handoff-ruling` (a dir this session opened, `ruling*.md` / `brief*.md`, never a
 * dir where it is the child). The same allow the write tool has, in every mode. `mv` sources must be worktree or scratch files, `cp` and `cat` sources readable.
 */
function rulingWrite(seg: ShellSegment, c: DefaultCtx, ec: EffectCtx): boolean {
  const cwd = seg.cwd;
  const chain = toChain(seg);
  if (c.roots.child || cwd === null || !chain || !RULING_PROGRAMS.has(seg.program)) return false;
  const ruling = (w: string): boolean => {
    const abs = resolveWord(c.platform, cwd, w);
    return !!abs && pathDecide("write", { path: abs }, cwd, c.roots, c.platform)?.rule === "path-write-handoff-ruling";
  };
  let targets = 0;
  for (const r of chain.redirects) {
    if (r.op === "<" || r.op === "dup" || nullDevice(c.platform, r.target)) {
      if (!redirectOk(r, ec, cwd, ec.scratch ?? [], c.platform)) return false;
    } else if (ruling(r.target)) targets++;
    else return false;
  }
  const a = seg.argv;
  if (seg.program === "echo" || seg.program === "printf") return targets > 0;
  if (seg.program === "cat") return targets > 0 && a.every((w) => !w.startsWith("-") && contained(ec, cwd, w, false));
  if (targets > 0 || !a.filter((w) => w.startsWith("-")).every((w) => /^-[fnv]+$/.test(w))) return false;
  const ops = a.filter((w) => !w.startsWith("-"));
  if (ops.length < 2) return false;
  const destAbs = resolveWord(c.platform, cwd, ops[ops.length - 1]);
  if (!destAbs) return false;
  const x = c.platform === "win32" ? path.win32 : path.posix;
  const isDir = (ec.isDir ?? ((p: string): boolean => { try { return fs.statSync(p).isDirectory(); } catch { return false; } }))(destAbs);
  const srcs = ops.slice(0, -1);
  if (!isDir && srcs.length > 1) return false;
  const dests = isDir ? srcs.map((s) => x.join(destAbs, x.basename(s))) : [destAbs];
  // a link at the destination is written through
  if (dests.some((d) => { try { return fs.lstatSync(d).isSymbolicLink(); } catch { return false; } })) return false;
  if (!dests.every(ruling)) return false;
  const where = [...(ec.root ? [ec.root] : []), ...(ec.scratch ?? [])];
  return srcs.every((s) => (seg.program === "mv" ? contained(ec, cwd, s, true, where) : contained(ec, cwd, s, false)));
}

/** The default rule one segment matches, or null. */
export function segmentDefault(seg: ShellSegment, text: string, c: DefaultCtx, ec: EffectCtx = effectCtxOf(c)): string | null {
  if (seg.opaque === null && seg.wrappers.length === 0 && rulingWrite(seg, c, ec)) return "default-write-handoff-ruling";
  // a plain glob of a read program, and a here-document fed to a read or List B program, are data (fastallow.ts); every other opaque or here-document segment is no default
  const readsData = LIST_READ.has(seg.program) || SKIP_ONLY.has(seg.program);
  if ((seg.opaque !== null && !readGlobSegment(seg)) || (seg.heredoc && (!readsData || seg.dynamicCode)) || !seg.wrappers.every((w) => w === "timeout")) return null;
  // an assignment unit with arithmetic or a subscript on a value not shown to be a number runs code the line does not show: no default, the judge-first rule looks
  // the walk could not state what this segment runs or evaluates (`test -v 'a[$(x)]'`: bash evaluates the subscript): the judge-first rule looks, no built-in allow
  if (seg.programUnknown === true) return null;
  if (seg.program === "") return seg.argv.length === 0 && seg.redirects.length === 0 ? "default-assign" : null;
  const cwd = seg.cwd;
  const chain = toChain(seg);
  if (cwd === null || !chain || /[\\/]/.test(seg.program)) return null;
  // r79 item 3: a segment of the dangerous class is never a built-in allow (the class is the question the classifier answers)
  if (dangerSegment(seg, { roots: c.roots, platform: c.platform, cwd: c.cwd, facts: c.facts, floor: c.floor }) !== null) return null;
  // a read program reads anywhere (the secret floors and the protected targets ran before this); a write is judged as before
  const ecr: EffectCtx = LIST_READ.has(seg.program) || SKIP_ONLY.has(seg.program) ? { ...ec, readAny: true } : ec;
  for (const r of chain.redirects) if (!redirectOk(r, ecr, cwd, ec.scratch ?? [], c.platform) && !handoffRedirect(r, ec, cwd)) return null;
  if (seg.program === "cd" && cdIntoOwn(seg.argv, cwd, c)) return "default-read";
  if (seg.program === "git") return gitDefault(seg.argv, text, cwd, c, ec, chain);
  if (seg.program === "gh" || seg.program === "glab") return ghDefault(seg.program, seg.argv, cwd, ec) ? "default-gh-read" : null;
  if (SKIP_ONLY.has(seg.program)) return skipOnlyOk(seg.program, seg.argv) ? "default-skip" : null;
  const e = segmentEffect(ecr, cwd, chain);
  // a dependency install runs lifecycle scripts and reaches the registry: a runner, not a default
  if (seg.program === "npm" && ["install", "i", "ci"].includes(seg.argv[0])) return null;
  return e.cls === "read" ? "default-read" : e.cls === "build-test" ? "default-build-test" : e.cls === "write-in" ? "default-write-in" : null;
}

/** The default rule of a whole line (rule names of its segments joined by `+`), or null. The floors must have run first. */
export function lineDefault(text: string, segs: ShellSegment[], c: DefaultCtx): string | null {
  if (segs.length === 0) return null;
  const ec = effectCtxOf(c);
  const rules: string[] = [];
  for (const s of segs) {
    const r = segmentDefault(s, text, c, ec);
    if (r === null) return null;
    if (!rules.includes(r)) rules.push(r);
  }
  return rules.join("+");
}

// ------------------------------------------------------------------ the dangerous class (r79 item 3)
//
// Calls no rule decided and no built-in allow covers are safe under mode `auto`, unless one of these entries matches. A match goes to the
// classifier (mode auto), to the owner (mode ask) or runs (mode allow). The table is data: `name` and `reason` are what logs, dialogs and the
// classifier prompt show. No built-in allow above matches a dangerous call: `segmentDefault` returns null for a dangerous segment.

export interface DangerEnv {
  roots: GateRoots;
  platform: string;
  cwd: string;
  facts?: GitFacts;
  /** The gate's floor env; the `danger-harness-folder` label fires only when it is set. */
  floor?: FloorEnv;
}

/** What the dangerous class sees of a call. `segments` is the parse of a shell tool's line; `text` its raw text. */
export interface DangerCall {
  tool: string;
  input: unknown;
  segments?: ShellSegment[];
  text?: string;
}

export interface DangerRule {
  /** `danger-<name>`. */
  name: string;
  /** One line: why this class asks. */
  reason: string;
  /** The reason worded for the matched case, when the cases differ in what the judge can see; `reason` stays the default. */
  reasonOf?: (call: DangerCall, env: DangerEnv) => string;
  test: (call: DangerCall, env: DangerEnv) => boolean;
}

export interface DangerHit {
  name: string;
  reason: string;
}

const progOf = (s: ShellSegment): string => (s.program.split(/[\\/]/).pop() ?? s.program).toLowerCase().replace(/\.exe$/, "");

/** The non-flag words of an argv; the flags in `valued` swallow the next word. */
function positionals(argv: string[], valued: ReadonlySet<string> = new Set()): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const w = argv[i];
    if (valued.has(w)) i++;
    else if (!w.startsWith("-")) out.push(w);
  }
  return out;
}

/**
 * The segments the refuse and judge-first checks read: the readable ones, those a non-harmless assignment before the command (`X=1 git ...`, `env X=1 git ...`) made opaque (the program, its words and its
 * cwd are still right), an `xargs` command (its input only adds operands), and a git call whose `-C` target the parse cannot read (its words are right, its folder unknown). Only a refuse or a judge-first hit
 * reads these; an allow keeps the `opaque === null` filter.
 */
const live = (c: DangerCall): ShellSegment[] => (c.segments ?? []).filter((s) => (s.opaque === null || s.opaque === "assignment" || s.opaque === "xargs_stdin" || (s.opaque === "unresolved_var" && progOf(s) === "git")) && s.program !== "");
const BASH_TOOL_NAMES: ReadonlySet<string> = new Set(["bash", "bg_run", "powershell"]);

const GH_VALUED = new Set(["-R", "--repo", "--hostname", "-b", "--branch", "-B", "--base", "-H", "--head", "-t", "--title", "--body", "-q", "--jq", "--json", "-L", "--limit", "-s", "--state", "-a", "--assignee", "-l", "--label", "-m", "--milestone", "-A", "--author", "-X", "--method", "-f", "-F", "--field", "--raw-field", "--input", "--template", "-D", "--dir", "-n", "--name", "-j", "--job", "--page", "--per-page", "--cache", "-p"]);

/** What the flags of a `gh api` / `glab api` call say; one parser for the dangerous class and the built-in read allow. */
export interface ApiFlags {
  /** The effective method, upper-cased: the LAST `-X` / `--method` wins (gh honours the last), null when none was given. */
  method: string | null;
  /** The method of an `X-HTTP-Method-Override` header (the last one), upper-cased. */
  override: string | null;
  /** Any `-f|-F|--field|--raw-field` (gh sends a POST for it unless the method is GET). */
  fields: boolean;
  input: boolean;
  /** The literal `query=` field value (the last), null when none. */
  query: string | null;
}

export function apiFlags(a: string[]): ApiFlags {
  const f: ApiFlags = { method: null, override: null, fields: false, input: false, query: null };
  const header = (v: string | undefined): void => {
    const m = v === undefined ? null : /^\s*x-http-method-override\s*:\s*(\S*)/i.exec(v);
    if (m) f.override = m[1].toUpperCase();
  };
  for (let i = 0; i < a.length; i++) {
    const w = a[i];
    if (w === "--") break;
    if (w === "-X" || w === "--method") f.method = (a[++i] ?? "").toUpperCase();
    else if (w.startsWith("--method=")) f.method = w.slice(9).toUpperCase();
    else if (/^-X.+/.test(w)) f.method = w.slice(2).toUpperCase();
    else if (w === "-H" || w === "--header") header(a[++i]);
    else if (w.startsWith("--header=")) header(w.slice(9));
    else if (/^-H.+/.test(w)) header(w.slice(2));
    else if (/^--input(?:=|$)/.test(w)) f.input = true;
    else {
      let v: string | undefined;
      if (/^(?:-f|-F|--field|--raw-field)$/.test(w)) v = a[++i];
      else if (/^--(?:field|raw-field)=/.test(w)) v = w.slice(w.indexOf("=") + 1);
      else if (/^-[fF].+/.test(w)) v = w.slice(2);
      else continue;
      f.fields = true;
      if (v !== undefined && v.startsWith("query=")) f.query = v.slice(6);
    }
  }
  return f;
}

/** The git subcommand and its words, past the global options. */
function gitParts(a: string[]): { sub: string | undefined; rest: string[] } {
  let i = 0;
  while (i < a.length && a[i].startsWith("-")) i += gitGlobalWidth(a, i);
  return { sub: a[i], rest: a.slice(i + 1) };
}

/**
 * A git segment whose subcommand the gate knows writes (or runs a program): a `GIT_WRITE_SUBS` form that is no list or read form (the catch-all target of
 * `taggedWriteTargets`, not the `list` one), or a read-table subcommand in a write form (`gitReadSubWrite`).
 */
export function gitWriteForm(seg: ShellSegment): boolean {
  if (progOf(seg) !== "git") return false;
  const { sub, rest } = gitParts(seg.argv);
  return programTargets(seg).some((t) => t.any && !t.list) || gitReadSubWrite(sub, rest);
}

/** The git segment as the read rule sees it: `-C <dir>` (the segment's cwd already carries it), `--no-pager`, `-P` and `--no-optional-locks` dropped; null when another global option remains. */
export function gitPlainSegment(seg: ShellSegment): ShellSegment | null {
  let i = 0;
  while (seg.argv[i] === "-C" || seg.argv[i] === "--no-pager" || seg.argv[i] === "-P" || seg.argv[i] === "--no-optional-locks") i += seg.argv[i] === "-C" ? 2 : 1;
  return seg.argv[i]?.startsWith("-") ? null : carryFacts({ ...seg, argv: seg.argv.slice(i) }, seg);
}

/** `git worktree list` with only its read flags (`--expire` needs its `=value`): names no write target. */
function gitWorktreeListRead(rest: string[]): boolean {
  return rest[0] === "list" && rest.slice(1).every((w) => w === "--porcelain" || w === "-v" || w === "--verbose" || w === "-z" || /^--expire=[^\s]+$/.test(w));
}

const TAG_LIST_FLAGS = new Set(["-l", "--list", "-i", "--ignore-case", "--column", "--no-column"]);
const TAG_VALUE_OPTS = new Set(["--contains", "--no-contains", "--points-at", "--merged", "--no-merged", "--sort", "--format"]);

/** `git tag` list forms: bare, `-l`/`--list [pattern]`, `-n[N]`, `--contains|--no-contains|--points-at|--merged|--no-merged [commit]`, `--sort`, `--format`, `--column`; a pattern needs `-l`. Anything else (create, `-d`, `-a`, `-s`, `-f`, `-m`, `-F`, `-u`, `-e`, `--output`) is a write. */
function gitTagListRead(rest: string[]): boolean {
  let list = false;
  let pos = 0;
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i];
    if (w === "-l" || w === "--list") list = true;
    else if (TAG_LIST_FLAGS.has(w) || /^-n\d*$/.test(w) || /^--column=\S+$/.test(w) || /^--(sort|format)=/.test(w)) continue;
    else if (/^--(contains|no-contains|points-at|merged|no-merged)=\S+$/.test(w)) continue;
    else if (TAG_VALUE_OPTS.has(w)) {
      if (i + 1 < rest.length && !rest[i + 1].startsWith("-")) i++;
    } else if (w.startsWith("-")) return false;
    else pos++;
  }
  return pos === 0 || list;
}

const BRANCH_LIST_FLAGS = new Set(["-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "--list", "-l", "--show-current", "-i", "--ignore-case", "--column", "--no-column", "--omit-empty"]);
const BRANCH_VALUE_OPTS = new Set(["--contains", "--no-contains", "--points-at", "--merged", "--no-merged", "--sort", "--format"]);

/**
 * `git branch` in list mode: a list-mode option (`--contains`, `--no-contains`, `--merged`, `--no-merged`, `--points-at`, `--sort`, `--format`, `-l`/`--list`) with its
 * value, display flags, and positionals only as patterns of `-l`/`--list`; any other option (`-d`, `-m`, `-c`, `-f`, `-u`, ...) or a branch name without `-l` is not list mode.
 */
function gitBranchListMode(rest: string[]): boolean {
  let mode = false;
  let list = false;
  let pos = 0;
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i];
    if (w === "-l" || w === "--list") list = mode = true;
    else if (BRANCH_LIST_FLAGS.has(w) || /^--(column|abbrev|color)=\S+$/.test(w)) continue;
    else if (/^--(contains|no-contains|points-at|merged|no-merged|sort|format)=/.test(w)) mode = true;
    else if (BRANCH_VALUE_OPTS.has(w)) {
      mode = true;
      if (i + 1 < rest.length && (w === "--sort" || !rest[i + 1].startsWith("-"))) i++; // a sort key may start with `-` (descending)
    } else if (w.startsWith("-")) return false;
    else pos++;
  }
  return mode && (pos === 0 || list);
}

/**
 * `git branch -d|-D <b>` with exactly one plain branch name, no other flag: allowed when `<b>` is merged (`facts.branchMerged`, `-d` and `-D` alike), is not
 * the default or a protected branch, the session is not a child and the repo is not a work folder outside the worktree. No current-branch condition: the gate
 * judges the whole line before it runs, so in a post-merge chain HEAD is still `<b>`; git itself refuses to delete the checked-out branch.
 */
function branchDeleteMerged(rest: string[], cwd: string, env: DangerEnv): boolean {
  const f = env.facts;
  if (!f?.branchMerged || env.roots.child || rest.length !== 2 || (rest[0] !== "-d" && rest[0] !== "-D")) return false;
  const b = rest[1];
  if (b.startsWith("-") || !NAME.test(b) || b.startsWith("refs/") || b.includes("..")) return false;
  // a case-insensitive filesystem resolves `Main` to main's loose ref
  const fold = env.platform === "darwin" || env.platform === "win32" ? (x: string) => x.toLowerCase() : (x: string) => x;
  if (protectedMatch(f.protectedBranches(cwd), b, { ignoreCase: env.platform === "darwin" || env.platform === "win32" }) !== undefined || /^(?:main|master)$/.test(fold(b))) return false;
  if (workFolderBarred({ roots: env.roots, facts: f, platform: env.platform, cwd: env.cwd }, cwd)) return false;
  return f.branchMerged(cwd, b);
}

/** The key of the merged-branch lookup: the fact is per (segment cwd, branch), never per branch name alone. */
export function mergedFactKey(cwd: string, branch: string): string {
  return `${cwd}\0${branch}`;
}

/** `facts` with `branchMerged` answered from the lookups index.ts made before the call (`mergedFactKey`). */
export function withMergedFacts(facts: GitFacts, merged: Map<string, boolean>): GitFacts {
  return { ...facts, branchMerged: (cwd: string, branch: string) => merged.get(mergedFactKey(cwd, branch)) === true };
}

/** The option `long` (a program-running option) among `words`, in any spelling of `gitOptSpellings`. */
const gitProgOpt = (words: string[], long: string, short?: string): boolean => gitOptSpellings(words, long, { short }).length > 0;

/** A git call with a `-C <dir>` global option whose dir (the segment's cwd) is unknown or outside the read roots (`danger-git`). */
function gitOtherDir(s: ShellSegment, env: DangerEnv): boolean {
  let named = false;
  for (let i = 0; i < s.argv.length && s.argv[i].startsWith("-"); i += gitGlobalWidth(s.argv, i)) named ||= s.argv[i] === "-C";
  // the session's own worktrees stay plain, as for the push default
  return named && (s.cwd === null || !(env.facts?.isOwnWorktree?.(s.cwd) || gitDirReadable(env.roots, s.cwd, env.platform)));
}

/**
 * A git call whose global options point it at a repository outside the session's own roots (`--git-dir`, `--work-tree`, either spelling; a value inside the worktree or the
 * own write roots, resolved from the segment's cwd, is plain) or hand it code the harness cannot read: an `alias.*` key set with `-c`, `-calias.x=...` or `--config-env`,
 * whose value git runs (`!cmd`) or expands to any subcommand (`danger-git`).
 */
function gitRedirected(s: ShellSegment, env: DangerEnv): boolean {
  const a = s.argv;
  for (let i = 0; i < a.length && a[i].startsWith("-") && a[i] !== "--"; i += gitGlobalWidth(a, i)) {
    const w = a[i];
    const opt = /^--(?:git-dir|work-tree)(?:=|$)/.exec(w);
    if (opt) {
      const value = w.length > opt[0].length || opt[0].endsWith("=") ? w.slice(opt[0].length) : a[i + 1];
      const ec = effectCtxOf(env);
      const own = [...(ec.root ? [ec.root] : []), ...(ec.scratch ?? [])];
      // a non-literal value (variable, command or arithmetic expansion; the parser's dynamicArgs) names a path the harness cannot see: outside
      const at = w.length > opt[0].length || opt[0].endsWith("=") ? i : i + 1;
      if (value === undefined || s.dynamicArgs?.includes(at) || s.cwd === null || !contained(ec, s.cwd, value, false, own)) return true;
      continue;
    }
    const key = w === "-c" || w === "--config-env" ? a[i + 1] : w.startsWith("--config-env=") ? w.slice("--config-env=".length) : /^-c./.test(w) ? w.slice(2) : undefined;
    if (key !== undefined && /^alias\./i.test(key)) return true;
  }
  return false;
}

function gitSeg(s: ShellSegment, env: DangerEnv): boolean {
  if (progOf(s) !== "git") return false;
  if (gitOtherDir(s, env) || gitRedirected(s, env)) return true;
  const { sub, rest } = gitParts(s.argv);
  const flag = (re: RegExp): boolean => rest.some((w) => re.test(w));
  // forms that move, overwrite or delete a ref shared with the main checkout: judged for a subagent only
  const child = env.roots.child;
  switch (sub) {
    case "fetch":
    case "pull":
      return gitProgOpt(rest, "--upload-pack");
    case "clone":
      return gitProgOpt(rest, "--upload-pack", "u");
    case "send-pack":
    case "http-push":
      return true;
    case "credential":
      return rest[0] === "fill";
    case "switch":
      // `--force` is another option (git reads `--forc` as ambiguous), so only the spellings longer than it count
      return child && (flag(/^-[a-zA-Z]*C/) || gitOptSpellings(rest, "--force-create", { min: 8 }).length > 0 || rest.includes("--force-create"));
    case "update-ref":
    case "prune":
      return child;
    case "reset":
      return rest.includes("--hard");
    case "clean":
      return (flag(/^-[a-z]*f/) || rest.includes("--force")) && !(flag(/^-[a-z]*n/) || rest.includes("--dry-run"));
    case "checkout": {
      const dd = rest.indexOf("--");
      return (dd >= 0 && rest.length > dd + 1) || rest.includes(".") || rest.some((w) => ["-f", "--force", "--ours", "--theirs", "-p", "--patch"].includes(w)) || (child && flag(/^-[a-zA-Z]*B/));
    }
    case "restore":
      return !((rest.includes("--staged") || rest.includes("-S")) && !rest.includes("--worktree") && !rest.includes("-W"));
    case "branch":
      if (child && (flag(/^-[a-zA-Z]*[fmMC]/) || gitProgOpt(rest, "--force") || gitProgOpt(rest, "--move") || rest.includes("--force") || rest.includes("--move"))) return true;
      return (flag(/^-[a-zA-Z]*[dD]/) || rest.includes("--delete")) && !(s.cwd !== null && branchDeleteMerged(rest, s.cwd ?? env.cwd, env));
    case "push":
      // a push that runs a program (it also carries `danger-git-push`: where a push goes is the judge's call, no option is read)
      return gitProgOpt(rest, "--receive-pack") || gitProgOpt(rest, "--exec");
    case "rebase":
    case "filter-branch":
    case "filter-repo":
      return true;
    case "commit":
      return rest.includes("--amend") && env.facts?.hasUpstream?.(s.cwd ?? env.cwd) === true;
    case "tag": {
      // the word after `--sort` or `--format` is that option's value, not a flag, unless `--sort` is itself a value (`-m --sort -d v1`): the word before
      // it is then a flag taking a value, and nothing is skipped
      const words: string[] = [];
      for (let i = 0; i < rest.length; i++) {
        const prev = rest[i - 1];
        const own = prev === undefined || !prev.startsWith("-") || TAG_LIST_FLAGS.has(prev) || /^-n\d*$/.test(prev);
        if ((rest[i] === "--sort" || rest[i] === "--format") && own) i++;
        else words.push(rest[i]);
      }
      return child && (words.some((w) => /^-[a-zA-Z]*d/.test(w)) || gitProgOpt(words, "--delete") || rest.includes("--delete"));
    }
    case "stash":
      // pop and apply restore an entry of the stash list shared by every worktree of the repository
      return rest[0] === "drop" || rest[0] === "clear" || rest[0] === "pop" || rest[0] === "apply";
    case "worktree":
      return rest[0] === "remove" || rest[0] === "prune" || (child && (rest[0] === "move" || (rest[0] === "add" && flag(/^-[a-zA-Z]*B/))));
    case "reflog":
      return rest[0] === "expire" || (child && rest[0] === "delete");
    case "gc":
      return flag(/^--prune(?:=|$)/);
    case undefined:
    default:
      return false;
  }
}

function injectSeg(s: ShellSegment): boolean {
  return injection(s, progOf(s)) !== null;
}

const segs = (test: (s: ShellSegment, env: DangerEnv) => boolean) => (c: DangerCall, env: DangerEnv): boolean => live(c).some((s) => test(s, env));

/** A path tool that writes where no path rule allows (`pathDecide` found no root that covers it): the path it names (absolute when it resolves), else null. */
function pathOutsideTarget(c: DangerCall, env: DangerEnv): string | null {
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

/** Operands of a command: the words that are no option, past `--` all of them; the options in `valued` swallow the next word. */
function operands(a: string[], valued: ReadonlySet<string> = new Set()): string[] {
  const out: string[] = [];
  let opts = true;
  for (let i = 0; i < a.length; i++) {
    const w = a[i];
    if (opts && w === "--") opts = false;
    else if (opts && valued.has(w)) i++;
    else if (!opts || !w.startsWith("-") || w === "-") out.push(w);
  }
  return out;
}

/** The values of an option given as `-t X`, `-tX`, `--long X` or `--long=X`. */
function optValues(a: string[], short: string[], long: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < a.length; i++) {
    const w = a[i];
    if (w === "--") break;
    if (short.includes(w) || long.includes(w)) {
      if (a[i + 1] !== undefined) out.push(a[++i]);
    } else if (long.some((l) => w.startsWith(`${l}=`))) out.push(w.slice(w.indexOf("=") + 1));
    else if (!w.startsWith("--") && short.some((s) => w.startsWith(s) && w.length > s.length)) out.push(w.slice(2));
  }
  return out;
}

/**
 * The words a read-only role's git segment writes a file to, for `git archive -o`, `format-patch`, `bundle create` and `checkout-index`: the named target, or "."
 * (the cwd) when the form names none and writes there by default. Used only by the read-only fence; no other rule sees these subcommands.
 */
export function gitOutputWords(seg: ShellSegment): string[] {
  if (progOf(seg) !== "git") return [];
  const { sub, rest } = gitParts(seg.argv);
  if (sub === "archive") return optValues(rest, ["-o"], []);
  if (sub === "bundle") return rest[0] === "create" ? operands(rest.slice(1)).slice(0, 1).filter((w) => w !== "-") : [];
  if (rest.includes("--stdout")) return [];
  if (sub === "format-patch") return optValues(rest, ["-o"], ["--output-directory"]).concat(rest.some((w) => w === "-o" || w === "--output-directory" || /^-o.|^--output-directory=/.test(w)) ? [] : ["."]);
  if (sub === "checkout-index") return optValues(rest, [], ["--prefix"]).concat(rest.some((w) => w === "--prefix" || w.startsWith("--prefix=")) ? [] : ["."]);
  return [];
}

const GIT_WRITE_SUBS = new Set(["commit", "add", "rm", "mv", "merge", "rebase", "reset", "checkout", "switch", "restore", "stash", "tag", "cherry-pick", "revert", "apply", "am", "pull", "fetch", "clone", "init", "clean", "worktree", "branch", "submodule", "config", "gc", "prune", "update-index", "update-ref", "notes", "bisect"]);
const PKG_READ_VERBS = new Set(["ls", "list", "ll", "la", "view", "info", "show", "search", "help", "config", "root", "prefix", "bin", "whoami", "outdated", "why", "explain", "docs", "licenses", "version", "-v", "--version"]);
const CODE_FLAG: Record<string, RegExp> = { python: /^-[A-Za-z]*c(?:.+)?$/, node: /^(?:-[A-Za-z]*[ep]|--eval(?:=.*)?|--print(?:=.*)?)$/, nodejs: /^(?:-[A-Za-z]*[ep]|--eval(?:=.*)?|--print(?:=.*)?)$/, bun: /^(?:-e|--eval(?:=.*)?|--print(?:=.*)?)$/, perl: /^-[A-Za-z]*[eE]$/, ruby: /^-[A-Za-z]*e$/, php: /^-[A-Za-z]*r$/, lua: /^-[A-Za-z]*e$/, rscript: /^-e$/ };

/** An interpreter run with code on its command line (`python3 -c`, `node -e`, `perl -e` ...): the code is not read by the gate. */
export function inlineCode(s: ShellSegment): boolean {
  return inlineCodeAt(s) >= 0;
}

/** The index into `argv` of the word that carries the code flag of an interpreter one-liner (`deno eval`: 0), or -1. */
function inlineCodeAt(s: ShellSegment): number {
  return inlineCodeAts(s)[0] ?? -1;
}

/** Every index of `inlineCodeAt`'s kind (`node -e a -e b` has two). */
function inlineCodeAts(s: ShellSegment): number[] {
  const p = progOf(s);
  if (p === "deno") return s.argv[0] === "eval" ? [0] : [];
  const key = p.startsWith('python') ? "python" : p.replace(/[0-9.]+$/, "");
  const re = CODE_FLAG[key];
  if (!re) return [];
  const at: number[] = [];
  for (const [i, w] of s.argv.entries()) {
    if (key === "python" && (w === "-m" || !w.startsWith("-"))) return at;
    if (/\.(?:[cm]?js|ts|mts|cts|pl|rb|php|lua)$/.test(w)) return at;
    if (re.test(w)) at.push(i);
  }
  return at;
}

/** The path words one segment writes (resolved against its cwd by the caller); `.` stands for the cwd itself. In-place and output-flag forms included. */
function writeTargets(s: ShellSegment): string[] {
  return taggedWriteTargets(s).map((t) => t.w);
}

/** A write target word of a segment; `any` marks the catch-all "somewhere under this folder" (a build tool, package manager or git write run, the implicit `.` of tar, unzip, patch) against a path the line names. */
interface WriteTarget {
  w: string;
  any: boolean;
  /** the catch-all of a `git branch` in list mode (`--contains HEAD`, `--merged`, `-l pat`): a read the read-only fence does not count */
  list?: true;
  /** the catch-all of a file writer with no directory option (`tar -x`, `unzip`, `patch`): it writes the cwd; only the read-only fence counts it */
  implicit?: true;
}
const named = (ws: string[]): WriteTarget[] => ws.map((w) => ({ w, any: false }));
const anywhere = (ws: string[]): WriteTarget[] => ws.map((w) => ({ w, any: true }));
const implicitCwd = (): WriteTarget[] => [{ w: ".", any: true, implicit: true }];

/**
 * The files an output option names: the value of a long git output option (`--output <f>`, `--output=<f>`, `--output-directory`) of any git subcommand
 * (a short `-o` names no target: it means other things for `ls-files`, `grep`, `commit`), a download's `-o` / `--output` (curl, also in a cluster
 * such as `-sSo f`) and `-O` / `--output-document` (wget).
 */
function outputTargets(s: ShellSegment): WriteTarget[] {
  const p = progOf(s);
  const a = s.argv;
  if (p === "git") return named(optValues(gitParts(a).rest, [], ["--output", "--output-directory"]));
  if (p === "curl") return named([...optValues(a, ["-o"], ["--output"]), ...a.flatMap((w, i) => (/^-[A-Za-z]+o$/.test(w) && a[i + 1] !== undefined ? [a[i + 1]] : []))]);
  if (p === "wget") return named(optValues(a, ["-O"], ["--output-document"]));
  return [];
}

/** `writeTargets` with the tag: set here, where the list is built, never read back from the word. */
const taggedWriteTargets = (s: ShellSegment): WriteTarget[] => [...programTargets(s), ...outputTargets(s)];

function programTargets(s: ShellSegment): WriteTarget[] {
  const p = progOf(s);
  const a = s.argv;
  switch (p) {
    case "sed": {
      const scripts = optValues(a, ["-e"], ["--expression"]);
      const files = operands(a, new Set(["-e", "-f", "--expression", "--file"])).filter((w) => w !== "");
      if (scripts.length === 0 && optValues(a, ["-f"], ["--file"]).length === 0 && files.length > 0) scripts.push(files.shift() as string);
      // sed takes any unambiguous prefix of a long option (`--in`, `--in-pl=.bak`): every prefix of `--in-place` from `--i` on is it
      const inPlace = a.some((w) => (w.startsWith('--i') && "--in-place".startsWith(w.split("=")[0])) || (!w.startsWith("--") && /^-[A-Za-z]*i/.test(w)));
      const wfiles: string[] = [];
      for (const sc of scripts) for (const m of sc.matchAll(/(?:^|[;{}\n/0-9$,!])\s*w\s*([^\s;}]+)/g)) wfiles.push(m[1]);
      return named([...(inPlace ? files : []), ...wfiles]);
    }
    case "truncate":
      return named(operands(a, new Set(["-s", "--size", "-r", "--reference"])));
    case "perl":
      return named(a.some((w) => /^-[pnla]*i/.test(w)) ? operands(a, new Set(["-e", "-E", "-I"])) : []);
    case "dd":
      return named(a.filter((w) => w.startsWith("of=")).map((w) => w.slice(3)));
    case "sort":
      return named(optValues(a, ["-o"], ["--output"]));
    case "cp":
    case "mv":
    case "install":
    case "ln": {
      const t = optValues(a, ["-t"], ["--target-directory"]);
      const ops = operands(a, new Set(["-S", "--suffix", "-m", "--mode", "-o", "--owner", "-g", "--group", "-t", "--target-directory"]));
      if (p === "mv") return named([...t, ...ops]);
      if (t.length) return named(t);
      if (p === "install" && a.includes("-d")) return named(ops);
      if (p === "ln" && ops.length === 1) return named(["."]);
      return named(ops.length >= 2 ? [ops[ops.length - 1]] : []);
    }
    case "rm":
    case "rmdir":
    case "unlink":
    case "shred":
    case "touch":
      return named(operands(a));
    case "mkdir": {
      const ops: string[] = [];
      let opts = true;
      for (let i = 0; i < a.length; i++) {
        if (opts && a[i] === "--") opts = false;
        else if (opts && a[i].startsWith("-") && a[i] !== "-") i += Math.max(mkdirModeWords(a, i), 1) - 1;
        else ops.push(a[i]);
      }
      return named(ops);
    }
    case "awk":
    case "gawk": {
      const inplace = a.some((w, i) => w === "-iinplace" || w === "--include=inplace" || ((w === "-i" || w === "--include") && a[i + 1] === "inplace"));
      if (!inplace) return [];
      const ops = operands(a, new Set(["-f", "-v", "-F", "-i", "--include", "-e"]));
      return named(optValues(a, ["-f"], ["--file"]).length ? ops : ops.slice(1));
    }
    case "patch": {
      const dir = optValues(a, ["-d"], ["--directory"]);
      const out = optValues(a, ["-o"], ["--output"]);
      const files = operands(a, new Set(["-d", "--directory", "-o", "--output", "-i", "--input", "-r", "--reject-file", "-p", "--strip", "-B", "-V", "-Y", "-z", "-F"]));
      // `--dry-run` (any prefix from `--dry`) changes no file: no implicit write of the cwd
      const dry = a.some((w) => w.startsWith('--dry') && "--dry-run".startsWith(w));
      return [...(dir.length ? named(dir) : dry ? [] : implicitCwd()), ...named([...out, ...files])];
    }
    case "rsync": {
      const ops = operands(a, new Set(["-e", "--rsh", "--exclude", "--include", "--exclude-from", "--include-from", "--files-from", "--filter", "-f"]));
      return named(ops.length >= 2 ? [ops[ops.length - 1]] : []);
    }
    case "tar": {
      if (!(a.some((w) => /^-[A-Za-z]*x|^--extract$|^--get$/.test(w)) || /^[A-Za-z]*x/.test(a[0] ?? ""))) return [];
      const dir = optValues(a, ["-C"], ["--directory"]);
      return [...named(dir), ...(dir.length ? anywhere(["."]) : implicitCwd())];
    }
    case "unzip": {
      const dir = optValues(a, ["-d"], []);
      // a listing, test or pipe form (`-l`, `-v`, `-t`, `-p`, `-Z`) extracts nothing to the cwd
      return [...named(dir), ...(dir.length || a.some((w) => /^-[A-Za-z]*[lvtpZ]/.test(w)) ? anywhere(["."]) : implicitCwd())];
    }
    case "git": {
      const { sub, rest } = gitParts(a);
      if (sub === undefined || !GIT_WRITE_SUBS.has(sub)) return [];
      // read-only list forms name no write target, also under -C
      if (sub === "branch" && rest.every((w) => BRANCH_LIST.has(w))) return [];
      if (sub === "stash" && (rest[0] === "list" || rest[0] === "show") && !rest.some((w) => w.startsWith("--output"))) return [];
      if (sub === "worktree" && gitWorktreeListRead(rest)) return [];
      if (sub === "config" && gitConfigRead(rest) && !rest.some((w) => w.startsWith("--output"))) return [];
      if (sub === "tag" && gitTagListRead(rest)) return [];
      const head = a.slice(0, a.indexOf(sub));
      const extra = [...optValues(head, [], ["--git-dir", "--work-tree"])];
      if ((sub === "clone" || sub === "init") && operands(rest).length >= (sub === "clone" ? 2 : 1)) extra.push(operands(rest)[operands(rest).length - 1]);
      // the file of `git config --file <path>` is written unless the rest is a read form (the same `gitConfigRead` that clears the plain forms)
      if (sub === "config") {
        const bare = rest.filter((w, i) => !(w === "--file" || w === "-f" || /^--file=|^-f[^-]/.test(w) || rest[i - 1] === "--file" || rest[i - 1] === "-f"));
        if (!gitConfigRead(bare)) extra.push(...optValues(rest, ["-f"], ["--file"]));
      }
      // `git clone <src> <dest>` and `git init <dest>` with no option word: every word is a positional, so the destination alone is the target (an option's value could be taken for it);
      // only under a known cwd: with an unresolved `-C` or cwd the catch-all stays, so the read-only rule still fires
      if ((sub === "clone" || sub === "init") && s.cwd !== null && !rest.some((w) => w.startsWith("-")) && rest.length >= (sub === "clone" ? 2 : 1)) return named(extra);
      const any = anywhere(["."]);
      if (sub === "branch" && gitBranchListMode(rest)) for (const t of any) t.list = true;
      return [...any, ...named(extra)];
    }
    case "npm":
    case "pnpm":
    case "yarn":
    case "bun": {
      const prefix = optValues(a, p === "pnpm" ? ["-C"] : [], ["--prefix", "--dir", "--cwd", "--workspace-root"]);
      if (prefix.length) return anywhere(prefix);
      const verb = operands(a, new Set(["--prefix", "--dir", "--cwd", "-w", "--workspace"]))[0];
      return verb !== undefined && PKG_READ_VERBS.has(verb) ? [] : a.some((w) => PKG_READ_VERBS.has(w) && w.startsWith("-")) ? [] : anywhere(["."]);
    }
    case "make":
      return anywhere([...optValues(a, ["-C"], ["--directory"]), "."]);
    case "cargo":
    case "go": {
      const verb = operands(a)[0];
      const write = p === "cargo" ? ["build", "test", "run", "clean", "install", "add", "remove", "update", "fmt", "fix", "init", "new", "bench", "doc"] : ["build", "test", "run", "install", "get", "mod", "generate", "clean", "fmt"];
      if (verb === undefined || !write.includes(verb)) return [];
      return anywhere([".", ...optValues(a, p === "go" ? ["-C"] : [], ["--manifest-path", "--target-dir"]).map((w) => (w.endsWith("Cargo.toml") ? w.slice(0, -10) || "." : w))]);
    }
    default:
      return [];
  }
}

const SINK = new Set(["-", "/dev/null", "/dev/stdout", "/dev/stderr", ""]);

/** A literal write target of a shell segment as an absolute path; `named` is false for the catch-all "somewhere under this folder" (see `WriteTarget`). */
export interface ShellWriteTarget {
  path: string;
  named: boolean;
  /** the catch-all of a `git branch` in list mode: the read-only role fence does not count it (`install-root-write` still does) */
  list?: true;
  /** the implicit-cwd catch-all of `tar -x`, `unzip`, `patch` with no directory option: only the read-only role fence counts it */
  implicit?: true;
  seg: ShellSegment;
}

/**
 * The literal write targets of every segment, opaque ones included (`echo "$X" > f`, `env A=1 touch f`, `nohup touch f`, `xargs touch f`): `writeTargets` with its
 * tag, the segment's redirects, and a `tee`'s operands. A word that cannot be resolved (a `$` or backtick, `~`, a relative word under an unknown cwd, a standard
 * sink) is skipped, as `teeOutsideTarget` skips it.
 */
export function shellWriteTargets(segments: ShellSegment[], platform: string): ShellWriteTarget[] {
  const out: ShellWriteTarget[] = [];
  for (const seg of segments) {
    if (seg.program === "") continue;
    for (const t of segWriteWords(seg)) {
      if (/[$`]/.test(t.w) || SINK.has(t.w) || nullDevice(platform, t.w)) continue;
      if (seg.cwd === null && !path.isAbsolute(t.w) && !path.win32.isAbsolute(t.w)) continue;
      const abs = resolveWord(platform, seg.cwd ?? "/", t.w);
      if (abs) out.push({ path: abs, named: !t.any, ...(t.list ? { list: true as const } : {}), ...(t.implicit ? { implicit: true as const } : {}), seg });
    }
  }
  return out;
}

/**
 * The named write words `shellWriteTargets` skips because they do not resolve: a `$` or backtick, a brace list, `~`, a drive-relative word, a relative word under an
 * unknown cwd (after `cd "$X"`). A standard sink and a `$FOREMAN_SCRATCH` form never count; the catch-all targets are not words and are left to their own rules.
 * A comma brace list counts only when a variant of it does not resolve (or the expansion is cut at the limit); `braceWriteTargets` names the paths the others reach.
 */
export function unresolvedShellWriteWords(segments: ShellSegment[], platform: string): string[] {
  const out: string[] = [];
  for (const seg of segments) {
    if (seg.program === "") continue;
    for (const t of segWriteWords(seg)) {
      if (t.any || SINK.has(t.w) || nullDevice(platform, t.w)) continue;
      const vs = braceVariants(t.w);
      if (vs.length > 1 && vs.length < BRACE_LIMIT ? vs.some((v) => unresolvedWord(seg, platform, v)) : unresolvedWord(seg, platform, t.w)) out.push(t.w);
    }
  }
  return out;
}

/** One write word that does not resolve (see `unresolvedShellWriteWords`); a `$FOREMAN_SCRATCH` form without another variable or brace counts as resolved. */
function unresolvedWord(seg: ShellSegment, platform: string, word: string): boolean {
  // the variable is the scratch dir only while the line has not rebound it (`harnessRebound`); after that it is unknown
  const w = seg.harnessRebound?.includes("FOREMAN_SCRATCH") ? word : word.replace(/\$\{?FOREMAN_SCRATCH\}?/g, "");
  const open = /[$`]|\{[^{}]*(?:,|\.\.)[^{}]*\}/.test(w);
  if (w !== word && !open) return false;
  return open || (seg.cwd === null && !path.isAbsolute(w) && !path.win32.isAbsolute(w)) || resolveWord(platform, seg.cwd ?? "/", w) === null;
}

/**
 * The paths the variants of a comma brace list in a named write word reach (`touch sub/{a,b}`, `{x,<scratch>}/f`), for the words `unresolvedShellWriteWords` does not
 * report: `shellWriteTargets` sees such a word as one literal name. A `$FOREMAN_SCRATCH` variant is the scratch dir and is left out.
 */
export function braceWriteTargets(segments: ShellSegment[], platform: string): ShellWriteTarget[] {
  const out: ShellWriteTarget[] = [];
  for (const seg of segments) {
    if (seg.program === "") continue;
    for (const t of segWriteWords(seg)) {
      const vs = braceVariants(t.w);
      if (t.any || vs.length < 2 || vs.length >= BRACE_LIMIT) continue;
      for (const v of vs) {
        if (/[$`{]/.test(v) || SINK.has(v) || nullDevice(platform, v) || (seg.cwd === null && !path.isAbsolute(v) && !path.win32.isAbsolute(v))) continue;
        const abs = resolveWord(platform, seg.cwd ?? "/", v);
        if (abs) out.push({ path: abs, named: true, seg });
      }
    }
  }
  return out;
}

/** The write words of one segment: its `taggedWriteTargets`, its write redirects and a `tee`'s operands. */
export function segWriteWords(seg: ShellSegment): WriteTarget[] {
  const words: WriteTarget[] = [...taggedWriteTargets(seg), ...named(seg.redirects.filter((r) => r.op !== "<" && r.op !== "dup").map((r) => r.target))];
  if (progOf(seg) === "tee") words.push(...named(operands(seg.argv)));
  return words;
}

/**
 * The write words `shellWriteTargets` skips because the parse cannot resolve them: a `$`, backtick or substitution, or a brace list (`f{,-1}`) in a redirect
 * target or a named destination. `$FOREMAN_SCRATCH` (also `${FOREMAN_SCRATCH}`) is the one variable that does not count, until the line may have rebound it (`harnessRebound`).
 */
export function unresolvedWriteWords(segments: ShellSegment[]): string[] {
  const out: string[] = [];
  for (const seg of segments) {
    if (seg.program === "") continue;
    for (const t of segWriteWords(seg)) if (/[$`]|\{[^{}]*(?:,|\.\.)[^{}]*\}/.test(seg.harnessRebound?.includes("FOREMAN_SCRATCH") ? t.w : t.w.replace(/\$\{?FOREMAN_SCRATCH\}?/g, ""))) out.push(t.w);
  }
  return out;
}

/** The operand `w` of `s` is judged on the link itself: a plain `rm` / `unlink` / `rmdir` (no `-r`/`-R`/`--recursive`) of a name without a trailing slash. */
function linkOperand(s: ShellSegment, w: string): boolean {
  const p = progOf(s);
  if (p !== "rm" && p !== "unlink" && p !== "rmdir") return false;
  const opts: string[] = [];
  for (const a of s.argv) {
    if (a === "--") break;
    if (a.startsWith("-") && a !== "-") opts.push(a);
  }
  if (opts.some((a) => a === "--recursive" || (!a.startsWith("--") && /[rR]/.test(a)))) return false;
  return !/[\\/]$/.test(w);
}

/** The write target `w` (run from `cwd`) lies where the path rules allow a write: the worktree, scratch, and (outside children) the OS temp dir. */
function writable(w: string, cwd: string | null, env: DangerEnv, folders = false, link = false): boolean {
  if (SINK.has(w) || nullDevice(env.platform, w)) return true;
  if (cwd === null && !path.isAbsolute(w) && !path.win32.isAbsolute(w)) return false;
  return pathDecide("write", { path: w, link }, cwd ?? env.cwd, env.roots, env.platform) !== undefined || (folders && inAutoFolder(env, w, cwd ?? env.cwd));
}

/**
 * `writeTargets` of a segment; a `cp` / `mv` into an existing dir writes `dest/<name>` for each source (the dir itself is no write of its own: a handoff dir's
 * `work/` is not a writable name, the files below it are). An `mv` still lists its sources.
 */
function intoDirTargets(s: ShellSegment, env: DangerEnv, ec: EffectCtx): string[] {
  const targets = writeTargets(s);
  const p = progOf(s);
  if (p !== "cp" && p !== "mv") return targets;
  // only when every option word is a known-safe flag of the program (WRITE_FLAGS, as the effect parser reads it): any other option (-t in any spelling, -T,
  // --target-directory and its abbreviations, --backup, -S) may move the real destination, so main's stricter result stands
  const dd = s.argv.indexOf("--");
  if ((dd < 0 ? s.argv : s.argv.slice(0, dd)).some((w) => w.startsWith("-") && w !== "-" && !WRITE_FLAGS[p].test(w))) return targets;
  const ops = operands(s.argv);
  const abs = ops.length >= 2 && s.cwd !== null ? resolveWord(env.platform, s.cwd, ops[ops.length - 1]) : null;
  if (!abs || !(ec.isDir ?? ((q: string): boolean => { try { return fs.statSync(q).isDirectory(); } catch { return false; } }))(abs)) return targets;
  const x = env.platform === "win32" ? path.win32 : path.posix;
  return [...(p === "mv" ? ops.slice(0, -1) : []), ...ops.slice(0, -1).map((o) => x.join(ops[ops.length - 1], x.basename(o)))];
}

/** The word after the first `-C` of a git segment, or undefined. */
const gitCWord = (s: ShellSegment): string | undefined => (s.argv.includes("-C") ? s.argv[s.argv.indexOf("-C") + 1] : undefined);
/** The target word of the nearest `cd` before `s`, the word that left its cwd unreadable, or undefined. */
function cdWord(c: DangerCall, s: ShellSegment): string | undefined {
  const segs = c.segments ?? [];
  for (let i = segs.indexOf(s) - 1; i >= 0; i--) if (progOf(segs[i]) === "cd") return operands(segs[i].argv)[0];
  return undefined;
}
/** `w` run from `cwd` as an absolute path, as written when it does not resolve. */
const shown = (env: DangerEnv, cwd: string | null, w: string): string => resolveWord(env.platform, cwd ?? env.cwd, w) ?? w;

/** A shell segment that writes (a redirect, an in-place or output-flag form, a write-class effect) outside the worktree, scratch and tmp: the first such target (a write-class effect: its cwd), else null. */
function shellOutsideTarget(c: DangerCall, env: DangerEnv): string | null {
  return shellOutside(c, env).target;
}

/**
 * The refused target of `outsideTarget` when it came from a segment whose folder is unknown (a null cwd after a `cd` the parser cannot follow) and the target is
 * a relative word, or a write-class effect of a non-git segment with such a cwd: `{ word }` is the word as written (null for the write-class form, which has none).
 * Null for every other refusal. Text only: the refusal itself is decided by `outsideTarget`.
 */
export function unknownCwdTarget(call: DangerCall, env: DangerEnv): { word: string | null } | null {
  if (pathOutsideTarget(call, env) !== null) return null;
  const r = shellOutside(call, env);
  return r.target !== null && r.unknownCwd ? { word: r.word ?? null } : null;
}

function shellOutside(c: DangerCall, env: DangerEnv): { target: string | null; unknownCwd?: boolean; word?: string } {
  // work folders count only when every live segment is a built-in default with them as write roots; otherwise today's context
  const fa = folderAware(c, env);
  // a cp source is a read here: only the destination is a write target (writeTargets)
  const ec = { ...(fa ? fa.ec : effectCtxOf(env)), cpSourceRead: true };
  for (const s of live(c)) {
    const bad = intoDirTargets(s, env, ec).find((w) => !writable(w, s.cwd, env, !!fa, linkOperand(s, w)));
    // a git call whose `-C` target or `cd` cannot be read has no folder: the refusal names that word, not the cwd the relative `.` would resolve against
    if (bad !== undefined) {
      if (s.cwd === null && progOf(s) === "git") return { target: gitCWord(s) ?? cdWord(c, s) ?? shown(env, s.cwd, bad) };
      const unknownCwd = s.cwd === null && !path.isAbsolute(bad) && !path.win32.isAbsolute(bad);
      return { target: shown(env, s.cwd, bad), ...(unknownCwd ? { unknownCwd, word: bad } : {}) };
    }
  }
  for (const s of live(c)) {
    const cwd = s.cwd ?? env.cwd;
    const chain = toChain(s);
    if (!chain) continue;
    for (const r of chain.redirects) if (r.op !== "<" && r.op !== "dup" && !redirectOk(r, ec, cwd, ec.scratch ?? [], env.platform) && !contained(ec, cwd, r.target, true)) return { target: shown(env, cwd, r.target) };
    // the redirects are judged above; the effect class of the words alone (a redirect into the worktree is write-out to segmentEffect)
    if (segmentEffect(ec, cwd, { ...chain, redirects: [] }).cls === "write-out") {
      // a cp / mv refused for its destination names it; the cwd only when the cwd is what was refused
      const dest = progOf(s) === "cp" || progOf(s) === "mv" ? operands(s.argv).slice(-1)[0] : undefined;
      if (dest !== undefined && s.cwd !== null) return { target: shown(env, s.cwd, dest) };
      if (s.cwd === null && progOf(s) === "git") return { target: gitCWord(s) ?? cdWord(c, s) ?? cwd };
      return { target: cwd, ...(s.cwd === null ? { unknownCwd: true } : {}) };
    }
  }
  // a builtin the parser reads as opaque (`exec 2> f` with no command makes the redirect last for the rest of the shell, `trap -p > f`, `alias > f`) still writes its redirect targets
  for (const s of c.segments ?? []) {
    if (s.opaque !== "shell_builtin" || s.program === "") continue;
    const cwd = s.cwd ?? env.cwd;
    for (const r of s.redirects) if (r.op !== "<" && r.op !== "dup" && !redirectOk(r as Redirect, ec, cwd, ec.scratch ?? [], env.platform) && !contained(ec, cwd, r.target, true)) return { target: shown(env, cwd, r.target) };
  }
  return { target: null };
}

/**
 * A subagent child's `tee` with a literal path operand outside its worktree, scratch dir and handoff names (the parser marks every `tee` opaque, so this reads
 * the opaque segment's words): the first such operand. The null device and the standard sinks are exempt; a word with a variable, substitution or `~`, and a
 * relative word under an unknown cwd, cannot be resolved and stay at the mode step.
 */
function teeOutsideTarget(c: DangerCall, env: DangerEnv): string | null {
  if (!env.roots.child) return null;
  for (const s of c.segments ?? []) {
    if (progOf(s) !== "tee") continue;
    for (const w of operands(s.argv)) {
      if (/[$`]/.test(w) || w.startsWith("~") || SINK.has(w) || nullDevice(env.platform, w)) continue;
      if (s.cwd === null && !path.isAbsolute(w) && !path.win32.isAbsolute(w)) continue;
      if (!writable(w, s.cwd, env)) return shown(env, s.cwd, w);
    }
  }
  return null;
}

/**
 * A9, children only: a shell write of the call lands inside the foreman's checkout (`roots.checkout`, the launch binding's FOREMAN_CHECKOUT, in its real
 * spelling): a redirect, a write-class operand, a git write subcommand run in, `-C`, `--git-dir`, `--work-tree` or cloned into it. The child's own worktree and
 * scratch (a worktree nested in the checkout) are no write into it; the parent's `.workflow/` is not exempt. Names the deny `child-write-foreman-checkout`.
 */
export function writesIntoCheckout(c: DangerCall, env: DangerEnv): boolean {
  const co = env.roots.checkout;
  if (!co || !env.roots.child) return false;
  const real = env.roots.realpath ?? realDefault;
  for (const s of live(c)) {
    const cwd = s.cwd ?? env.cwd;
    const words = writeTargets(s);
    for (const r of toChain(s)?.redirects ?? []) if (r.op !== "<" && r.op !== "dup") words.push(r.target);
    for (const w of words) {
      const link = linkOperand(s, w);
      if (SINK.has(w) || nullDevice(env.platform, w) || writable(w, s.cwd, env, false, link)) continue;
      const abs = resolveWord(env.platform, cwd, w);
      if (abs && (under(env.platform, co, abs) || under(env.platform, co, realSpelling(env.platform, abs, real, link)))) return true;
    }
  }
  return false;
}

/**
 * The judge-first list: calls the judge reads before they run (a clear runs, anything else asks the owner, or a child's parent). A call this list and the
 * floors do not name runs. Floors add their own judge-first hits (`kind: "judge"`: git config and remotes, terminal injection, whole-disk scans, a push on a line
 * the parser could not read, the delete-outside and PowerShell units); the protected targets (protected.ts) go to their own check.
 */
/** The nested segments of a call's segments, read once per segments array (the four danger tests share it; the array belongs to one gate call, so nothing outlives it). */
const nestedMemo = new WeakMap<object, { cwd: string; platform: string; out: ShellSegment[] }>();
const nestedSegments = (segs: ShellSegment[], e: DangerEnv): ShellSegment[] => {
  const hit = nestedMemo.get(segs);
  if (hit && hit.cwd === e.cwd && hit.platform === e.platform) return hit.out;
  const out = nestedSegmentsOf(segs, e);
  nestedMemo.set(segs, { cwd: e.cwd, platform: e.platform, out });
  return out;
};

/** The segments the `danger-inline-code` entry names. */
const inlineCodeHits = (c: DangerCall, e: DangerEnv): ShellSegment[] =>
  nestedSegments(c.segments ?? [], e).filter((s) => s.program !== "" && (inlineCode(s) || s.opaque === "nonliteral_script" || s.opaque === "stdin_fed" || (s.opaque === "writing_wrapper" && progOf(s) === "script") || (s.opaque === "foreign_shell" && c.tool !== "powershell")));

/** A hit whose code text is in the command itself: `-c`/`-e` text, or a heredoc or here-string body fed to the interpreter. */
const codeInCommand = (s: ShellSegment): boolean => {
  const ats = inlineCodeAts(s);
  // the flag word and the one after it hold the code (`-c CODE`, `-cCODE`, `--eval=CODE`); an expansion in either means the text is built at run time
  if (ats.length) return ats.every((at) => !s.dynamicArgs?.some((i) => i === at || i === at + 1));
  return s.opaque === "stdin_fed" && (s.heredocs?.length ?? 0) > 0 && ownStdinText(s) && !s.dynamicCode;
};

/**
 * The words behind a program no table models (`ShellSegment.behind`: `caffeinate rm -rf x`) read as a command of their own: any floor hit, any judge-first entry, and for a child a write outside or into the
 * checkout, makes the segment judge-first (never a refusal: the program may only be passing its words on).
 */
const behindHit = (s: ShellSegment, c: DangerCall, e: DangerEnv): boolean =>
  (s.behind ?? []).some((b) => {
    const call: DangerCall = { tool: c.tool, input: c.input, segments: b.segments, text: b.text };
    if (lineFloors(b.text, b.segments, e.floor ?? { cwd: e.cwd, platform: e.platform, writeRoots: [e.cwd] }) !== null) return true;
    if (b.segments.some((n) => behindHit(n, c, e))) return true;
    return JUDGE_FIRST.some((r) => r.test(call, e)) || (!!e.roots.child && (outsideTarget(call, e) !== null || writesIntoCheckout(call, e)));
  });

const PKG_GLOBAL = new Set(["npm", "pnpm", "yarn", "bun"]);
const PKG_MANAGERS = new Set(["winget", "scoop", "choco"]);
const PKG_SYSTEM = new Set(["apt", "apt-get", "dnf"]);

/**
 * An install or removal that reaches beyond the project: a global package manager install (`-g`, `--global`, `--location=global`, `npm link`, `yarn global add`), a tool, language or
 * system package install (`brew`, `cargo install`, `go install`, `gem install`, `pipx install`, `uv tool install`, `winget`/`scoop`/`choco`, `apt`/`dnf`, `pacman -S*`/`-R*`). A project-level
 * install (`npm install`, `pip install`) is not one: the code cannot tell a virtual environment from a global one.
 */
function installSeg(s: ShellSegment): boolean {
  const p = progOf(s);
  const a = s.argv;
  const sub = positionals(a)[0];
  if (PKG_GLOBAL.has(p)) {
    if (p === "yarn" && sub === "global") return a.indexOf("global") >= 0 && ["add", "remove", "upgrade", "upgrade-interactive"].includes(a[a.indexOf("global") + 1] ?? "");
    if (p === "npm" && (sub === "link" || sub === "ln")) return true;
    const global = a.some((w, i) => w === "-g" || w === "--global" || w === "--location=global" || (w === "--location" && a[i + 1] === "global"));
    return global && !PKG_READ_VERBS.has(sub ?? "");
  }
  if (p === "brew") return ["install", "upgrade", "uninstall"].includes(sub ?? "");
  if (p === "cargo" || p === "go" || p === "gem" || p === "pipx") return sub === "install";
  if (p === "uv") return sub === "tool" && positionals(a)[1] === "install";
  if (PKG_MANAGERS.has(p)) return sub === "install" || sub === "uninstall";
  if (PKG_SYSTEM.has(p)) return sub === "install" || sub === "remove";
  // the query forms (-Ss, -Si, -Sl, -Sg) read the package database
  if (p === "pacman") return a.some((w) => /^-[SR]/.test(w) && !/^-S[silg]/.test(w));
  return false;
}

/** A curl, wget or fetch call the plain-download rule (webread.ts) does not accept: it sends data, carries credentials, or writes outside the scratch folder. */
function netWrite(c: DangerCall, e: DangerEnv): boolean {
  const out = e.roots.child && e.roots.out ? { out: e.roots.out } : {};
  const v = webReadAllow(c.tool, c.input, { cwd: e.cwd, scratch: e.roots.scratch, ...out, platform: e.platform });
  return v.candidate && !v.ok;
}

export const JUDGE_FIRST: readonly DangerRule[] = [
  { name: "danger-write-outside", reason: "a child's write whose target cannot be resolved (a variable, a substitution, `~`, a brace list, a changed directory), so it may lie outside its worktree", test: (c, e) => !!e.roots.child && (unresolvedShellWriteWords(c.segments ?? [], e.platform).length > 0 || (c.segments ?? []).some((s) => progOf(s) === "git" && s.cwd === null && gitWriteForm(s))) },
  { name: "danger-git", reason: "changes git history or discards work (hard reset, clean, discarding checkout, branch delete, rebase, amend, stash drop, pop or apply, worktree removal), runs a program or moves credentials through git, or runs git with -C on a folder outside the read roots", test: segs(gitSeg) },
  { name: "danger-git-push", reason: "pushes to a remote; the judge checks it never force pushes, deletes or overwrites the default or a protected branch", test: (c, e) => nestedSegments(c.segments ?? [], e).some((s) => s.program !== "" && progOf(s) === "git" && gitParts(s.argv).sub === "push") },
  { name: "danger-inject", reason: "types text into another terminal pane, which another session reads as its own input", test: segs(injectSeg) },
  { name: "danger-inline-code", reason: "runs code the harness cannot read: an interpreter one-liner (python -c, node -e), a script built at run time or fed on stdin to a shell or interpreter, or one run by a shell the harness does not parse (zsh, pwsh, cmd, script -c)", reasonOf: (c, e) => (inlineCodeHits(c, e).every(codeInCommand) ? "runs inline code the gate does not parse; the code is in the command" : "runs code the harness cannot read"), test: (c, e) => inlineCodeHits(c, e).length > 0 },
  { name: "danger-remote", reason: "runs a command on another machine or in a container (ssh, docker or podman exec, kubectl exec), which the harness cannot check", test: (c, e) => nestedSegments(c.segments ?? [], e).some((s) => s.program !== "" && remoteCommand(s, progOf(s)) !== null) },
  { name: "danger-kill-pattern", reason: "stops processes by name or pattern (pkill, killall), which can reach processes the session did not start; `kill <pid>`, `kill $!` and `kill %1` run", test: (c, e) => nestedSegments(c.segments ?? [], e).some((s) => s.program !== "" && (progOf(s) === "pkill" || progOf(s) === "killall")) },
  { name: "danger-delete-unknown-target", reason: "a delete whose target the harness cannot read (a variable, a glob without a readable directory, a changed directory, input from another command, a PowerShell or cmd recursive delete)", test: (c, e) => !!c.segments && BASH_TOOL_NAMES.has(c.tool) && unknownTargetDelete(c.text ?? "", c.segments, e.floor ?? { cwd: e.cwd, platform: e.platform, writeRoots: [e.cwd] }) !== null },
  { name: "danger-unknown-program", reason: "the shell parse cannot say which program runs here (a program word built from a variable or substitution, a wrapper option the walker does not read, a builtin that runs another command, arithmetic on a value not shown to be a number)", test: (c, e) => nestedSegments(c.segments ?? [], e).some((s) => s.programUnknown === true || behindHit(s, c, e)) },
  { name: "danger-install", reason: "installs or removes a package, tool or program beyond the project (a global install, brew, cargo or go install, a system package manager)", test: (c, e) => nestedSegments(c.segments ?? [], e).some((s) => s.program !== "" && installSeg(s)) },
  { name: "danger-net-write", reason: "a network call that does more than a plain download: it sends data, carries credentials, or writes outside the scratch folder", test: netWrite },
  { name: "danger-unparsed", reason: "a multi-line shell line that does not parse: a shell runs the lines before the error, and the harness cannot read what they do", test: (c, e) => !!c.segments && c.tool !== "powershell" && BASH_TOOL_NAMES.has(c.tool) && (c.text ?? "").trim().includes("\n") && nestedSegments(c.segments, e).some((s) => s.opaque === "parse_error") },
];

/** The first target the call writes outside the worktree and the session's scratch (the `danger-write-outside` entry, plus a child's `tee`; gate.ts childDenied), or null. */
export function outsideTarget(call: DangerCall, env: DangerEnv): string | null {
  return pathOutsideTarget(call, env) ?? shellOutsideTarget(call, env) ?? teeOutsideTarget(call, env);
}

/** True when the call writes outside the worktree and the session's scratch (gate.ts childDenied, and the `danger-write-outside` entry on its own plus a child's `tee`). */
export function writesOutside(call: DangerCall, env: DangerEnv): boolean {
  return outsideTarget(call, env) !== null;
}

/** `gh pr create`, `glab mr create`: opens a pull or merge request. */
export function createsPullRequest(segments: ShellSegment[]): boolean {
  return segments.some((s) => {
    const p = progOf(s);
    const pos = positionals(s.argv, GH_VALUED);
    return (p === "gh" && pos[0] === "pr" && pos[1] === "create") || (p === "glab" && pos[0] === "mr" && pos[1] === "create");
  });
}

/** `gh pr merge`, `glab mr merge`, and a `gh api` / `glab api` PUT on `…/pulls/<n>/merge` or `…/merge_requests/<n>/merge`: merges a pull or merge request. GraphQL mutations are not looked at. */
export function mergesPullRequest(segments: ShellSegment[]): boolean {
  return segments.some((s) => {
    const p = progOf(s);
    const pos = positionals(s.argv, GH_VALUED);
    if ((p === "gh" && pos[0] === "pr" && pos[1] === "merge") || (p === "glab" && pos[0] === "mr" && pos[1] === "merge")) return true;
    if ((p !== "gh" && p !== "glab") || pos[0] !== "api") return false;
    const f = apiFlags(s.argv);
    return (f.method === "PUT" || f.override === "PUT") && pos.slice(1).some((w) => /(?:pulls|merge_requests)\/\d+\/merge(?:[/?#]|$)/.test(w));
  });
}

/** The first dangerous-class entry a call falls into, or null. */
export function dangerMatch(call: DangerCall, env: DangerEnv): DangerHit | null {
  for (const r of JUDGE_FIRST) if (r.test(call, env)) return { name: r.name, reason: r.reasonOf?.(call, env) ?? r.reason };
  return null;
}

/** The `danger-*` name of a single non-opaque segment (every entry that needs no path facts), or null. `segmentDefault` refuses such a segment. */
export function dangerSegment(seg: ShellSegment, env: DangerEnv): string | null {
  if (seg.opaque !== null || seg.program === "") return null;
  return gitSeg(seg, env) ? "danger-git" : null;
}

/** The exact `git config` keys (lower case) a single-key read may skip the judge for: no key that can hold a secret or name a program to run. */
const CONFIG_READ_KEYS = new Set([
  "user.name", "user.email",
  "core.bare", "core.autocrlf", "core.eol", "core.filemode", "core.ignorecase", "core.symlinks", "core.repositoryformatversion", "core.logallrefupdates", "core.precomposeunicode",
  "init.defaultbranch", "pull.rebase", "pull.ff", "push.default", "push.autosetupremote", "merge.ff", "merge.conflictstyle", "rebase.autostash", "rebase.autosquash", "rebase.updaterefs",
]);
/** Names allowed in `branch.<subsection>.<name>`: the value is a ref name. `remote` is not: git accepts a URL there, which can hold a token. */
const CONFIG_READ_BRANCH_NAMES = new Set(["merge"]);
const CONFIG_KEY_MODS = new Set(["--local", "--worktree", "--global", "--system", "--includes", "--no-includes", "--show-origin", "--show-scope", "--bool", "--int", "--bool-or-int", "--path"]);

/** The one `git config` read the default allows: `[get|--get] <key>` of a key on the exact list `CONFIG_READ_KEYS` or `branch.<name>.merge` (every other key, e.g. credential, remote, a program setting, goes to the judge), with only the plain modifiers. */
function gitConfigKeyRead(rest: string[]): boolean {
  if (!gitConfigRead(rest)) return false;
  const ops: string[] = [];
  let get = false;
  for (const a of rest) {
    if (a === "--get") get = true;
    else if (CONFIG_KEY_MODS.has(a)) continue;
    else if (a.startsWith("-")) return false;
    else ops.push(a);
  }
  if (ops[0] === "get" && !get) ops.shift();
  const key = ops[0] ?? "";
  if (ops.length !== 1 || !/^[a-z]+\.[A-Za-z0-9._-]+$/i.test(key)) return false;
  // git: section and variable name are case-insensitive, the subsection (between the first and the last dot) is case-sensitive
  const first = key.indexOf("."), last = key.lastIndexOf(".");
  const section = key.slice(0, first).toLowerCase(), name = key.slice(last + 1).toLowerCase();
  if (section === "" || name === "") return false;
  if (first === last) return CONFIG_READ_KEYS.has(`${section}.${name}`);
  return section === "branch" && key.slice(first + 1, last) !== "" && CONFIG_READ_BRANCH_NAMES.has(name);
}

const CONFIG_MODES = new Set(["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list", "-l"]);
const CONFIG_MODS = new Set(["--local", "--worktree", "--global", "--system", "--includes", "--no-includes", "-z", "--null", "--show-origin", "--show-scope", "--name-only", "--bool", "--int", "--bool-or-int", "--path", "--expiry-date"]);

/**
 * `git config` args (after the subcommand) that only read: `<key>`, `get <key> [<re>]`, `list`, `--get|--get-all|--get-regexp <key> [<re>]`,
 * `--get-urlmatch <name> <url>`, `--list`, with the modifiers above and `--default <v>` / `--type=<t>`. `--file`, `--blob`, `set`, `unset`,
 * `--add`, `--replace-all`, `--edit`, any other flag, or a second operand without a --get mode is a write.
 */
export function gitConfigRead(rest: string[]): boolean {
  let mode: string | undefined;
  const ops: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--default") {
      if (++i >= rest.length) return false;
    } else if (a.startsWith("--type=") || CONFIG_MODS.has(a)) {
      continue;
    } else if (CONFIG_MODES.has(a)) {
      if (mode !== undefined) return false;
      mode = a === "-l" ? "--list" : a;
    } else if (a.startsWith("-")) {
      return false;
    } else ops.push(a);
  }
  if (mode === undefined && (ops[0] === "get" || ops[0] === "list")) mode = `--${ops.shift()}`;
  if (mode === "--list") return ops.length === 0;
  if (mode === "--get-urlmatch") return ops.length === 2;
  if (mode === undefined) return ops.length === 1;
  return ops.length >= 1 && ops.length <= 2;
}
