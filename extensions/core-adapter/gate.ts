// The gate's synchronous decision (r79 item 3). Pipeline: parse -> floors -> selfmod -> protected targets -> built-in allows -> the judge-first list;
// index.ts adds the judge, the dialog and the log for what is left. A floor of kind `deny` blocks; a floor of kind `ask` (opaque-text word match) and a
// self-modification rule go to the owner; a floor of kind `judge` and a judge-first list entry (defaults.ts JUDGE_FIRST) go to the judge first, and
// a call nothing names is left to index.ts, which sends it to the judge under `gate.unclassified: judge` (the default) and runs it under `allow`. Shell, path and payload tools all pass through here. A handler failure denies (fail-safe).
import * as gitask from "./gitask.ts";
import * as os from "node:os";
import { JUDGE_FIRST, OWN_TOOLS, braceWriteTargets, createsPullRequest, dangerMatch, mergesPullRequest, effectCtxOf, folderOwnsUnclassified, gitOutputWords, gitPlainSegment, gitWriteForm, outsideTarget, unknownCwdTarget, segmentDefault, shellWriteTargets, toolDefault, unresolvedShellWriteWords } from "./defaults.ts";
import { FIND_BAD, segmentAlias } from "./effects.ts";
import { psSkipOnlyOk, readGlobSegment } from "./fastallow.ts";
import { psWords, type PhysicalPsWord } from "./pswords.ts";
import { MAX_DEPTH, PsNestingError, psInput } from "./psunits.ts";
import * as path from "node:path";
import { toolPath, toolPathCandidates, withLookupCache } from "./pathnorm.ts";
import type { DangerHit, GitFacts } from "./defaults.ts";
import { PATH_KEYS, READ_PATH_TOOLS, cutFragment, dataBodies, fieldLineFloors, iexTexts, lineFloors, parsedPrefixes, pathFloors, physicalPolicyFloors, pubKeyReadWords, realDeep, scanToolFloor, secretPath, segmentFloors, sshPublicKey, strongerHit, type FloorEnv, type FloorHit } from "./floors.ts";

/** The trace/log rule of a read that only an SSH public key in ~/.ssh made pass the floors (floors.ts sshPublicKey). */
const PUBKEY_READ_RULE = "floor-pubkey-read";
import { PATH_TOOL_NAMES, opsOf, pathDecide, realDefault, realSpelling, resolveWord, under } from "./pathrules.ts";
import { relaxPatternWords } from "./patternargs.ts";
import { builtinAllow, readFieldOf, ruleCallOf } from "./rulecall.ts";
import type { ReadToolMap, RuleCall, RuleEnv } from "./rulecall.ts";
import { pathSelfmod, shellSelfmod, type SelfmodHit } from "./selfmod.ts";
import type { GateRoots } from "./pathrules.ts";
import { boundNames, harnessRebound, heredocSpans, namedOutsideExpansion, parseShell } from "./shellast.ts";
import type { ShellSegment } from "./shellast.ts";
import { webReadAllow } from "./webread.ts";
import { REPORT_TOOL } from "./reportstool.ts";
import { expandOutVar } from "./childscratch.ts";
import { matchProtected } from "./protected.ts";
import type { ProtectedMatch } from "./protected.ts";
import type { ProtectedEntry } from "./permconfig.ts";

export interface GateDeps {
  /** The floor environment for the call's cwd (roots, protected branches, git lookups). */
  env: (cwd: string) => FloorEnv;
  /** The session's roots for the path rules and defaults; without them the gate applies floors only. */
  roots?: (cwd: string) => GateRoots;
  /** Git facts for the push and switch defaults (default: real git lookups). */
  facts?: GitFacts;
  /** The environment the protected-target match and the built-in allows read; absent: the call's cwd as the checkout. */
  rules?: { env: RuleEnv };
  /** `gate.readTools`: extension tool name -> path field (null: none); judged like read/grep (Read rules, path floors, owned-path allows). */
  readTools?: ReadToolMap;
  /** `gate.unclassified`: with `judge` (the shipped default), a shell line no floor, built-in allow or judge-first entry names goes to the judge as `danger-unclassified`; `allow` runs it. */
  unclassified?: "allow" | "judge";
  /** The merged protected targets (permconfig `Resolved.protected`); absent or empty: no protected check. */
  protected?: ProtectedEntry[];
  /** `floors.noteTools` of the owner's permissions file (`Resolved.noteTools`): note tools by name, added to `NOTE_TOOLS`; their prose fields skip the raw floors. */
  noteTools?: readonly string[];
}

/**
 * Note tools of the public `pi-memory` package (`scratchpad` takes its note in `text`, `memory_write` in `content`): their prose fields are notes, not commands.
 * The owner's `floors.noteTools` adds to this list; it goes by tool name.
 */
export const NOTE_TOOLS: ReadonlySet<string> = new Set(["scratchpad", "memory_write"]);

/** pi-foreman tools outside OWN_TOOLS whose prose fields (the note's markdown, the session brief) are text for a reader: prose fields skip the raw floors, every other field keeps them. */
const PROSE_FIELD_TOOLS = new Set(["foreman_show", "foreman_session_open"]);

/** What asks the owner: a self-modification rule, an ask-kind floor hit (opaque text), a protected-target match. */
export type AskCause = "selfmod" | "floor" | "protected";

/**
 * `block`: a floor. `allow`: a built-in allow. `ask`: the dialog / ask path (the protected check runs a model first). undefined: nothing decided
 * here (the judge-first list follows; a call it does not name runs).
 */
export type GateResult =
  | { block: true; reason: string; rule: string; layer?: "floor" }
  | { allow: true; rule: string; layer?: "default" }
  | { ask: true; rule: string; reason: string; cause?: AskCause; match?: ProtectedMatch }
  | undefined;

// cause "protected" is the one ask that runs a model first (the protected-target check in index.ts); `match` carries what the check judges.
const SHELL_TOOLS = new Set(["bash", "bg_run"]);
const PATH_TOOLS = PATH_TOOL_NAMES;

const fragments = new WeakMap<object, string>();
const sentences = new WeakMap<object, string>();

/** The matched fragment of a floor denial (the `matched:` part of its reason), for the gate log; the result object keeps its shape. */
export const denialFragment = (r: GateResult): string | undefined => (r ? fragments.get(r) : undefined);

/** The floor's own sentence of a floor denial (without the appended tool and fragment), else the reason: what the child repeat stop counts. */
export const denialSentence = (r: { reason: string }): string => sentences.get(r) ?? r.reason;

/** A floor denial: the floor's sentence unchanged, then the tool and the matched fragment (the agent's text after redaction, cut to 80 characters). */
const blocked = (h: FloorHit, tool: string): GateResult => {
  const r: GateResult = { block: true, reason: `${h.reason} (tool: ${cutFragment(tool)}${h.fragment ? `; matched: ${h.fragment}` : ""})`, rule: h.rule, layer: "floor" };
  if (h.fragment) fragments.set(r, h.fragment);
  sentences.set(r, h.reason);
  return r;
};
const askFromFloor = (h: FloorHit): GateResult => ({ ask: true, rule: h.rule, reason: h.reason, cause: "floor" });

/** The dangerous-class entry of a judge-first floor hit (rule `danger-<name>`). */
const dangerOfFloor = (h: FloorHit | null | undefined): DangerHit | null => (h?.kind === "judge" ? { name: h.rule, reason: h.reason } : null);

/** A self-modification hit: a child is denied outright (with what to report), every other session kind is asked. */
function selfmodResult(h: SelfmodHit | undefined, child: boolean): GateResult {
  if (!h) return undefined;
  if (child) return { block: true, rule: h.rule, layer: "floor", reason: `pi-foreman: self-modification rule ${h.rule}: ${h.reason}. Children cannot make this change; report this line to the foreman and continue with what you can.${h.rule === "selfmod-state-read" ? " On a re-review, the earlier findings are in your task under [pi-foreman earlier findings]; ask the foreman for any other report." : ""}` };
  return { ask: true, rule: h.rule, reason: h.reason, cause: "selfmod" };
}

/** The built-in rules that accept a run without it writing anything the gate counts (a test run, a read, a fetch). */
const READONLY_ROLE_RUNS = new Set(["default-read", "default-git-read", "default-build-test", "default-git-fetch"]);

/**
 * A read-only role (`roots.roundReadOnly`: a reviewer or explorer in a round): the first write the gate can name into the worktree, or null. A path tool's write
 * operations; a shell segment's named targets (step 0 helper), and a git segment's catch-all target (every git write subcommand). The scratch dir and the handoff
 * files are no worktree writes. A segment a read, test-run or fetch rule accepts, with no redirect of its own into the worktree, is no write. The catch-all of
 * any other program (`make`, `npm run <script>`) is not counted. A path counts as inside by its spelling or by its real path (a link to the worktree). Also refused:
 * a git segment whose subcommand writes and whose repository is the worktree (`-C "$D"` counts as the worktree) unless it is a git read, the implicit-cwd catch-all
 * of `tar -x`, `unzip`, `patch` with no directory option, and a `find` with an action (`-delete`, `-exec`) in the worktree. A write target that does not resolve
 * (`> "$OUT"`) comes back with `unresolved`: childDenied does not refuse it, the judge looks (its request says the round worktree is read-only for this role, `round worktree: read-only for this role`, and its prompt refuses a write there; the judge can still clear a target it works out to be elsewhere).
 */
function readonlyWrite(tool: string, input: unknown, segments: ShellSegment[] | undefined, cmd: string | null, env: { roots: GateRoots; platform: string; cwd: string; facts: GitFacts }): { path: string; gitAny: boolean; what?: string; unresolved?: true } | null {
  const { roots, platform, cwd } = env;
  // the targets the child may write: its scratch dir and handoff files (the worktree term left out of the path rules)
  const sanctioned = (abs: string): boolean => pathDecide("write", { path: abs }, cwd, { ...roots, worktree: `${roots.worktree}\0` }, platform) !== undefined;
  const real = platform === process.platform ? (roots.realpath ?? realDefault) : () => null;
  const realWt = realSpelling(platform, roots.worktree, real);
  const inside = (abs: string): boolean => (under(platform, roots.worktree, abs) || under(platform, realWt, realSpelling(platform, abs, real))) && !sanctioned(abs);
  if (!segments) {
    const inp = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
    for (const [w, dir] of opsOf(tool, inp, roots.readTools) ?? []) {
      const abs = dir === "write" ? resolveWord(platform, cwd, w) : null;
      if (abs && inside(abs)) return { path: abs, gitAny: false };
    }
    return null;
  }
  const dctx = { roots, facts: env.facts, platform, cwd };
  const ec = effectCtxOf(dctx);
  for (const t of shellWriteTargets(segments, platform, cwd, roots.realpath)) {
    const git = baseProg(t.seg.program) === "git";
    if (!(t.named || t.implicit || git) || t.list || !inside(t.path)) continue;
    const rule = t.redirect ? null : segmentDefault(t.seg, cmd ?? "", dctx, ec);
    if (rule !== null && READONLY_ROLE_RUNS.has(rule)) continue;
    return { path: t.path, gitAny: !t.named && !t.implicit };
  }
  for (const t of braceWriteTargets(segments, platform)) if (inside(t.path)) return { path: t.path, gitAny: false };
  for (const seg of segments) {
    const prog = baseProg(seg.program);
    if (prog === "find" && seg.argv.some((a) => FIND_BAD.has(a) && !/^-(?:[LH]|follow)$/.test(a))) {
      const lead = seg.argv.findIndex((a) => !/^-[HLP]$/.test(a));
      const dirs = lead < 0 ? [] : seg.argv.slice(lead).filter((_, i, all) => all.slice(0, i + 1).every((a) => !/^[-(!]/.test(a)));
      for (const d of dirs.length ? dirs : ["."]) {
        const abs = seg.cwd === null && !/^(?:[\\/]|[A-Za-z]:[\\/])/.test(d) ? null : resolveWord(platform, seg.cwd ?? "/", d);
        if (abs && inside(abs)) return { path: abs, gitAny: false };
        // a root that does not resolve (relative under an unknown cwd) may be the worktree
        if (!abs) return { path: d, gitAny: false, what: `the find root ${d} cannot be resolved, so it may lie in ${roots.worktree}` };
      }
    }
    if (prog === "git") {
      // a git output option, or a default output into the cwd (`archive -o`, `format-patch`, `bundle create`, `checkout-index`)
      const dir = seg.cwd ?? roots.worktree;
      for (const w of gitOutputWords(seg)) {
        const abs = resolveWord(platform, dir, w);
        if (abs === null ? inside(dir) : inside(abs)) return { path: abs ?? w, gitAny: false };
      }
    }
    if (prog === "git" && gitWriteForm(seg) && inside(seg.cwd ?? roots.worktree)) {
      const plain = gitPlainSegment(seg);
      const rule = segmentDefault(seg, cmd ?? "", dctx, ec);
      if ((rule !== null && READONLY_ROLE_RUNS.has(rule)) || (plain !== null && segmentDefault(plain, cmd ?? "", dctx, ec) === "default-git-read")) continue;
      return { path: seg.cwd ?? roots.worktree, gitAny: true };
    }
  }
  const open = unresolvedShellWriteWords(segments, platform)[0];
  if (open !== undefined) return { path: open, gitAny: false, unresolved: true, what: `the target ${open} cannot be resolved, so it may lie in ${roots.worktree}` };
  return null;
}

/**
 * `install-root-write`: a write the gate can name into the Pi install root, the global npm root, a bundled package root or the harness package root, from outside
 * the session's own worktree. A path tool's write operations are compared by spelling. The step 0 helper's shell targets, the catch-all ones too, can also
 * supply a physical spelling for `..`. A segment a read, test-run or fetch rule accepts, with no redirect of its own into a root, is
 * no write. Returns the ask, or undefined. Forms that name no path (`npm install -g`) are not seen.
 */
function installRootWrite(tool: string, input: unknown, segments: ShellSegment[] | undefined, cmd: string | null, env: { roots: GateRoots; platform: string; cwd: string; facts: GitFacts }): GateResult {
  const { roots, platform, cwd } = env;
  const real = (p: string): string | null => (platform === process.platform ? realDefault(p) : null);
  const held = [...roots.install, ...(roots.pkgRoot ? [roots.pkgRoot] : [])].flatMap((r) => [r, real(r)].filter((x, i, a): x is string => !!x && a.indexOf(x) === i));
  if (held.length === 0) return undefined;
  const rootOf = (abs: string): string | undefined => (under(platform, roots.worktree, abs) ? undefined : held.find((r) => under(platform, r, abs)));
  const ask = (target: string, root: string): GateResult => {
    const what = root === roots.pkgRoot ? "the pi-foreman package folder" : "an install folder of Pi or of a bundled package";
    return { ask: true, rule: "install-root-write", reason: `this call changes ${target}, which lies in ${what} (${root}); the harness's own files change only with your yes, and no allow rule, allow sentence, judge verdict or permissions mode other than deny answers this question` };
  };
  if (!segments) {
    const inp = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
    for (const [w, dir] of opsOf(tool, inp, roots.readTools) ?? []) {
      const abs = dir === "write" ? resolveWord(platform, cwd, w) : null;
      const root = abs ? rootOf(abs) : undefined;
      if (abs && root) return ask(abs, root);
    }
    return undefined;
  }
  const dctx = { roots, facts: env.facts, platform, cwd };
  const ec = effectCtxOf(dctx);
  for (const t of shellWriteTargets(segments, platform, cwd, roots.realpath)) {
    const root = rootOf(t.path);
    if (!root) continue;
    const rule = t.redirect ? null : segmentDefault(t.seg, cmd ?? "", dctx, ec);
    if (rule !== null && READONLY_ROLE_RUNS.has(rule)) continue;
    return ask(t.path, root);
  }
  return undefined;
}

/**
 * The hint of a refused win32 write whose resolved target has the shape `<drive>:\<one letter>[\...]`: a Git Bash word `/c/x` resolves to the folder `c` of the
 * current drive, because a shell word keeps the raw spelling (bash runs with MSYS_NO_PATHCONV=1). Read from the resolved target alone; Pi's file tools are left
 * out (their path already went through `toolPathInput`). A real folder with a one-letter name has the same shape, so the sentence is conditional (text only).
 */
function gitBashDriveHint(tool: string, target: string, platform: string): string {
  if (platform !== "win32" || PI_FILE_TOOLS.has(tool)) return "";
  const m = /^([A-Za-z]):\\([A-Za-z])(?=\\|$)(.*)$/.exec(target);
  if (!m) return "";
  const [, drive, l, rest] = m;
  return ` If \`/${l}/...\` meant drive ${l.toUpperCase()}, the gate reads it as the folder \`${drive}:\\${l}\`; write the path as \`${l.toUpperCase()}:${rest.replaceAll("\\", "/") || "/"}\`.`;
}

/**
 * The child deny set (r79 item 2; marked `childDeny` in the launch binding): a child never writes outside its worktree and its own scratch dir, and never
 * opens a pull or merge request (the foreman does). It runs before the deny rules, allow rules, built-in allows, classifier and mode step, so no allow rule,
 * classifier verdict or mode lifts it. The child floors and self-modification rules run before it.
 */
function childDenied(tool: string, input: unknown, segments: ShellSegment[] | undefined, cmd: string | null, env: { roots: GateRoots; platform: string; cwd: string; facts: GitFacts }): GateResult {
  const deny = (rule: string, what: string): GateResult => ({ block: true, rule, layer: "floor", reason: `pi-foreman: denied for child sessions (${rule}): ${what} Report what you need to the foreman and continue with what you can.` });
  if (tool === "foreman_protect") return deny("child-protect", "Children never change the protected targets; the user does, with /foreman perms protect.");
  if (tool === "pr_create" || tool === "pr_attach" || (segments && createsPullRequest(segments))) return deny("child-pr-create", "Children never open a pull or merge request; the foreman does.");
  if (segments && mergesPullRequest(segments)) return deny("child-pr-merge", "Children never merge a pull or merge request; the foreman or the user does.");
  const call = segments ? { tool, input, segments, ...(cmd !== null ? { text: cmd } : {}) } : { tool, input };
  const outside = outsideTarget(call, env);
  // a git write whose `-C` target cannot be read, in a read-only role: the repository it may change is the round worktree, so its own refusal names it (not an outside target)
  const roGit = outside !== null && env.roots.roundReadOnly && readonlyWrite(tool, input, segments, cmd, env)?.gitAny === true;
  if (outside !== null && !roGit) {
    const r = env.roots;
    const scratch = r.scratch.length ? `the scratch dir ${r.scratch.join(", ")}` : "no scratch dir is set";
    const tmpHint = [...r.tmp, "/tmp", ...(env.platform === "darwin" ? ["/private/tmp"] : [])].some((t) => under(env.platform, t, outside)) ? (boundDirs(r).scratch ? ` Use $FOREMAN_SCRATCH (${boundDirs(r).scratch}), not /tmp.` : " No scratch dir is bound for this child; write inside the worktree, not /tmp.") : "";
    const bd = boundDirs(r);
    const roots = [`worktree ${r.worktree}`, ...(bd.scratch ? [`scratch dir ${bd.scratch} ($FOREMAN_SCRATCH)`] : []), ...(bd.out ? [`output dir ${bd.out}`] : [])].join("; ");
    const handoff = r.childHandoff ? `the handoff files in ${r.childHandoff} (plan.md, result.md, ask.md only when intercom cannot reach the parent, ask-<n>.md and anything below work/)` : "no handoff dir is set";
    // a refusal for a relative write after a `cd` the parser cannot follow: the folder is unknown, so no path (the launch folder resolved) is named as the target
    const unknown = unknownCwdTarget(call, env);
    const refused = unknown === null ? `${outside}, which is outside every write root of this child (${roots})` : `a write${unknown.word !== null ? ` to \`${unknown.word}\`` : ""} after a \`cd\` whose folder is unknown here (the gate cannot work out where that cd leads), so it cannot be placed in a write root of this child (${roots}). Write to an absolute target instead${bd.scratch ? `, such as $FOREMAN_SCRATCH/<name> (${bd.scratch}/<name>)` : ""}`;
    return deny("child-write-outside", `Children write only inside their own worktree${boundDirs(r).scratch ? " and their scratch dir ($FOREMAN_SCRATCH)" : ""}, never the parent's checkout, .workflow/ or other directories. Refused: ${refused}.${unknown === null ? gitBashDriveHint(tool, outside, env.platform) : ""} Sanctioned targets: the worktree ${r.worktree}; ${scratch}; ${handoff}.${tmpHint} For another worktree, the foreman launches a child with cwd set to it.`);
  }
  if (env.roots.roundReadOnly) {
    const target = readonlyWrite(tool, input, segments, cmd, env);
    // a target the gate cannot place (a variable) is no proof of a worktree write: it goes on to the judge, whose request carries the read-only round worktree field (the judge decides; no code proves the target)
    if (target !== null && !target.unresolved) {
      const r = env.roots;
      const scratch = r.scratch.length ? r.scratch[0] : "your scratch dir";
      const what = target.what ?? (target.gitAny ? `a git command changes the repository of the round worktree ${r.worktree}, which is read-only for your role` : `${target.path} is inside ${r.worktree}`);
      return deny("child-readonly-write", `Your role reads the round worktree and never writes it: ${what}. Report the change you need to the foreman; files you need go to the scratch dir ${scratch} (a clone: cd ${scratch} && git clone ${r.worktree} <name>).`);
    }
  }
  if (env.roots.role === "reviewer") {
    // a reviewer's file tool writes only the targets a child may write outside the worktree: its scratch and output dirs (real paths: a link in scratch cannot point into the worktree) and its own handoff files; its shell lines are judged as before
    const { roots, platform, cwd } = env;
    // `out` is one of `scratch` (childscratch.ts), so pathDecide covers both with its real-path and `.git` checks
    const sanctioned = (abs: string): boolean => pathDecide("write", { path: abs }, cwd, { ...roots, worktree: `${roots.worktree}\0` }, platform) !== undefined;
    const inp = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
    for (const [w, dir] of opsOf(tool, inp, roots.readTools) ?? []) {
      if (dir !== "write") continue;
      const abs = resolveWord(platform, cwd, w);
      if (abs !== null && sanctioned(abs)) continue;
      const where = [...(boundDirs(roots).scratch ? [`your scratch dir (${boundDirs(roots).scratch})`] : []), ...(roots.out ? [`your output dir (${roots.out})`] : [])].join(" or ");
      return deny("child-reviewer-write", `Your role writes files ${where ? `only with the write tool into ${where}` : "nowhere: no scratch or output dir is bound for this child"}, never into the worktree or elsewhere. Refused: ${abs ?? String(w)}.${where ? " Write probe and test data there, with a literal path." : ""}`);
    }
  }
  return undefined;
}

/** The folders a child may name in a refusal, only the ones its launch bound: `$FOREMAN_SCRATCH` with a scratch root, `$FOREMAN_OUT` with an output dir. */
export function boundDirs(r: GateRoots): { scratch: string | undefined; out: string | undefined } {
  return { scratch: r.scratch.find((s) => s !== r.out), out: r.out };
}

/** "`$FOREMAN_SCRATCH`, `$FOREMAN_OUT` or your worktree" over the bound folders; "" when none is bound and the worktree is not offered. */
export function writableDirsText(r: GateRoots, mayWriteWorktree: boolean): string {
  const b = boundDirs(r);
  const names = [...(b.scratch ? ["`$FOREMAN_SCRATCH`"] : []), ...(b.out ? ["`$FOREMAN_OUT`"] : []), ...(mayWriteWorktree ? ["your worktree"] : [])];
  if (names.length === 0) return "";
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}

/** The refusal of a child's write whose target the gate cannot read when the judge did not clear it: the cause, the judge's reason and the way out. */
export function unreadableWriteText(judgeReason: string, mayWriteWorktree: boolean, roots: GateRoots | undefined): string {
  const dirs = roots ? writableDirsText(roots, mayWriteWorktree) : mayWriteWorktree ? "`$FOREMAN_SCRATCH`, `$FOREMAN_OUT` or your worktree" : "`$FOREMAN_SCRATCH` or `$FOREMAN_OUT`";
  return `pi-foreman: denied (danger-write-outside): this write goes to a target the gate cannot read (a variable, a substitution, \`~\` or a changed directory), and the permission judge did not clear it${judgeReason ? `: ${judgeReason}` : "."} Nobody is asked. ${dirs ? `Write to a path the gate can read, such as a literal path in ${dirs}, or report this line to the foreman.` : "No writable folder outside the worktree is bound for this child: report this line to the foreman."}`;
}

/** The line of a call as given: the tools accept `command` and `cmd`. */
function commandText(input: unknown): string | null {
  const inp = input as { command?: unknown; cmd?: unknown } | null | undefined;
  const cmd = inp?.command ?? inp?.cmd;
  return typeof cmd === "string" ? cmd : null;
}

/** The command text as read by the gate. Only a child's known output dir is expanded; the parser also gets it as a harness constant. */
function expandedCommand(toolName: string, input: Record<string, unknown>, roots: GateRoots | undefined, platform: FloorEnv["platform"]): string | null {
  if (!SHELL_TOOLS.has(toolName) && toolName !== "powershell") return null;
  const cmd = commandText(input);
  if (cmd === null) return null;
  return roots?.child && roots.out && !namedOutsideExpansion(cmd, "FOREMAN_OUT") && !harnessRebound(cmd).some((u) => u.includes("FOREMAN_OUT")) ? expandOutVar(cmd, roots.out, platform) : cmd;
}

/** The powershell tool is one opaque segment: raw-text floors apply, it is never a built-in allow. */
function powershellSegment(cwd: string): ShellSegment {
  return { program: "powershell", argv: [], redirects: [], heredoc: false, cwd, wrappers: [], opaque: "foreign_shell" };
}

/** The resolved words of a powershell line (pswords.ts) as the write redirects of one segment: the checks a bash write target gets read them, and no rule can make the segment free. */
function powershellWordSegment(words: string[], cwd: string): ShellSegment {
  return { program: "true", argv: [], redirects: words.map((target) => ({ op: ">" as const, fd: null, target })), heredoc: false, cwd, wrappers: [], opaque: null };
}

/**
 * Tools whose payload is prose for another agent or the user (a builder brief may say "never use sudo"): the raw-text floors do NOT run
 * on their prose fields, only the structured fields below are floored.
 */
const PROSE_TOOLS = new Set(["subagent", "intercom", "contact_supervisor", "subagent_supervisor", "ask_user_question", "pr_create", "pr_attach"]);
const STRUCTURED_PATH_KEYS = ["cwd", "worktree", "output", "outputPath", "output_path", "outputFile"];

/** Every string leaf of a JSON value, one per line (so a floor regex sees `rm -rf /` as the line it is, not as JSON); `skipProse`: leaves under a prose field are left out. */
function stringLeaves(v: unknown, out: string[] = [], depth = 0, skipProse = false, key = ""): string[] {
  if (typeof v === "string") {
    if (!(skipProse && PROSE_FIELDS.has(key))) out.push(v);
  } else if (depth < 8 && v && typeof v === "object") for (const [k, x] of Object.entries(v)) stringLeaves(x, out, depth + 1, skipProse, Array.isArray(v) ? key : k);
  return out;
}

/** Free-text fields of pi-foreman's own tools (notes, plans, messages, PR text, dialog questions): quoting a floored command there is prose, not a command. */
export const PROSE_FIELDS = new Set(["markdown", "html", "brief", "text", "note", "notes", "plan", "message", "reason", "question", "questions", "title", "body", "summary", "answer", "description", "details", "detail", "content", "findings", "comment", "prompt", "context", "label", "options", "report"]);
/** Fields that name a file or directory: a secret path there is a floor deny. */
const PATH_FIELD = /^(?:path|paths|cwd|worktree|file|files|dir|dirs|directory|target|dest|destination|src|source|from|to|root|repo|output|outputPath|output_path|outputFile)$/i;

/** True when the parser reads a line as a command line that does not parse (an unbalanced quote) and holds no command. */
const unreadable = (segs: ShellSegment[]): boolean => segs.length === 0 || (segs.length === 1 && segs[0].opaque === "parse_error" && segs[0].program === "" && segs[0].argv.length === 0);

/**
 * The line numbers of a leaf that are here-document body or closing line, read from the parse of the whole leaf (the shell's own context: a `<<` in a quote opened on an
 * earlier line, in a comment or in `$((1<<2))` is none). Only when every body feeds `cat`/`tee` or a bare redirect (a body fed to a shell is run, so its lines stay),
 * and only a heredoc with a quoted tag (an unquoted body is always scanned: a shell may expand it);
 * a leaf that does not parse has none.
 */
function bodyLines(leaf: string, whole: ShellSegment[]): Set<number> {
  const out = new Set<number>();
  if (!dataBodies(whole)) return out;
  const count = (to: number): number => leaf.slice(0, to).split("\n").length - 1;
  for (const [start, end, data] of heredocSpans(leaf) ?? []) if (data) for (let n = count(start); n <= count(end); n++) out.add(n);
  return out;
}

/**
 * A string leaf of a non-shell payload field read as a command: each line is parsed (shellast.ts) and the raw-text and opaque-text floors run on the
 * parsed line (fieldLineFloors), nothing else; the body lines of a here-document (bodyLines) are not lines. A line the parser cannot read alone is not floored
 * (it is prose, or code in another language), and no segment floor (secret paths, policy files, config keys) runs here.
 * When the whole leaf parses and a line does not parse alone (a quote that closes on a later line), the whole leaf is scanned as one shell line too.
 * The verdict is the floor's: ask for main on a push, remote or git config word, a refusal for a child, a refusal for every other floor.
 */
function leafFloors(leaf: string, env: FloorEnv): FloorHit | null {
  const opts = { cwd: env.cwd, platform: env.platform };
  const whole = parseShell(leaf, opts);
  const body = bodyLines(leaf, whole);
  let found: FloorHit | null = null;
  let blind = false;
  const lines = leaf.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (body.has(i) || !lines[i].trim()) continue;
    const segs = parseShell(lines[i], opts);
    if (unreadable(segs)) {
      blind = blind || segs.length > 0;
      continue;
    }
    const h = fieldLineFloors(lines[i], segs, env);
    if (h?.kind === "deny") return h;
    found = strongerHit(found, h);
  }
  if (blind && !unreadable(whole)) {
    const h = fieldLineFloors(leaf, whole, env);
    if (h?.kind === "deny") return h;
    found = strongerHit(found, h);
  }
  return found;
}

/**
 * Floors on the fields of a structured payload: secretPath on path-like fields; with `raw`, the command floors (leafFloors) on every other string field except the
 * prose fields (own tools). Floors are permanent, so only free text is exempt, never a whole tool.
 */
function fieldFloors(v: unknown, key: string, env: FloorEnv, raw: boolean, depth = 0, read = false): FloorHit | null {
  if (raw && PROSE_FIELDS.has(key)) return null;
  if (typeof v === "string") {
    if (!v) return null;
    if (PATH_FIELD.test(key)) return secretPath(v, env, read);
    return raw ? leafFloors(v, env) : null;
  }
  let found: FloorHit | null = null;
  if (depth < 8 && v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      const h = fieldFloors(x, Array.isArray(v) ? key : k, env, raw, depth + 1, read);
      if (h?.kind === "deny") return h;
      found = strongerHit(found, h);
    }
  }
  return found;
}

/**
 * Floors for a tool that is neither shell nor path: structured path fields for prose tools, raw-text floors on the payload for the rest.
 * `codemode`: its `code` field is not word-matched (its other fields are); the script's tool calls are decided by the gate one by one (they
 * pass `tool_call` as nested calls of the pinned Pi range). `proseExempt`: leaves under a prose field are left out of the raw scan.
 */
function payloadFloors(tool: string, inp: Record<string, unknown>, env: FloorEnv, proseExempt = false): FloorHit | null {
  if (PROSE_TOOLS.has(tool)) {
    for (const k of STRUCTURED_PATH_KEYS) {
      const v = inp[k];
      const h = typeof v === "string" && v ? secretPath(v, env) : null;
      if (h) return h;
    }
    if (tool === "pr_create" && typeof inp.bodyFile === "string" && inp.bodyFile) {
      const h = secretPath(inp.bodyFile, env);
      if (h) return h;
    }
    // the upload paths of pr_create / pr_attach are structured fields: only their free text (title, body, caption) is exempt
    if (tool === "pr_create" || tool === "pr_attach") {
      for (const e of Array.isArray(inp.attach) ? inp.attach : []) {
        const v = typeof e === "string" ? e : e && typeof e === "object" ? (e as Record<string, unknown>).path : undefined;
        const h = typeof v === "string" && v ? secretPath(v, env) : null;
        if (h) return h;
      }
    }
    return null;
  }
  // each string leaf read as a command (leafFloors): prose and code that does not parse as a command line is not floored. Segment floors (secret paths)
  // stay with the inner calls of codemode, which the gate decides one by one.
  const pathHit = fieldFloors(inp, "", env, false);
  if (pathHit) return pathHit;
  // codemode: the `code` field is not word-matched; every other field keeps the raw floors
  const scanned = tool === "codemode" ? Object.fromEntries(Object.entries(inp).filter(([k]) => k !== "code")) : inp;
  let found: FloorHit | null = null;
  for (const leaf of stringLeaves(scanned, [], 0, proseExempt)) {
    const h = leafFloors(leaf, env);
    if (h?.kind === "deny") return h;
    found = strongerHit(found, h);
  }
  return found;
}

/**
 * A child's own scratch dir in both spellings (the launch binding's and its deepest-existing-ancestor realpath), resolved once when the roots are read:
 * a symlinked temp dir (macOS `/var` -> `/private/var`) makes a literal `cd /private/var/...` write-in. The literal spelling stays first (`$FOREMAN_SCRATCH`).
 * The fence compares the target's real spelling inside the same root (`rootHolds`), so a link out of the dir is still outside.
 */
function withRealScratch(roots: GateRoots | undefined): GateRoots | undefined {
  if (!roots?.child) return roots;
  const scratch = [...new Set(roots.scratch.flatMap((d) => [d, realDeep(d) ?? d]))];
  return scratch.length === roots.scratch.length ? roots : { ...roots, scratch };
}

/** What a gate evaluation found: the synchronous result, the dangerous-class entry when nothing decided, and the parse. */
export interface GateOutcome {
  /** floor / selfmod / rule / built-in decision; undefined = nothing decided (the dangerous class and the mode step follow). */
  result: GateResult;
  /** Set only when `result` is undefined (or a protected-target ask: the check runs first, then the judge for this danger), the gate has roots and the call falls into the dangerous class. */
  danger: DangerHit | null;
  /** The parse of a shell tool's line (the judge-first checks and the built-in allow read it). */
  segments?: ShellSegment[];
  /** Every judge-first label the line matched (tests and the log read them). */
  dangers?: string[];
}

const baseProg = (p: string): string => (p.split(/[\\/]/).pop() ?? p).toLowerCase().replace(/\.exe$/, "");

/** The catch-all label of `gate.unclassified: "judge"` (the text is the one the judge bench reads, judgebench.ts). */
const UNCLASSIFIED: DangerHit = { name: "danger-unclassified", reason: "the code could not classify this call" };

/** The name of the built-in allow of a plain download (`webReadAllow`, r79 Addendum S5). */
export const WEB_READ_RULE = "builtin-web-read";

/**
 * The gate's synchronous decision: parse -> floors (a deny blocks) -> selfmod -> protected targets -> the floor ask -> built-in allows -> the
 * judge-first list. The caller judges, asks or runs what is left.
 */
export function gateEvaluate(toolName: string, input: unknown, cwd: string, deps: GateDeps): GateOutcome {
  // each distinct path is looked up once for the whole call (a powershell line has one word per path; a shell line walks function bodies and the words behind an unknown program, which repeat the same paths)
  return withLookupCache(() => {
    psInput(input);
    return toolName === "powershell" ? powershellGate(input, cwd, deps) : gateRun(toolName, input, cwd, deps);
  });
}

const IEX_TEXT_LIMIT = 256;

/** A fixed PowerShell string meets the gate as a bare line. Walk the legacy, exact and comment texts in order, then the decoded texts, breadth first in each pass. */
function powershellGate(input: unknown, cwd: string, deps: GateDeps): GateOutcome {
  const tool = "powershell";
  const lineRun = (inp: unknown): GateOutcome => {
    const floors: LineFloorMemo = {};
    const full = gateRun(tool, inp, cwd, deps, true, floors), r = full.result;
    // A named ask can hide a stricter opaque protected match. Keep that match if the original words found it.
    const again = deps.protected?.length && r && "ask" in r && !r.match?.opaque && commandText(inp)?.includes("#");
    return again ? stricterOutcome(full, gateRun(tool, inp, cwd, deps, false, floors)) : full;
  };
  const outer = lineRun(input);
  if (outer.result && "block" in outer.result) return outer;
  try {
    const queue: { body: string; depth: number }[] = [];
    // Phase one can discover some deeper added texts before phase two starts. Hold them by depth until then.
    const exactQueue = Array.from({ length: MAX_DEPTH + 2 }, () => new Set<string>());
    // The texts found by skipping comments only get places left over by the exact reading.
    const behindQueue = exactQueue.map(() => new Set<string>());
    let into = exactQueue;
    const seen = new Set<string>();
    // Phase one's depth and legacy texts for each text it inspected; null when it dropped some of them at a bound.
    const read = new Map<string, { depth: number; legacy: Set<string> | null }>();
    let limited = false;
    // The texts of each inspected text with their doubled quotes decoded as PowerShell does, by the text of the call.
    const fixedTexts = new Map<string, Set<string>>();
    const enqueue = (inp: Record<string, unknown>, depth: number, exact = false): Set<string> | null => {
      const line = expandedCommand(tool, inp, deps.roots?.(cwd), deps.env(cwd).platform);
      if (line === null) return new Set();
      const { legacy, added, behind, fixed } = iexTexts(line);
      fixedTexts.set(commandText(inp) ?? line, fixed);
      let whole: Set<string> | null = legacy;
      for (const body of legacy) {
        if (exact) {
          into[depth].add(body);
          continue;
        }
        if (seen.has(body)) continue;
        if (depth > MAX_DEPTH || queue.length >= IEX_TEXT_LIMIT) {
          limited = true;
          whole = null;
          break;
        }
        seen.add(body);
        queue.push({ body, depth });
      }
      for (const body of added) into[depth].add(body);
      for (const body of behind) behindQueue[depth].add(body);
      return whole;
    };
    let strictest = outer;
    const merge = (next: GateOutcome): void => {
      const winner = stricterOutcome(strictest, next);
      const r = winner.result;
      const danger = !r || ("ask" in r && r.cause === "protected") ? strictest.danger ?? next.danger : null;
      const labels = danger ? [...new Set([...(strictest.dangers ?? []), ...(next.dangers ?? [])])] : [];
      strictest = { result: r, danger, ...(outer.segments ? { segments: outer.segments } : {}), ...(labels.length ? { dangers: labels } : {}) };
    };
    const inspect = (body: string, depth: number, exact = false): boolean => {
      const inp = { command: body };
      const next = lineRun(inp);
      merge(next);
      if (next.result && "block" in next.result) return true;
      const legacy = enqueue(inp, depth + 1, exact);
      if (!exact) read.set(body, { depth, legacy });
      return false;
    };
    const noteLimit = (): void => {
      const danger = { name: "danger-delete-unknown-target", reason: "This PowerShell call has too many fixed texts or nests them too deeply for the gate to read them all." };
      merge({ result: undefined, danger, dangers: [danger.name] });
    };
    enqueue((input && typeof input === "object" ? input : {}) as Record<string, unknown>, 1);
    for (const { body, depth } of queue) if (inspect(body, depth)) return strictest;
    if (limited) noteLimit();
    // Phase two skips a text only when phase one read it and all its nested texts at the same or a smaller depth.
    const done = new Map<string, boolean>();
    const complete = (body: string): boolean => {
      const legacy = read.get(body)?.legacy;
      if (!done.has(body)) done.set(body, Boolean(legacy && [...legacy].every(complete)));
      return done.get(body)!;
    };
    const exactSeen = new Map<string, number>();
    let exactCount = 0;
    for (into of [exactQueue, behindQueue]) walk: for (const [depth, bodies] of into.entries()) for (const body of bodies) {
      const first = read.get(body), at = exactSeen.get(body);
      if ((at !== undefined && at <= depth) || (first && first.depth <= depth && complete(body))) continue;
      const known = first !== undefined || at !== undefined;
      if (depth > MAX_DEPTH || (!known && exactCount >= IEX_TEXT_LIMIT)) {
        noteLimit();
        break walk;
      }
      exactSeen.set(body, depth);
      // Keep the verdict of an earlier inspection; revisit its nested texts without spending a place.
      if (known) enqueue({ command: body }, depth + 1, true);
      else {
        exactCount++;
        if (inspect(body, depth, true)) return strictest;
      }
    }
    // Phase three follows the decoded texts only, from the call itself, and inspects those no phase read, with places of its own.
    let level = fixedTexts.get(commandText(input) ?? "") ?? new Set<string>();
    const followed = new Set<string>();
    let fixedCount = 0;
    for (let depth = 1; level.size > 0; depth++) {
      const next = new Set<string>();
      for (const body of level) {
        if (followed.has(body)) continue;
        followed.add(body);
        // A text an earlier phase read takes no place and is followed below the depth bound too.
        if (!fixedTexts.has(body)) {
          if (depth > MAX_DEPTH || fixedCount >= IEX_TEXT_LIMIT) {
            noteLimit();
            return strictest;
          }
          fixedCount++;
          if (inspect(body, depth, true)) return strictest;
        }
        for (const inner of fixedTexts.get(body) ?? []) next.add(inner);
      }
      level = next;
    }
    return strictest;
  } catch (e) {
    return gateError(e);
  }
}

/** The line floors do not depend on the path words, so both calls from lineRun share their answer. */
type LineFloorMemo = { hit?: FloorHit | null };

function gateRun(toolName: string, input: unknown, cwd: string, deps: GateDeps, comments = true, floors: LineFloorMemo = {}): GateOutcome {
  try {
    const inp = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
    const env = deps.env(cwd);
    const platform = env.platform ?? process.platform;
    const readTools = deps.readTools;
    const rootsBase = withRealScratch(deps.roots?.(cwd));
    const roots = rootsBase && readTools ? { ...rootsBase, readTools } : rootsBase;
    const facts = deps.facts ?? gitFacts;
    const home = env.home ?? os.homedir();
    const rules0 = deps.rules ?? { env: { cwd, home, platform, checkout: cwd } };
    const rules = readTools ? { env: { ...rules0.env, readTools } } : rules0;
    const effectCtx0 = roots ? effectCtxOf({ roots, platform, cwd }) : undefined;
    const callCtx = (segments?: ShellSegment[]) => ({ cwd, home, platform, ...(segments ? { segments } : {}), ...(readTools ? { readTools } : {}) });
    const decided = (result: GateResult): GateOutcome => ({ result, danger: null });
    /** The install-root ask, the protected check, a pending floor ask, then the built-in allow `builtin`. A judge-first floor hit allows nothing. */
    // set by the path and shell branches below before `ruled` runs: the ask of a write into an install or package root
    let installAsk: GateResult;
    // The protected check sees the spelling as written and the normalized candidates; the built-in allow sees only `call`.
    const ruled = (call: RuleCall, pending: FloorHit | null, builtin: (unit: number) => string | null, segments?: ShellSegment[], protectedCalls = [call]): GateResult => {
      // before the protected check, the built-in allows and the judge-first list: nothing there clears it
      if (installAsk) return installAsk;
      if ((!pending || pending.kind === "judge") && deps.protected?.length) {
        const m = protectedCalls.map((c) => matchProtected(c, segments, deps.protected ?? [], { ...rules.env, ec: effectCtx0 })).find((x) => x);
        if (m) {
          const ids = m.entries.map((e) => e.id).join(",");
          return { ask: true, rule: `protected:${ids}`, reason: `the call touches protected target ${m.entries.map((e) => `${e.id} (${e.kind} ${e.glob})`).join(", ")}`, cause: "protected", match: m };
        }
      }
      if (pending?.kind === "judge") return undefined;
      if (pending) return askFromFloor(pending);
      const rule = builtinAllow(call, builtin);
      return rule !== null ? { allow: true, rule, layer: "default" } : undefined;
    };

    const cmd = expandedCommand(toolName, inp, roots, env.platform);
    if (cmd !== null) {
      // a child's $FOREMAN_SCRATCH and $FOREMAN_OUT are its own dirs (set in its process env); without the binding the variables would make every write there opaque
      const scratchVar = roots?.child && roots.scratch[0] ? { env: { FOREMAN_SCRATCH: roots.scratch[0], ...(roots.out ? { FOREMAN_OUT: roots.out } : {}) } } : {};
      const parsed = toolName === "powershell" ? [powershellSegment(cwd)] : parseShell(cmd, { cwd, platform: env.platform, ...scratchVar });
      // a powershell line: its words go to the write-target checks below, the secret-path and policy-file floors first (a floor deny of the line itself wins)
      const psPhysical: PhysicalPsWord[] | undefined = toolName === "powershell" ? [] : undefined;
      const psText = psPhysical ? psWords(cmd, cwd, home, platform, undefined, psPhysical, comments) : null;
      const psSeg = psText ? powershellWordSegment(psText, cwd) : null;
      const psWrites = psText && psPhysical?.length ? powershellWordSegment([...psText, ...new Set(psPhysical.map((w) => w.path))], cwd) : psSeg;
      const lineHit = floors.hit === undefined ? (floors.hit = lineFloors(cmd, parsed, env)) : floors.hit;
      const wordHit = psSeg ? segmentFloors(psSeg, env, [psSeg]) : null;
      const h = lineHit?.kind === "deny" ? lineHit : wordHit?.kind === "deny" ? wordHit
        : (psSeg && psPhysical?.length ? physicalPolicyFloors(psPhysical, [psSeg], env) : null) ?? strongerHit(lineHit, wordHit);
      // A8: the floors read the line as written; a grep/rg whose only unknown words are quoted pattern or option values is a read from here on
      const segs = parsed.map(relaxPatternWords);
      // a line that does not parse: the statements before the error run, so the write checks below also read them (the judge never clears what a floor refuses)
      const before = toolName === "powershell" ? [] : parsedPrefixes(cmd, parsed, { cwd, platform: env.platform, ...scratchVar });
      const fsegs = before.length ? [...before.flatMap((b) => b.parsed.map(relaxPatternWords)), ...segs] : segs;
      if (h && h.kind === "deny") return decided(blocked(h, toolName));
      if (!roots) return decided(h ? askFromFloor(h) : undefined);
      // the words of a powershell line are write targets for the self-modification rules and the protected folders (`.git`); no word earns an allow
      const sm = selfmodResult(shellSelfmod(psWrites ? [psWrites] : fsegs, cwd, roots, platform), roots.child);
      if (sm) return decided(sm);
      const dctx = { roots, facts, platform, cwd, floor: env, lineSegments: segs.length };
      if (roots.child) {
        // a powershell child: only its words inside a `.git` get the child deny set (what a bash write there gets: child-write-outside); the other words stay free
        const gitWords = psWrites ? psWrites.redirects.filter((r) => r.target.split(/[\\/]+/).some((s) => segmentAlias(platform, ".git", s))) : [];
        const cd = psWrites ? (gitWords.length ? childDenied(toolName, inp, [powershellWordSegment(gitWords.map((r) => r.target), cwd)], cmd, dctx) : undefined) : childDenied(toolName, inp, fsegs, cmd, dctx);
        if (cd) return decided(cd);
      }
      const ec = effectCtxOf(dctx);
      if (psWrites) {
        // the words as write targets (the own worktree is exempt inside installRootWrite): main is asked, a child is refused (its bash line meets child-write-outside first)
        const ask = installRootWrite(toolName, inp, [psWrites], cmd, dctx);
        installAsk = ask && "ask" in ask && roots.child ? { block: true, rule: ask.rule, layer: "floor", reason: `pi-foreman: denied for child sessions (${ask.rule}): ${ask.reason}. Report what you need to the foreman and continue with what you can.` } : ask;
      } else installAsk = installRootWrite(toolName, inp, fsegs, cmd, dctx);
      const web = webReadAllow(toolName, inp, { cwd, scratch: roots.scratch, ...(roots.child && roots.out ? { out: roots.out } : {}), platform });
      const builtin = (i: number, opaque = false): string | null => {
        const s = segs[i];
        if (!s || toolName === "powershell") return null;
        // an opaque unit (a leading `~` / `$HOME`) gets only the public-key rule, and only when it is a verified read (pubKeyReadWords); the rule comes before the default read allow so a public key read keeps its trace
        const bn = boundNames(cmd);
        const pubs = pubKeyReadWords([s], env, bn.any ? new Set(["HOME", "USERPROFILE"]) : bn.names);
        if (pubs.size > 0 && s.argv.every((w) => w.startsWith("-") || pubs.has(w) || w === "/dev/null" || (s.program === "ssh-keygen" && /^(?:md5|sha256)$/.test(w))) && s.redirects.every((x) => x.op === "dup" || x.op === "<" || x.target === "/dev/null")) return PUBKEY_READ_RULE;
        // a plain glob of a read program is no opaque unit (fastallow.ts readGlobSegment)
        // `powershell -NoProfile -Command Get-Volume` and the few listed forms only read (fastallow.ts psSkipOnlyOk): checked before the opaque guard, like the glob
        if (opaque && psSkipOnlyOk(s, (p) => secretPath(p, env, true) !== null || (!/^[A-Za-z]:/.test(p) && secretPath(path.resolve(cwd, p.replace(/\\/g, "/")), env, true) !== null))) return "default-skip";
        const r = opaque && !readGlobSegment(s) ? null : segmentDefault(s, cmd, dctx, ec);
        if (r !== null) return r;
        if (opaque) return null;
        return web.candidate && web.ok && (baseProg(s.program) === "curl" || baseProg(s.program) === "wget") ? WEB_READ_RULE : null;
      };
      const result = ruled(ruleCallOf(toolName, inp, callCtx(segs)), h, builtin, fsegs);
      const dcall = { tool: toolName, input: inp, segments: segs, text: cmd };
      const denv = { roots, platform, cwd, facts, floor: env };
      // a protected ask carries the line's judge-first danger too: after the protected check allows, the same line still meets the main judge (index.ts), so the fixed limits hold on a protected host
      if (result && !("ask" in result && result.cause === "protected")) return { result, danger: null, segments: segs };
      const hits = JUDGE_FIRST.filter((r) => r.test(dcall, denv));
      const floorDanger = dangerOfFloor(h);
      const danger: DangerHit | null = floorDanger ?? (hits.length ? { name: hits[0].name, reason: hits[0].reasonOf?.(dcall, denv) ?? hits[0].reason } : null);
      const labels = [...new Set([...(floorDanger ? [floorDanger.name, ...(h?.also ?? [])] : []), ...hits.map((r) => r.name)])];
      // gate.unclassified = judge: nothing above named the line and no built-in allow covered it (`ruled` returned nothing)
      // a shell call the `auto` work folders relax (a write into one of the session's own folders) is decided by that rule, not unclassified
      if (!result && !danger && deps.unclassified === "judge" && toolName !== "powershell" && !folderOwnsUnclassified(dcall, denv)) return { result: undefined, danger: UNCLASSIFIED, segments: segs, dangers: [UNCLASSIFIED.name] };
      return { result, danger, segments: segs, ...(labels.length ? { dangers: labels } : {}) };
    }
    const readField = readFieldOf(readTools, toolName);
    if (PATH_TOOLS.has(toolName) || readField !== undefined) {
      // `write` is literal; the other Pi file tools can use any of their fallback spellings. Do not select one based on the filesystem here.
      const literal = PI_FILE_TOOLS.has(toolName) ? toolPathInput(inp, cwd, home, platform) : inp;
      const candidates = PI_FILE_TOOLS.has(toolName) && toolName !== "write" && typeof inp.path === "string" ? toolPathCandidates(inp.path, cwd, home, platform) : [];
      if (literal === null || candidates === null) return decided({ block: true, rule: "tool-path-unreadable", layer: "floor", reason: `pi-foreman: the path of this ${toolName} call cannot be read the way the tool reads it (a malformed file:// link), so the call is denied.` });
      const inputs = [literal, ...candidates.slice(1).map((candidate) => ({ ...literal, path: candidate }))];
      const calls = inputs.map((input) => ruleCallOf(toolName, input, callCtx()));
      const raw = literal === inp ? undefined : ruleCallOf(toolName, inp, callCtx());
      // A protected check must see all matching entries, not only the first matching fallback spelling.
      const protectedCalls = calls.length > 1 ? [{ ...calls[0], paths: [...calls.flatMap((call) => call.paths ?? []), ...(raw?.paths ?? [])] }] : raw ? [calls[0], raw] : calls;
      // a mapped tool keeps the payload floors on every other path field (arrays included); `pattern`/`patterns` stay search patterns
      const readOnly = readField !== undefined || READ_PATH_TOOLS.has(toolName);
      // Keep the original fragment for repeat counting, but don't treat a literal leading @ as a shell upload operand.
      const floorInput = literal !== inp && typeof inp.path === "string" && inp.path.startsWith("@") ? { ...inp, path: literal.path } : inp;
      const rawFloor = pathFloors(floorInput, env, toolName, readField, readOnly);
      if (rawFloor?.kind === "deny") return decided(blocked(rawFloor, toolName));
      const evaluatePath = (nin: Record<string, unknown>, call: RuleCall): GateOutcome => {
        const ph = nin === inp ? rawFloor : pathFloors(nin, env, toolName, readField, readOnly);
        const fh = readField !== undefined && ph?.kind !== "deny" ? fieldFloors(nin, "", env, false, 0, true) : null;
        const h = fh?.kind === "deny" ? fh : (ph ?? fh);
        if (h?.kind === "deny") return decided(blocked(h, toolName));
        const hs = strongerHit(h, scanToolFloor(toolName, nin, cwd, env));
        if (!roots) return decided(hs ? askFromFloor(hs) : undefined);
        const sm = selfmodResult(pathSelfmod(toolName, nin, cwd, roots, platform), roots.child);
        if (sm) return decided(sm);
        if (roots.child) {
          const cd = childDenied(toolName, nin, undefined, null, { roots, facts, platform, cwd });
          if (cd) return decided(cd);
        }
        installAsk = installRootWrite(toolName, nin, undefined, null, { roots, facts, platform, cwd });
        const pv = pathDecide(toolName, nin, cwd, roots, platform);
        const result = ruled(call, hs, () => (pv ? pv.rule : readOnly && !pathWords(nin).some((w) => !sshPublicKey(w, env)) && pathWords(nin).length > 0 ? PUBKEY_READ_RULE : null), undefined, protectedCalls);
        if (result) return decided(result);
        return judgeFirstResult(hs, { tool: toolName, input: nin }, { roots, platform, cwd, facts });
      };
      let strictest = evaluatePath(inputs[0], calls[0]);
      for (let i = 1; i < inputs.length; i++) {
        if (strictest.result && "block" in strictest.result) break;
        const next = evaluatePath(inputs[i], calls[i]);
        strictest = stricterOutcome(strictest, next);
      }
      return strictest;
    }
    // own tools carry free text (ledger notes, plans) that may quote a floor pattern: only their prose fields skip the floors
    const proseExempt = PROSE_FIELD_TOOLS.has(toolName) || NOTE_TOOLS.has(toolName) || (deps.noteTools?.includes(toolName) ?? false);
    const hit = OWN_TOOLS.has(toolName) ? fieldFloors(inp, "", env, true) : payloadFloors(toolName, inp, env, proseExempt);
    // a foreman_report is never held for the judge: its fields quote what the agent saw (a push or config line); a deny floor and the protected check still apply
    const ph = toolName === REPORT_TOOL && hit?.kind === "judge" ? null : hit;
    if (ph && ph.kind === "deny") return decided(blocked(ph, toolName));
    if (!roots) return decided(ph ? askFromFloor(ph) : undefined);
    if (roots.child) {
      const cd = childDenied(toolName, inp, undefined, null, { roots, facts, platform, cwd });
      if (cd) return decided(cd);
    }
    const web = toolName === "fetch" ? webReadAllow(toolName, inp, { cwd, scratch: roots.scratch, platform }) : null;
    const builtinRule = toolDefault(toolName, inp, { child: roots.child, roots, cwd, platform }) ?? (web && web.candidate && web.ok ? WEB_READ_RULE : undefined);
    const result = ruled(ruleCallOf(toolName, inp, callCtx()), ph, () => builtinRule ?? null);
    if (result) return decided(result);
    return judgeFirstResult(ph, { tool: toolName, input: inp }, { roots, platform, cwd, facts });
  } catch (e) {
    return gateError(e);
  }
}

function gateError(e: unknown): GateOutcome {
  if (e instanceof PsNestingError) return { result: { block: true, rule: "ps-nesting", layer: "floor", reason: `pi-foreman: ${e.message}.` }, danger: null };
  return { result: { block: true, rule: "gate-error", layer: "floor", reason: `pi-foreman: the permission gate failed (${e instanceof Error ? e.message : String(e)}), so the call is denied. Report this to the user.` }, danger: null };
}

/** The undecided result of a path or payload call: the floor danger first, else the first judge-first match; `dangers` carries every label (floor name, its `also`, each judge-first match) like the bash path. */
function judgeFirstResult(h: FloorHit | null | undefined, call: Parameters<typeof dangerMatch>[0], denv: Parameters<typeof dangerMatch>[1]): GateOutcome {
  const hits = JUDGE_FIRST.filter((r) => r.test(call, denv));
  const floorDanger = dangerOfFloor(h);
  const danger: DangerHit | null = floorDanger ?? (hits.length ? { name: hits[0].name, reason: hits[0].reasonOf?.(call, denv) ?? hits[0].reason } : null);
  const labels = [...new Set([...(floorDanger ? [floorDanger.name, ...(h?.also ?? [])] : []), ...hits.map((r) => r.name)])];
  return { result: undefined, danger, ...(labels.length ? { dangers: labels } : {}) };
}

/** Opaque protected matches refuse without asking; readable ones can clear without an owner ask. On a tie keep the earlier verdict. */
function stricterOutcome(first: GateOutcome, next: GateOutcome): GateOutcome {
  const rank = ({ result, danger }: GateOutcome): number => {
    if (!result) return danger ? 2 : 1;
    if ("block" in result) return 6;
    if ("ask" in result) return result.cause === "protected" ? (result.match?.opaque ? 5 : 3) : 4;
    return 0;
  };
  return rank(next) > rank(first) ? next : first;
}

/** Pi's own file tools (the `path` field follows pathnorm.ts). */
const PI_FILE_TOOLS = new Set(["read", "write", "edit", "ls", "grep", "find"]);

/** `inp` with each path field replaced by the absolute path the tool acts on; null when one cannot be read the way Pi reads it (a malformed `file://`). */
function toolPathInput(inp: Record<string, unknown>, cwd: string, home: string, platform: string): Record<string, unknown> | null {
  const out = { ...inp };
  for (const k of PATH_KEYS) {
    if (typeof inp[k] !== "string") continue;
    const p = toolPath(inp[k] as string, cwd, home, platform);
    if (p === null) return null;
    out[k] = p;
  }
  return out;
}

/** The path words of a path-tool input: the keys `pathFloors` reads for a path (PATH_KEYS). */
const pathWords = (inp: Record<string, unknown>): string[] => PATH_KEYS.map((k) => inp[k]).filter((v): v is string => typeof v === "string");

/** The result of `gateEvaluate` alone (floors, selfmod, rules, built-in allows). */
export function gateDecide(toolName: string, input: unknown, cwd: string, deps: GateDeps): GateResult {
  return gateEvaluate(toolName, input, cwd, deps).result;
}

// ------------------------------------------------------------------ git lookups

const GIT_TIMEOUT_MS = 3000;

/** Trimmed stdout of a git question, or null on any failure. */
function gitOut(cwd: string, ask: (cwd: string, timeout: number) => gitask.GitAnswer): string | null {
  try {
    const r = ask(cwd, GIT_TIMEOUT_MS);
    return r.ok ? r.out.trim() : null;
  } catch {
    return null;
  }
}

const currentBranch = (cwd: string): string | null => gitOut(cwd, gitask.branchSync) || null;
const remoteHead = (cwd: string): string | null => gitOut(cwd, gitask.remoteHead)?.replace(/^origin\//, "") || null;

/** The linked worktrees of the repo (`git worktree list --porcelain` without its first block, the main checkout): path and checked-out branch (null when detached). */
export function linkedWorktrees(cwd: string): { path: string; branch: string | null }[] {
  const blocks = (gitOut(cwd, gitask.worktrees) ?? "").split(/\n\s*\n/).slice(1);
  return blocks.flatMap((b) => {
    const p = /^worktree (.+)$/m.exec(b);
    if (!p) return [];
    const m = /^branch refs\/heads\/(.+)$/m.exec(b);
    return [{ path: p[1], branch: m ? m[1] : null }];
  });
}

/** The real git lookups for the push and switch defaults. `protectedBranches` joins the config list in index.ts. */
export const gitFacts: GitFacts = {
  currentBranch,
  protectedBranches: (cwd) => ["main", "master", ...(remoteHead(cwd) ? [remoteHead(cwd) as string] : [])],
  pushConfigured: (cwd) => {
    try {
      const r = gitask.pushConfig(cwd, GIT_TIMEOUT_MS);
      return r.ok ? r.out.trim() !== "" : r.status !== 1; // exit 1 = no such key; any other failure counts as configured (fail closed)
    } catch (e) {
      return (e as { status?: number }).status !== 1;
    }
  },
  ownBranches: (cwd) => {
    // every linked worktree (made by `git worktree add`); index.ts narrows it to the session's own
    return linkedWorktrees(cwd).flatMap((w) => (w.branch !== null ? [w.branch] : []));
  },
  hasUpstream: (cwd) => gitOut(cwd, gitask.upstreamNameSync) !== null,
};

/** Git facts for a classifier request: branch, default branch (`origin/HEAD`), HEAD, MERGE_HEAD and remote names (null / empty when git cannot say). */
export function reviewGitFacts(cwd: string): { branch: string | null; defaultBranch: string | null; head: string | null; mergeHead: string | null; remotes: string[] } {
  return {
    branch: currentBranch(cwd),
    defaultBranch: remoteHead(cwd),
    head: gitOut(cwd, gitask.head) || null,
    mergeHead: gitOut(cwd, gitask.mergeHead) || null,
    remotes: (gitOut(cwd, gitask.remoteNames) ?? "").split("\n").filter(Boolean),
  };
}

/** The default floor environment: process facts and git lookups. index.ts passes richer roots when it wires the session in. */
export function baseFloorEnv(cwd: string, extra: Partial<FloorEnv> = {}): FloorEnv {
  return { cwd, home: os.homedir(), platform: process.platform, writeRoots: [cwd, os.tmpdir(), "/tmp"], currentBranch, remoteHead, ...extra };
}

/** The refusal text of a judge answer that is no clear and no owner: why, the judge's reason and the way out. */
export function judgeRefusalText(cause: string, judgeReason: string): string {
  const why = cause === "model" ? "the permission judge refused it" : cause === "timeout" ? "the permission judge did not answer in time" : cause === "invalid_verdict" ? "the permission judge's answer could not be read" : cause === "no_model" ? "no permission judge model is configured" : "the permission judge failed";
  if (cause === "no_model") {
    const way = "Nobody is asked. No call on the judge-first list can run until the session has a working review model";
    const report = "Report it to the foreman or the user.";
    // callModel's not-found detail names the configured model; the other no_model detail means no review model is set at all
    const missing = /^classifier model \S+ not found$/.exec(judgeReason);
    if (missing) return `pi-foreman: refused: no permission judge model: the configured model ${judgeReason.slice("classifier model ".length, -" not found".length)} was not found in the model registry. ${way}: fix the model id in providers.<p>.roles.review.model in foreman.json and restart the session (the config is read at session start), or switch back to a provider that has a working one. ${report}`;
    // noModelDetail (classifier.ts) names the provider: "... for provider <name>: it has no review model ..."
    const prov = /for provider (\S+?): /.exec(judgeReason)?.[1];
    return `pi-foreman: refused: no permission judge model: no review role model is set for ${prov ? `provider ${prov}` : "the current provider"}, so there is no permission judge. ${way}: set providers.<p>.roles.review.model in foreman.json and restart the session (the config is read at session start), or switch back to a provider that has one. ${report}`;
  }
  return `pi-foreman: refused: ${why}${judgeReason ? `: ${judgeReason}` : "."} Nobody is asked. Rewrite the call (split it, use a tool, use paths the gate can read) or report it to the foreman.`;
}
