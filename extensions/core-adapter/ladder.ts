// Role ladder (frugal roles, D2 / ruling 19): two rungs per role, `model` (bottom) and `strong`.
//
// Climb triggers:
//   (a) context: a child on its bottom rung whose last call's context (input + cacheRead +
//       cacheWrite) grew by more than strongAbove over its first call's context (the fixed prompt
//       baseline) is steered once to stop and return a handoff report whose
//       first line is `RUNG_UP: context` (child side, single launches: the binding carries the limit);
//   (b) stuck: a child report with `STATUS: stuck` or "own checks failed";
//   (c) foreman: `model: "strong"` plus a `reason` on the launch.
// A run that ends on its bottom rung with (a) or (b) is climb-eligible: the foreman's launch result
// gets a hint, and the next `strong` launch of that role gets the handoff (the prior report,
// bounded, its result path and the ledger item lines) prepended to its task. A `strong` launch
// with no reason and no trigger for that role (eligible run, heavy-tier builder, strongOnRevision
// revision) is refused. The harness never relaunches by itself (design/architecture.md, ladder).
//
//   (d) turns: a child on its bottom rung past childMaxTurns assistant turns is steered once to
//       hand off (`RUNG_UP: turns`); on the top rung it is steered to stop and report (a looping
//       small model is the failure this catches).
//   (f) context cap: a child (any rung, single launches) whose last call's context reaches ladder.contextCap.<role>
//       (default builder 250000, 0 = off) is steered once to hand off (`RUNG_UP: context`). On the bottom rung this is
//       climb-eligible as for (a). A top-rung run is no climb source, so its handoff goes into `topHandoffs`: the next
//       single launch with a foreman-written `model: "strong"` takes it (a fresh run on the same rung, reason `context`).
// The bottom rung never escalates thinking (launchmodel.ts: a configured rung level wins); the
// climb is by model.
//
// strongAbove / childMaxTurns: roles.<role>.<key>, else providers.<p>.<key>, else ladder.<key>,
// else 100000 / 60; ladder.maxTurns.<role> wins over the childMaxTurns lookup (builder 100 by default).
//
//   (e) review_fail: a builder revision launched while the latest review verdict is FAIL goes to
//       the strong rung when strongOnRevision resolves true (same lookup; L1 ladder.strongOnRevision
//       true). A revision without a FAIL climbs only with providers.<p>.strongOnRevision true
//       (reason revision). The finish gate refuses once more, uncounted, while that climb is open.
//       With providers.<p>.ranks the review_fail target is max(current, strong) by rank (current = the
//       explicit launch model, else the live rung): a model above the strong rung stays (rung_top,
//       reason `already above strong rung`), an explicit model below it rises to the strong rung unless
//       it is allowed and carries a `reason` (in which case it is honoured without climbing).
//
// An automatic climb the rank policy refuses (strongAllowed false) is skipped, not refused: review_fail/revision (above) and the
// climbs the harness picks by itself, a sizing rule (opts.sizing) and the heavy-tier default. The entry keeps the model it would
// have had (live rung, else bottom), the Climb has RANK_CAPPED_REASON, `skipped` and, for a harness pick, `source` (`sizing:<rule>`
// or `heavy`). A foreman-written `strong` is never skipped; the rank loop (index.ts) still checks every launched model.
//
// The live rung: `live` holds each role's model of its latest launch (single, tasks, chain,
// parallel). A climb starts from that model; when it already is the strong rung there is no
// rung_up, the trace records `rung_top {role, model, reason}` and the launch proceeds unchanged.
import { HANDOFF_CLOSE, HANDOFF_OPEN, neutraliseMarkers } from "./blockmarkers.ts";
import { get, type Json } from "./config.ts";
import { splitLevel, type Tier } from "./launchmodel.ts";
import type { RunEnd } from "./launchwait.ts";
import { NO_TOOL_LINE } from "./worktool.ts";
import { tierOf, type Rank } from "./ranks.ts";

/** Trace reason of a review_fail climb whose launch model already ranks above the strong rung (it stays). */
export const ABOVE_STRONG_REASON = "already above strong rung";

/** Trace reason of an automatic climb that is skipped because the rank policy refuses the strong rung (the launch keeps its model). */
export const RANK_CAPPED_REASON = "strong rung refused by rank policy";

export const DEFAULT_STRONG_ABOVE = 100_000;
export const RUNG_UP_MARKER = "RUNG_UP:";
export const DEFAULT_CHILD_MAX_TURNS = 60;
export const HANDOFF_MAX = 8_000;
/** Default `ladder.contextCap.<role>`: absolute context tokens of one call. A role with no entry has no cap. */
export const DEFAULT_CONTEXT_CAP: Record<string, number> = { builder: 250_000 };
const LEDGER_LINES_MAX = 12;
/** The turn warning (`ChildLadder.warnOf`): at this share of the limit, for a limit of at least this many turns. */
const WARN_SHARE = 0.8;
const WARN_MIN_TURNS = 10;

export type ClimbCause = "context" | "turns" | "stuck" | "checks_failed";

const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const posInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;

/** A per-role, per-provider, ladder-wide positive integer knob (see the module comment). */
function knob(config: Json | undefined, provider: string | undefined, role: string, key: string, dflt: number): number {
  for (const v of [get(config, `roles.${role}.${key}`), provider ? get(config, `providers.${provider}.${key}`) : undefined, get(config, `ladder.${key}`)]) {
    if (posInt(v)) return v;
  }
  return dflt;
}

/** strongOnRevision of `role` on `provider`: roles.<role>, else providers.<p>, else ladder; unset = false. */
export function strongOnRevision(config: Json | undefined, provider: string | undefined, role: string): boolean {
  for (const v of [get(config, `roles.${role}.strongOnRevision`), provider ? get(config, `providers.${provider}.strongOnRevision`) : undefined, get(config, `ladder.strongOnRevision`)]) {
    if (typeof v === "boolean") return v;
  }
  return false;
}

/**
 * The climb of a builder revision launch: "review_fail" after a reviewer FAIL with strongOnRevision
 * on; "revision" without a FAIL only when providers.<p>.strongOnRevision is explicitly true; else null.
 */
export function revisionClimb(config: Json | undefined, provider: string | undefined, failed: boolean): "review_fail" | "revision" | null {
  if (!strongOnRevision(config, provider, "builder")) return null;
  if (failed) return "review_fail";
  return provider && get(config, `providers.${provider}.strongOnRevision`) === true ? "revision" : null;
}

/** The strongAbove limit of `role` on `provider`. */
export function strongAbove(config: Json | undefined, provider: string | undefined, role: string): number {
  return knob(config, provider, role, "strongAbove", DEFAULT_STRONG_ABOVE);
}

/** The turn cap of `role` on `provider`: ladder.maxTurns.<role>, else the childMaxTurns lookup (the fallback). */
export function childMaxTurns(config: Json | undefined, provider: string | undefined, role: string): number {
  const v = get(config, `ladder.maxTurns.${role}`);
  return posInt(v) ? v : knob(config, provider, role, "childMaxTurns", DEFAULT_CHILD_MAX_TURNS);
}

/** The context cap of `role` (ladder.contextCap.<role>, else the coded default); 0 = off. */
export function contextCap(config: Json | undefined, role: string): number {
  const v = get(config, `ladder.contextCap.${role}`);
  if (typeof v === "number" && Number.isInteger(v) && v >= 0) return v;
  return DEFAULT_CONTEXT_CAP[role] ?? 0;
}

/** Context tokens of one call: input + cacheRead + cacheWrite of its usage. */
export function contextTokens(usage: unknown): number {
  if (!isObj(usage)) return 0;
  const n = (k: string): number => (typeof usage[k] === "number" && Number.isFinite(usage[k]) ? (usage[k] as number) : 0);
  return n("input") + n("cacheRead") + n("cacheWrite");
}

export interface ChildSteer {
  trigger: "context" | "turns";
  text: string;
  /** context: tokens of the call; turns: assistant turns so far. */
  count: number;
  /** context: the first call's context tokens (the baseline the growth is measured from). */
  baseline?: number;
  /** context: the steer came from the absolute `contextCap`, not the growth limit. */
  cap?: number;
  /** turns: the turn limit that was passed. */
  limit?: number;
  rung: "bottom" | "top";
}

/**
 * Child side, one instance per child session: counts assistant turns and steers at most once.
 * Bottom rung: context grown by more than strongAbove over the first call's context or turns above childMaxTurns -> handoff report marked
 * `RUNG_UP: context|turns` (climb-eligible). Top rung (strong, or no strong mapped): turns above
 * childMaxTurns -> stop and report. No limits (no binding, tasks/chain children) = no checks.
 */
export class ChildLadder {
  private steered = false;
  private warned = false;
  private turns = 0;
  private baseline: number | null = null;
  private readonly o: { strongAbove?: number; maxTurns?: number; contextCap?: number; bottom?: boolean };
  constructor(o: { strongAbove?: number; maxTurns?: number; contextCap?: number; bottom?: boolean } | undefined) {
    this.o = o ?? {};
  }

  /** One assistant message_end: the steer to send, else null. */
  onUsage(usage: unknown): ChildSteer | null {
    this.turns++;
    const tokens = contextTokens(usage);
    const prior = this.baseline;
    if (prior === null && tokens > 0) this.baseline = tokens;
    if (this.steered) return null;
    const rung = this.o.bottom ? "bottom" : "top";
    if (prior !== null && this.o.bottom && posInt(this.o.strongAbove) && tokens - prior > this.o.strongAbove) {
      this.steered = true;
      return { trigger: "context", count: tokens, baseline: prior, rung, text: steerText("context", `your context grew by ${tokens - prior} tokens since your first call (${tokens} now), above strongAbove ${this.o.strongAbove} for this model`) };
    }
    if (posInt(this.o.contextCap) && tokens >= this.o.contextCap) {
      this.steered = true;
      return { trigger: "context", count: tokens, cap: this.o.contextCap, rung, text: steerText("context", `your context reached ${tokens} tokens, at or above the context cap ${this.o.contextCap}`, "The foreman relaunches a fresh run with your report.") };
    }
    if (posInt(this.o.maxTurns) && this.turns > this.o.maxTurns) {
      this.steered = true;
      const why = `you have used ${this.turns} turns, above childMaxTurns ${this.o.maxTurns}`;
      return { trigger: "turns", count: this.turns, limit: this.o.maxTurns, rung, text: this.o.bottom ? steerText("turns", why) : `pi-foreman ladder: ${why}. Stop now and start no new work. Reply with your report: Done, Remaining, Files touched, and what kept you looping.` };
    }
    return null;
  }

  /**
   * The one warning before the cap (call after `onUsage` of the same message): at 80 % of `maxTurns`, for a limit of 10 or more (below that 80 % is too close to the cap to help),
   * once, and not after the cap steer. It sets no `steered`: the cap steer still fires.
   */
  warnOf(turns: number = this.turns): { text: string; turns: number; limit: number } | null {
    const max = this.o.maxTurns;
    if (this.warned || this.steered || !posInt(max) || max < WARN_MIN_TURNS || turns < Math.ceil(WARN_SHARE * max) || turns > max) return null;
    this.warned = true;
    return { turns, limit: max, text: `pi-foreman ladder: ${turns} of ${max} turns used; finish your work and do your end step within the next ${max - turns} turns.` };
  }
}

export function steerText(trigger: "context" | "turns", why: string, last = "The foreman relaunches the task on a stronger model with your report."): string {
  return [
    `pi-foreman ladder: ${why}. Stop now and start no new work.`,
    `Reply with a handoff report. Its first line is exactly: ${RUNG_UP_MARKER} ${trigger}`,
    "Then: Done: <what is finished>; Remaining: <what is left>; Files touched: <paths>.",
    last,
  ].join("\n");
}

/** Why a child report asks for a climb, or null. */
export function climbCause(summary: string): ClimbCause | null {
  // The run-end summary may put a "<role>:" line before the child's own first line.
  const first = summary.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 3).find((l) => l.startsWith(RUNG_UP_MARKER)) ?? "";
  if (first) return /turns/i.test(first) ? "turns" : /stuck/i.test(first) ? "stuck" : /check/i.test(first) ? "checks_failed" : "context";
  if (/^\s*STATUS:\s*stuck\b/im.test(summary)) return "stuck";
  if (/\bown checks failed\b/i.test(summary)) return "checks_failed";
  return null;
}

/** Why the run ended stuck, regardless of rung; an open part counts unless the reporting tool was missing. */
export function runEndCause(end: RunEnd, partsOpen?: string | null, claimCheck = false): ClimbCause | null {
  // Policy and repeat-refusal stops are never climb-eligible; claim checks authorize only their own retry.
  if (end.policyBlock || end.repeatRefusal || claimCheck) return null;
  return climbCause(end.summary) ?? (partsOpen && partsOpen !== NO_TOOL_LINE ? "stuck" : null);
}

export interface Handoff {
  role: string;
  runId: string;
  cause: ClimbCause;
  summary: string;
  resultPath: string | null;
}

/** One line for the foreman's launch result when a top-rung run stopped at the context cap. */
export function topClimbHint(h: Handoff): string {
  return `pi-foreman ladder: run ${h.runId} (${h.role}) stopped at the context cap. Relaunch ${h.role} with model "strong" for a fresh run; the harness prepends this run's report.`;
}

/** One line for the foreman's launch result when a run ended climb-eligible. */
export function climbHint(h: Handoff): string {
  return `pi-foreman ladder: run ${h.runId} (${h.role}) ended climb-eligible (${h.cause}). Relaunch it with model "strong" (a reason is optional now); the harness prepends this run's report and the ledger items to the task.`;
}

// Same line format as core/scripts/ledger.py ITEM_RE (ledgercall.ts ITEM_LINE).
const ITEM_LINE = /^\s*[-*] \[(.)\]\s+(?:deferred:.*? — )?(\d+|V)\.(?:\s+|$)/;

const ledgerItemRows = (ledger: string): { line: string; id: string; open: boolean }[] => {
  const items: { line: string; id: string; open: boolean }[] = [];
  let fenced = false;
  for (const line of ledger.split(/\r?\n/)) {
    if (line.trimStart().startsWith("```")) fenced = !fenced;
    const m = fenced ? null : ITEM_LINE.exec(line);
    if (m) items.push({ line: line.trim(), id: m[2], open: m[1] === " " });
  }
  return items;
};

/** Ledger item lines the task names ("item 3", "items 1, 2 and 4", "#5"); with none named, the open items. */
export function ledgerLines(ledger: string | null, task: string): string[] {
  if (!ledger) return [];
  const items = ledgerItemRows(ledger);
  const named = new Set<string>();
  for (const m of task.matchAll(/\bitems?\s+((?:\d+|V)(?:\s*(?:,|and|&)\s*(?:\d+|V))*)/gi)) for (const id of m[1].split(/\s*(?:,|and|&)\s*/i)) named.add(id.toUpperCase());
  for (const m of task.matchAll(/#(\d+)\b/g)) named.add(m[1]);
  const pick = named.size ? items.filter((i) => named.has(i.id)) : items.filter((i) => i.open);
  return pick.slice(0, LEDGER_LINES_MAX).map((i) => i.line);
}

/** The id ("3", "V") of a ledger item line, null for any other line. */
export const ledgerLineId = (line: string): string | null => ITEM_LINE.exec(line)?.[2].toUpperCase() ?? null;

/** The ledger text without the item lines of `ids` and the note lines (`  > ...`) directly under them. */
export function ledgerWithout(ledger: string, ids: ReadonlySet<string>): string {
  const out: string[] = [];
  let fenced = false;
  let drop = false;
  for (const line of ledger.split(/\r?\n/)) {
    if (line.trimStart().startsWith("```")) fenced = !fenced;
    const m = fenced ? null : ITEM_LINE.exec(line);
    if (m) {
      drop = ids.has(m[2].toUpperCase());
      if (!drop) out.push(line);
    } else if (drop && !fenced && /^\s+>/.test(line)) continue;
    else {
      drop = false;
      out.push(line);
    }
  }
  return out.join("\n");
}

/** The item lines of a structured id list (every listed item that exists), else both open and closed items (open prioritized first when > `LEDGER_LINES_MAX`); at most `LEDGER_LINES_MAX` lines, `more` counts the rest. */
export function ledgerLinesOf(ledger: string | null, ids: readonly (number | string)[]): { lines: string[]; more: number } {
  if (!ledger) return { lines: [], more: 0 };
  const items = ledgerItemRows(ledger);
  const want = new Set(ids.map((i) => String(i).toUpperCase()));
  const pick = want.size
    ? items.filter((i) => want.has(i.id))
    : items.length <= LEDGER_LINES_MAX
      ? items
      : [...items.filter((i) => i.open), ...items.filter((i) => !i.open)];
  return { lines: pick.slice(0, LEDGER_LINES_MAX).map((i) => i.line), more: Math.max(0, pick.length - LEDGER_LINES_MAX) };
}

/**
 * Every open item line of a ledger with the note lines (`  > ...`, the shape `foreman_ledger note` writes) directly under it, in file order and without the
 * item cap `ledgerLines` has. Chosen by the line's structure only: no wording is read.
 */
export function ledgerOpenBlocks(ledger: string | null): string[] {
  if (!ledger) return [];
  const out: string[] = [];
  let fenced = false;
  let open = false;
  for (const line of ledger.split(/\r?\n/)) {
    if (line.trimStart().startsWith("```")) fenced = !fenced;
    const m = fenced ? null : ITEM_LINE.exec(line);
    if (m) {
      open = m[1] === " ";
      if (open) out.push(line.trim());
    } else if (open && !fenced && /^\s+>/.test(line)) out.push(line.trim());
    else open = false;
  }
  return out;
}

/** The item lines of `ids` (every one that exists, open or closed, in file order, no cap) with the note lines (`  > ...`) directly under each; structure only. */
export function ledgerBlocksOf(ledger: string | null, ids: readonly (number | string)[]): string[] {
  if (!ledger) return [];
  const want = new Set(ids.map((i) => String(i).toUpperCase()));
  const out: string[] = [];
  let fenced = false;
  let take = false;
  for (const line of ledger.split(/\r?\n/)) {
    if (line.trimStart().startsWith("```")) fenced = !fenced;
    const m = fenced ? null : ITEM_LINE.exec(line);
    if (m) {
      take = want.has(m[2].toUpperCase());
      if (take) out.push(line.trim());
    } else if (take && !fenced && /^\s+>/.test(line)) out.push(line.trim());
    else take = false;
  }
  return out;
}

export { HANDOFF_CLOSE, HANDOFF_OPEN };

/** The block prepended to the strong launch's task. */
export function handoffBlock(h: Handoff, ledger: string[]): string {
  const s = neutraliseMarkers(h.summary.length > HANDOFF_MAX ? `${h.summary.slice(0, HANDOFF_MAX)}\n[... cut at ${HANDOFF_MAX} characters; the full report is under the result path]` : h.summary || "(no output)");
  return [
    `${HANDOFF_OPEN} The previous ${h.role} run ${neutraliseMarkers(h.runId)} stopped (${neutraliseMarkers(h.cause)}). Continue from its report; do not redo finished work.`,
    `Previous report:\n${s}`,
    ...(h.resultPath ? [`Full result: ${neutraliseMarkers(h.resultPath)}`] : []),
    ...(ledger.length ? [`Ledger items:\n${neutraliseMarkers(ledger.join("\n"))}`] : []),
    HANDOFF_CLOSE,
    "",
  ].join("\n");
}

export interface Climb {
  entry: Json;
  role: string;
  from: string;
  to: string;
  /** context | stuck | checks_failed | foreman | sizing | heavy | revision | review_fail | already above strong rung */
  reason: string;
  handoff?: Handoff;
  /** Plan-scoped reports; not taken from or consumed in the role's handoff stores. */
  claimHandoffs?: readonly Handoff[];
  /** The live model already is the strong rung: traced as rung_top, not rung_up. */
  top?: boolean;
  /** RANK_CAPPED_REASON: the strong rung model the climb would have gone to. */
  skipped?: string;
  /** With RANK_CAPPED_REASON, a climb the harness picked itself: `sizing:<rule>` or `heavy` (traced as `source`). */
  source?: string;
  /** With RANK_CAPPED_REASON on an automatic revision climb: the revision reason (`review_fail` or `revision`). */
  revisionReason?: string;
  /** The strong rung model the rank policy refuses: the pending handoff went to this default-rung launch instead of a strong one. */
  handoffFor?: string;
  /** The handoff is a top-rung run's (LadderState.topHandoffs), not an eligible one. */
  fromTop?: true;
}

export interface LadderOptions {
  tier?: Tier;
  /** strongOnRevision applies to this launch (a revision relaunch). */
  preferStrong?: boolean;
  /** The rung_up reason of a preferStrong climb (default "revision"). */
  revisionReason?: "revision" | "review_fail";
  /** Provider ranks (ranks.ts ranksOf): a review_fail climb targets max(current, strong) by rank. */
  ranks?: Map<string, Rank[]>;
  /** Builder entries whose launch sizing (sizing.ts) asks for the strong rung: reason `sizing`, no `reason` field needed. */
  sizing?: ReadonlySet<Json>;
  /** Whether the rank loop lets this builder entry run on the strong rung model; false skips an automatic climb (RANK_CAPPED_REASON). */
  strongAllowed?: (entry: Json, strongModel: string) => boolean;
  /** The sizing rule that rated a `sizing` entry, for the trace of a skipped climb (default `sizing`). */
  sizingSource?: (entry: Json) => string | undefined;
  /** Whether applyLaunchModels passes this explicit builder model through (ranks.ts explicitModelAllowed); any other value of a capped entry (with no callback: a `/` model passes) runs on the live or bottom rung. */
  explicitAllowed?: (model: string) => boolean;
  /** A validated claim-check launch. Its reports alone authorize and brief the strong retry. */
  claimCheck?: { entry: Json; handoffs: readonly Handoff[] };
}

/** Whether model `a` ranks strictly above `b` (lower tier number); null when either is unranked. */
export function ranksAbove(ranks: Map<string, Rank[]> | undefined, a: string, b: string): boolean | null {
  if (!ranks || ranks.size === 0) return null;
  const ta = tierOf(ranks, a);
  const tb = tierOf(ranks, b);
  return ta === null || tb === null ? null : ta < tb;
}

/** Foreman side: rung per launch, climb-eligible runs per role. */
export class LadderState {
  private readonly byCall = new Map<string, { role: string; bottom: boolean }>();
  private readonly byRun = new Map<string, { role: string; bottom: boolean }>();
  readonly eligible = new Map<string, Handoff>();
  /** Per role: the handoff of a top-rung run that stopped at the context cap; only a single foreman-written `strong` launch takes it (plan). */
  readonly topHandoffs = new Map<string, Handoff>();
  /** Per role: the model of its latest launch (the live rung). */
  readonly live = new Map<string, string>();
  /** Risk tags of builder launches (sizing.ts) that the next item or pre-pr reviewer is asked to probe for bypasses. */
  readonly probeRisks = new Set<string>();

  /** A launch passed every check (models written): record each entry's model as its role's live rung. */
  noteLaunched(input: Json): void {
    for (const e of launchEntries(input)) if (typeof e.agent === "string" && typeof e.model === "string" && e.model) this.live.set(e.agent, e.model);
  }

  /** tool_call of a single launch: whether it runs on the role's bottom rung. */
  onLaunch(callId: string, role: string, bottom: boolean): void {
    capPut(this.byCall, callId, { role, bottom });
  }

  /** tool_result: the run id the launch got. */
  onLaunched(callId: string, runId: string | null): void {
    const r = this.byCall.get(callId);
    this.byCall.delete(callId);
    if (r && runId) capPut(this.byRun, runId, r);
  }

  /**
   * Run end: a bottom-rung run whose report asks for a climb becomes the role's handoff; a policy_block run never does. `partsOpen` is the open part check of
   * the run (worktool.ts: the numbers not done, `no part report` or `part check lost`); it counts as `stuck` when the report itself asks for no climb (not the setup line `NO_TOOL_LINE`: a stronger model lacks the same tool). It adds
   * no reading of the report text.
   */
  onRunEnd(end: RunEnd | null, partsOpen?: string | null, claimCheck = false): Handoff | null {
    if (!end) return null;
    const r = this.byRun.get(end.runId);
    this.byRun.delete(end.runId);
    if (!r) return null;
    const cause = runEndCause(end, partsOpen, claimCheck);
    if (!cause) return null;
    const h: Handoff = { role: r.role, runId: end.runId, cause, summary: end.summary, resultPath: end.resultPath };
    if (!r.bottom) {
      if (cause !== "context") return null; // a top-rung run climbs nowhere; only the context cap hands off to a fresh run
      this.topHandoffs.set(r.role, h);
      return h;
    }
    this.eligible.set(r.role, h);
    return h;
  }

  /**
   * Check the `strong` launches of a `subagent` call (before the models are written): a refusal,
   * or the climbs to apply once every other check passed. Reasons are read and removed here.
   */
  plan(input: Json, roles: Record<string, Json>, opts: LadderOptions = {}): { block?: string; climbs: Climb[]; explicitOverrides?: Set<Json> } {
    const climbs: Climb[] = [];
    const explicitOverrides = new Set<Json>();
    const topReason = input.reason;
    delete input.reason;
    const entries: { e: Json; passed: unknown; reason: unknown }[] = [];
    const singleCall = !Array.isArray(input.tasks) && !Array.isArray(input.chain) && typeof input.agent === "string";
    if (Array.isArray(input.tasks) || Array.isArray(input.chain)) {
      const visit = (list: unknown): void => {
        if (!Array.isArray(list)) return;
        for (const e of list) {
          if (!isObj(e)) continue;
          const reason = e.reason ?? topReason;
          delete e.reason;
          if (typeof e.agent === "string") entries.push({ e, passed: e.model ?? input.model, reason });
          visit(e.parallel);
        }
      };
      visit(input.tasks);
      visit(input.chain);
    } else if (typeof input.agent === "string") entries.push({ e: input, passed: input.model, reason: topReason });
    const refused: { e: Json; role: string; model: string; strong: string; h: Handoff }[] = [];
    for (const { e, passed, reason } of entries) {
      const role = e.agent as string;
      const r = roles[role];
      const strong = isObj(r) && isObj(r.strong) && typeof r.strong.model === "string" && r.strong.model ? (r.strong.model as string) : null;
      const keyword = typeof passed === "string" ? splitLevel(passed.trim()).base : "";
      const claimHandoffs = opts.claimCheck?.entry === e ? opts.claimCheck.handoffs : undefined;
      if (claimHandoffs?.length && isObj(r) && typeof r.model === "string") {
        const from = splitLevel(r.model).base, to = strong ? splitLevel(strong).base : from;
        climbs.push({ entry: e, role, from, to, top: from === to || undefined, reason: "stuck", claimHandoffs });
        continue;
      }
      // a top-rung run's handoff (context cap): a single launch with the foreman's own `strong` takes it; it needs no ladder trigger and stays on the strong rung (none mapped: the live rung)
      const topH = singleCall && keyword === "strong" && !opts.sizing?.has(e) ? this.topHandoffs.get(role) : undefined;
      if (topH) {
        const lv = this.live.get(role);
        const base = strong ? splitLevel(strong).base : lv ? splitLevel(lv).base : isObj(r) && typeof r.model === "string" ? splitLevel(r.model).base : role;
        if (!strong) {
          delete e.model;
          if (lv) e.model = lv;
        }
        climbs.push({ entry: e, role, from: base, to: base, reason: "context", handoff: topH, top: true, fromTop: true });
        continue;
      }
      if (!strong || !isObj(r) || typeof r.model !== "string") continue;
      const bottom = splitLevel(r.model).base;
      const lv = this.live.get(role);
      const from = lv ? splitLevel(lv).base : bottom;
      const to = splitLevel(strong).base;
      const top = from === to || undefined;
      // a climb the harness picks by itself (a sizing rule, design falling to strong, the heavy-tier default) whose strong rung the rank policy refuses is skipped like an automatic climb below; the foreman's own `strong` is not in the sizing set and stays refused
      const skipPicked = (source: string): void => {
        delete e.model;
        if (lv && from !== to) e.model = lv; // the live rung stays (applyLaunchModels honours it as an explicit model)
        const stays = from === to ? bottom : from;
        const pending = this.eligible.get(role);
        if (pending) refused.push({ e, role, model: stays, strong, h: pending });
        climbs.push({ entry: e, role, from: stays, to: stays, reason: RANK_CAPPED_REASON, top: true, skipped: strong, source });
      };
      if (role === "builder" && opts.sizing?.has(e) && bottom !== to && opts.strongAllowed && !opts.strongAllowed(e, strong)) {
        skipPicked(opts.sizingSource?.(e) ?? "sizing");
        continue;
      }
      if (role === "builder" && keyword === "" && opts.tier === "heavy" && !opts.preferStrong && bottom !== to && opts.strongAllowed && !opts.strongAllowed(e, strong)) {
        skipPicked("heavy");
        continue;
      }
      if (keyword !== "strong") {
        // the strong rung is refused by the rank policy: the pending handoff goes to this launch (a strong launch never happens)
        const pending = this.eligible.get(role);
        if (role === "builder" && pending && opts.strongAllowed && !opts.strongAllowed(e, strong)) refused.push({ e, role, model: keyword.includes("/") ? keyword : from, strong, h: pending });
        // an automatic climb whose strong rung the rank policy refuses: no model value but `strong` (or the refused strong rung itself) gets it; an accepted explicit model stays, else the live rung (not the strong one), else the bottom rung
        if (role === "builder" && opts.preferStrong && keyword !== "default" && keyword !== to && (from !== to || (lv && bottom !== to)) && opts.strongAllowed && !opts.strongAllowed(e, strong)) {
          const kept = keyword.includes("/") && (opts.explicitAllowed?.(keyword) ?? true) ? keyword : null;
          if (!kept && lv && from !== to) e.model = lv; // the live rung stays (applyLaunchModels honours it as an explicit model)
          const stays = kept ?? (from === to ? bottom : from);
          climbs.push({ entry: e, role, from: stays, to: stays, reason: RANK_CAPPED_REASON, top: true, skipped: strong, revisionReason: opts.revisionReason ?? "revision" });
          continue;
        }
        // review_fail: the target is max(current, strong) by provider rank; current = the explicit launch model, else the live rung.
        // An allowed explicit builder model with a `reason` (or the builder's own bottom model with no ranks) is honoured without climbing.
        const explicitModel = keyword.includes("/") ? keyword : null;
        const hasReason = typeof reason === "string" && reason.trim() !== "";
        const explicitAccepted =
          explicitModel !== null &&
          (opts.explicitAllowed
            ? opts.explicitAllowed(explicitModel) || (explicitModel === bottom && (!opts.ranks || opts.ranks.size === 0))
            : true);
        if (role === "builder" && opts.preferStrong && opts.revisionReason === "review_fail" && (keyword === "" || explicitModel)) {
          const current = explicitModel ?? from;
          const above = current === to ? false : ranksAbove(opts.ranks, current, to);
          if (above) {
            if (!explicitModel && lv) e.model = lv; // the live rung stays (applyLaunchModels honours it as an explicit model)
            climbs.push({ entry: e, role, from: current, to: current, reason: ABOVE_STRONG_REASON, top: true });
            continue;
          }
          if (explicitModel && current !== to && hasReason && explicitAccepted) {
            explicitOverrides.add(e);
            continue;
          }
          if (explicitModel && above === false) {
            if (current !== to) e.model = "strong"; // below the strong rung: rises to it
            climbs.push({ entry: e, role, from: current, to, reason: "review_fail", top: current === to || undefined });
            continue;
          }
        }
        if (role === "builder" && opts.preferStrong && opts.revisionReason !== "review_fail" && explicitModel && explicitModel !== to && hasReason && explicitAccepted && ranksAbove(opts.ranks, explicitModel, to) !== true) {
          explicitOverrides.add(e);
          continue;
        }
        if (keyword === "" && role === "builder" && opts.preferStrong) climbs.push({ entry: e, role, from, to, reason: opts.revisionReason ?? "revision", top });
        continue;
      }
      const h = this.eligible.get(role);
      const why = h ? h.cause : opts.sizing?.has(e) ? "sizing" : typeof reason === "string" && reason.trim() ? "foreman" : role === "builder" && opts.tier === "heavy" ? "heavy" : role === "builder" && opts.preferStrong ? (opts.revisionReason ?? "revision") : null;
      if (!why) return { block: `pi-foreman: strong launch of ${role} refused [strong_no_reason]: pass \`reason\` as an extra top-level field of the subagent call (beside \`agent\` and \`task\`, never inside \`options\`) with model "strong", saying why the bottom rung ${bottom} cannot do it, or launch on the default model; a climb-eligible run of ${role} (context, STATUS: stuck, own checks failed) also allows it.`, climbs: [] };
      climbs.push({ entry: e, role, from, to, reason: why, handoff: h, top });
    }
    for (const { e, role, model, strong, h } of refused) {
      const c = climbs.find((x) => x.entry === e);
      if (c) Object.assign(c, { handoff: h, handoffFor: strong });
      else climbs.push({ entry: e, role, from: model, to: model, reason: RANK_CAPPED_REASON, top: true, handoff: h, handoffFor: strong });
    }
    return { climbs, ...(explicitOverrides.size > 0 ? { explicitOverrides } : {}) };
  }

  /** Apply the climbs: prepend handoffs to the task, consume them; the rung_up trace records. */
  apply(climbs: Climb[], ledgerOf: (task: string, entry: Record<string, unknown>) => string[]): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    for (const c of climbs) {
      if (c.claimHandoffs) {
        const reports = [...new Map(c.claimHandoffs.map((h) => [h.runId, h])).values()];
        c.entry.task = reports.map((h) => handoffBlock(h, [])).join("\n") + (typeof c.entry.task === "string" ? c.entry.task : "");
      }
      if (c.handoff) {
        const task = typeof c.entry.task === "string" ? c.entry.task : "";
        c.entry.task = handoffBlock(c.handoff, ledgerOf(task, c.entry)) + task;
        if (c.fromTop) this.topHandoffs.delete(c.role);
        else this.eligible.delete(c.role);
      }
      out.push(c.top ? { event: "rung_top", role: c.role, model: c.to, reason: c.reason, ...(c.source ? { source: c.source } : {}) } : { event: "rung_up", role: c.role, from: c.from, to: c.to, reason: c.reason });
    }
    return out;
  }
}

/** The launch entries of a `subagent` call: the call itself, or its tasks, chain and chain parallel entries. */
export function launchEntries(input: Json): Json[] {
  if (!Array.isArray(input.tasks) && !Array.isArray(input.chain)) return [input];
  const out: Json[] = [];
  const visit = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const e of list) {
      if (!isObj(e)) continue;
      out.push(e);
      visit(e.parallel);
    }
  };
  visit(input.tasks);
  visit(input.chain);
  return out;
}

/** Whether `role` has a strong rung in the role map. */
export function hasStrongRung(roles: Record<string, Json>, role: string): boolean {
  const r = roles[role];
  return isObj(r) && isObj(r.strong) && typeof r.strong.model === "string" && r.strong.model !== "";
}

/** Single launches only: whether the resolved model is the role's bottom rung (it has a strong rung above). */
export function onBottomRung(roles: Record<string, Json>, role: string, model: unknown): boolean {
  const r = roles[role];
  if (!isObj(r) || typeof r.model !== "string" || typeof model !== "string") return false;
  const strong = isObj(r.strong) && typeof r.strong.model === "string" && r.strong.model ? splitLevel(r.strong.model).base : null;
  const base = splitLevel(model).base;
  return strong !== null && base !== strong && base === splitLevel(r.model).base;
}

function capPut<K, V>(m: Map<K, V>, k: K, v: V): void {
  m.delete(k);
  m.set(k, v);
  if (m.size > 64) m.delete(m.keys().next().value as K);
}
