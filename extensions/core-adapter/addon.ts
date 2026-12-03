// The add-on API (docs/overlays.md, "Add-on API"): a second process-wide key beside the core claim, so `pi-foreman.core.v1` and the
// `foreman:ready` payload stay as they are. Pure parts live here (the hook list, the launch view an add-on gets, the per-checkout builder
// risk file, the review-state copy); index.ts wires them to sessions, the PR watches and the tool_call handler.
import * as fs from "node:fs";
import * as path from "node:path";
import { actionOf, resumeTarget } from "./actions.ts";
import { launchEntries } from "./ladder.ts";
import { filler, fromJsonText } from "./jsontext.ts";
import { launchOccasion } from "./occasion.ts";
import { REVIEW_ROLES } from "./rounds.ts";
import { liftSizing, RISKS, riskOf } from "./sizing.ts";
import { writeAtomic } from "./statefile.ts";
import type { ReviewRecord } from "./reviews.ts";

export const ADDON_KEY = Symbol.for("pi-foreman.addon.v1");
export const ADDON_FEATURES = ["beforeLaunch", "prHeadChanged", "prLabel", "reviewState"] as const;
export const HEAD_CHANGED_EVENT = "foreman:pr_head_changed";

/** What `onBeforeLaunch` gets: the launch as the model wrote it, after the same field lift the launch uses. */
export interface BeforeLaunchInfo {
  sessionId: string;
  /** The agent of the call, or of its first entry in a tasks or chain launch; for a resume the stored role of the resumed run, absent when it cannot be resolved. */
  agent?: string;
  /** Set for a `subagent` action call that is hooked (it may start a child: `resume`, `schedule.*`, any action not known to start nothing); absent for a plain launch. */
  action?: string;
  /** Set (true) for a `{workflow}` or `{workflowScript}` call: a script can start any agent, so `agent` and `tasks` hold only what the structured args name. */
  workflow?: true;
  /** The action of a `schedule.*` call that is hooked (`schedule.create`, `schedule.resume`, `schedule.run`, `schedule.run-due`, or an unknown one). */
  schedule?: string;
  /** Set (true) for a resume of a stored run; `runId` is that run. */
  resume?: true;
  runId?: string;
  /** A reviewer launch's review kind (`item` when it names none). */
  occasion?: string;
  /** The risk tags of the launch; for a `[pre-pr]` launch the harness's own union (builder tags of its checkout plus the launch's field). */
  risk?: string[];
  items?: unknown;
  tasks: { agent: string; task: string }[];
  cwd: string;
}

export type BeforeLaunchResult = { block: string } | undefined | void;
export type BeforeLaunchFn = (info: BeforeLaunchInfo) => BeforeLaunchResult | Promise<BeforeLaunchResult>;

export interface PrLabelInput {
  sessionId: string;
  cwd: string;
  repo: string;
  number: number;
  label: string;
  on: boolean;
  host?: string;
}

export interface ReviewStateView {
  verdict: "pass" | "fail";
  head: string | null;
  checkout: string;
  at: number | null;
  risk: string[];
}

export interface AddonApi {
  api: 1;
  features: readonly string[];
  onBeforeLaunch(fn: BeforeLaunchFn): () => void;
  prLabel(input: PrLabelInput): Promise<{ ok: boolean; reason?: string }>;
  reviewState(input: { sessionId: string; cwd: string }): Promise<ReviewStateView | null>;
}

/** How long one before-launch hook may take; a hook that has not answered by then blocks the launch. */
export const HOOK_DEADLINE_MS = 10_000;
/**
 * The `subagent` actions known to start nothing (read, status and management of pi-subagents' SUBAGENT_ACTIONS). Every other call is hooked
 * (fail closed): an action this list does not name, including one a later pi-subagents adds, is seen by the hooks.
 */
const NON_STARTING_ACTIONS: readonly string[] = [
  "list", "get", "models", "children.list", "guide", "validate", "status", "interrupt", "stop", "dismiss", "doctor",
  "command.status", "command.cancel", "watchdog.status", "lane.status", "mission.list", "mission.show", "refine.show", "inspector.status", "project.status",
  "schedule.list", "schedule.show", "schedule.history", "schedule.pause", "schedule.delete",
];

/** The registered before-launch hooks. A hook that throws, rejects, times out or answers a block stops the launch. */
export class BeforeLaunchHooks {
  private fns = new Set<BeforeLaunchFn>();

  private readonly deadlineMs: number;

  constructor(deadlineMs: number = HOOK_DEADLINE_MS) {
    this.deadlineMs = deadlineMs;
  }

  on(fn: BeforeLaunchFn): () => void {
    this.fns.add(fn);
    return () => void this.fns.delete(fn);
  }

  get size(): number {
    return this.fns.size;
  }

  /** The refusal text of the first hook that blocks (or fails); undefined when every hook lets the launch go. Hooks run in order, one at a time. */
  async check(info: BeforeLaunchInfo): Promise<string | undefined> {
    for (const fn of [...this.fns]) {
      try {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<never>((_, rej) => {
          timer = setTimeout(() => rej(new Error("hook timed out")), this.deadlineMs);
        });
        let r: BeforeLaunchResult;
        try {
          r = await Promise.race([Promise.resolve(fn(structuredClone(info))), late]);
        } finally {
          clearTimeout(timer);
        }
        if (r && typeof r === "object" && "block" in r) {
          const why = (r as { block: unknown }).block;
          return `pi-foreman: launch blocked by an add-on: ${typeof why === "string" && why.trim() ? why : "addon refused the launch"}`;
        }
      } catch (err) {
        return `pi-foreman: launch refused [addon_error]: a before-launch hook of an add-on failed (${(err as Error)?.message ?? String(err)}); the launch is not started.`;
      }
    }
    return undefined;
  }
}

/**
 * The launch view of a `subagent` call: a copy of the input with the misplaced launch fields lifted to the top level (liftSizing; the call itself is
 * never changed). Null when the call names no agent (a management call). `risk` is the launch's own declared field.
 * Fail closed: every call is hooked except an action in NON_STARTING_ACTIONS. An action call gets a view with `action` (a `schedule.*` one also `schedule`;
 * a resume `resume`, `runId`); `role` is the stored role of a resumed run (undefined when unknown). A `{workflow}`/`{workflowScript}` call gets `workflow: true`
 * and the agents of its structured `tasks`/`chain`/`agent` when it has them (the script text is never read). A call with no action, no agent and no workflow is null.
 */
export function launchView(input: Record<string, unknown>, sessionId: string, cwd: string, role?: string): BeforeLaunchInfo | null {
  const action = actionOf(input);
  if (action !== null) {
    if (NON_STARTING_ACTIONS.includes(action)) return null;
    const agent = role ?? (typeof input.agent === "string" && input.agent ? input.agent : undefined);
    const info: BeforeLaunchInfo = { sessionId, action, tasks: agent ? [{ agent, task: "" }] : [], cwd: typeof input.cwd === "string" && input.cwd ? input.cwd : cwd };
    if (agent) info.agent = agent;
    if (action.startsWith("schedule.")) info.schedule = action;
    if (input.workflow !== undefined || input.workflowScript !== undefined) info.workflow = true;
    if (action === "resume" || action === "steer") {
      if (action === "resume") info.resume = true;
      const id = resumeTarget(input);
      if (id) info.runId = id;
    }
    return info;
  }
  const copy = JSON.parse(JSON.stringify(input)) as Record<string, unknown>;
  liftSizing(copy);
  const entries = launchEntries(copy).filter((e) => typeof e.agent === "string");
  const workflow = input.workflow !== undefined || input.workflowScript !== undefined;
  if (entries.length === 0) {
    const named = ["agent", "tasks", "chain"].some((k) => input[k] !== undefined);
    if (!workflow && !named) return null;
    return { sessionId, ...(workflow ? { workflow: true } : {}), tasks: [], cwd: typeof copy.cwd === "string" && copy.cwd ? copy.cwd : cwd };
  }
  const src = typeof copy.agent === "string" ? copy : entries[0];
  const agent = src.agent as string;
  const info: BeforeLaunchInfo = {
    sessionId,
    agent,
    tasks: entries.map((e) => ({ agent: e.agent as string, task: typeof e.task === "string" ? e.task : "" })),
    cwd: typeof src.cwd === "string" && src.cwd ? src.cwd : typeof copy.cwd === "string" && copy.cwd ? copy.cwd : cwd,
  };
  if (workflow) info.workflow = true;
  if (REVIEW_ROLES.includes(agent)) {
    const taken = filler(src.occasion) ? undefined : fromJsonText(src.occasion, "string");
    const r = launchOccasion(src, taken, copy.reason);
    if (!("refused" in r)) info.occasion = r.occasion;
  }
  const risk = riskOf(src.risk ?? copy.risk);
  if (risk.length > 0) info.risk = risk;
  if (src.items !== undefined && !filler(src.items)) info.items = fromJsonText(src.items, "array");
  return info;
}

/** `<state>/sessions/<sid>/builder-risk.json`: the risk tags of this session's builder launches per checkout. */
export const builderRiskFile = (stateDir: string, sessionId: string): string => path.join(stateDir, "sessions", sessionId, "builder-risk.json");

/** The stored tags per checkout; a missing, unreadable or malformed file gives none, a malformed entry is dropped. */
export function readBuilderRisk(file: string): Record<string, string[]> {
  let doc: unknown;
  try {
    doc = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
  const out: Record<string, string[]> = {};
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return out;
  for (const [k, v] of Object.entries(doc as Record<string, unknown>)) {
    if (!Array.isArray(v)) continue;
    const tags = v.filter((t): t is string => typeof t === "string" && (RISKS as readonly string[]).includes(t));
    if (tags.length > 0) out[k] = [...new Set(tags)];
  }
  return out;
}

/** Adds `tags` to the checkout's list (atomic write). Throws when the file cannot be written: a lost tag would understate the risk. */
export function addBuilderRisk(file: string, checkout: string, tags: readonly string[]): void {
  if (tags.length === 0) return;
  const doc = readBuilderRisk(file);
  const merged = [...new Set([...(doc[checkout] ?? []), ...tags])];
  if (merged.length === (doc[checkout] ?? []).length) return;
  doc[checkout] = merged;
  writeAtomic(file, doc);
}

/** The risk of a `[pre-pr]` reviewer launch: the builder tags stored for its checkout plus the launch's own field, in the `RISKS` order. */
export function prRiskOf(file: string, checkout: string, explicit: readonly string[]): string[] {
  const all = new Set([...(readBuilderRisk(file)[checkout] ?? []), ...explicit]);
  return RISKS.filter((r) => all.has(r));
}

/** The newest code review record of `checkout` as the read-only view; null when there is none. A copy: the live record is never handed out. */
export function reviewStateOf(records: readonly ReviewRecord[], checkout: string): ReviewStateView | null {
  const r = records.findLast((x) => x.kind !== "plan" && x.cwd === checkout);
  if (!r) return null;
  return { verdict: r.verdict, head: r.head, checkout, at: typeof r.at === "number" ? r.at : null, risk: [...(r.risk ?? [])] };
}

export function createAddonApi(parts: Omit<AddonApi, "api" | "features" | "onBeforeLaunch"> & { hooks: BeforeLaunchHooks }): AddonApi {
  return {
    api: 1,
    features: [...ADDON_FEATURES],
    onBeforeLaunch: (fn) => parts.hooks.on(fn),
    prLabel: parts.prLabel,
    reviewState: parts.reviewState,
  };
}

/** Sets the process-wide key; the returned function removes it when it still holds this object. */
export function installAddon(api: AddonApi, g: Record<symbol, unknown> = globalThis as unknown as Record<symbol, unknown>): () => void {
  g[ADDON_KEY] = api;
  return () => {
    if (g[ADDON_KEY] === api) delete g[ADDON_KEY];
  };
}
