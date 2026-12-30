// Subagent management actions (design §9, plan D6): a fail-closed allowlist.
//
// pi-subagents 0.75.0 (src/shared/types.js SUBAGENT_ACTIONS) runs a `subagent` call with a
// non-empty `action` in management mode. Some actions start children or Pi sessions outside the
// role allowlist and the role map, so only the actions classified "manage" below pass unchecked.
// `resume` passes only for a run this session launched whose role and mapped model still hold.
// `schedule.*` and the `workflow` parameter (a script can name any agent) are blocked unless
// `safety.subagents.allowWorkflow` is true; `append-step` (removed upstream) and every unknown
// action are blocked. pi-subagents trims the action before dispatch; so does `actionOf`.
import { splitLevel } from "./launchmodel.ts";
import { belowForeman, currentModelList, isStrongModel, listOf, outdatedModelList, writtenModel, type ModelFloor, type ModelPick, type Rank } from "./modellist.ts";
import { modelIdOf, reviewerModels } from "./reviewerpick.ts";
import { MAX_REVIEWS } from "./reviews.ts";
import type { RoleResolution } from "./roles.ts";
import { launchSteps } from "./rounds.ts";
import { cleanLine, strRaw } from "./strof.ts";

type Json = Record<string, unknown>;

export type ActionClass = "manage" | "resume" | "workflow" | "block";

/** Every SUBAGENT_ACTIONS value of pi-subagents 0.75.0, classified. */
export const ACTION_TABLE: Readonly<Record<string, { cls: ActionClass; why: string }>> = Object.freeze({
  list: { cls: "manage", why: "lists agents" },
  get: { cls: "manage", why: "reads one agent definition" },
  models: { cls: "manage", why: "lists models" },
  "children.list": { cls: "manage", why: "lists children" },
  guide: { cls: "manage", why: "reads the guide" },
  validate: { cls: "manage", why: "validates without running (a workflow parameter is still blocked)" },
  create: { cls: "block", why: "writes an agent definition (could redefine a role's tools or model)" },
  update: { cls: "block", why: "writes an agent definition" },
  delete: { cls: "block", why: "deletes an agent definition" },
  eject: { cls: "block", why: "copies a builtin agent into an editable definition" },
  disable: { cls: "block", why: "changes the agent set" },
  enable: { cls: "block", why: "changes the agent set (can re-enable builtins)" },
  reset: { cls: "block", why: "rewrites an agent definition" },
  "mission.create": { cls: "manage", why: "mission record only" },
  "mission.list": { cls: "manage", why: "mission record only" },
  "mission.show": { cls: "manage", why: "mission record only" },
  "mission.update": { cls: "manage", why: "mission record only" },
  "mission.resolve-decision": { cls: "manage", why: "mission record only" },
  "mission.attach-run": { cls: "manage", why: "mission record only" },
  "mission.close": { cls: "manage", why: "mission record only" },
  "worktree.discard": { cls: "block", why: "deletes a worktree (use foreman_worktree_remove)" },
  "worktree.cleanup": { cls: "manage", why: "plan only, removes nothing" },
  "lane.status": { cls: "manage", why: "reads a lane manifest" },
  "lane.recordMerge": { cls: "manage", why: "records merge evidence" },
  "lane.recordSupersession": { cls: "manage", why: "records supersession evidence" },
  refine: { cls: "block", why: "launches a foreground reviewer child outside the role map" },
  "refine.show": { cls: "manage", why: "reads a refinement" },
  "refine.rollback": { cls: "block", why: "rewrites an agent definition" },
  "inspector.open": { cls: "block", why: "starts an inspector process" },
  "inspector.command": { cls: "manage", why: "prints a command, runs nothing" },
  "inspector.status": { cls: "manage", why: "reads inspector state" },
  "inspector.close": { cls: "manage", why: "closes an inspector" },
  "project.open": { cls: "block", why: "starts a Pi session in a new pane outside the role map" },
  "project.status": { cls: "manage", why: "reads pane state" },
  "project.close": { cls: "manage", why: "closes a pane" },
  status: { cls: "manage", why: "reads run status" },
  "debug.run": { cls: "manage", why: "reads run status" },
  "grant-spawn-budget": { cls: "manage", why: "needs the user's own confirmation upstream" },
  interrupt: { cls: "manage", why: "pauses a running child" },
  resume: { cls: "resume", why: "starts a child from a stored session: provenance, role and model checked" },
  steer: { cls: "manage", why: "sends a message to a running child" },
  stop: { cls: "manage", why: "stops a child" },
  "command.status": { cls: "manage", why: "reads a command" },
  "command.yield": { cls: "manage", why: "lets a running command continue in the background" },
  "command.cancel": { cls: "manage", why: "cancels a command" },
  dismiss: { cls: "manage", why: "dismisses a finished run" },
  doctor: { cls: "manage", why: "diagnostics" },
  "watchdog.status": { cls: "manage", why: "reads watchdog state" },
  "watchdog.check": { cls: "manage", why: "reads watchdog state" },
  "watchdog.configure": { cls: "block", why: "picks a watchdog model and can write settings files" },
  "watchdog.recommend-model": { cls: "manage", why: "reads a recommendation" },
  "schedule.create": { cls: "workflow", why: "schedules a launch that can name any agent" },
  "schedule.list": { cls: "workflow", why: "schedule.* is blocked as a group" },
  "schedule.show": { cls: "workflow", why: "schedule.* is blocked as a group" },
  "schedule.history": { cls: "workflow", why: "schedule.* is blocked as a group" },
  "schedule.pause": { cls: "workflow", why: "schedule.* is blocked as a group" },
  "schedule.resume": { cls: "workflow", why: "starts scheduled launches again" },
  "schedule.run": { cls: "workflow", why: "runs a scheduled launch now" },
  "schedule.run-due": { cls: "workflow", why: "runs due scheduled launches" },
  "schedule.delete": { cls: "workflow", why: "schedule.* is blocked as a group" },
});

/** The trimmed action, or null for an execution call (absent or blank, as pi-subagents reads it). */
export function actionOf(input: Json): string | null {
  if (!input || typeof input !== "object") return null;
  const a = input.action;
  if (a === undefined || a === null) return null;
  if (typeof a !== "string") return strRaw(a);
  const t = a.trim();
  return t === "" ? null : t;
}

/** True for a call with an allowlisted non-launching action (no role or model check applies). */
export function isManagementCall(input: Json): boolean {
  const a = actionOf(input);
  return a !== null && Object.prototype.hasOwnProperty.call(ACTION_TABLE, a) && ACTION_TABLE[a].cls === "manage";
}

/** True for any call with an action (management mode upstream). */
export function isActionCall(input: Json): boolean {
  return actionOf(input) !== null;
}

export function classifyAction(action: string): ActionClass {
  if (Object.prototype.hasOwnProperty.call(ACTION_TABLE, action)) return ACTION_TABLE[action].cls;
  if (action.startsWith("schedule.")) return "workflow";
  return "block";
}

/** What this session launched: run id -> role and the model the adapter wrote into the launch. */
export interface LaunchedRun {
  role: string;
  /** Base model id (`<provider>/<model>`, level dropped), or null when it was not known. */
  model: string | null;
  /** The uncapped pick and the floor this launch passed. */
  pick?: ModelPick;
}
export type RunRegistry = Map<string, LaunchedRun>;
export type LaunchedRoles = string[] & { workflowEntries?: Map<string, { role: string; entry: string }> };

const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

/** Run id of a launch or resume result (`details.runId`, else `asyncId`), or null. */
export function launchId(input: unknown, details: unknown, isError: boolean): string | null {
  if (isError || !isObj(input) || !isObj(details)) return null;
  const a = actionOf(input);
  if (a !== null && a !== "resume") return null;
  return typeof details.runId === "string" && details.runId ? details.runId : typeof details.asyncId === "string" && details.asyncId ? details.asyncId : null;
}

/** Detached runs of this session that have not ended: a launch adds its id, a run-end event removes it. */
export function trackActive(active: Set<string>, input: unknown, details: unknown, isError: boolean): void {
  const id = launchId(input, details, isError);
  if (id) active.add(id);
}
export function endActive(active: Set<string>, data: unknown): void {
  if (isObj(data) && typeof data.runId === "string") active.delete(data.runId);
}

/**
 * Record a run id from a `subagent` tool_result. pi-subagents returns `details.runId`
 * (also `asyncId`) for a launch and for a resume. Only single-agent launches are recorded
 * (`agent`, no `tasks`/`chain`); a resume inherits the record of the run it resumed (the live-state row
 * follows it the same way, ChildRuns.onResumed).
 */
export function recordLaunch(runs: RunRegistry, input: unknown, details: unknown, isError: boolean, pick?: ModelPick): void {
  if (isError || !isObj(input) || !isObj(details)) return;
  const id = typeof details.runId === "string" && details.runId ? details.runId : typeof details.asyncId === "string" && details.asyncId ? details.asyncId : null;
  if (!id) return;
  const action = actionOf(input);
  if (action === "resume") {
    const prev = runs.get(resumeTarget(input) ?? "");
    if (prev) runs.set(id, { ...prev });
    return;
  }
  if (action !== null) return;
  if (Array.isArray(input.tasks) || Array.isArray(input.chain) || input.workflow !== undefined) return;
  if (typeof input.agent !== "string" || input.agent === "") return;
  const model = typeof input.model === "string" && input.model ? splitLevel(input.model).base : null;
  runs.set(id, { role: input.agent, model, ...(pick ? { pick } : {}) });
}

/**
 * Record the run id of any launch this session made (single, chain or tasks; a resume keeps the
 * roles of the run it resumed), for the ceremony gate (bound.ts): only run-end events of runs
 * listed here count toward `ceremony.required`.
 */
export function recordLaunchRoles(launched: Map<string, LaunchedRoles>, input: unknown, details: unknown, isError: boolean, picks?: ReadonlyMap<Json, ModelPick>): void {
  const id = launchId(input, details, isError);
  if (!id || !isObj(input)) return;
  if (actionOf(input) === "resume") {
    const prev = launched.get(resumeTarget(input) ?? "");
    if (prev) launched.set(id, [...prev]);
    return;
  }
  const roles: LaunchedRoles = launchSteps(input).flat();
  if (!roles.length) return;
  if (picks && (Array.isArray(input.tasks) || Array.isArray(input.chain))) {
    // pi-subagents structured-workflow-scripts.js gives every launch a key; completion arrays can omit unstarted steps.
    const entries: NonNullable<LaunchedRoles["workflowEntries"]> = new Map();
    const add = (step: unknown, key: string) => {
      if (!isObj(step) || typeof step.agent !== "string") return;
      const pick = picks.get(step);
      if (pick) entries.set(key, { role: step.agent, entry: pick.written });
    };
    if (Array.isArray(input.tasks)) input.tasks.forEach((step, i) => add(step, `task-${i + 1}`));
    else if (Array.isArray(input.chain)) input.chain.forEach((step, i) => {
      const key = `step-${i + 1}`;
      if (isObj(step) && Array.isArray(step.parallel)) step.parallel.forEach((child, j) => add(child, `${key}-${j + 1}`));
      else add(step, key);
    });
    if (entries.size) {
      roles.workflowEntries = entries;
      // Bound the in-flight choices without dropping the existing role records used after run end.
      let oldest: LaunchedRoles | undefined;
      let count = 0;
      for (const known of launched.values()) if (known.workflowEntries) {
        oldest ??= known;
        if (++count === MAX_REVIEWS) { delete oldest.workflowEntries; break; }
      }
    }
  }
  launched.set(id, roles);
}

/**
 * The steps a `subagent` call runs, for the revision rounds (rounds.ts): a launch's own steps,
 * a resume as one step of the resumed run's role (a resumed builder works on the reviewed
 * change again), nothing for any other action.
 */
export function roundSteps(input: Json, runs: RunRegistry): string[][] {
  if (!isObj(input)) return [];
  const action = actionOf(input);
  if (action === null) return launchSteps(input);
  const role = action === "resume" ? runs.get(resumeTarget(input) ?? "")?.role : undefined;
  return role ? [[role]] : [];
}

/** Run id a resume call names (`id`, else `runId`), or null when absent or the two differ. */
export function resumeTarget(input: Json): string | null {
  const id = typeof input.id === "string" ? input.id.trim() : "";
  const runId = typeof input.runId === "string" ? input.runId.trim() : "";
  if (id && runId && id !== runId) return null;
  return id || runId || null;
}

export interface ActionContext {
  allowWorkflow: boolean;
  runs: RunRegistry;
  /** Child role ids allowed now (merged config). */
  allowed: readonly string[];
  resolution: RoleResolution;
  /** High-stakes run ids and their persisted incomplete model (the registry is empty after reload). */
  hs?: { run: (id: string) => boolean; ranOn?: (id: string) => string | null };
  ranks: Map<string, Rank[]>;
  foreman: string | null;
  recordedRisk?: boolean;
}

/** Result of the action check: a block reason, or a pass (with a note when a loosening key let it through). */
export interface ActionDecision {
  block?: string;
  code?: "model_list_outdated" | "model_below_floor";
  /** Set when `allowWorkflow` let a workflow/schedule call through unchecked. */
  unchecked?: string;
}

/**
 * Check a `subagent` call's action and workflow parameters. Execution calls without a
 * workflow parameter pass here (the role and model checks handle them).
 */
export function subagentActionCheck(input: Json, c: ActionContext): ActionDecision {
  if (!isObj(input)) return {};
  const action = actionOf(input);
  const workflow = input.workflow !== undefined || input.workflowScript !== undefined;
  if (workflow) {
    if (!c.allowWorkflow) return { block: "pi-foreman: workflow scripts can launch any agent with any model, outside the role allowlist and the role map; the call is blocked. Launch roles directly with subagent({agent, task}). (safety.subagents.allowWorkflow enables it in the user or overlay config.)" };
    return { unchecked: "workflow" };
  }
  if (action === null) return {};
  const cls = classifyAction(action);
  if (cls === "manage") return {};
  if (cls === "workflow") {
    if (!c.allowWorkflow) return { block: `pi-foreman: subagent action '${action}' is blocked: schedules can launch any agent outside the role allowlist and the role map. Launch roles directly. (safety.subagents.allowWorkflow enables it in the user or overlay config.)` };
    return { unchecked: action };
  }
  if (cls === "block") {
    if (action === "append-step") return { block: "pi-foreman: subagent action 'append-step' is refused (removed upstream; it would add a step outside the role checks). Launch a fresh role instead." };
    const known = Object.prototype.hasOwnProperty.call(ACTION_TABLE, action);
    return { block: `pi-foreman: subagent action '${action}' is ${known ? `not allowed (${ACTION_TABLE[action].why})` : "unknown to pi-foreman and blocked"}.` };
  }
  return resumeCheck(input, c);
}

/**
 * `output` (a path) and `outputMode` make the pi-subagents runner write the child's final reply to
 * a file itself, outside every tool hook and edit check. Refused unless `output` is absent or
 * false and `outputMode` is absent, at the top level and in every tasks/chain/parallel step.
 */
export function outputPathBlock(input: Json): string | undefined {
  if (!isObj(input)) return undefined;
  const bad = (o: Json): boolean => (o.output !== undefined && o.output !== false) || o.outputMode !== undefined;
  let hit = bad(input);
  const visit = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const step of list) {
      if (!isObj(step)) continue;
      if (bad(step)) hit = true;
      visit(step.parallel);
    }
  };
  visit(input.tasks);
  visit(input.chain);
  if (!hit) return undefined;
  return "pi-foreman: subagent launch refused [launch_refused:output_path]: `output` and `outputMode` make the runner write the child's reply to a file with no write check. Omit both (or set output:false); a child that must write a file uses its own tools.";
}

/** With allowWorkflow on, an unchecked workflow/schedule launch at tier heavy (the builder gate does not see inside it). */
export function uncheckedHeavyBlock(unchecked: string | undefined, tier: string): string | undefined {
  if (!unchecked || tier !== "heavy") return undefined;
  return `pi-foreman: subagent launch refused [launch_refused:unchecked_heavy]: '${unchecked}' launches are not checked against the plan checkpoint, so they are refused at tier heavy. Launch roles directly with subagent({agent, task}).`;
}

function resumeCheck(input: Json, c: ActionContext): ActionDecision {
  const target = resumeTarget(input);
  const known = target ? c.runs.get(target) : undefined;
  const fresh = (role: string | undefined, why: string): ActionDecision => ({
    block: `pi-foreman: resume blocked: ${why}; launch a fresh ${cleanLine(role ?? "<role>", 64)} instead.`,
  });
  if (input.dir !== undefined) return fresh(known?.role, "resume by async directory is not checked");
  if (Array.isArray(input.chain) || Array.isArray(input.tasks)) return fresh(known?.role, "resume with an attached chain is not checked");
  if (!target) return fresh(undefined, "no single run id (id/runId missing or different)");
  const run = cleanLine(target, 128);
  const highStakes = c.hs?.run(target) === true;
  const role = highStakes ? "reviewer" : known?.role;
  if (!role) return fresh(undefined, `run '${run}' was not launched by this session`);
  if (!c.allowed.includes(role)) return fresh(undefined, `role '${cleanLine(role, 64)}' of run '${run}' is no longer an allowed role`);
  if (role === "reviewer") {
    const ranOn = known?.model ?? (highStakes ? c.hs?.ranOn?.(target) : null);
    if (!ranOn) return fresh(role, `the model of run '${run}' is not known`);
    const models = c.resolution.source === "cli" && c.resolution.provider ? reviewerModels(c.resolution.roles.reviewer?.model) : [];
    return models.some((m) => modelIdOf(m) === modelIdOf(ranOn)) ? {} : fresh(role, `run '${run}' ran on ${cleanLine(ranOn, 160)}, which is not in the current reviewer list`);
  }
  if (!known) return fresh(role, `run '${run}' was not launched by this session`);
  if (known.model === null) return fresh(known.role, `the model of run '${run}' is not known`);
  if (c.resolution.source !== "cli" || !c.resolution.provider) return fresh(known.role, "the role map is not resolved for an active provider");
  const resolved = c.resolution.roles[role];
  const list = listOf(resolved);
  if (!list.length) return fresh(role, `role '${cleanLine(role, 64)}' has no model for provider '${cleanLine(c.resolution.provider, 64)}'`);
  const floor: ModelFloor | undefined = role === "builder" && c.recordedRisk ? "risk" : known.pick?.floor;
  if (floor && resolved.modelListOutdated === true) return { code: "model_list_outdated", block: outdatedModelList(role, resolved, list, c.resolution.provider, "resume") };
  const written = known.pick?.written;
  const listed = written !== undefined && list.some((entry) => writtenModel(entry) === written);
  if (written === undefined || (!listed && !(known.pick?.offList && belowForeman(written, c.foreman, c.ranks)))) {
    return fresh(role, `run '${run}' ran on ${cleanLine(written ?? known.model, 160)}, which is not an allowed current pick. ${currentModelList(role, list)}`);
  }
  if (floor === "risk" && !isStrongModel(list, written, c.ranks)) {
    return { code: "model_below_floor", block: `pi-foreman: resume refused [model_below_floor]: run '${run}' ran on ${cleanLine(written, 160)}, below the current risk floor. ${currentModelList(role, list)} Launch a fresh ${cleanLine(role, 64)} instead.` };
  }
  return {};
}
