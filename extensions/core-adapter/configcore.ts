// Core of the TypeScript twin of scripts/foreman_config.py, read-only part (step 08 of the ts move): the layer rules (what the project and session layers may not
// loosen), the schema subset validator, the deep merge, the tool-pack helpers, the workspace key. Same texts, same order, same Python quirks as the script;
// the loader (`load_config`), the role resolution and the CLI are in configload.ts and foreman-config-cli.ts. File access only through the `ConfigCtx` (the
// port's `io`). Temporary migration code (removed with foreman_config.py).
//
// Exports (step 10 imports them): sanitizeKey, deriveKey, workspaceKey, validateSchema, semanticIssues, deepMerge, projectApply (the layer-merge entry),
// restrictLayer, dropLoosening, dropInvalidSafety, workspaceRoot, scratchDirParts, scratchDirEscape, fixMalformedCeremony, warnRemovedCompaction,
// fixBridgeTtl, dropRemovedReviewerKeys, withReviewTools, withWorkTools, withGitPack, withPrPack, roleAllowlist, withToolSearch, capThinking; the constants
// CHILD_ROLES, SESSION_FOREMAN, CHILD_DENIED_TOOLS, THINKING, TIGHTEN, PASS_THROUGH, LOOSEN_ONLY, IGNORED_KEYS, LAYER_TIGHTEN, LAYER_MINIMUM, LAYER_CAP,
// LAYER_FLOOR, FOREMAN_EDITS, TIERS, REQUIRED_STEPS, GATE_LAYER_KEYS, ROLE_RULES, REVIEW_TOOL, WORK_TOOL, GIT_PACK_TOOLS, PR_READ_TOOLS, PR_ROLE_TOOLS,
// BRIDGE_TTL_VALUES, BRIDGE_TTL_DEFAULTS, PR_HOST_KEYS, PR_PLACEHOLDERS; types ConfigCtx, Issue; class ConfigError.
// Not ported here (reached only by other subcommands or by the adapter): generate_subagents, apply_preset and their helpers, cache_policy, warm_policy,
// derived_bridge_ttl, the lock and atomic-write helpers, role_file_prompt, the skill helpers (see the report of the step).
import type { FileRoot } from "./paritykit.ts";
import { PY_SPACE_CLASS, PyUncaught, pyIntOfDigits, pyLen, pyRepr, pyStrip } from "./pytext.ts";
import { ValueError, pyEq, pyFormatG, pyIn, pyStr, pyTruthy, pyValueRepr } from "./pyjson.ts";
import { pyShlexSplit } from "./pyshlex.ts";
import { norm as pyNorm, ntpath, pyPathFor } from "./pynorm.ts";
import {
  clone, cmpCodePoints, get, isDict, isInt, isList, isNum, items, lexistsStrictP, mapGet, ntUnplaced, orDict, orGet, pathlibFor, pyJoin, realpathP, realpathStrictP, typeName,
  type D, type V,
} from "./configvalue.ts";

export type { D, V };

/** What the program needs from the outside: the file root, the env, the cwd (what `os.getcwd()` answers), the platform and the package root (`ROOT`). */
export interface ConfigCtx {
  fs: FileRoot;
  env: Record<string, string>;
  cwd: string;
  /** `sys.platform` (default `process.platform`). */
  platform: string;
  /** `ROOT` of the script: the directory holding `config/foreman.defaults.json` and `config/foreman.schema.json` (already a real path). */
  root: string;
}

export class ConfigError extends Error {}

export const CHILD_ROLES = ["explorer", "builder", "reviewer"];
export const SESSION_FOREMAN = "session-foreman";
export const CHILD_DENIED_TOOLS = ["intercom", "pr_create", "pr_attach", "pr_watch", "pr_unwatch", "pr_follow", "foreman_reports"];
export const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Rule names of the safety table. */
export const TIGHTEN: Record<string, string> = {
  [JSON.stringify(["review", "required"])]: "true_only",
  [JSON.stringify(["requiredChildExtensions"])]: "union",
  [JSON.stringify(["git", "protectedBranches"])]: "union",
  [JSON.stringify(["ops", "copyMaxBytes"])]: "lower_only",
  [JSON.stringify(["scripts", "silentFixLines"])]: "lower_only",
};
export const PASS_THROUGH = [["git", "commit"], ["children", "mayPush"]];
export const LOOSEN_ONLY = [["subagents", "allowWorkflow"]];

type Row = [string[], string];
const r = (keys: string, why: string): Row => [keys.split("."), why];

export const IGNORED_KEYS: Row[] = [
  r("profile", "the setup profile is recorded in the user or overlay config"),
  r("permissions.profile", "it picks the permissions profile (r79 item 8): user or overlay config only"),
  r("paths.hubWorkflow", "it loosens: it makes dirs outside the worktree readable; user or overlay config only"),
  r("bridge.isolateClaudeConfig", "it loosens the host config isolation"),
  r("bridge.promptCacheTtl", "the bridge cache TTL comes from the user or overlay config"),
  r("providers.*.review", "it loosens: a review model approves asks"),
  r("providers.*.roles.review", "it loosens: the gate's review model approves asks; user or overlay config only"),
  r("roles.review", "it loosens: the gate's review model approves asks; user or overlay config only"),
  r("providers.*.cache.ttlSeconds", "the cache policy comes from the user or overlay config"),
  r("providers.*.cache.keepalive.intervalSeconds", "the cache policy comes from the user or overlay config"),
  r("providers.*.cache.warmCompact", "the cache policy comes from the user or overlay config"),
  r("providers.*.cache.byModel", "the cache policy comes from the user or overlay config"),
  r("providers.*.roles.*.idle", "the idle model is picked in the user or overlay config"),
  r("presence.command", "SECURITY: it runs a program; user or overlay config only"),
  r("python.path", "it chooses the executable that runs every guard"),
  r("python.*", "interpreter settings come from the user or overlay config"),
  r("roles.*.launch", "the launch mode comes from the user or overlay config"),
  r("roles.*.file", "a role file replaces the prompt: user or overlay config only"),
  r("roles.*.mcp", "an MCP server runs a command: user or overlay config only"),
  r("mcp.directProviders", "the providers that get MCP tools declared up front come from the user or overlay config"),
  r("mcp.directMaxTools", "the cap of MCP tools declared up front comes from the user or overlay config"),
  r("roles.*.skills", "the skills a role gets come from the user or overlay config"),
  r("providers.*.roles.*.strong", "the strong model is picked in the user or overlay config"),
  r("tools.prHost", "the PR host program comes from the user or overlay config"),
  r("tools.prGithubHosts", "the GitHub hosts of the PR tracker come from the user or overlay config"),
  r("tools.prReadyLabel", "the label the harness writes to the PR host comes from the user or overlay config"),
  r("tools.prSources", "PR sources run programs: user or overlay config only"),
  r("tools.prWake", "the wake rules for PR watches come from the user or overlay config"),
  r("tools.prPhases", "the PR phase rules (and the merge label the harness writes to the PR host) come from the user or overlay config"),
  r("skills.visible", "it hides every other skill: user or overlay config only"),
  r("pages.server.port", "the page server's port comes from the user or overlay config"),
  r("pages.server.bind", "the page server's bind address comes from the user or overlay config"),
  r("pages.server.baseUrl", "the base URL of served page links comes from the user or overlay config"),
  r("pages.share.masterName", "the main agent's name on the share page comes from the user or overlay config"),
  r("pages.share.port", "the share server's port comes from the user or overlay config"),
  r("pages.share.host", "the host name of share links and of the share certificate comes from the user or overlay config"),
  r("sidebar.strip", "the status strip (its usage sources run programs) comes from the user or overlay config"),
  r("sidebar.watch", "the watch window (its sources run programs) comes from the user or overlay config"),
  r("radar.openPrs", "the open PRs source (a GitHub search through gh) comes from the user or overlay config"),
  r("sync.repos", "the repository list comes from the user or overlay config"),
  r("retro.workspaceKey", "the workspace key comes from the user or overlay config"),
  r("close.worktreeDir", "the worktree convention comes from the user or overlay config"),
  r("close.childWaitMs", "the child close wait comes from the user or overlay config"),
  r("sessions.machines", "the machines a session may open on over hc come from the user or overlay config"),
  r("sessions.backend", "where a local session opens comes from the user or overlay config"),
  r("sessions.hc", "the herdr-core session options come from the user or overlay config"),
  r("sessions.remote", "the fetch timeout of a remote child's notice file comes from the user or overlay config"),
  r("sessions.blockedNoticeSeconds", "when a parent is told its child waits on the owner or for its answer comes from the user or overlay config"),
  r("sessions.worktree", "the branch prefix of a session's own worktree comes from the user or overlay config"),
  r("ceremony.checkpoint", "the checkpoint mode (human only; parent is refused) comes from the user or overlay config"),
  r("ceremony.highStakes", "retired high-stakes bounds come from the user or overlay config"),
  r("ceremony.reviewByOccasion", "the per-occasion reviewer thinking comes from the user or overlay config"),
  r("resources.sampleSeconds", "the sampling interval comes from the user or overlay config"),
  r("ladder.strongAbove", "the ladder and the child rank policy come from the user or overlay config"),
  r("ladder.childMaxTurns", "the ladder and the child rank policy come from the user or overlay config"),
  r("ladder.childPolicy", "the ladder and the child rank policy come from the user or overlay config"),
  r("ladder.rolePolicy", "the ladder and the child rank policy come from the user or overlay config"),
  r("ladder.maxTurns", "the ladder and the child rank policy come from the user or overlay config"),
  r("ladder.contextCap", "the ladder and the child rank policy come from the user or overlay config"),
  r("ladder.research", "the fact-critical research rung comes from the user or overlay config"),
  r("ladder.reviewPanel", "the review panel's models come from the user or overlay config"),
  r("ladder.sizing", "the launch sizing rules come from the user or overlay config"),
  r("providers.*.ranks", "model ranks decide which children may launch: user or overlay config only"),
  r("providers.*.modelDataFrom", "it decides the reserve setup writes: user or overlay config only"),
  r("providers.*.strongAbove", "the ladder comes from the user or overlay config"),
  r("providers.*.childMaxTurns", "the ladder comes from the user or overlay config"),
  r("roles.*.strongAbove", "the ladder comes from the user or overlay config"),
  r("roles.*.childMaxTurns", "the ladder comes from the user or overlay config"),
];

export const FOREMAN_EDITS = ["readonly", "scratchpad", "bounded"];
type Rule = string | ["ordered", string[]];
const t = (keys: string, rule: Rule): [string[], Rule] => [keys.split("."), rule];

export const LAYER_TIGHTEN: [string[], Rule][] = [
  t("providers.*.strongOnRevision", "false_only"),
  t("providers.*.cache.keepalive.enabled", "false_only"),
  t("providers.*.cache.keepalive.windowMinutes", "lower_only"),
  t("providers.*.cache.keepalive.budgetShare", "lower_only_number"),
  t("providers.*.cache.keepalive.awayTicks", "lower_only"),
  t("providers.*.cache.keepalive.selfWarmWindowMinutes", "lower_only"),
  t("providers.*.cache.keepalive.compactMinTokens", "higher_only"),
  t("providers.*.cache.keepalive.whileWaiting", "false_only"),
  t("providers.*.cache.keepalive.beyondPiCap", "false_only"),
  t("providers.*.cache.keepalive.children", "false_only"),
  t("presence.enabled", "true_only"),
  t("presence.awayAfterMinutes", "lower_only"),
  t("ladder.strongOnRevision", "false_only"),
  t("ladder.equalOnStrongRisk", "false_only"),
  t("ladder.idleDownshift.enabled", "false_only"),
  t("ladder.idleDownshift.causes", "intersect"),
  t("roles.*.strongOnRevision", "false_only"),
  t("ceremony.requireTriage", "true_only"),
  t("ceremony.reviewBeforePr", "true_only"),
  t("ceremony.foremanEdits", ["ordered", FOREMAN_EDITS]),
  t("ceremony.foremanReads.*.*", "lower_only"),
  t("ceremony.childReads.*.*", "lower_only"),
  t("ceremony.childTimeoutSeconds", "lower_only"),
  t("ceremony.launchTimeoutCapMinutes", "lower_only"),
  t("ceremony.budgetUsd", "lower_only_number"),
  t("ceremony.launchWait", ["ordered", ["block", "detach"]]),
  t("ceremony.dedupeNotify", "true_only"),
  t("ceremony.reviewGate", ["ordered", ["pass", "verdict"]]),
  t("ceremony.ledgerHelper", ["ordered", ["off", "bash", "tool"]]),
  t("ceremony.reviewPerRevision", "true_only"),
  t("ceremony.required.*", "union"),
  t("ceremony.planReview.*", "true_only"),
  t("roles.*.timeoutMinutes", "lower_only"),
  t("pages.server.enabled", "false_only"),
  t("intercom.allowRemote", "false_only"),
  t("intercom.allowOpenPane", "false_only"),
  t("wait.ci", "false_only"),
  t("close.from", "intersect"),
  t("close.autoClean", "false_only"),
  t("compaction.maxTokens", "lower_only"),
  t("wait.maxSeconds", "lower_only"),
  t("wait.maxActive", "lower_only"),
  t("wait.maxTimers", "lower_only"),
  t("resources.maxLoadPerCore", "lower_only_number"),
  t("resources.minFreeMemMB", "higher_only"),
  t("resources.minFreeDiskGB", "higher_only_number"),
  t("childMaxThinking", ["ordered", THINKING]),
  t("tools.git", "false_only"),
  t("tools.pr", "false_only"),
  t("tools.deferred", "union"),
  t("skills.hidden", "union"),
  t("gate.tmpAccess", "false_only"),
  t("gate.judgeReads", "false_only"),
  t("gate.reviewTimeoutMs", "lower_only"),
  t("gate.childAsk", ["ordered", ["deny", "parent"]]),
  t("gate.protected.check", ["ordered", ["ask", "read-only", "model"]]),
];
export const GATE_LAYER_KEYS = ["tmpAccess", "judgeReads", "askTimeoutMs", "reviewTimeoutMs", "childAsk", "readClear", "readonlyClear", "protected"];
export const LAYER_MINIMUM: Record<string, number> = {
  reviewTimeoutMs: 100, timeoutMinutes: 1, maxTokens: 50000, maxSeconds: 1, maxActive: 1, maxTimers: 1, foremanReads: 1,
  windowMinutes: 1, childTimeoutSeconds: 1, launchTimeoutCapMinutes: 1, budgetUsd: 0.01, maxLoadPerCore: 0.01, selfWarmWindowMinutes: 1, awayAfterMinutes: 1,
};
export const LAYER_CAP: Record<string, number> = { windowMinutes: 45, launchTimeoutCapMinutes: 120, budgetShare: 0.5, awayTicks: 0, selfWarmWindowMinutes: 180, awayAfterMinutes: 11 };
export const LAYER_FLOOR: Record<string, number> = { compactMinTokens: 100000 };
export const BRIDGE_TTL_VALUES = ["1h", "5m", "inherit"];
export const BRIDGE_TTL_DEFAULTS: Record<string, string> = { main: "1h", subagent: "5m" };
export const TIERS = ["trivial", "standard", "heavy"];
export const REQUIRED_STEPS = ["builder", "reviewer"];
export const ROLE_RULES: [string, string][] = [["tools", "intersect"], ["searchable", "intersect"]];
export const REMOVED_COMPACTION_KEYS = ["priceTiers", "threshold"];

const own = (o: Record<string, number>, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const num = (v: V): number => (typeof v === "bigint" ? Number(v) : (v as number));

// ---------------------------------------------------------------------------------------------------------------------------------- small helpers

/** `a < b` for the numbers of a config (int or float; NaN is false). The Python compares int and float exactly, as JavaScript does for bigint and number. */
const lt = (a: bigint | number, b: bigint | number): boolean => a < b;
const gt = (a: bigint | number, b: bigint | number): boolean => a > b;

/** `os.path.abspath(p)` of the ctx. */
export const abspath = (ctx: ConfigCtx, p: string): string => pyPathFor(ctx.platform).abspath(p, ctx.cwd);

/** `os.path.realpath(p)` of the ctx (see `realpathP`). */
export const realpath = (ctx: ConfigCtx, p: string): string => realpathP(ctx.fs, p, (x) => abspath(ctx, x), ctx.platform);

/** `realpath` of the ctx, or null when the file root refuses the path (outside it, or a link with a non-UTF-8 target): the callers take the stricter outcome. */
const realpathOrRefused = (ctx: ConfigCtx, p: string): string | null => realpathStrictP(ctx.fs, p, (x) => abspath(ctx, x), ctx.platform);

function nonDictCache(node: D, name: string, path: string[], who: string, warnings: string[]): boolean {
  if (isDict(node.get(name)) || path.length < 3 || path[0] !== "providers" || path[2] !== "cache") return false;
  node.delete(name);
  warnings.push(`${who} ${path.join(".")} ignored: expected an object`);
  return true;
}

export function warnRemovedCompaction(name: string, data: V, warnings: string[]): void {
  const comp = isDict(data) ? (data.get("compaction") ?? null) : null;
  const found = REMOVED_COMPACTION_KEYS.filter((k) => isDict(comp) && comp.has(k));
  for (const k of found) (comp as D).delete(k);
  if (found.length > 0) {
    warnings.push(`${name} config: ${found.map((k) => `compaction.${k}`).join(", ")} removed in r52; \`foreman setup\` writes Pi's compaction.modelOverrides; see docs/cache.md`);
  }
}

export function fixBridgeTtl(name: string, data: V, warnings: string[]): void {
  const bridge = isDict(data) ? (data.get("bridge") ?? null) : null;
  if (!isDict(bridge) || !bridge.has("promptCacheTtl")) return;
  const val = bridge.get("promptCacheTtl")!;
  if (!isDict(val)) {
    bridge.delete("promptCacheTtl");
    warnings.push(`${name} bridge.promptCacheTtl ignored: not an object with main and subagent; using the defaults`);
    return;
  }
  for (const kind of ["main", "subagent"]) {
    const v = val.get(kind);
    if (v !== undefined && !(typeof v === "string" && BRIDGE_TTL_VALUES.includes(v))) {
      val.delete(kind);
      warnings.push(`${name} bridge.promptCacheTtl.${kind} ignored: use 1h, 5m or inherit; using ${BRIDGE_TTL_DEFAULTS[kind]}`);
    }
  }
}

export function dropRemovedReviewerKeys(name: string, data: D, warnings: string[]): void {
  const remove = (node: V, key: string, path: string): void => {
    if (isDict(node) && node.delete(key)) warnings.push(`${name} ${path} removed`);
  };
  const ladder = get(data, "ladder");
  remove(mapGet(ladder, "reviewerClimb"), "securityRung", "ladder.reviewerClimb.securityRung");
  remove(ladder, "reviewerClimb", "ladder.reviewerClimb");
  const ceremony = get(data, "ceremony");
  remove(ceremony, "reviewModel", "ceremony.reviewModel");
  remove(mapGet(ceremony, "highStakes"), "model", "ceremony.highStakes.model");
  const occasions = mapGet(ceremony, "reviewByOccasion");
  if (isDict(occasions)) for (const [k, v] of occasions) remove(v, "model", `ceremony.reviewByOccasion.${k}.model`);
  const providers = get(data, "providers");
  if (isDict(providers)) for (const [p, entry] of providers) {
    remove(mapGet(mapGet(entry, "roles"), "reviewer"), "strong", `providers.${p}.roles.reviewer.strong`);
  }
}

function dropPattern(node: V, keys: string[], done: string[], who: string, why: string, warnings: string[]): void {
  if (!isDict(node)) return;
  for (const name of keys[0] === "*" ? [...node.keys()] : [keys[0]!]) {
    if (!node.has(name)) continue;
    const path = [...done, name];
    if (keys.length === 1) {
      node.delete(name);
      warnings.push(`${who} ${path.join(".")} ignored: the ${who} may not set this key (${why})`);
    } else if (!nonDictCache(node, name, path, who, warnings)) dropPattern(node.get(name)!, keys.slice(1), path, who, why, warnings);
  }
}

function tightenPattern(node: V, base: V, keys: string[], rule: Rule, done: string[], who: string, warnings: string[], minimum: number): void {
  if (!isDict(node)) return;
  for (const name of keys[0] === "*" ? [...node.keys()] : [keys[0]!]) {
    if (!node.has(name)) continue;
    const path = [...done, name];
    const have: V = isDict(base) ? (base.get(name) ?? null) : null;
    if (keys.length > 1) {
      if (!nonDictCache(node, name, path, who, warnings)) tightenPattern(node.get(name)!, have, keys.slice(1), rule, path, who, warnings, minimum);
      continue;
    }
    const val = node.get(name)!;
    const label = `${who} ${path.join(".")}`;
    let why: string;
    if (Array.isArray(rule)) {
      const order = rule[1];
      if (!pyIn(val, order)) why = `not one of ${order.join(", ")}`;
      else if (pyIn(have, order) && order.findIndex((o) => pyEq(o, val)) > order.findIndex((o) => pyEq(o, have))) why = "it would loosen the policy";
      else continue;
    } else if (rule === "false_only" || rule === "true_only") {
      const want = rule === "true_only";
      if (typeof val !== "boolean") why = "not a boolean";
      else if (val !== want && have !== val) why = "it would loosen the policy";
      else continue;
    } else if (rule === "union") {
      if (!isList(val) || !isList(have)) {
        node.delete(name);
        warnings.push(`${label} ignored: the ${who} can only add entries`);
        return;
      }
      const removed = have.filter((x) => !pyIn(x, val));
      if (removed.length > 0) warnings.push(`${label}: entries not removed: ${removed.map(pyStr).join(", ")}`);
      node.set(name, [...have, ...val.filter((x) => !pyIn(x, have))]);
      continue;
    } else if (rule === "intersect") {
      if (!isList(val) || !isList(have)) {
        node.delete(name);
        warnings.push(`${label} ignored: the ${who} can only narrow it`);
        return;
      }
      const dropped = val.filter((x) => !pyIn(x, have));
      if (dropped.length > 0) warnings.push(`${label}: entries not extended: ${dropped.map(pyStr).join(", ")}`);
      node.set(name, have.filter((x) => pyIn(x, val)));
      continue;
    } else if (rule === "higher_only" || rule === "higher_only_number") {
      const isnum = (v: V): v is bigint | number => (rule === "higher_only_number" ? isNum(v) : isInt(v));
      if (!isnum(val)) why = rule === "higher_only_number" ? "not a number" : "not an integer";
      else if (lt(val, 0)) why = "below the minimum 0";
      else if (isnum(have) && lt(val, have)) why = "it would loosen the policy";
      else if (!isnum(have) && own(LAYER_FLOOR, name) && lt(val, LAYER_FLOOR[name]!)) why = `below the default ${pyFormatG(LAYER_FLOOR[name]!)}`;
      else continue;
    } else {
      const isnum = (v: V): v is bigint | number => (rule === "lower_only_number" ? isNum(v) : isInt(v));
      if (!isnum(val)) why = rule === "lower_only_number" ? "not a number" : "not an integer";
      else if (lt(val, minimum)) why = `below the minimum ${pyFormatG(minimum)}`;
      else if (isnum(have) && gt(val, have)) why = "it would loosen the policy";
      else if (!isnum(have) && own(LAYER_CAP, name) && gt(val, LAYER_CAP[name]!)) why = `above the default ${pyFormatG(LAYER_CAP[name]!)}`;
      else continue;
    }
    node.delete(name);
    warnings.push(`${label} ignored: ${why}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------- workspace and scratch dir

/** The nearest directory at or above project_dir holding `.git` (symlinks resolved), else project_dir. */
export function workspaceRoot(ctx: ConfigCtx, projectDir: string): string {
  // A refused path (a link with a non-UTF-8 target) is an error, never a wider or different root: the Python resolves the link, this port cannot.
  const refused = (): never => {
    throw new ConfigError(`cannot resolve the workspace root of ${projectDir}: the path is outside the file root, or a symbolic link on it has a target that is not valid UTF-8 or leaves the file root`);
  };
  const real = realpathOrRefused(ctx, projectDir);
  if (real === null) return refused();
  const pl = pathlibFor(ctx.platform);
  const start = pl.join(real);
  for (const d of [start, ...pl.parents(start)]) {
    // a path the file root cannot place has nothing in it to find (the root would answer for the cwd drive's path it moves it to)
    if (ctx.platform === "win32" && ntUnplaced(pl.join(d, ".git"), (x) => abspath(ctx, x)) !== null) continue;
    const git = lexistsStrictP(ctx.fs, pl.join(d, ".git"));
    if (git === null) return refused();
    if (git) return d;
  }
  return start;
}

/** ceremony.scratchDir -> its path parts, or a string naming why it is invalid. */
export function scratchDirParts(ctx: ConfigCtx, val: V): string[] | string {
  if (typeof val !== "string" || pyStrip(val) === "") return "not a non-empty string";
  if (val.startsWith("/") || val.startsWith("\\") || /^[A-Za-z]:/.test(val) || pyPathFor(ctx.platform).isabs(val)) return "absolute paths are not allowed";
  const parts = val.split(/[\\/]+/).filter((p) => p !== "" && p !== ".");
  if (parts.includes("..")) return "'..' is not allowed";
  if (parts.length === 0) return "it must not be the workspace root";
  return parts;
}

/** Why ceremony.scratchDir resolves outside the workspace (symlinks), or null. */
export function scratchDirEscape(ctx: ConfigCtx, val: V, projectDir: string): string | null {
  const parts = scratchDirParts(ctx, val);
  if (typeof parts === "string") return parts;
  const root = workspaceRoot(ctx, projectDir);
  const real = realpathOrRefused(ctx, pyPathFor(ctx.platform).join(root, ...parts));
  if (real === null) return "it must resolve inside the workspace and not to its root"; // a refused link counts as an escape
  const pl = pathlibFor(ctx.platform);
  const target = pl.join(real);
  if (pl.same(target, root) || !pl.parents(target).some((x) => pl.same(x, root))) return "it must resolve inside the workspace and not to its root";
  const fold = ctx.platform === "darwin" || ctx.platform === "win32" ? (s: string): string => s.toLowerCase() : (s: string): string => s;
  if (fold(target) !== fold(pl.join(root, ...parts))) return "it must not pass through a symlink";
  return null;
}

/** A malformed ceremony.foremanEdits / scratchDir in one layer -> config error, L1 default (in place). */
export function fixMalformedCeremony(ctx: ConfigCtx, name: string, data: D, l1: D, errors: string[]): void {
  const cer = data.get("ceremony");
  if (!isDict(cer)) return;
  const defaults = pyTruthy(l1.get("ceremony") ?? null) ? l1.get("ceremony")! : new Map();
  if (cer.has("foremanEdits") && !pyIn(cer.get("foremanEdits")!, FOREMAN_EDITS)) {
    errors.push(`${name} ceremony.foremanEdits ${pyValueRepr(cer.get("foremanEdits")!)} invalid: not one of ${FOREMAN_EDITS.join(", ")}; using ${pyStr(get(defaults, "foremanEdits"))}`);
    cer.set("foremanEdits", get(defaults, "foremanEdits"));
  }
  if (cer.has("scratchDir")) {
    const why = scratchDirParts(ctx, cer.get("scratchDir")!);
    if (typeof why === "string") {
      errors.push(`${name} ceremony.scratchDir ${pyValueRepr(cer.get("scratchDir")!)} invalid: ${why}; using ${pyStr(get(defaults, "scratchDir"))}`);
      cer.set("scratchDir", get(defaults, "scratchDir"));
    }
  }
}

/** `base.get(...)` of a layer base that is no dict (only a caller outside the loader can pass one): the AttributeError of Python. */
function needGet(base: V): asserts base is D {
  if (!isDict(base)) throw new PyUncaught("AttributeError", `'${typeName(base)}' object has no attribute 'get'`);
}

function restrictCeremony(ctx: ConfigCtx, base: D, proj: D, who: string, warnings: string[]): void {
  if (!proj.has("ceremony")) return;
  const cer = proj.get("ceremony")!;
  if (!isDict(cer)) {
    proj.delete("ceremony");
    warnings.push(`${who} ceremony ignored: not an object`);
    return;
  }
  needGet(base);
  const have: D = isDict(base.get("ceremony")) ? (base.get("ceremony") as D) : new Map();
  for (const key of ["required", "foremanReads"]) {
    if (cer.has(key) && !isDict(cer.get(key)!)) {
      cer.delete(key);
      warnings.push(`${who} ceremony.${key} ignored: not an object`);
    }
  }
  const reads = cer.get("foremanReads");
  if (pyTruthy(reads ?? null)) {
    for (const [phase, val] of items(reads)) {
      if (!isDict(val)) {
        (cer.get("foremanReads") as D).delete(phase);
        warnings.push(`${who} ceremony.foremanReads.${phase} ignored: not an object`);
      }
    }
  }
  const required = cer.get("required");
  if (pyTruthy(required ?? null)) {
    for (const [tier, steps] of items(required)) {
      if (!isList(steps)) continue;
      const bad = steps.filter((x) => !pyIn(x, REQUIRED_STEPS));
      if (bad.length > 0) {
        warnings.push(`${who} ceremony.required.${tier}: unknown steps dropped: ${bad.map(pyStr).join(", ")}`);
        (cer.get("required") as D).set(tier, steps.filter((x) => pyIn(x, REQUIRED_STEPS)));
      }
    }
  }
  if (cer.has("heavySignals")) {
    const want = cer.get("heavySignals")!;
    const keptRaw = have.get("heavySignals") ?? null;
    const kept: string[] = isList(keptRaw) ? (keptRaw.filter((x) => typeof x === "string") as string[]) : [];
    if (!isList(want) || !want.every((x) => typeof x === "string")) {
      cer.delete("heavySignals");
      warnings.push(`${who} ceremony.heavySignals ignored: not a list of strings`);
    } else {
      const removed = kept.filter((x) => !want.includes(x));
      if (removed.length > 0) warnings.push(`${who} ceremony.heavySignals: entries not removed: ${removed.join(", ")}`);
      cer.set("heavySignals", [...kept, ...(want as string[]).filter((x) => !kept.includes(x))]);
    }
  }
  if (cer.has("default")) {
    const val = cer.get("default")!;
    const prev = have.get("default") ?? null;
    let why: string | null;
    if (!pyIn(val, TIERS)) why = "not a tier";
    else if (pyIn(prev, TIERS) && TIERS.findIndex((x) => pyEq(x, val)) < TIERS.findIndex((x) => pyEq(x, prev))) why = "it would lower the tier";
    else why = null;
    if (why) {
      cer.delete("default");
      warnings.push(`${who} ceremony.default ignored: ${why}`);
    }
  }
  if (cer.has("scratchDir")) {
    const val = scratchDirParts(ctx, cer.get("scratchDir")!);
    const prev = scratchDirParts(ctx, have.get("scratchDir") ?? null);
    let why: string | null;
    if (typeof val === "string") why = val;
    else if (typeof prev !== "string" && JSON.stringify(val.slice(0, prev.length)) !== JSON.stringify(prev)) {
      why = `it may only narrow the folder to a subfolder of ${pyStr(have.get("scratchDir") ?? null)}`;
    } else why = null;
    if (why) {
      cer.delete("scratchDir");
      warnings.push(`${who} ceremony.scratchDir ignored: ${why}`);
    }
  }
}

/** Drop or narrow, in place, the non-safety keys the project or session layer may not loosen. */
export function restrictLayer(ctx: ConfigCtx, base: D, proj: D, who: string, warnings: string[], projectDir: string): void {
  restrictCeremony(ctx, base, proj, who, warnings);
  const gate = proj.get("gate");
  if (gate !== undefined && gate !== null && !isDict(gate)) {
    proj.delete("gate");
    warnings.push(`${who} gate ignored: not an object`);
  } else if (isDict(gate)) {
    for (const name of [...gate.keys()]) {
      if (!GATE_LAYER_KEYS.includes(name)) {
        gate.delete(name);
        warnings.push(`${who} gate.${name} ignored: the ${who} may only tighten gate.${GATE_LAYER_KEYS.join(", gate.")} (user or overlay config sets the rest)`);
      }
    }
  }
  for (const [keys, why] of IGNORED_KEYS) dropPattern(proj, keys, [], who, why, warnings);
  if (who === "project") dropPattern(proj, ["providers", "*", "roles", "reviewer", "model"], [], who, "the reviewer model comes from the owner config", warnings);
  for (const [keys, rule] of LAYER_TIGHTEN) {
    const k = keys.find((x) => own(LAYER_MINIMUM, x));
    tightenPattern(proj, base, keys, rule, [], who, warnings, k === undefined ? 0 : LAYER_MINIMUM[k]!);
  }
  const roles = proj.get("roles") ?? null;
  needGet(base);
  const baseRoles: V = isDict(base.get("roles")) ? base.get("roles")! : new Map();
  if (isDict(roles)) {
    for (const rid of [...roles.keys()]) {
      if (!(baseRoles as D).has(rid)) {
        roles.delete(rid);
        warnings.push(`${who} roles.${rid} ignored: the ${who} may not add a role`);
        continue;
      }
      const entry = roles.get(rid)!;
      for (const [key, rule] of ROLE_RULES) {
        if (rule !== "intersect" || !isDict(entry) || !entry.has(key)) continue;
        const have = orGet((baseRoles as D).get(rid) ?? null, key);
        const want = entry.get(key)!;
        if (!isList(want) || !isList(have)) {
          entry.delete(key);
          warnings.push(`${who} roles.${rid}.${key} ignored: the ${who} can only narrow it`);
          continue;
        }
        const dropped = want.filter((x) => !pyIn(x, have));
        if (dropped.length > 0) warnings.push(`${who} roles.${rid}.${key}: entries not extended: ${dropped.map(pyStr).join(", ")}`);
        entry.set(key, have.filter((x) => pyIn(x, want)));
      }
      const baseEntryRaw = (baseRoles as D).get(rid) ?? null;
      const baseEntry: V = pyTruthy(baseEntryRaw) ? baseEntryRaw : new Map();
      if (isDict(entry) && isList(entry.get("tools") ?? null) && isList(get(baseEntry, "tools"))) {
        const baseTools = get(baseEntry, "tools") as V[];
        const mine = entry.get("tools") as V[];
        const dropped = baseTools.filter((x) => !pyIn(x, mine));
        const source = entry.has("searchable") ? entry.get("searchable")! : get(baseEntry, "searchable");
        if (dropped.length > 0 && isList(source) && source.some((x) => pyIn(x, dropped))) entry.set("searchable", source.filter((x) => !pyIn(x, dropped)));
      }
    }
  }
  const codemodeOffOnly = (entry: V, label: string): void => {
    if (isDict(entry) && entry.has("codemode") && entry.get("codemode") !== false) {
      entry.delete("codemode");
      warnings.push(`${who} ${label}.codemode ignored: the ${who} may only set false (it adds a tool)`);
    }
  };
  if (isDict(roles)) for (const [rid, entry] of items(roles)) codemodeOffOnly(entry, `roles.${rid}`);
  const providers = proj.get("providers");
  if (isDict(providers)) {
    for (const [pname_, pentry] of items(providers)) {
      const proles = isDict(pentry) ? (pentry.get("roles") ?? null) : null;
      if (!isDict(proles)) continue;
      for (const rid of [...proles.keys()]) {
        const label = `providers.${pname_}.roles.${rid}`;
        if (!(baseRoles as D).has(rid)) {
          proles.delete(rid);
          warnings.push(`${who} ${label} ignored: no such role after the user and overlay config`);
        } else codemodeOffOnly(proles.get(rid)!, label);
      }
    }
  }
  const trace = proj.get("trace") ?? null;
  if (isDict(trace) && typeof trace.get("dir") === "string") {
    const root = workspaceRoot(ctx, projectDir);
    const real = realpathOrRefused(ctx, pyPathFor(ctx.platform).join(projectDir, trace.get("dir") as string));
    const pl = pathlibFor(ctx.platform);
    const target = pl.join(real ?? "/");
    if (real === null || (!pl.same(target, root) && !pl.parents(target).some((x) => pl.same(x, root)))) { // a refused link counts as an escape
      trace.delete("dir");
      warnings.push(`${who} trace.dir ignored: it must resolve inside the workspace`);
    } else if (pl.partsBelow(target, root).some((part) => part.toLowerCase() === ".git" || part.toLowerCase() === ".pi")) {
      trace.delete("dir");
      warnings.push(`${who} trace.dir ignored: it must not be inside a .git or .pi directory`);
    }
  }
}

/** Remove LOOSEN_ONLY keys from a layer dict in place, with a warning each. */
export function dropLoosening(data: D, layer: string, warnings: string[]): void {
  for (const keys of LOOSEN_ONLY) {
    let cur: V = data.get("safety") ?? null;
    for (const k of keys.slice(0, -1)) cur = isDict(cur) ? (cur.get(k) ?? null) : null;
    if (isDict(cur) && cur.has(keys[keys.length - 1]!)) {
      cur.delete(keys[keys.length - 1]!);
      warnings.push(`${layer} safety.${keys.join(".")} ignored: a loosening key, set it in the user or overlay config`);
    }
  }
}

/** `deep_merge(base, over)`: objects merge, lists and scalars are replaced; roles.<x>.denyTools only grows. */
export function deepMerge(base: V, over: V): V {
  if (isDict(base) && isDict(over)) {
    const out: D = new Map(base);
    for (const [k, v] of over) {
      const b = base.get(k);
      if (k === "denyTools" && isList(b ?? null) && isList(v)) {
        out.set(k, [...(b as V[]), ...v.filter((x) => !pyIn(x, b as V[]))]);
        continue;
      }
      out.set(k, b !== undefined ? deepMerge(b, v) : clone(v));
    }
    return out;
  }
  return clone(over);
}

// ---------------------------------------------------------------------------------------------------------------------------------- validation

export type Issue = [kind: "error" | "warning", path: string, message: string];

/** `_end_anchored`: a trailing `$` (not escaped) is read as the end of the string. */
function endAnchored(pattern: string): string {
  const body = pattern.slice(0, -1);
  const slashes = pattern.length - body.replace(/\\+$/, "").length - 1;
  return pattern.endsWith("$") && slashes % 2 === 0 ? `${body}\\Z` : pattern;
}

const SPACE = PY_SPACE_CLASS;
const regexCache = new Map<string, RegExp>();

/** Python `re` syntax for the JavaScript engine (u flag): `.` without newline, `\d \s \w` of str patterns, `\Z`, `$`, `\A`. Constructs outside this subset are not translated. */
function translate(pattern: string): string {
  let out = "";
  let inClass = false;
  const cs = Array.from(pattern);
  for (let i = 0; i < cs.length; i++) {
    const c = cs[i]!;
    if (c === "\\" && i + 1 < cs.length) {
      const n = cs[++i]!;
      if (inClass) {
        if (n === "d") out += "\\p{Nd}";
        else if (n === "s") out += SPACE;
        else if (n === "w") out += "\\p{L}\\p{N}_";
        else out += `\\${n}`;
      } else if (n === "d") out += "\\p{Nd}";
      else if (n === "D") out += "\\P{Nd}";
      else if (n === "s") out += `[${SPACE}]`;
      else if (n === "S") out += `[^${SPACE}]`;
      else if (n === "w") out += "[\\p{L}\\p{N}_]";
      else if (n === "W") out += "[^\\p{L}\\p{N}_]";
      else if (n === "Z") out += "(?![\\s\\S])";
      else if (n === "A") out += "^";
      else out += `\\${n}`;
    } else if (inClass) {
      if (c === "]") inClass = false;
      out += c;
    } else if (c === "[") {
      inClass = true;
      out += c;
      if (cs[i + 1] === "^") out += cs[++i]!;
      if (cs[i + 1] === "]") out += `\\${cs[++i]!}`;
    } else if (c === ".") out += "[^\\n]";
    else if (c === "$") out += "(?=\\n?(?![\\s\\S]))";
    else out += c;
  }
  return out;
}

/** `re.search(pattern, value)` for a pattern of the schema; a pattern the engine cannot compile ends the program like Python's `re.error`. */
function reSearch(pattern: string, value: string): boolean {
  let re = regexCache.get(pattern);
  if (!re) {
    try {
      re = new RegExp(translate(pattern), "u");
    } catch (e) {
      throw new PyUncaught("re.PatternError", (e as Error).message);
    }
    regexCache.set(pattern, re);
  }
  return re.test(value);
}

const TYPES: Record<string, (v: V) => boolean> = {
  string: (v) => typeof v === "string",
  integer: (v) => typeof v === "bigint",
  number: (v) => typeof v === "bigint" || typeof v === "number",
  boolean: (v) => typeof v === "boolean",
  array: (v) => Array.isArray(v),
  object: (v) => v instanceof Map,
  null: (v) => v === null,
};

/** `_TYPES[x]`: KeyError for an unknown name, TypeError for an unhashable one. */
function typeCheck(x: V): (v: V) => boolean {
  if (Array.isArray(x) || x instanceof Map) throw new PyUncaught("TypeError", `unhashable type: '${typeName(x)}'`);
  if (typeof x === "string" && own2(TYPES, x)) return TYPES[x]!;
  throw new PyUncaught("KeyError", pyValueRepr(x));
}
const own2 = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

function cmpFail(op: string, a: V, b: V): PyUncaught {
  return new PyUncaught("TypeError", `'${op}' not supported between instances of '${typeName(a)}' and '${typeName(b)}'`);
}

/** Append (kind, path, message) to issues: the subset of JSON Schema the script supports. */
export function validateSchema(value: V, schema: V, path: string, issues: Issue[]): void {
  const label = path || "<root>";
  const tt = get(schema, "type");
  if (tt !== null) {
    const types: V[] = isList(tt) ? tt : [tt];
    if (!types.some((x) => typeCheck(x)(value))) {
      issues.push(["error", path, `${label}: expected ${pyJoin("/", types)}`]);
      return;
    }
  }
  if ((schema as D).has("enum")) {
    const en = (schema as D).get("enum")!;
    if (!isList(en)) throw new PyUncaught("TypeError", `argument of type '${typeName(en)}' is not iterable`);
    if (!pyIn(value, en)) {
      issues.push(["error", path, `${label}: must be one of ${en.map(pyStr).join(", ")}`]);
      return;
    }
  }
  if (typeof value === "string" && (schema as D).has("pattern")) {
    const pat = (schema as D).get("pattern")!;
    if (typeof pat !== "string") throw new PyUncaught("TypeError", `first argument must be string or compiled pattern`);
    if (!reSearch(endAnchored(pat), value)) {
      issues.push(["error", path, `${label}: ${pyRepr(value)} does not match pattern ${pat}`]);
      return;
    }
  }
  if (isNum(value)) {
    const s = schema as D;
    const cmp = (key: string, op: string, bad: (a: bigint | number, b: bigint | number) => boolean, text: string): void => {
      if (!s.has(key)) return;
      const lim = s.get(key)!;
      if (!isNum(lim)) throw cmpFail(op, value, lim);
      if (bad(value, lim)) issues.push(["error", path, `${label}: ${text} ${pyStr(lim)}`]);
    };
    cmp("minimum", "<", (a, b) => a < b, "below minimum");
    cmp("exclusiveMinimum", "<=", (a, b) => a <= b, "must be above");
    cmp("maximum", ">", (a, b) => a > b, "above maximum");
  }
  if (isDict(value)) {
    const props = get(schema, "properties", new Map());
    const addl = get(schema, "additionalProperties", true);
    for (const req of pyListOf(get(schema, "required", []))) {
      if (Array.isArray(req) || req instanceof Map) throw new PyUncaught("TypeError", `unhashable type: '${typeName(req)}'`);
      if (typeof req !== "string" || !value.has(req)) issues.push(["error", path, `${label}: missing required key ${pyStr(req)}`]);
    }
    for (const [k, v] of value) {
      const sub = path ? `${path}.${k}` : k;
      if (isDict(props) && props.has(k)) validateSchema(v, props.get(k)!, sub, issues);
      else if (addl === false) issues.push(["warning", sub, `unknown key ${sub}`]);
      else if (isDict(addl)) validateSchema(v, addl, sub, issues);
    }
  }
  const itemsSchema = get(schema, "items");
  if (isList(value) && isDict(itemsSchema)) {
    for (let i = 0; i < value.length; i++) validateSchema(value[i]!, itemsSchema, `${path}[${i}]`, issues);
  }
}

const pyListOf = (v: V): V[] => {
  if (Array.isArray(v)) return v;
  if (typeof v === "string") return Array.from(v);
  if (v instanceof Map) return [...v.keys()];
  throw new PyUncaught("TypeError", `'${typeName(v)}' object is not iterable`);
};

export function semanticIssues(cfg: D): Issue[] {
  const issues: Issue[] = [];
  const providers = get(cfg, "providers");
  if (isDict(providers)) for (const [p, entry] of providers) {
    const model = mapGet(mapGet(mapGet(entry, "roles"), "reviewer"), "model");
    const key = `providers.${p}.roles.reviewer.model`;
    if (isList(model) && (model.length === 0 || model.some((x) => typeof x === "string" && pyStrip(x) === ""))) {
      issues.push(["error", key, `${key}: expected a non-empty list of non-empty model strings`]);
    }
  }
  const dn = get(cfg, "displayNames");
  const presets = get(cfg, "displayPresets");
  if (typeof dn === "string" && isDict(presets) && !presets.has(dn)) issues.push(["error", "displayNames", `displayNames: unknown preset ${dn}`]);
  issues.push(...prHostIssues(orGet(get(cfg, "tools"), "prHost")));
  issues.push(...prGithubHostsIssues(orGet(get(cfg, "tools"), "prGithubHosts")));
  issues.push(...mcpDenyIssues(cfg));
  const sessions = get(cfg, "sessions");
  issues.push(...machineIssues(isDict(sessions) ? get(sessions, "machines") : null));
  return issues;
}

const MACHINE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function machineIssues(machines: V): Issue[] {
  const out: Issue[] = [];
  for (const k of isDict(machines) ? machines.keys() : []) {
    if (!MACHINE_NAME_RE.test(k)) {
      out.push(["error", `sessions.machines.${k}`, `sessions.machines: ${pyRepr(k)} is not a valid machine name (A-Z a-z 0-9 . _ -, at most 64, starting with a letter or digit)`]);
    }
  }
  return out;
}

export function mcpDenyIssues(cfg: D): Issue[] {
  const issues: Issue[] = [];
  for (const [rid, role] of items(orDict(get(cfg, "roles")))) {
    const names = isDict(role) ? get(role, "mcp") : null;
    if (!isList(names) || names.length === 0) continue;
    if (rid === "foreman" || rid === SESSION_FOREMAN) {
      const path = `roles.${rid}.mcp`;
      issues.push(["error", path, `${path}: only child roles take mcp; the main session already loads every enabled server in mcp.json`]);
    }
  }
  return issues;
}

export const PR_HOST_KEYS = ["create", "status", "checks", "comments", "find", "search"];
export const PR_PLACEHOLDERS = ["{repo}", "{number}", "{since}", "{base}", "{head}", "{title}", "{bodyFile}", "{draft}", "{host}", "{mode}", "{author}", "{state}"];
const GITHUB_HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*(?::[0-9]{1,5})?$/;

export function prGithubHostsIssues(hosts: V): Issue[] {
  const path = "tools.prGithubHosts";
  if (!isList(hosts)) return [];
  if (hosts.length === 0) return [["error", path, `${path}: is empty`]];
  if (hosts.length > 20) return [["error", path, `${path}: has more than 20 hosts`]];
  for (const h of hosts) {
    if (typeof h !== "string" || pyLen(h) > 253 || !GITHUB_HOST_RE.test(h)) return [["error", path, `${path}: ${pyStr(h)} is not a valid host name`]];
  }
  return [];
}

export function prHostIssues(host: V): Issue[] {
  const issues: Issue[] = [];
  const bad = (path: string, why: string): void => void issues.push(["error", path, `${path}: ${why}`]);
  if (host === null) return issues;
  if (typeof host === "string") {
    if (!["auto", "gh", "glab"].includes(host)) bad("tools.prHost", "must be auto, gh, glab or an object of command templates");
    return issues;
  }
  if (!isDict(host)) return issues;
  for (const [key, val] of host) {
    const path = `tools.prHost.${key}`;
    if (!PR_HOST_KEYS.includes(key)) {
      bad(path, `unknown template key (allowed: ${PR_HOST_KEYS.join(", ")})`);
      continue;
    }
    if (typeof val !== "string" || pyStrip(val) === "" || pyLen(val) > 1024) {
      bad(path, "must be a non-empty command line of at most 1024 characters");
      continue;
    }
    let words: string[];
    try {
      words = pyShlexSplit(val);
    } catch (e) {
      if (!(e instanceof ValueError)) throw e;
      bad(path, `cannot be split into words (${e.message})`);
      continue;
    }
    if (words.length === 0) {
      bad(path, "must be a non-empty command line of at most 1024 characters");
      continue;
    }
    for (const w of words) {
      if ((w.includes("{") || w.includes("}")) && !PR_PLACEHOLDERS.includes(w)) {
        bad(path, `${pyRepr(w)} is not a placeholder (allowed: ${PR_PLACEHOLDERS.join(" ")}, each as a whole word)`);
        break;
      }
    }
    if (PR_PLACEHOLDERS.includes(words[0]!)) bad(path, "the first word must be the program, not a placeholder");
  }
  return issues;
}

// ---------------------------------------------------------------------------------------------------------------------------------- layer merge

/** Merge the project (or session) layer: plain last-wins, except safety only tightens. */
export function projectApply(ctx: ConfigCtx, base: D, projIn: D, warnings: string[], who = "project", projectDir: string | null = null): D {
  if (!isDict(projIn)) {
    throw isList(projIn)
      ? new PyUncaught("TypeError", "pop expected at most 1 argument, got 2")
      : new PyUncaught("AttributeError", `'${typeName(projIn)}' object has no attribute 'pop'`);
  }
  const proj = clone(projIn) as D;
  const safety = proj.has("safety") ? proj.get("safety")! : null; // `proj.pop("safety", None)`: a missing key and a null value alike
  proj.delete("safety");
  restrictLayer(ctx, base, proj, who, warnings, projectDir || ctx.cwd);
  const merged = deepMerge(base, proj) as D;
  if (safety === null) return merged;
  if (!isDict(safety)) {
    warnings.push(`${who} safety ignored: not an object`);
    return merged;
  }
  const baseSafety = base.has("safety") ? base.get("safety")! : new Map();
  const result = clone(baseSafety) as D;
  const leaves = (node: D, prefix: string[], out: [string[], V][]): void => {
    for (const [k, v] of node) {
      const key = JSON.stringify([...prefix, k]);
      if (isDict(v) && !own2(TIGHTEN, key) && !PASS_THROUGH.some((p) => JSON.stringify(p) === key)) leaves(v, [...prefix, k], out);
      else out.push([[...prefix, k], v]);
    }
  };
  const all: [string[], V][] = [];
  leaves(safety, [], all);
  for (const [keys, val] of all) {
    if (PASS_THROUGH.some((p) => JSON.stringify(p) === JSON.stringify(keys))) {
      let git = result.get(keys[0]!);
      if (git === undefined) {
        git = new Map();
        result.set(keys[0]!, git);
      }
      if (!isDict(git)) throw new PyUncaught("TypeError", `'${typeName(git)}' object does not support item assignment`);
      git.set(keys[1]!, git.has(keys[1]!) ? deepMerge(git.get(keys[1]!)!, val) : clone(val));
      continue;
    }
    const name = `safety.${keys.join(".")}`;
    const label = `${who} ${name}`;
    const rule = own2(TIGHTEN, JSON.stringify(keys)) ? TIGHTEN[JSON.stringify(keys)]! : undefined;
    if (rule === undefined) {
      warnings.push(`${label} ignored: the ${who} may not set this key`);
      continue;
    }
    let cur: V = result;
    for (const k of keys.slice(0, -1)) {
      const c = cur as D;
      let n = c.get(k);
      if (n === undefined) {
        n = new Map();
        c.set(k, n);
      }
      cur = n;
      if (!isDict(cur)) break;
    }
    if (!isDict(cur)) {
      warnings.push(`${label} ignored: parent is not an object`);
      continue;
    }
    const last = keys[keys.length - 1]!;
    const have: V = cur.get(last) ?? null;
    if (rule === "false_only" || rule === "true_only") {
      const want = rule === "true_only";
      if (typeof val !== "boolean") warnings.push(`${label} ignored: not a boolean`);
      else if (val === want) cur.set(last, val);
      else if (have !== val) warnings.push(`${label} ignored: it would loosen the policy`);
    } else if (rule === "lower_only") {
      if (!isInt(val) || val < 0n) warnings.push(`${label} ignored: not a non-negative integer`);
      else if (isInt(have) && val > have) warnings.push(`${label} ignored: it would loosen the policy`);
      else cur.set(last, val);
    } else if (!isList(val)) warnings.push(`${label} ignored: not a list`);
    else if (rule === "union") {
      const h: V[] = isList(have) ? have : [];
      cur.set(last, [...h, ...val.filter((x) => !pyIn(x, h))]);
    } else if (rule === "intersect") {
      if (!isList(have)) warnings.push(`${label} ignored: the ${who} cannot extend allow`);
      else {
        const dropped = val.filter((x) => !pyIn(x, have));
        if (dropped.length > 0) warnings.push(`${label}: entries not extended: ${dropped.map(pyStr).join(", ")}`);
        cur.set(last, have.filter((x) => pyIn(x, val)));
      }
    }
  }
  merged.set("safety", result);
  return merged;
}

const SEG = /\.?([^.[\]]+)|\[(\p{Nd}+)\]/gu;

/** Validate one layer; remove each invalid safety entry from it (in place), with a warning. */
export function dropInvalidSafety(name: string, data: D, schema: V, warnings: string[]): void {
  const issues: Issue[] = [];
  validateSchema(data, schema, "", issues);
  issues.push(...semanticIssues(data));
  const paths: (string | bigint)[][] = [];
  for (const [kind, path, msg] of issues) {
    if (kind === "error" && (path === "safety" || path.startsWith("safety."))) {
      warnings.push(`${name} invalid safety value dropped: ${msg}`);
      const segs: (string | bigint)[] = [];
      for (const m of path.matchAll(SEG)) segs.push(m[2] !== undefined ? pyIntOfDigits(m[2]) : m[1]!);
      paths.push(segs);
    }
  }
  const key = (p: (string | bigint)[]): bigint[] => p.map((x) => (typeof x === "bigint" ? x : -1n));
  const cmp = (a: bigint[], b: bigint[]): number => {
    for (let i = 0; i < a.length && i < b.length; i++) if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
    return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
  };
  const sorted = paths.map((p, i) => ({ p, i })).sort((x, y) => cmp(key(y.p), key(x.p)) || x.i - y.i).map((x) => x.p);
  for (const segs of sorted) {
    let cur: V = data;
    try {
      for (const seg of segs.slice(0, -1)) cur = step(cur, seg);
      del(cur, segs[segs.length - 1]!);
    } catch (e) {
      if (e instanceof IndexFail) continue;
      throw e;
    }
  }
}

class IndexFail extends Error {}
function step(cur: V, seg: string | bigint): V {
  if (cur instanceof Map && typeof seg === "string" && cur.has(seg)) return cur.get(seg)!;
  if (Array.isArray(cur) && typeof seg === "bigint" && seg >= 0n && seg < BigInt(cur.length)) return cur[Number(seg)]!;
  throw new IndexFail();
}
function del(cur: V, seg: string | bigint): void {
  if (cur instanceof Map && typeof seg === "string" && cur.has(seg)) cur.delete(seg);
  else if (Array.isArray(cur) && typeof seg === "bigint" && seg >= 0n && seg < BigInt(cur.length)) cur.splice(Number(seg), 1);
  else throw new IndexFail();
}

// ---------------------------------------------------------------------------------------------------------------------------------- workspace key

/** `sanitize_key`: `/`-separated segments of [A-Za-z0-9._-]; other characters become `-`. ValueError on `..`. */
export function sanitizeKey(key: V): string {
  const text = pyTruthy(key) ? pyStr(key) : "";
  const segs = text.replace(/\\/g, "/").split("/").filter((s) => s !== "").map((s) => s.replace(/[^A-Za-z0-9._-]/gu, "-"));
  if (segs.length === 0) throw new ValueError("empty workspace key");
  if (segs.some((s) => s === "." || s === "..")) throw new ValueError(`workspace key may not contain '.' or '..' segments: ${pyValueRepr(key)}`);
  return segs.join("/");
}

/** `derive_key(workspace_root)`: `<basename>-<first 8 hex of sha1(norm(realpath))>`. */
export function deriveKey(ctx: ConfigCtx, workspace: string): string {
  const real = realpath(ctx, abspath(ctx, workspace));
  const base = basename(real.replace(/[/\\]+$/, ""), ctx.platform) || "root";
  return sanitizeKey(`${base}-${sha1Hex(utf8Strict(pyNorm(real, { cwd: ctx.cwd, platform: ctx.platform }))).slice(0, 8)}`);
}

/** `workspace_key(workspace_root, cfg, key)`. */
export function workspaceKey(ctx: ConfigCtx, workspace: string, cfg: V = null, key: V = null): string {
  const retro = isDict(cfg) && isDict(cfg.get("retro") ?? null) ? (cfg.get("retro") as D) : new Map();
  const k = pyTruthy(key) ? key : (retro.get("workspaceKey") ?? null);
  return typeof k === "string" && pyStrip(k) !== "" ? sanitizeKey(k) : deriveKey(ctx, workspace);
}

/** `os.path.basename` of the platform's flavour: posix after the last `/`; ntpath `split(p)[1]` (the tail of `splitroot`, so `C:`, `C:\`, `\\server\share` and `\` have none). */
export function basename(p: string, platform: string): string {
  if (platform !== "win32") return p.slice(p.lastIndexOf("/") + 1);
  const tail = ntpath.splitroot(p)[2];
  return tail.slice(Math.max(tail.lastIndexOf("/"), tail.lastIndexOf("\\")) + 1);
}

/** `s.encode("utf-8")`: a lone surrogate is a UnicodeEncodeError. */
export function utf8Strict(s: string): Uint8Array {
  const cps = Array.from(s);
  const bad: number[] = [];
  cps.forEach((c, i) => {
    const cp = c.codePointAt(0)!;
    if (cp >= 0xd800 && cp <= 0xdfff) bad.push(i);
  });
  if (bad.length > 0) {
    let end = bad[0]!;
    while (bad.includes(end + 1)) end++;
    const cp = (i: number): string => cps[i]!.codePointAt(0)!.toString(16).padStart(4, "0");
    throw new PyUncaught(
      "UnicodeEncodeError",
      end === bad[0] ? `'utf-8' codec can't encode character '\\u${cp(end)}' in position ${end}: surrogates not allowed` : `'utf-8' codec can't encode characters in position ${bad[0]}-${end}: surrogates not allowed`,
    );
  }
  return new TextEncoder().encode(s);
}

/** `hashlib.sha1(data).hexdigest()` (no node:crypto in a port file). */
function sha1Hex(data: Uint8Array): string {
  const rol = (x: number, n: number): number => (x << n) | (x >>> (32 - n));
  const len = data.length;
  const padded = new Uint8Array(((len + 8) >> 6 << 6) + 64);
  padded.set(data);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor((len * 8) / 0x100000000));
  view.setUint32(padded.length - 4, (len * 8) >>> 0);
  let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
  const w = Array.from<number>({ length: 80 });
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 80; i++) w[i] = rol(w[i - 3]! ^ w[i - 8]! ^ w[i - 14]! ^ w[i - 16]!, 1);
    let a = h0, b = h1, c = h2, d = h3, e = h4;
    for (let i = 0; i < 80; i++) {
      const [f, k] = i < 20 ? [(b & c) | (~b & d), 0x5a827999] : i < 40 ? [b ^ c ^ d, 0x6ed9eba1] : i < 60 ? [(b & c) | (b & d) | (c & d), 0x8f1bbcdc] : [b ^ c ^ d, 0xca62c1d6];
      const tmp = (rol(a, 5) + f! + e + k! + w[i]!) | 0;
      e = d; d = c; c = rol(b, 30); b = a; a = tmp;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0;
  }
  return [h0, h1, h2, h3, h4].map((x) => (x >>> 0).toString(16).padStart(8, "0")).join("");
}

// ---------------------------------------------------------------------------------------------------------------------------------- tool packs

export const REVIEW_TOOL = "review_verdict";
export const REVIEW_TOOL_ROLES = ["reviewer"];
export const WORK_TOOL = "work_report";
export const WORK_TOOL_ROLES = ["builder"];
export const GIT_PACK_TOOLS = ["git_status", "git_log", "git_diff_stat", "git_branch_state"];
export const PR_READ_TOOLS = ["pr_status", "pr_checks", "pr_comments"];
export const PR_ROLE_TOOLS: Record<string, string[]> = { reviewer: ["pr_status", "pr_comments"] };

export function withReviewTools(_cfg: V, role: string, tools: V[]): V[] {
  if (REVIEW_TOOL_ROLES.includes(role) && !pyIn(REVIEW_TOOL, tools)) tools.push(REVIEW_TOOL);
  return tools;
}

export function withWorkTools(_cfg: V, role: string, tools: V[]): V[] {
  if (WORK_TOOL_ROLES.includes(role) && !pyIn(WORK_TOOL, tools)) tools.push(WORK_TOOL);
  return tools;
}

export function withGitPack(cfg: V, _role: string, tools: V[]): V[] {
  if (orGet(get(cfg, "tools"), "git") === true && pyIn("bash", tools)) tools.push(...GIT_PACK_TOOLS.filter((x) => !pyIn(x, tools)));
  return tools;
}

export function withPrPack(cfg: V, role: string, tools: V[]): V[] {
  if (orGet(get(cfg, "tools"), "pr") === true && pyIn("bash", tools)) {
    const pack = own3(PR_ROLE_TOOLS, role) ? PR_ROLE_TOOLS[role]! : PR_READ_TOOLS;
    tools.push(...pack.filter((x) => !pyIn(x, tools)));
  }
  return tools;
}
const own3 = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/** `roles.<id>.tools` plus `roles.<id>.searchable`, child-denied tools removed. */
export function roleAllowlist(cfg: V, role: string): V[] {
  const entry = get(orDict(get(cfg, "roles")), role, new Map());
  const reportOff = orGet(get(cfg, "retro"), "report") === false;
  const out: V[] = [];
  const names = [...pyListOf(get(entry, "tools", [])), ...pyListOf(get(entry, "searchable", []))];
  for (const name of names) {
    if (!pyIn(name, CHILD_DENIED_TOOLS) && !pyIn(name, out) && !(reportOff && name === "foreman_report")) out.push(name);
  }
  return out;
}

/** Add `tool_search` to a child role's tools, at the index of `codemode` (else appended). */
export function withToolSearch(tools: V[]): V[] {
  const out = [...tools];
  if (!pyIn("tool_search", out)) {
    const at = out.findIndex((x) => pyEq(x, "codemode"));
    out.splice(at >= 0 ? at : out.length, 0, "tool_search");
  }
  return out;
}

export function capThinking(level: V, ceiling: V): V {
  if (level === null || !pyIn(ceiling, THINKING) || !pyIn(level, THINKING)) return level;
  return THINKING.findIndex((x) => pyEq(x, level)) <= THINKING.findIndex((x) => pyEq(x, ceiling)) ? level : ceiling;
}

export { cmpCodePoints, num };
