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
// so a per-entry model from the foreman is rejected there and only the top-level one applies.

import { isActionCall } from "./actions.ts";
import { childBashTimeout } from "./bashtimeout.ts";
import { splitLevel, THINKING } from "./model-ref.mjs";
import { checkPick, listOf, type ModelPick, type Rank } from "./modellist.ts";
import { launchEntries } from "./ladder.ts";

export { splitLevel, THINKING };
export type Thinking = (typeof THINKING)[number];

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const isLevel = (v: unknown): v is Thinking => typeof v === "string" && (THINKING as readonly string[]).includes(v);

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

export type Tier = "trivial" | "standard" | "heavy";

/** Write the mapped default for a child session or the already-selected reviewer model. */
export function mappedLaunchModel(role: unknown, roles: Record<string, Json>, maxThinking: unknown, childMaxThinking: unknown, passed?: unknown): string | undefined {
  const first = typeof role === "string" ? listOf(roles[role])[0] : undefined;
  if (!first) return undefined;
  const { base, level } = splitLevel(first.model);
  const own = level ?? (isLevel(first.thinking) ? first.thinking : null);
  const thinking = own ?? (typeof passed === "string" ? splitLevel(passed.trim()).level : null);
  return cappedRung(thinking === null ? base : `${base}:${thinking}`, maxThinking, childMaxThinking);
}

/** Child launches keep the mapped model; return the uncapped pick for single-run provenance. */
export function applyLaunchModels(input: Json, roles: Record<string, Json>, maxThinking: unknown, childMaxThinking: unknown, ranks?: Map<string, Rank[]>): ModelPick | undefined {
  if (isActionCall(input)) return;
  const top = input.model;
  for (const e of launchEntries(input)) {
    const model = mappedLaunchModel(e.agent, roles, maxThinking, childMaxThinking, e.model ?? top);
    if (model) e.model = model;
  }
  if (Array.isArray(input.tasks) || Array.isArray(input.chain)) {
    delete input.model;
    return;
  }
  if (!ranks || typeof input.agent !== "string" || input.agent === "reviewer") return;
  const pick = checkPick(listOf(roles[input.agent]), undefined, undefined, undefined, ranks, null);
  return pick && !("code" in pick) ? pick : undefined;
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
