// Intercom messages that arrive during a run.
//
// pi-intercom 0.20 hands a message to a busy session with `pi.sendMessage(msg, { triggerTurn: false })`. Pi keeps it until the turn ends, then
// appends it to the session without an extension `message_end` (agent-session.js _appendCustomMessage emits to session listeners only). So the
// adapter reads the branch at `turn_start`, at `agent_before_settle` when an extra turn follows, and at `agent_settled` (after an Escape), and
// hands each message it has not handled to its three consumers (registerHeldIntercom). idlecustom.ts is the older catch-up for idle appends.
//
// Every other path that sees an intercom message only marks it here and skips nothing because of it: `message_end`, the catch-up of
// idlecustom.ts, `before_agent_start` (what trails there arrived while the session was idle), `session_start` and `session_tree`.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CustomSeen } from "./idlecustom.ts";
import { INTERCOM_MESSAGE_TYPE } from "./intercomguard.ts";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** `details.message.id` of an intercom message or its branch entry; null for any other message and for a missing or empty id. */
function heldId(v: unknown): string | null {
  if (!isObj(v) || v.customType !== INTERCOM_MESSAGE_TYPE || !isObj(v.details) || !isObj(v.details.message)) return null;
  const id = v.details.message.id;
  return typeof id === "string" && id !== "" ? id : null;
}

/** An intercom entry of the session branch, in the shape `message_end` gives a custom message. */
export interface HeldMessage {
  role: "custom";
  customType: string;
  content: unknown;
  details: unknown;
}

/** The intercom messages of one session that were handled, by message id. */
export class HandledIntercom {
  private readonly ids = new Set<string>();

  /** `message`: a custom message or a branch entry; anything that is no intercom message with an id is ignored. */
  mark(message: unknown): void {
    const id = heldId(message);
    if (id !== null) this.ids.add(id);
  }

  markAll(entries: readonly unknown[]): void {
    for (const e of entries) this.mark(e);
  }

  /** The intercom entries after the last message entry that were not handled yet, oldest first; each counts as handled once it is yielded. */
  *take(entries: readonly unknown[]): Generator<HeldMessage> {
    const last = entries.findLastIndex((e) => isObj(e) && e.type === "message");
    for (const e of entries.slice(last + 1)) {
      const id = heldId(e);
      if (id === null || this.ids.has(id)) continue;
      this.ids.add(id);
      const { content, details } = e as Obj;
      yield { role: "custom", customType: INTERCOM_MESSAGE_TYPE, content, details };
    }
  }
}

/**
 * The run goes on for an unread intercom message: `canContinue`, and one after the last assistant message of the context or still pending in Pi.
 * The test pi-intercom's own `agent_before_settle` handler uses (index.ts hasUnreadIntercomMessage), which continues the run then.
 */
export function continuesForIntercom(context: unknown): boolean {
  if (!isObj(context) || context.canContinue !== true) return false;
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  const messages = list(context.contextMessages);
  const lastReply = messages.findLastIndex((m) => isObj(m) && m.role === "assistant");
  return [...messages.slice(lastReply + 1), ...list(context.pendingMessages)].some((m) => isObj(m) && m.role === "custom" && m.customType === INTERCOM_MESSAGE_TYPE);
}

/**
 * `settleTurnQueued` of one session: the adapter sent a turn-starting message during this `agent_settled`. Pi reports idle in that event but runs
 * the queued turn first, so a close must wait for its settle (close.ts `turnQueued`). A queued turn may start no run (an input handler takes it, or
 * its preflight fails): the release timer then clears the flag, so it never holds a close for good.
 */
export class SettleTurn {
  private open = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly d: { ms: number; isIdle: () => boolean; released: () => void };

  /** `released`: the timer cleared the flag while Pi was idle. */
  constructor(d: { ms: number; isIdle: () => boolean; released: () => void }) {
    this.d = d;
  }

  get queued(): boolean {
    return this.timer !== null;
  }

  /** The first `agent_settled` handler: a new event, nothing queued yet. */
  begin(): void {
    this.clear();
    this.open = true;
  }

  /** The last `agent_settled` handler is done. */
  end(): void {
    this.open = false;
  }

  /** A turn-starting message went out; outside `agent_settled` its run starts at once, so nothing is recorded. */
  sent(): void {
    if (this.open && this.timer === null) this.arm();
  }

  clear(): void {
    this.open = false;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private arm(): void {
    this.timer = setTimeout(() => {
      // a run is being prepared, or a compaction runs, which may end without an `agent_settled`
      if (!this.d.isIdle()) return this.arm();
      this.timer = null;
      this.d.released();
    }, this.d.ms);
    this.timer.unref?.();
  }
}

/** The part of the adapter's session the scan uses. */
export interface HeldSession {
  isChild: boolean;
  inRun: boolean;
  turn: object;
  customSeen: CustomSeen;
  handledIntercom: HandledIntercom;
  settleTurn: SettleTurn;
}

/**
 * Wires the scan and the marks; returns the scan for the adapter's `agent_before_settle` handler. `custom`: the adapter's own handling of a custom
 * message; `inbound`: the handlers of the intercom details in call order, the close flow last because a close cancels the waits.
 */
export function registerHeldIntercom<S extends HeldSession>(
  pi: ExtensionAPI,
  deps: { session: (ctx: ExtensionContext) => S | undefined; sessions: () => Iterable<S>; custom: (s: S, message: HeldMessage) => void; inbound: ((ctx: ExtensionContext, details: unknown) => Promise<void>)[] },
): (s: S, ctx: ExtensionContext) => Promise<void> {
  const branch = (ctx: ExtensionContext): unknown[] => ctx.sessionManager.getBranch?.() ?? [];
  const scan = async (s: S, ctx: ExtensionContext): Promise<void> => {
    if (s.isChild || process.env.PI_SUBAGENT_CHILD === "1") return;
    for (const m of s.handledIntercom.take(branch(ctx))) {
      s.customSeen.mark(m);
      deps.custom(s, m);
      for (const inbound of deps.inbound) await inbound(ctx, m.details);
    }
  };
  pi.on("before_agent_start", async (event, ctx) => {
    const s = deps.session(ctx);
    if (!s) return;
    s.handledIntercom.markAll(branch(ctx)); // Pi appends a message that arrives while the run starts after this event: what is there came while idle
    s.handledIntercom.mark((event as { message?: unknown }).message);
  });
  pi.on("turn_start", async (_event, ctx) => {
    const s = deps.session(ctx);
    if (s) await scan(s, ctx);
  });
  pi.on("agent_settled", async (_event, ctx) => {
    const s = deps.session(ctx);
    if (!s) return;
    s.inRun = false; // agent_before_settle may have set it for a turn that did not come: no run reads the message now, so a wait it ends must wake
    const turn = { ...s.turn };
    try {
      await scan(s, ctx);
    } finally {
      s.turn = turn; // the message started no turn: the next run's cause is its own
      s.settleTurn.end();
    }
  });
  pi.on("session_tree", async (_event, ctx) => {
    deps.session(ctx)?.handledIntercom.markAll(branch(ctx));
  });
  pi.on("session_shutdown", async () => {
    for (const s of deps.sessions()) s.settleTurn.clear();
  });
  return scan;
}
