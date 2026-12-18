// r79 owner presence around a dialog (plan 8): refresh the presence sample first (away denies at once), then keep the dialog open without a fixed
// timeout while the owner is there; a watchdog re-probes every minute and aborts the dialog when the owner turns away. `unknown` counts as present.
// `presence.enabled: false` makes `away()` false and the watchdog is not started.

import { CHILD_WAIT_S } from "./testruntool.ts";

/** The slice of presence.ts `Presence` the wait uses. */
export interface PresenceLike {
  refresh(): Promise<void>;
  /** True when the cached sample says away (disabled, unknown and unsampled count as present). */
  away(): boolean;
}

export interface WaitTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: WaitTimers = {
  set: (fn, ms) => {
    const h = setInterval(fn, ms);
    (h as { unref?: () => void }).unref?.();
    return h;
  },
  clear: (h) => clearInterval(h as ReturnType<typeof setInterval>),
};

export const WATCHDOG_MS = 60_000;
export const OWNER_AWAY_REASON = "owner-away";

/** The deny text when the owner is away from the machine. */
export const OWNER_AWAY_TEXT = "pi-foreman: denied: the user is away from the machine (no input for a while), so nobody can answer. The user is absent; do not wait or retry, report this line and continue with what you can.";
/** The deny text for a session with no pane to ask in (headless, or a child without a parent pane). */
export const NO_PANE_TEXT = "pi-foreman: denied: nobody is at this session (no pane). The user is absent; do not wait or retry, report this line and continue with what you can.";
/** The deny text for a child whose wait on its parent ends because the starting session is gone (its ask dir is missing, or its live file is missing or stale on two checks). */
export const CHILD_GONE_TEXT = "pi-foreman: denied: the session that started this helper has ended or no longer watches it, so nobody can answer. Do not retry; report this line and continue with what you can.";
/** The deny text for a child whose ask got no answer in `DEFAULT_ASK_TIMEOUT_MS` (gatedialog.ts): the question is closed on both sides. */
export const CHILD_ASK_TIMEOUT_TEXT = "pi-foreman: denied: no answer in 15 minutes; the question is closed. Rewrite the call so it needs no answer, or report this line to the foreman and continue with what you can.";
/** The deny text of a child `test_run` call whose question got no answer by the call's deadline (testruntool.ts `CHILD_WAIT_S`): nothing started, the question is withdrawn. */
export const CHILD_CALL_ASK_TIMEOUT_TEXT = `pi-foreman: denied: permission question not answered within ${CHILD_WAIT_S} s; nothing started; ask again with a new call.`;
/** The deny text for a child whose ask cannot go to the parent because child asks are off (`gate.childAsk` is `deny`), not because nobody is at the pane. */
export const childAskOffText = (cause: string): string => `pi-foreman: denied: this call needs the user's answer and child asks are off (gate.childAsk is "deny"). Report this line to the foreman, who can run it or ask the user. The call was: ${cause}.`;

export interface WaitOptions {
  /** `presence.enabled`; false skips the probe and the watchdog. Default true. */
  enabled?: boolean;
  intervalMs?: number;
  timers?: WaitTimers;
}

export type PresenceResult<T> = { away: false; value: T } | { away: true; during: boolean };

/**
 * Run `open(signal)` while the owner is present. Away before the dialog: `{away: true, during: false}` without opening it. Away while it is
 * open: the signal aborts (reason `owner-away`), `open` is expected to settle (Pi's select/confirm/input resolve undefined) and the result is
 * `{away: true, during: true}`. A call to `open` that rejects propagates.
 */
export async function withPresence<T>(presence: PresenceLike | undefined, open: (signal: AbortSignal) => Promise<T>, o: WaitOptions = {}): Promise<PresenceResult<T>> {
  const enabled = o.enabled !== false && presence !== undefined;
  if (enabled) {
    try {
      await presence.refresh();
    } catch {
      // a failed probe is unknown, which counts as present
    }
    if (presence.away()) return { away: true, during: false };
  }
  const ac = new AbortController();
  const timers = o.timers ?? realTimers;
  let handle: unknown;
  let busy = false;
  if (enabled) {
    handle = timers.set(() => {
      if (busy || ac.signal.aborted) return;
      busy = true;
      void (async () => {
        try {
          await presence.refresh();
          if (presence.away()) ac.abort(OWNER_AWAY_REASON);
        } catch {
          // unknown: still present
        } finally {
          busy = false;
        }
      })();
    }, o.intervalMs ?? WATCHDOG_MS);
  }
  try {
    const value = await open(ac.signal);
    return ac.signal.aborted ? { away: true, during: true } : { away: false, value };
  } finally {
    if (handle !== undefined) timers.clear(handle);
  }
}
