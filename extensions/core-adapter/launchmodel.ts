// The role map decides every child's model at launch (design §4). pi-subagents 0.75.0 reads
// its own model sources (user settings block, frontmatter, parent model); a role map from the
// project or session layer would be ignored there, so the adapter writes the resolved model
// into the launch itself, after the allowlist and model checks.
//
// Schema (pi-subagents 0.75.0, src/extension/schemas.js): top-level `model` is "Child model
// provider/id ... Suffix :off/minimal/low/medium/high/xhigh/max overrides agent thinking
// default". A bare `:high` fails for native children, so the value is always the full id
// `<provider>/<model>[:<level>]`. `tasks[]`, `chain[]` and `chain[].parallel[]` entries are
// validated before the tool_call hook; the executor reads an entry's own `model`, which wins
// over the top-level one, so each entry gets its role's model and the top-level one is dropped.
// The default schema declares no `tasks`/`chain` (they are admitted at runtime, entries
// unchecked); with `disabledFeatures: workflow-scripts` an entry allows only agent and task,
// so a per-entry keyword from the foreman is rejected there and only the top-level one applies.

import { isActionCall } from "./actions.ts";
import { childBashTimeout } from "./bashtimeout.ts";

type Json = Record<string, unknown>;

export const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Thinking = (typeof THINKING)[number];

const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const isLevel = (v: unknown): v is Thinking => typeof v === "string" && (THINKING as readonly string[]).includes(v);

/** Split a known `:<level>` suffix off a model string: {base, level}. */
export function splitLevel(model: string): { base: string; level: Thinking | null } {
  const i = model.lastIndexOf(":");
  if (i >= 0 && isLevel(model.slice(i + 1))) return { base: model.slice(0, i), level: model.slice(i + 1) as Thinking };
  return { base: model, level: null };
}

/** `level` capped at `ceiling` (foreman_config cap_thinking); unknown ceilings do not cap. */
export function clampLevel(level: Thinking, ceiling: unknown): Thinking {
  if (!isLevel(ceiling)) return level;
  return THINKING.indexOf(level) <= THINKING.indexOf(ceiling) ? level : ceiling;
}

/** Cap a model reference's explicit level at both ceilings. */
export function cappedRung(rung: string, maxThinking: unknown, childMaxThinking: unknown): string {
  const { base, level } = splitLevel(rung);
  return level ? `${base}:${clampLevel(clampLevel(level, maxThinking), childMaxThinking)}` : base;
}

export interface ModelOverride {
  role: string;
  /** The mapped model that replaced the foreman's (base id, no level). */
  model: string;
  /** The base model the launch asked for, which was replaced. */
  requested: string;
}

export type Tier = "trivial" | "standard" | "heavy";

/** Strength keywords the foreman may pass as `model`, optionally with a `:<level>` suffix. */
export const STRENGTHS = ["default", "strong"] as const;

/** The steward's keyword: the highest-ranked entry of the whole role map (index.ts allows it for one explorer launch, in the steward session, with a reason). */
export const TOP_KEYWORD = "top";

export interface LaunchOptions {
  /** The foreman session's ceremony tier: a heavy tier launches the builder on its strong model. */
  tier?: Tier;
  /** Launch the builder on its strong model when no keyword is passed (H3 revision relaunch). */
  preferStrong?: boolean;
  /** Active provider, named in notices. */
  provider?: string;
  /** childMaxThinking: caps every child launch's level, rungs included, on top of maxThinking. */
  childMaxThinking?: unknown;
  /**
   * An explicit launch `model:` (a full `<provider>/<id>`, no keyword) that this accepts for the role is
   * passed through instead of being replaced by the role map (the rank policy decides, ranks.ts explicitModelAllowed).
   */
  explicit?: (role: string, model: string) => boolean;
  /** Entries whose automatic climb the rank policy capped (ladder.ts Climb.skipped) or whose explicit revision model was honoured with a reason (ladder.ts explicitOverrides): they never get the strong rung, so they keep the rung and level they would have without a climb. */
  capped?: ReadonlySet<object>;
  /** The role-map entry (`{model, thinking}`) with the highest rank tier, for the keyword `top`; null or unset: `top` resolves like `strong`. */
  top?: Json | null;
}

export interface LaunchResult {
  model: string;
  override?: ModelOverride;
  /** One line for the tool result: strong was asked for, but no strong model is mapped. */
  notice?: string;
}

/**
 * Model id for one launch of `role`, from the map (`roles[role]`, resolved by foreman_config).
 * Strength: the keyword `default` or `strong` when the foreman passed one; with no keyword,
 * `strong` for a builder launch on a heavy tier or with `preferStrong`, else `default`.
 * `strong` uses `roles[role].strong` ({model, thinking}); when none is mapped the default model
 * is used, and `notice` says so when strong was asked for (keyword or `preferStrong`; a heavy
 * tier without a strong model stays silent). A raw model id is no keyword: it is replaced by the
 * map at the strength above and reported as `override`. The level is the chosen rung's mapped
 * thinking (already capped by foreman_config) or its model's suffix when configured; only a rung
 * without one takes the foreman's level (capped at `maxThinking`); no suffix when neither is set.
 */
export function launchModel(role: string, roles: Record<string, Json>, passed: unknown, maxThinking: unknown, opts: LaunchOptions = {}): LaunchResult | undefined {
  const r = roles[role];
  if (!isObj(r) || typeof r.model !== "string" || r.model === "") return undefined;
  const foreman = typeof passed === "string" ? splitLevel(passed.trim()) : { base: "", level: null };
  const isTop = foreman.base === TOP_KEYWORD;
  const keyword = isTop ? TOP_KEYWORD : (STRENGTHS as readonly string[]).includes(foreman.base) ? foreman.base : null;
  const asked = keyword === "strong" || isTop || (keyword === null && role === "builder" && opts.preferStrong === true);
  const wantStrong = asked || (keyword === null && role === "builder" && opts.tier === "heavy");
  const strong = isObj(r.strong) && typeof r.strong.model === "string" && r.strong.model !== "" ? r.strong : null;
  const top = isTop && isObj(opts.top) && typeof opts.top.model === "string" && opts.top.model !== "" ? opts.top : null;
  const pick = top ?? (wantStrong && strong ? strong : r);
  const mapped = splitLevel(pick.model as string);
  // The rung's own level wins (a bottom rung never escalates thinking; the ladder climbs by model).
  const own = isLevel(pick.thinking) ? pick.thinking : mapped.level;
  const raw = own ?? (foreman.level ? clampLevel(foreman.level, maxThinking) : null);
  const level = raw ? clampLevel(raw, opts.childMaxThinking) : null;
  const honoured = keyword === null && foreman.base.includes("/") && foreman.base !== mapped.base && opts.explicit?.(role, foreman.base) === true;
  const base = honoured ? foreman.base : mapped.base;
  const model = level ? `${base}:${level}` : base;
  const out: LaunchResult = { model };
  if (keyword === null && foreman.base !== "" && foreman.base !== mapped.base && !honoured) out.override = { role, model: mapped.base, requested: foreman.base };
  if (asked && !strong && !isTop) out.notice = `pi-foreman: no strong model mapped for ${role} on ${opts.provider ?? "the active provider"}; launched on ${model}`;
  return out;
}

/** What applyLaunchModels changed: overrides to trace, notices for the tool result. */
export interface LaunchModels {
  overrides: ModelOverride[];
  /** Strong asked for but unmapped: the role, the model actually used and the line to show. */
  notices: { role: string; model: string; text: string }[];
}

/**
 * Write the mapped model into a `subagent` call in place: the top-level `model` for a single
 * `agent` launch, each entry's `model` in `tasks`, `chain` and `chain[].parallel`. A top-level
 * model (or keyword) passed with tasks/chain counts as the foreman's choice for entries without
 * their own. Calls with an action are left alone: management calls launch nothing, and `resume`
 * reuses the persisted model (actions.ts checks it against the map).
 */
export function applyLaunchModels(input: Json, roles: Record<string, Json>, maxThinking: unknown, opts: LaunchOptions = {}): LaunchModels {
  const out: LaunchModels = { overrides: [], notices: [] };
  if (!isObj(input)) return out;
  if (isActionCall(input)) return out;
  const set = (o: Json, passed: unknown): void => {
    if (typeof o.agent !== "string" || o.agent === "") return;
    const res = launchModel(o.agent, roles, passed, maxThinking, opts.capped?.has(o) ? { ...opts, preferStrong: false, tier: undefined } : opts);
    if (!res) return;
    o.model = res.model;
    if (res.override) out.overrides.push(res.override);
    if (res.notice && !out.notices.some((n) => n.text === res.notice)) out.notices.push({ role: o.agent, model: res.model, text: res.notice });
  };
  const composite = Array.isArray(input.tasks) || Array.isArray(input.chain);
  if (!composite) {
    set(input, input.model);
    return out;
  }
  const top = input.model;
  const visit = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const entry of list) {
      if (!isObj(entry)) continue;
      set(entry, entry.model ?? top);
      visit(entry.parallel);
    }
  };
  visit(input.tasks);
  visit(input.chain);
  delete input.model;
  return out;
}

/** The model each role of a (rewritten) `subagent` call launches on: the first entry per role, top level and tasks/chain/parallel. */
export function roleModelsOf(input: unknown): Map<string, string> {
  const out = new Map<string, string>();
  const add = (o: Json): void => {
    if (typeof o.agent === "string" && typeof o.model === "string" && o.model !== "" && !out.has(o.agent)) out.set(o.agent, o.model);
  };
  const visit = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const e of list) {
      if (!isObj(e)) continue;
      add(e);
      visit(e.parallel);
    }
  };
  if (!isObj(input)) return out;
  add(input);
  visit(input.tasks);
  visit(input.chain);
  return out;
}

/**
 * The model a child run row shows: the single launch's own (`bound`), else the builder's among the roles of a composite
 * launch (the first role's when there is no builder), else the model of the run a resume continues (`resumed`), else null.
 */
export function rowModelOf(input: unknown, bound: string | null, resumed: string | null = null): string | null {
  if (bound) return bound;
  const models = roleModelsOf(input);
  return models.get("builder") ?? models.values().next().value ?? resumed ?? null;
}

const posInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;

/** `roles.<id>.timeoutMinutes` of the merged config in ms, or undefined when unset. */
export function roleTimeoutMs(configRoles: unknown, role: string): number | undefined {
  const r = isObj(configRoles) ? configRoles[role] : undefined;
  return isObj(r) && posInt(r.timeoutMinutes) ? r.timeoutMinutes * 60_000 : undefined;
}

/**
 * Write the run-time limit into a `subagent` launch in place (D7): top-level `timeoutMs` = the
 * role's `timeoutMinutes` when the launch sets none; a foreman `timeoutMs` (or its alias `maxRuntimeMs`, which is dropped)
 * wins in either direction. Every written value is capped at `ceremony.launchTimeoutCapMinutes`. pi-subagents (0.90.0 bundled) honours the top-level value as the run
 * deadline of a detached single launch, and for tasks/chain as the parent deadline of the whole
 * run; it reads no per-entry `timeoutMs`, so none is written. A composite therefore gets the
 * deadline its slowest allowed run needs: `tasks` = the highest entry limit, `chain` = the sum
 * of its steps (a parallel step counts its highest entry). When an entry has no limit, a foreman
 * value is capped at the largest configured role limit; with no foreman value nothing is written.
 */
export function applyLaunchTimeouts(input: Json, configRoles: unknown, childTimeoutSeconds?: unknown, capMinutes?: unknown): LaunchTimeoutClamp | undefined {
  if (!isObj(input) || isActionCall(input)) return undefined;
  const capMs = launchTimeoutCapMs(capMinutes);
  hoistOptionTimeouts(input);
  const clamp = applyRoleTimeouts(input, configRoles, capMs);
  applyChildTimeout(input, childTimeoutSeconds, capMs);
  return clamp;
}

const activeLimits = new WeakMap<object, number>();

/**
 * A single builder/reviewer launch: its run limit (the `timeoutMs` written by applyLaunchTimeouts) counts active time only, checked
 * inside the child (activelimit.ts) without the test-queue wait and the test runs, so the written pi-subagents deadline is the limit plus the cap
 * (room for test time, at most twice the cap) as the hard safety net. Records the limit for `activeLimitOf`. A tasks/chain launch with a
 * builder/reviewer entry gets the same headroom (its limit is recorded for `groupLimitOf`; its children have no binding, so no clock). Other roles stay as they are.
 */
export function applyActiveLimit(input: Json, capMinutes?: unknown): void {
  if (!isObj(input) || isActionCall(input)) return;
  if (input.tasks !== undefined || input.chain !== undefined) {
    if (posInt(input.timeoutMs) && (hasChildRole(input.tasks) || hasChildRole(input.chain))) {
      groupLimits.set(input, input.timeoutMs);
      input.timeoutMs = input.timeoutMs + launchTimeoutCapMs(capMinutes);
    }
    return;
  }
  if (typeof input.agent !== "string" || !CHILD_TIMEOUT_ROLES.includes(input.agent) || !posInt(input.timeoutMs)) return;
  activeLimits.set(input, input.timeoutMs);
  input.timeoutMs = input.timeoutMs + launchTimeoutCapMs(capMinutes);
}

const groupLimits = new WeakMap<object, number>();

function hasChildRole(list: unknown): boolean {
  return Array.isArray(list) && list.some((e) => isObj(e) && ((typeof e.agent === "string" && CHILD_TIMEOUT_ROLES.includes(e.agent)) || hasChildRole(e.parallel)));
}

/** The launch line about the active-time limit: single (limit, rule, hard end) or tasks/chain (hard end, no clock); undefined when the launch got no headroom. */
export function activeLimitLaunchNotice(input: Json, capMinutes?: unknown): string | undefined {
  const min = (ms: number): number => Math.round(ms / 60_000);
  const hard = isObj(input) && posInt(input.timeoutMs) ? min(input.timeoutMs) : undefined;
  if (hard === undefined || !isObj(input)) return undefined;
  const single = activeLimitOf(input);
  if (single !== undefined) {
    return `pi-foreman: ${String(input.agent)} time limit ${min(single)} min of active time (test queue and test runs not counted); hard end after ${hard} min.`;
  }
  const group = groupLimitOf(input);
  if (group !== undefined) {
    return `pi-foreman: ${input.tasks !== undefined ? "tasks" : "chain"} run ends after ${hard} min (limit ${min(group)} min plus ${min(launchTimeoutCapMs(capMinutes))} min room for test time; group helpers have no active-time check).`;
  }
  return undefined;
}

/** The group limit in ms (before the headroom) `applyActiveLimit` raised on this tasks/chain launch, if any. */
export function groupLimitOf(input: object): number | undefined {
  return groupLimits.get(input);
}

/** The active-time limit in ms `applyActiveLimit` took from this launch input, if any. */
export function activeLimitOf(input: object): number | undefined {
  return activeLimits.get(input);
}

/**
 * D96: a value only in `options.timeoutMs` / `options.toolTimeoutMs` moves to the top level (a numeric string is converted),
 * so the adapter's own top-level value is not a duplicate that pi-subagents refuses. Both places set, a non-numeric value
 * and `maxRuntimeMs` (refused inside `options` on purpose) stay as they are.
 */
function hoistOptionTimeouts(input: Json): void {
  const opts = input.options;
  if (!isObj(opts)) return;
  for (const key of ["timeoutMs", "toolTimeoutMs"]) {
    if (input[key] !== undefined || opts[key] === undefined) continue;
    const v = opts[key];
    const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
    if (!Number.isFinite(n)) continue;
    input[key] = n;
    delete opts[key];
  }
}

/** A launch timeout the cap clamped: `requested_ms` is the foreman's value, `written_ms` the cap. */
export interface LaunchTimeoutClamp {
  role: string;
  requested_ms: number;
  written_ms: number;
}

/** `ceremony.launchTimeoutCapMinutes` (default 120) in ms: the cap on a child run's active limit; a single builder/reviewer launch's deadline is its limit plus this cap. */
export function launchTimeoutCapMs(v: unknown): number {
  return (posInt(v) ? v : 120) * 60_000;
}

/** Roles whose runs get `ceremony.childTimeoutSeconds` as their tool-call timeout. */
export const CHILD_TIMEOUT_ROLES: readonly string[] = ["builder", "reviewer"];

/** `ceremony.childTimeoutSeconds` (default 1800): a positive integer, else the default. */
export function childTimeoutSeconds(v: unknown): number {
  return posInt(v) ? v : 1800;
}

/**
 * The seconds one tool call of a child may take, for the roles that get the child timeout: the smaller of `ceremony.childTimeoutSeconds`
 * and the default of a child shell call without a `timeout` (bashtimeout.ts); undefined for other roles. The child exports it as
 * FOREMAN_CALL_LIMIT_SECONDS so a waiting test run returns before the call ends.
 */
export function childCallLimitSeconds(role: string, childTimeout: unknown, bash: { seconds?: unknown; max?: unknown }): number | undefined {
  if (!CHILD_TIMEOUT_ROLES.includes(role)) return undefined;
  return Math.min(childTimeoutSeconds(childTimeout), childBashTimeout({}, bash)!.timeout);
}

/**
 * `ceremony.childTimeoutSeconds`: a launch of a builder or reviewer gets
 * `toolTimeoutMs` (pi-subagents' per-tool-call limit) unless the foreman set one, and a run deadline
 * `timeoutMs` that is set is raised to at least the same value, up to the cap.
 */
function applyChildTimeout(input: Json, seconds: unknown, capMs: number): void {
  const ms = childTimeoutSeconds(seconds) * 1000;
  let hit = false;
  const visit = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const e of list) {
      if (!isObj(e)) continue;
      if (typeof e.agent === "string" && CHILD_TIMEOUT_ROLES.includes(e.agent)) hit = true;
      visit(e.parallel);
    }
  };
  if (typeof input.agent === "string" && CHILD_TIMEOUT_ROLES.includes(input.agent)) hit = true;
  visit(input.tasks);
  visit(input.chain);
  if (!hit) return;
  input.toolTimeoutMs ??= ms;
  if (posInt(input.timeoutMs) && input.timeoutMs < ms) input.timeoutMs = Math.min(ms, capMs);
}

function applyRoleTimeouts(input: Json, configRoles: unknown, capMs: number): LaunchTimeoutClamp | undefined {
  const limitOf = (o: unknown): number | undefined => (isObj(o) && typeof o.agent === "string" ? roleTimeoutMs(configRoles, o.agent) : undefined);
  const maxOf = (list: unknown[]): number | undefined => {
    const ms = list.map(limitOf);
    return ms.length > 0 && ms.every(posInt) ? Math.max(...(ms as number[])) : undefined;
  };
  let limit: number | undefined;
  if (Array.isArray(input.tasks)) limit = maxOf(input.tasks);
  else if (Array.isArray(input.chain)) {
    let sum: number | undefined = 0;
    for (const step of input.chain) {
      const ms = isObj(step) && Array.isArray(step.parallel) ? maxOf(step.parallel) : limitOf(step);
      sum = sum !== undefined && posInt(ms) ? sum + ms : undefined;
    }
    limit = sum || undefined;
  } else limit = limitOf(input);
  const passed = input.timeoutMs ?? input.maxRuntimeMs;
  const launch = posInt(passed) ? passed : undefined;
  let want: number;
  if (limit !== undefined) want = launch ?? limit;
  else {
    // MINOR-9: an entry without a role limit (no agent, empty parallel, a role without
    // timeoutMinutes) leaves no deadline of its own; a foreman value is still capped at the
    // largest configured role limit.
    if (passed === undefined) return undefined;
    const all = isObj(configRoles) ? Object.keys(configRoles).map((r) => roleTimeoutMs(configRoles, r)).filter(posInt) : [];
    if (all.length === 0) return undefined;
    const ceiling = Math.max(...all);
    want = launch === undefined ? ceiling : Math.min(launch, ceiling);
  }
  delete input.maxRuntimeMs;
  const written = Math.min(want, capMs);
  input.timeoutMs = written;
  // Traced only when the cap clamps the foreman's own value; a role default above the cap is silent.
  if (launch === undefined || launch <= capMs || written !== capMs) return undefined;
  return { role: typeof input.agent === "string" ? input.agent : Array.isArray(input.tasks) ? "tasks" : "chain", requested_ms: launch, written_ms: written };
}
