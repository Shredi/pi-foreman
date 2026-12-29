// Plan claim check (docs/ceremony.md, docs/review.md): a `[plan-review]` launch is refused until an explorer launched with the field
// `occasion: "claim-check"` ran to completion on the current plan version (the plan version hash, checkpoint.ts planHash). The report
// is checked only for the harness's stuck markers. "claim-check" is no review kind, so it is
// not in LAUNCH_OCCASIONS (occasion.ts); `takeClaimCheck` takes it out of the call before `takeLaunchFlags` sees it.
import { filler, fromJsonText } from "./jsontext.ts";
import { earlierFindingsBlock } from "./ledgerblock.ts";
import { launchEntries, RUNG_UP_MARKER, type Handoff } from "./ladder.ts";
import { runEndOf } from "./launchwait.ts";
import type { Json } from "./config.ts";
import { strOf } from "./strof.ts";

export const CLAIM_CHECK = "claim-check";
/** The session entry of the completed checks (own type: the ceremony entry stays as it is). */
export const CLAIM_CHECK_ENTRY = "pi-foreman-claim-check";
/** Completed checks kept (newest). */
export const CLAIM_CHECKS_MAX = 32;

/** What the claim check is told to do; the adapter prepends it to the explorer's task (the refusal and advice lines quote claimCheckCall instead). */
export function claimCheckInstructions(planPath: string): string {
  return `Read ${planPath}. A claim check ends when you cover its scope. Check the claims in this session's checkout (the current working directory), not in other checkouts or the installed package.
- If the task names questions, those are the whole scope apart from (e). Answer each named question for every plan the task names, with file:line evidence. "not decidable from the code" with the reason is an answer; skipping a question is not.
- If the task names no questions, do the general inventory. Start with the claims the plan's parts depend on. Check its claims about files, symbols, callers, consumers and tests. Report wrong or unverifiable claims with file:line evidence, or say if there are no code claims. Check four areas:
  (a) Summary against parts: flag each point where the Summary section says something its later parts, or the ledger, do not say or say otherwise. For this comparison, the ledger is the LEDGER-*.md file the task names, else the only LEDGER-*.md in the plan's .workflow folder; with none or several, say so and compare with the parts only.
  (b) Changed names: for changed exports, visible text and defaults, list callers, consumers and pinning tests found by a search (file:line), marking each one the plan does not name.
  (c) Platform premises: for each statement about Windows, macOS, Linux, paths, shells, file locks, processes or file-system behaviour without probe output or a source you could read, quote it.
  (d) Failure cases: for each step the plan changes, does it say what happens on resume, reload, feature off, child session, remote session, timeout and two at once, where that case can occur? List each gap in one line.
- (e) Leftovers: when the task carries earlier findings, quote for each one every passage in the Summary, parts, tests and ledger that still says the old thing.
- In the general inventory and in (e), list claims, names, premises, failure cases or leftovers you did not reach under \`unread\`. A report with that list is complete.
Keep the run short: one search per changed name, no test runs. Start with \`STATUS: stuck\` only if you could not read the plan or the code, or left a named question of any plan unanswered. Otherwise return your report and stop.`;
}

/** The launch call a refusal or an advice line names. */
export const claimCheckCall = (planPath: string): string => `subagent({agent: "explorer", occasion: "claim-check", task: "Check the code claims of ${planPath}."})`;

export function claimCheckRequiredText(planPath: string): string {
  return `pi-foreman: reviewer launch refused [plan_claim_check_required]: no completed claim check on the current version of ${planPath}. Launch first, alone and without a model field (it runs on the explorer's proposed entry): ${claimCheckCall(planPath)}. If the check ended stuck and did not count, retry it without a model field; the harness proposes a strong entry. Its completion notice starts your next turn; fix what it reports, then launch the plan review again. A body edit needs a new check; a ruling appended below the body does not.`;
}

export const CLAIM_CHECK_ROLE_TEXT = "pi-foreman: launch refused [claim_check_role]: occasion: claim-check is for an explorer launch; launch the check as its own explorer, subagent({agent: \"explorer\", occasion: \"claim-check\", task: \"Check the code claims of <plan path>.\"}).";
export const CLAIM_CHECK_SINGLE_TEXT = "pi-foreman: launch refused [claim_check_single]: a claim check is in a tasks or chain launch; launch the claim check alone: subagent({agent: \"explorer\", occasion: \"claim-check\", task: \"Check the code claims of <plan path>.\"}).";
export const CLAIM_CHECK_MODEL_TEXT = "pi-foreman: launch refused [claim_check_model]: omit the model field for a claim check. The harness picks from the explorer's list, including on a retry.";
export const CLAIM_CHECK_NO_PLAN_TEXT = "pi-foreman: launch refused [claim_check_no_plan]: the task names no readable plan file; name the plan file path in the task (plan-<topic>.md or plan-<topic>.html). A plan written in this same step does not exist yet at launch: write it first, launch the check in a later step.";

export interface TakenClaimCheck {
  /** The launch entries marked as a claim check (the call itself for a single launch). */
  entries: Json[];
  /** The call is a tasks or chain launch. */
  group: boolean;
}

/**
 * Take `occasion: "claim-check"` out of a `subagent` call: the entries (the call itself, or each tasks/chain entry) whose `occasion` decodes to exactly that value lose the field.
 * The value is read as `takeLaunchFlags` reads `occasion` (JSON-quoted text included). A group call's top level that carries it is returned as an entry too, so the caller refuses it.
 */
export function takeClaimCheck(input: Json): TakenClaimCheck {
  const group = Array.isArray(input.tasks) || Array.isArray(input.chain);
  const entries: Json[] = [];
  const is = (e: Json): boolean => e.occasion !== undefined && !filler(e.occasion) && fromJsonText(e.occasion, "string") === CLAIM_CHECK;
  for (const e of launchEntries(input)) {
    if (!is(e)) continue;
    delete e.occasion;
    entries.push(e);
  }
  if (group && is(input)) {
    delete input.occasion;
    entries.push(input);
  }
  return { entries, group };
}

/** Whether a run end counts as a completed check: completed, not timed out, not stopped, no error (the rule of bound.ts completedChildren). */
export function claimCheckCompleted(data: unknown): boolean {
  if (runEndOf(data)?.status !== "completed") return false;
  const d = data as Record<string, unknown>;
  const children = Array.isArray(d.results) && d.results.length > 0 ? d.results.filter((c): c is Record<string, unknown> => !!c && typeof c === "object") : [d];
  const ok = (c: Record<string, unknown>): boolean => (c.status === undefined || c.status === "completed") && c.success !== false && c.timedOut !== true && c.stopped !== true && !c.error;
  return ok(d) && children.length > 0 && children.every(ok);
}

export interface CheckedPlan {
  path: string;
  hash: string;
}

export interface ClaimLaunch {
  entry: Json;
  plans: CheckedPlan[];
  handoffs: Handoff[];
}

/**
 * Put the findings of each plan's last FAIL in front of the check's task, for its leftover list; none after a PASS or without a review. The adapter calls it
 * as the last change to the task text, so no parser of the launch path reads the findings; `before` runs first (it takes the cited items of the task without them).
 */
export function prependPlanFindings(launch: ClaimLaunch, latestOf: (planPath: string) => { verdict: string; earlier?: string[] } | null | undefined, before: () => void): void {
  if (typeof launch.entry.task !== "string") return;
  const blocks = launch.plans.flatMap((p) => {
    const latest = latestOf(p.path);
    const block = latest?.verdict === "fail" ? earlierFindingsBlock((latest.earlier ?? []).join("\n")) : "";
    return block ? [`${launch.plans.length > 1 ? `Findings of the plan ${p.path}:\n` : ""}${block}`] : [];
  });
  if (blocks.length === 0) return;
  before();
  launch.entry.task = blocks.join("") + launch.entry.task;
}

/** A single explorer's own report, not the runner's role heading nor any other result. */
function stuckHandoff(runId: string, data: unknown): Handoff | null {
  const d = data as { results?: { output?: unknown }[]; summary?: unknown } | undefined;
  const output = Array.isArray(d?.results) ? d.results[0]?.output : undefined;
  const end = runEndOf(data);
  const summary = typeof output === "string" ? output : (typeof d?.summary === "string" ? d.summary : "").replace(/^\s*explorer:[ \t]*\r?\n/, "");
  const stuck = summary.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 3).some((line) => line.startsWith(RUNG_UP_MARKER) || line.startsWith("STATUS: stuck"));
  return stuck ? { role: "explorer", runId, cause: "stuck", summary, resultPath: end?.resultPath ?? null } : null;
}

const HASH = /^[0-9a-f]{64}$/;

/** The completed checks of the newest claim-check entry of a session branch; every value that is not a path string with a hash is dropped. */
export function latestClaimChecks(entries: readonly unknown[]): CheckedPlan[] {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i] as { type?: unknown; customType?: unknown; data?: unknown } | null;
    if (!e || e.type !== "custom" || e.customType !== CLAIM_CHECK_ENTRY) continue;
    const d = e.data as { v?: unknown; checks?: unknown } | null | undefined;
    if (!d || typeof d !== "object" || d.v !== 1 || !Array.isArray(d.checks)) return [];
    const out: CheckedPlan[] = [];
    for (const c of d.checks as unknown[]) {
      const r = c as Partial<CheckedPlan> | null;
      if (r && typeof r === "object" && typeof r.path === "string" && r.path !== "" && typeof r.hash === "string" && HASH.test(r.hash)) out.push({ path: r.path, hash: r.hash });
    }
    return out.slice(-CLAIM_CHECKS_MAX);
  }
  return [];
}

/** Claim checks per plan path: the completed ones (persisted), stuck runs and launches in flight (memory only). */
export class ClaimChecks {
  /** Launches by tool call id until the launch result names the run, then by run id. */
  private readonly launches = new Map<string, { batch: number; bound: boolean; plans: Map<string, string>; strong: boolean }>();
  private readonly stuck = new Map<string, Handoff>();
  private checked = new Map<string, string>();

  /** Validate a marked launch and gather the stuck reports for any of its plans. */
  planLaunch(taken: TakenClaimCheck, pathsOf: (task: string) => string[], readPlan: (p: string, entry: Json) => CheckedPlan | undefined): ClaimLaunch | { reason: string; text: string } {
    if (taken.group) return { reason: "claim_check_single", text: CLAIM_CHECK_SINGLE_TEXT };
    const entry = taken.entries[0];
    if (entry.agent !== "explorer") return { reason: "claim_check_role", text: CLAIM_CHECK_ROLE_TEXT };
    if (entry.model !== undefined) return { reason: "claim_check_model", text: CLAIM_CHECK_MODEL_TEXT };
    const named = pathsOf(strOf(entry.task)).map((p) => readPlan(p, entry));
    const plans = [...new Map(named.filter((p) => p !== undefined).map((p) => [p.path, p])).values()];
    if (plans.length === 0) return { reason: "claim_check_no_plan", text: CLAIM_CHECK_NO_PLAN_TEXT };
    const handoffs = plans.flatMap((p) => this.stuck.get(p.path) ?? []);
    return { entry, plans, handoffs };
  }

  /** A valid claim-check launch (`launchKey`: its tool call id): the plan versions its explorer reads and whether a stuck result can count. The launch result binds the run, the run end records them. */
  noteLaunch(launchKey: string, plans: readonly CheckedPlan[], batch: number, strong = false): void {
    for (const [k, l] of this.launches) if (!l.bound && l.batch < batch) this.launches.delete(k); // a launch of an earlier batch that never got its result
    this.launches.delete(launchKey);
    this.launches.set(launchKey, { batch, bound: false, plans: new Map(plans.map((p) => [p.path, p.hash])), strong });
    while (this.launches.size > 64) this.launches.delete(this.launches.keys().next().value as string);
  }

  /** The launch started run `runId`. */
  bindRun(launchKey: string, runId: string): void {
    const l = this.launches.get(launchKey);
    if (!l) return;
    this.launches.delete(launchKey);
    l.bound = true;
    this.launches.set(runId, l);
  }

  /** The launch was refused or failed. */
  dropLaunch(launchKey: string): void {
    this.launches.delete(launchKey);
  }

  /** A plan write of tool batch `batch`: a launch of that batch still open takes the written version (its explorer reads those bytes). A launch of an earlier batch is not touched. */
  refreshLaunch(planPath: string, hash: string, batch: number): boolean {
    let any = false;
    for (const l of this.launches.values()) {
      if (l.batch !== batch || !l.plans.has(planPath)) continue;
      l.plans.set(planPath, hash);
      any = true;
    }
    return any;
  }

  /** The run ended: its launch note goes. Null means this was not a known claim check, regardless of its outcome. */
  onRunEnd(runId: string, completed: boolean, data?: unknown): { recorded: number; note?: string } | null {
    const l = this.launches.get(runId);
    if (!l) return null;
    this.launches.delete(runId);
    if (!completed) return { recorded: 0 };
    const handoff = stuckHandoff(runId, data);
    if (handoff && !l.strong) {
      for (const path of l.plans.keys()) this.stuck.set(path, handoff);
      return { recorded: 0 };
    }
    for (const [path, hash] of l.plans) {
      this.stuck.delete(path);
      this.checked.delete(path);
      this.checked.set(path, hash);
    }
    while (this.checked.size > CLAIM_CHECKS_MAX) this.checked.delete(this.checked.keys().next().value as string);
    return { recorded: l.plans.size, ...(handoff ? { note: `pi-foreman: claim check ${runId} ended stuck but counts: it ran on a strong entry. Read its report before the plan review.` } : {}) };
  }

  /** Whether a completed check exists for exactly this version of the plan. */
  isChecked(planPath: string, hash: string): boolean {
    return this.checked.get(planPath) === hash;
  }

  /** The completed checks, oldest first (the persisted shape). */
  all(): CheckedPlan[] {
    return [...this.checked].map(([path, hash]) => ({ path, hash }));
  }

  restore(list: readonly CheckedPlan[]): void {
    for (const c of list.slice(-CLAIM_CHECKS_MAX)) {
      this.checked.delete(c.path);
      this.checked.set(c.path, c.hash);
    }
    while (this.checked.size > CLAIM_CHECKS_MAX) this.checked.delete(this.checked.keys().next().value as string);
  }
}
