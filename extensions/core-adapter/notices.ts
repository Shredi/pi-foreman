// Dedupe state for "subagent needs attention" notices (pi-subagents sends them as `subagent_control_notice`
// custom messages). `endedRuns` (runs whose end event arrived, RUN_END_EVENTS in supervisor.ts) feeds the visible
// path (hideStaleNotice, index.ts message_end) and the model-context filter (dropEndedRunNotices, index.ts context).
// `admit` (shown once per runId and state, never after the run ended) has no production caller; notices.test.ts calls it.

import { strOf, strRaw } from "./strof.ts";

/** One open-tool notice per run and tool in this window (the runner's own notice point is 240 s). */
export const OPEN_NOTICE_WINDOW_MS = 240_000;

export class AttentionNotices {
  private readonly seen = new Set<string>();
  private readonly ended = new Set<string>();
  private readonly hidden = new Set<string>();
  private readonly openAt = new Map<string, number>();

  /** `runId:toolCallId` of long-command notices that were hidden (opencommand.ts, `ceremony.longCommands`). */
  get suppressed(): ReadonlySet<string> {
    return this.hidden;
  }

  suppress(runId: string, toolCallId: string): void {
    this.hidden.add(`${runId}:${toolCallId}`);
  }

  /** Run ids whose end event arrived. */
  get endedRuns(): ReadonlySet<string> {
    return this.ended;
  }

  /** The run's end event arrived: later notices for it are stale. */
  onRunEnd(runId: string): void {
    this.ended.add(runId);
  }

  /**
   * Latch of the open-tool signal (`tool_open_threshold`): true when no signal for this run and tool was admitted in the last
   * OPEN_NOTICE_WINDOW_MS (then it records `now`), false for a repeat inside the window (the same event on a second channel, delivered
   * again, or a second long call of the same tool). The call id does not decide: a signal without one is latched like any other.
   */
  openOnce(runId: string, tool: unknown, now: number = Date.now()): boolean {
    const key = `${runId}:${typeof tool === "string" && tool ? tool : "?"}`;
    const last = this.openAt.get(key);
    if (last !== undefined && now - last < OPEN_NOTICE_WINDOW_MS) return false;
    this.openAt.set(key, now);
    return true;
  }

  /** True when the notice should be shown; records it as shown. */
  admit(runId: string, state: string): boolean {
    if (this.ended.has(runId)) return false;
    const key = `${runId}:${state}`;
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    return true;
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Model-context filter: of several `subagent_control_notice` messages for one open tool call
 * ("bash open for 240s", same run + toolCallId + reason) only the first stays. Of the open-tool signals (`tool_open_threshold`) of one run
 * and tool only the first stays, and a later one whose message timestamp lies within OPEN_NOTICE_WINDOW_MS of the kept one is dropped
 * (a later one outside the window is kept and starts a new window). A notice without a numeric timestamp is never windowed and starts no window.
 * Every other message passes untouched. Null when nothing was dropped.
 */
export function dedupeToolCallNotices<M>(messages: readonly M[]): { messages: M[]; dropped: number } | null {
  const seen = new Set<string>();
  const windowStart = new Map<string, number>();
  const out: M[] = [];
  for (const m of messages) {
    const ev = isObj(m) && m.role === "custom" && m.customType === "subagent_control_notice" && isObj(m.details) && isObj(m.details.event) ? m.details.event : null;
    if (ev && typeof ev.runId === "string" && typeof ev.toolCallId === "string" && ev.toolCallId) {
      const key = `${ev.runId}:${strOf(ev.reason)}:${strRaw(ev.toolCallId)}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    const at = ev && ev.reason === "tool_open_threshold" && typeof ev.runId === "string" && isObj(m) && typeof m.timestamp === "number" && Number.isFinite(m.timestamp) ? m.timestamp : null;
    if (ev && at !== null) {
      const wkey = `${String(ev.runId)}:${typeof ev.currentTool === "string" && ev.currentTool ? ev.currentTool : "?"}`;
      const start = windowStart.get(wkey);
      if (start !== undefined && at - start < OPEN_NOTICE_WINDOW_MS) continue;
      windowStart.set(wkey, at);
    }
    out.push(m);
  }
  return out.length === messages.length ? null : { messages: out, dropped: messages.length - out.length };
}

/**
 * Model-context filter (R12 item 9): drops `subagent_control_notice` messages whose run already ended
 * (`endedRunIds`). Run after dedupeToolCallNotices. Null when nothing was dropped.
 */
export function dropEndedRunNotices<M>(messages: readonly M[], endedRunIds: ReadonlySet<string>): { messages: M[]; dropped: number } | null {
  if (endedRunIds.size === 0) return null;
  const out = messages.filter((m) => {
    const ev = isObj(m) && m.role === "custom" && m.customType === "subagent_control_notice" && isObj(m.details) && isObj(m.details.event) ? m.details.event : null;
    return !(ev && typeof ev.runId === "string" && endedRunIds.has(ev.runId));
  });
  return out.length === messages.length ? null : { messages: out, dropped: messages.length - out.length };
}

/**
 * Input filter (R26 item 2): the run ids of `messages` when every one is a `subagent_control_notice` for a run in `endedRunIds`
 * (a wake that carries only stale notices starts no useful turn). Null for no message, any other message, or a live run's notice.
 */
export function staleNoticeRunIds<M>(messages: readonly M[], endedRunIds: ReadonlySet<string>, suppressed: ReadonlySet<string> = new Set(), repeat?: (ev: Record<string, unknown>) => boolean): string[] | null {
  if (messages.length === 0) return null;
  const runIds: string[] = [];
  for (const m of messages) {
    const ev = isObj(m) && m.role === "custom" && m.customType === "subagent_control_notice" && isObj(m.details) && isObj(m.details.event) ? m.details.event : null;
    if (!ev || typeof ev.runId !== "string" || !(endedRunIds.has(ev.runId) || suppressed.has(`${ev.runId}:${strRaw(ev.toolCallId)}`) || repeat?.(ev) === true)) return null;
    runIds.push(ev.runId);
  }
  return runIds;
}

/**
 * Model-context filter: drops the `subagent_control_notice` messages whose `runId:toolCallId` is in `suppressed` (hidden long-command
 * notices). Run after dropEndedRunNotices. Null when nothing was dropped.
 */
export function dropSuppressedNotices<M>(messages: readonly M[], suppressed: ReadonlySet<string>): { messages: M[]; dropped: number } | null {
  if (suppressed.size === 0) return null;
  const out = messages.filter((m) => {
    const ev = isObj(m) && m.role === "custom" && m.customType === "subagent_control_notice" && isObj(m.details) && isObj(m.details.event) ? m.details.event : null;
    return !(ev && typeof ev.runId === "string" && suppressed.has(`${ev.runId}:${strRaw(ev.toolCallId)}`));
  });
  return out.length === messages.length ? null : { messages: out, dropped: messages.length - out.length };
}

const NO_CONTROLLER = "Recovery: this child has no command controller (`command.*` is unavailable). Read the transcript (status view transcript); interrupt only when the command is clearly stuck, and prefer to wait for a known test run.";

/**
 * The text of a `tool_open_threshold` notice for a child without a `subagent_command` tool: the `Command:`, `Yield:` and `Cancel:` lines
 * go and the `Recovery:` line says so. With a controller, or for any other line, the text stays.
 */
export function trimAttentionNotice(text: string, opts: { hasCommandController: boolean }): string {
  if (opts.hasCommandController) return text;
  return text
    .split("\n")
    .filter((line) => !/^(?:Command|Yield|Cancel): /.test(line))
    .map((line) => (line.startsWith("Recovery: ") ? NO_CONTROLLER : line))
    .join("\n");
}

/** The event of a `subagent_control_notice` message, or null. */
export function noticeEvent(m: unknown): Record<string, unknown> | null {
  return isObj(m) && m.role === "custom" && m.customType === "subagent_control_notice" && isObj(m.details) && isObj(m.details.event) ? m.details.event : null;
}

/** The message with `content` and `details.noticeText` trimmed by trimAttentionNotice; null when nothing changes. */
export function trimNoticeMessage<M>(m: M, opts: { hasCommandController: boolean }): M | null {
  const ev = noticeEvent(m);
  if (!ev || ev.reason !== "tool_open_threshold" || opts.hasCommandController) return null;
  const msg = m as unknown as Record<string, unknown>;
  const details = msg.details as Record<string, unknown>;
  const content = typeof msg.content === "string" ? trimAttentionNotice(msg.content, opts) : msg.content;
  const noticeText = typeof details.noticeText === "string" ? trimAttentionNotice(details.noticeText, opts) : details.noticeText;
  if (content === msg.content && noticeText === details.noticeText) return null;
  return { ...msg, content, details: { ...details, noticeText } } as unknown as M;
}

/** True when the notice is a repeat of an open-tool signal already seen for its run and tool within the window (latches the first one). */
export function isRepeatOpenNotice(att: AttentionNotices, ev: Record<string, unknown>): boolean {
  return ev.reason === "tool_open_threshold" && typeof ev.runId === "string" && !att.openOnce(ev.runId, ev.currentTool);
}

/**
 * Visible path (R12 item 9): a finalized `subagent_control_notice` whose run already ended is returned with `display: false`; anything else is null (leave it).
 */
export function hideStaleNotice<M>(att: AttentionNotices, m: M): M | null {
  const ev = isObj(m) && m.role === "custom" && m.customType === "subagent_control_notice" && isObj(m.details) && isObj(m.details.event) ? m.details.event : null;
  if (!ev || typeof ev.runId !== "string") return null;
  return att.endedRuns.has(ev.runId) ? ({ ...(m as object), display: false } as M) : null;
}

/**
 * Prompt-cache guard for the notice filters: `kept` is the fresh filter result for `messages` (same objects, in order). The first
 * time a custom message is seen its verdict (kept or dropped) is stored in `memo` and reused on every later request, so a message
 * already sent never changes when the state behind the filters moves on (run ended, notice suppressed, result fetched). Only
 * messages not yet seen take the fresh verdict. Entries for messages no longer in the context (after a compaction) are pruned.
 * Returns the messages to send, or null when none is dropped.
 * Tail guard: when the context ended with a custom message (a notice that started the turn) and the filtered list would end with an
 * assistant message, that last message stays (and its verdict is stored as kept): a request ending with an assistant message is a 400
 * on models without prefill. Only the tail changes, so the sent prefix stays byte-identical.
 * The filters feeding `kept` must stay keep/drop only (never rewrite a message): kept messages are matched by object identity.
 */
export function stableNoticeFilter<M>(messages: readonly M[], kept: readonly M[], memo: Map<string, boolean>): M[] | null {
  const keptSet = new Set<M>(kept);
  const ordinal = new Map<string, number>();
  const next = new Map<string, boolean>();
  const out: M[] = [];
  const last = messages.length - 1;
  for (const [i, m] of messages.entries()) {
    if (!isObj(m) || m.role !== "custom") {
      out.push(m);
      continue;
    }
    const base = JSON.stringify(m);
    const n = ordinal.get(base) ?? 0;
    ordinal.set(base, n + 1);
    const key = `${n}:${base}`;
    let keep = memo.get(key) ?? keptSet.has(m);
    const tail = out[out.length - 1];
    if (!keep && i === last && isObj(tail) && tail.role === "assistant") keep = true;
    next.set(key, keep);
    if (keep) out.push(m);
  }
  memo.clear();
  for (const [k, v] of next) memo.set(k, v);
  return out.length === messages.length ? null : out;
}
