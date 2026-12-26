// Sends through pi-intercom's outbox: one request event, and its result event as the answer (close.ts, index.ts, session.ts).
/** pi-intercom extension-api.ts: the outbox result event. */
export const INTERCOM_OUTBOX_RESULT_EVENT = "intercom:outbox-result";
/** How long an outbox send (the closed ack) waits for its result before going ahead. */
export const OUTBOX_WAIT_MS = 5_000;
/** pi-intercom extension-api.ts: outbox request event (reply to the sender). */
export const INTERCOM_OUTBOX_EVENT = "intercom:outbox-request";

type Bus = { emit(channel: string, data: unknown): void; on?(channel: string, handler: (data: unknown) => void): (() => void) | void } | undefined;
let outboxSeq = 0;

/** Outbox request options. `noWake`: the message is delivered without starting a turn in an idle receiver (an older pi-intercom drops the field and wakes it). */
export interface OutboxOpts {
  noWake?: boolean;
}

/** An outbox result: pi-intercom's `status` (sent|failed|blocked|rejected) with its `code` and `detail` when it sent them. */
export interface OutboxOutcome {
  status: string;
  code?: string;
  detail?: string;
}

/**
 * Emit one pi-intercom outbox request; resolves with the outbox result (status, code, detail), or status "timeout"
 * after `waitMs` (also when no result event arrives). Never rejects.
 */
export function outboxSendDetailed(events: Bus, to: string, message: string, kind: string, waitMs = OUTBOX_WAIT_MS, opts: OutboxOpts = {}): Promise<OutboxOutcome> {
  if (!events) return Promise.resolve({ status: "no-events" });
  const requestId = `pi-foreman-${kind}-${Date.now()}-${++outboxSeq}`;
  return new Promise((resolve) => {
    let off: (() => void) | void;
    const done = (out: OutboxOutcome): void => {
      clearTimeout(timer);
      if (typeof off === "function") off();
      resolve(out);
    };
    const timer = setTimeout(() => done({ status: "timeout" }), waitMs);
    timer.unref?.();
    try {
      off = events.on?.(INTERCOM_OUTBOX_RESULT_EVENT, (data) => {
        const d = data as { requestId?: unknown; status?: unknown; code?: unknown; detail?: unknown } | null;
        if (d && d.requestId === requestId) done({ status: typeof d.status === "string" ? d.status : "unknown", ...(typeof d.code === "string" ? { code: d.code } : {}), ...(typeof d.detail === "string" ? { detail: d.detail } : {}) });
      });
      events.emit(INTERCOM_OUTBOX_EVENT, { version: 1, requestId, extensionId: "pi-foreman", extensionName: "pi-foreman", to, message, ...(opts.noWake ? { noWake: true } : {}) });
    } catch {
      done({ status: "failed" });
    }
  });
}

/** `outboxSendDetailed`, reduced to the status. */
export async function outboxSend(events: Bus, to: string, message: string, kind: string, waitMs = OUTBOX_WAIT_MS, opts: OutboxOpts = {}): Promise<string> {
  return (await outboxSendDetailed(events, to, message, kind, waitMs, opts)).status;
}
