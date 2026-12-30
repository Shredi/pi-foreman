// Child turn/context steering and the foreman's per-role handoffs after an early stop.
import { HANDOFF_CLOSE, HANDOFF_OPEN, neutraliseMarkers } from "./blockmarkers.ts";
import { get, type Json } from "./config.ts";
import type { RunEnd } from "./launchwait.ts";
import { cleanLine } from "./strof.ts";
import { NO_TOOL_LINE } from "./worktool.ts";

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
  strong?: true;
}

/** One line for the foreman's launch result when a run ended early. */
export function climbHint(h: Handoff): string {
  return `pi-foreman ladder: run ${cleanLine(h.runId, 128)} (${cleanLine(h.role, 64)}) ended climb-eligible (${h.cause}). Relaunch it without a model field; the harness proposes a strong entry and prepends this run's report and the ledger items to the task.${h.strong ? " No stronger entry exists." : ""}`;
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
    `${HANDOFF_OPEN} The previous ${neutraliseMarkers(cleanLine(h.role, 64))} run ${neutraliseMarkers(cleanLine(h.runId, 128))} stopped (${neutraliseMarkers(h.cause)}). Continue from its report; do not redo finished work.`,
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
  reason?: ClimbCause | "sizing" | "heavy" | "review_fail";
  handoff?: Handoff;
  /** Plan-scoped reports; not taken from or consumed in the role's handoff store. */
  claimHandoffs?: readonly Handoff[];
  top: boolean;
}

interface LiveWrite {
  model: string;
  previous?: LiveWrite;
  failed?: true;
}

interface LaunchChange {
  handoffs: Map<string, Handoff>;
  live: Map<string, LiveWrite>;
}

/** Foreman side: rung per launch, climb-eligible runs per role. */
export class LadderState {
  private readonly byCall = new Map<string, { role: string; bottom: boolean }>();
  private readonly byRun = new Map<string, { role: string; bottom: boolean }>();
  private readonly pending = new Map<string, LaunchChange>();
  private readonly reserved = new Map<string, Handoff>();
  private readonly liveHead = new Map<string, LiveWrite>();
  readonly eligible = new Map<string, Handoff>();
  /** The written model entry of the role's last launch. */
  readonly live = new Map<string, string>();
  readonly probeRisks = new Set<string>();

  /** tool_call of a single launch: whether it runs on the role's bottom rung. */
  onLaunch(callId: string, role: string, bottom: boolean): void {
    capPut(this.byCall, callId, { role, bottom });
  }

  /** Settle the provisional changes on a result or a block. */
  onLaunched(callId: string, runId: string | null): void {
    const r = this.byCall.get(callId);
    this.byCall.delete(callId);
    if (r && runId) capPut(this.byRun, runId, r);
    const change = this.pending.get(callId);
    if (!change) return;
    this.pending.delete(callId);
    for (const [role, h] of change.handoffs) {
      if (this.reserved.get(role) !== h) continue;
      this.reserved.delete(role);
      if (!runId && !this.eligible.has(role)) this.eligible.set(role, h);
    }
    for (const [role, write] of change.live) {
      if (runId) {
        delete write.previous; // A started launch supersedes every earlier model write.
        continue;
      }
      write.failed = true;
      if (this.liveHead.get(role) !== write) continue;
      let previous = write.previous;
      while (previous?.failed) previous = previous.previous;
      if (previous) {
        this.liveHead.set(role, previous);
        this.live.set(role, previous.model);
      } else {
        this.liveHead.delete(role);
        this.live.delete(role);
      }
    }
  }

  /** A turn has moved on without results for these calls. */
  abortPending(): void {
    for (const callId of this.pending.keys()) this.onLaunched(callId, null);
  }

  private changeFor(callId: string): LaunchChange {
    let change = this.pending.get(callId);
    if (!change) this.pending.set(callId, change = { handoffs: new Map(), live: new Map() });
    return change;
  }

  noteLive(callId: string, role: string, model: string): void {
    const writes = this.changeFor(callId).live;
    const own = writes.get(role);
    if (own) own.model = model; // A group can name the same role more than once.
    else {
      const write = { model, previous: this.liveHead.get(role) };
      writes.set(role, write);
      this.liveHead.set(role, write);
    }
    this.live.set(role, model);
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
    const h: Handoff = { role: r.role, runId: end.runId, cause, summary: end.summary, resultPath: end.resultPath, ...(!r.bottom ? { strong: true } : {}) };
    this.reserved.delete(r.role); // Even if the newer report is used, do not restore an older one.
    this.eligible.set(r.role, h);
    return h;
  }

  /** Apply the climbs: prepend and reserve handoffs for this call; return the rung_up trace records. */
  apply(callId: string, climbs: Climb[], ledgerOf: (task: string, entry: Record<string, unknown>) => string[]): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    for (const c of climbs) {
      if (c.claimHandoffs) {
        const reports = [...new Map(c.claimHandoffs.map((h) => [h.runId, h])).values()];
        c.entry.task = reports.map((h) => handoffBlock(h, [])).join("\n") + (typeof c.entry.task === "string" ? c.entry.task : "");
      }
      if (c.handoff && this.eligible.get(c.role) === c.handoff) {
        this.changeFor(callId).handoffs.set(c.role, c.handoff);
        this.reserved.set(c.role, c.handoff);
        this.eligible.delete(c.role);
      }
      if (c.handoff && this.pending.get(callId)?.handoffs.get(c.role) === c.handoff) {
        const task = typeof c.entry.task === "string" ? c.entry.task : "";
        c.entry.task = handoffBlock(c.handoff, ledgerOf(task, c.entry)) + task;
      }
      if (c.reason) out.push(c.top ? { event: "rung_top", role: c.role, model: c.to, reason: c.reason } : { event: "rung_up", role: c.role, from: c.from, to: c.to, reason: c.reason });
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

function capPut<K, V>(m: Map<K, V>, k: K, v: V): void {
  m.delete(k);
  m.set(k, v);
  if (m.size > 64) m.delete(m.keys().next().value as K);
}
