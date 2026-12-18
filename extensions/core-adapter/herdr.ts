// Herdr "blocked" state. Herdr's Pi integration (v9) listens on `pi.events` `herdr:blocked {active, label}`
// with a counter and otherwise shows `working` while a dialog is open. One BlockedTracker per Pi process
// owns every open "waiting for the owner" source and emits only on empty->non-empty (active:true) and
// non-empty->empty (active:false), so Herdr's counter stays balanced however the sources overlap or nest:
//   ui           Pi's ui_prompt_start .. ui_prompt_end (ANY extension's dialog; Pi collapses nesting and
//                delivers both via microtask)
//   own:<n>      pi-foreman's own asks (`withBlocked` / `blockedConfirm`)
// Own asks also reach `onOwn` hooks (the radar presence file), with or without Herdr: Pi suppresses
// ui_prompt_start while an earlier dialog is still unsettled (uiPromptDepth > 0, e.g. an orphaned one).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { piAgentDir } from "./env.ts";

export const HERDR_BLOCKED_CHANNEL = "herdr:blocked";
// The upstream patch prepared for Herdr's Pi integration bumps HERDR_INTEGRATION_VERSION to 10 and maps
// ui_prompt_* and the permission events natively; once that integration is installed this shim steps aside.
export const HERDR_NATIVE_PROMPT_VERSION = 10;
const LABEL_MAX = 80;

/** Who a blocked source waits on: the owner (a dialog, an owner question) or the parent session (ask-by-file, a gate ask waiting on its ruling). */
export type BlockOn = "owner" | "parent";
/** The fixed words a source names its kind with (no dialog text ever); `parent-ask` is the only `parent` kind; `hold` is the owner wait of `foreman_hold`. */
export type BlockKind = "approval" | "question" | "checkpoint" | "triage" | "script" | "confirm" | "dialog" | "parent-ask" | "hold";
export interface BlockClass {
  on: BlockOn;
  kind: BlockKind;
}
/** A source opened with no class counts as an owner wait of kind `dialog`, so a new dialog site cannot fall silent. */
export const UNCLASSED: BlockClass = { on: "owner", kind: "dialog" };

/**
 * The single `ui` key rule (Pi's prompt events, any extension's dialog): a prompt start sets it, a prompt end and typed (interactive) input clear it,
 * extension input and a turn end keep it while a dialog may still be open. Pi can drop a dialog without its end event, so the one key is cleared by
 * whatever of the two comes next. Shared by the Herdr shim and the live state's owner tracking.
 */
export function uiKeyAction(event: "prompt_start" | "prompt_end" | "input" | "agent_end", inputSource?: unknown): "set" | "clear" | undefined {
  if (event === "prompt_start") return "set";
  if (event === "prompt_end") return "clear";
  if (event === "input" && inputSource === "interactive") return "clear";
  return undefined;
}

export interface EventBus {
  emit(channel: string, data: unknown): void;
  on(channel: string, handler: (data: unknown) => void): (() => void) | void;
}

/** Strip control chars, collapse whitespace, cap at 80 chars. */
export function cleanLabel(s: string): string {
  const t = s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim();
  return t.length > LABEL_MAX ? `${t.slice(0, LABEL_MAX - 1)}…` : t;
}

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** Version from the `// HERDR_INTEGRATION_VERSION=<n>` header of the installed Herdr Pi integration; 0 when unreadable. */
export function herdrIntegrationVersion(agentDir: string): number {
  try {
    const head = fs.readFileSync(path.join(agentDir, "extensions", "herdr-agent-state.ts"), "utf8").slice(0, 4096);
    const m = /^\s*\/\/\s*HERDR_INTEGRATION_VERSION=(\d+)/m.exec(head);
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

/** How an own source ended: `answered` (a value came back, a "no" included), `dismissed` (nothing came back) or `aborted` (it threw); a release with no outcome ended for a reason that says nothing about the owner. */
export type DialogOutcome = "answered" | "dismissed" | "aborted";

/** Label priority: Pi dialog title, own-ask title, dialog kind. */
const RANK = { title: 1, own: 2, kind: 3 } as const;
type Rank = keyof typeof RANK;

export class BlockedTracker {
  private readonly open = new Map<string, { label: string; rank: Rank }>();
  private readonly listeners = new Set<(active: boolean, label?: string) => void>();
  private readonly ownHooks = new Set<(label: string, cls?: BlockClass, detail?: Record<string, unknown>) => ((outcome?: DialogOutcome) => void) | void>();
  private seq = 0;
  /** Own sources that outlive the turn (`detail.outlivesTurn`): `clear({ keepUi: true })` keeps them. */
  private readonly outlives = new Set<string>();
  private readonly events: EventBus | undefined;
  private readonly enabled: () => boolean;

  /** `enabled` is asked before a source is added (a disabled shim adds nothing; releases always run). */
  constructor(events: EventBus | undefined, enabled: () => boolean = () => true) {
    this.events = events;
    this.enabled = enabled;
  }

  get active(): boolean {
    return this.open.size > 0;
  }

  /** Called on every empty<->non-empty transition (the same moments herdr:blocked is emitted). Returns an unsubscribe. */
  onChange(fn: (active: boolean, label?: string) => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  add(source: string, label: string, rank: Rank): void {
    if (this.open.has(source) || !this.enabled()) return;
    this.open.set(source, { label: cleanLabel(label) || "waiting", rank });
    // A label that changes while already blocked is not re-emitted: Herdr keeps the first one (acceptable).
    if (this.open.size === 1) this.signal(true, this.label());
  }

  remove(source: string): void {
    this.outlives.delete(source);
    if (this.open.delete(source) && this.open.size === 0) this.signal(false);
  }

  /** Release everything with one active:false; `keepUi` keeps an open Pi dialog (Pi still sends its ui_prompt_end) and the own sources that declared `outlivesTurn`. */
  clear(opts: { keepUi?: boolean } = {}): void {
    if (!this.open.size) return;
    for (const k of [...this.open.keys()]) {
      if (opts.keepUi && (k === "ui" || this.outlives.has(k))) continue;
      this.open.delete(k);
      this.outlives.delete(k);
    }
    if (this.open.size === 0) this.signal(false);
  }

  /** Called on every own ask, enabled or not; the hook's return value is that ask's release. Returns an unsubscribe. */
  onOwn(fn: (label: string) => (() => void) | void): () => void {
    this.ownHooks.add(fn);
    return () => void this.ownHooks.delete(fn);
  }

  /** `onOwn` for a hook that also wants the source's class (none when the source declared none). Returns an unsubscribe. */
  onOwnOn(fn: (label: string, cls?: BlockClass, detail?: Record<string, unknown>) => ((outcome?: DialogOutcome) => void) | void): () => void {
    this.ownHooks.add(fn);
    return () => void this.ownHooks.delete(fn);
  }

  /** Open an own-ask source (Herdr when enabled, plus every `onOwn` hook); returns its release (idempotent). */
  own(label: string): () => void {
    return this.ownOn(label);
  }

  /** `own` with the class the source declares: who it waits on and which fixed kind word names it. */
  ownOn(label: string, cls?: BlockClass, detail?: Record<string, unknown>): (outcome?: DialogOutcome) => void {
    const key = `own:${++this.seq}`;
    this.add(key, label, "own");
    if (detail?.outlivesTurn === true && this.open.has(key)) this.outlives.add(key);
    const releases: ((outcome?: DialogOutcome) => void)[] = [];
    for (const fn of this.ownHooks) {
      try {
        const r = fn(label, cls, detail);
        if (r) releases.push(r);
      } catch {
        // a hook never breaks the ask
      }
    }
    let done = false;
    return (outcome) => {
      if (done) return;
      done = true;
      this.remove(key);
      for (const r of releases) {
        try {
          r(outcome);
        } catch {
          // as above
        }
      }
    };
  }

  private label(): string {
    let best: { label: string; rank: Rank } | undefined;
    for (const v of this.open.values()) if (!best || RANK[v.rank] < RANK[best.rank]) best = v;
    return best?.label ?? "waiting";
  }

  private signal(active: boolean, label?: string): void {
    try {
      this.events?.emit(HERDR_BLOCKED_CHANNEL, active ? { active, label } : { active });
    } catch {
      // cosmetic
    }
    for (const fn of this.listeners) {
      try {
        fn(active, label);
      } catch {
        // a listener never breaks the shim
      }
    }
  }
}

// The tracker of each event bus, so `withBlocked(pi.events, ...)` call sites need no tracker handle.
const trackers = new WeakMap<object, BlockedTracker>();

/** Run `fn` as an own-ask source of the bus's tracker (no tracker: just run it). */
export async function withBlocked<T>(events: EventBus | undefined, label: string, fn: () => Promise<T>): Promise<T> {
  return withBlockedOn(events, undefined, label, fn);
}

/** `withBlocked` for a source that declares its class (`undefined`: an unclassed source, which counts as an owner wait). `detail` rides to the `onOwnOn` hooks (what the dialog showed); `dismissed` marks a returned value that is no answer (an aborted guard dialog). */
export async function withBlockedOn<T>(events: EventBus | undefined, cls: BlockClass | undefined, label: string, fn: () => Promise<T>, detail?: Record<string, unknown>, dismissed?: (result: T) => boolean): Promise<T> {
  const release = events ? trackers.get(events)?.ownOn(label, cls, detail) : undefined;
  let outcome: DialogOutcome = "aborted";
  try {
    const result = await fn();
    outcome = result === undefined || result === null || dismissed?.(result) === true ? "dismissed" : "answered";
    return result;
  } finally {
    release?.(outcome);
  }
}

/** Wrap a `ctx.ui.confirm`-style function so each ask shows as blocked in Herdr. */
export function blockedConfirm(events: EventBus | undefined, confirm: (title: string, msg: string) => Promise<boolean>): (title: string, msg: string) => Promise<boolean> {
  return blockedConfirmOn(events, undefined, confirm);
}

/** `blockedConfirm` for a confirm that declares its class. */
export function blockedConfirmOn(events: EventBus | undefined, cls: BlockClass | undefined, confirm: (title: string, msg: string) => Promise<boolean>): (title: string, msg: string) => Promise<boolean> {
  return (title, msg) => withBlockedOn(events, cls, title, () => confirm(title, msg));
}

export interface ShimOptions {
  env?: Record<string, string | undefined>;
  agentDir?: string;
  /** Runtime config gate (`herdr.blockedShim`), asked when a source opens. */
  enabled?: () => boolean;
}

/**
 * Install the tracker on `pi`. A no-op tracker (nothing subscribed, nothing emitted) when HERDR_ENV !== "1"
 * or the installed Herdr integration is >= HERDR_NATIVE_PROMPT_VERSION (header read once, here).
 */
export function installBlockedShim(pi: Pick<ExtensionAPI, "on" | "events">, opts: ShimOptions = {}): BlockedTracker {
  const env = opts.env ?? process.env;
  const events = pi.events as EventBus | undefined;
  const agentDir = opts.agentDir ?? piAgentDir(env, os.homedir());
  const live = env.HERDR_ENV === "1" && !!events && herdrIntegrationVersion(agentDir) < HERDR_NATIVE_PROMPT_VERSION;
  const tracker = new BlockedTracker(live ? events : undefined, live ? opts.enabled : () => false);
  // Registered even when Herdr is off, so `withBlocked` still reaches the `onOwn` hooks.
  if (events) trackers.set(events, tracker);
  if (!live || !events) return tracker;
  pi.on("ui_prompt_start", async (e) => {
    const title = str(e.title);
    if (uiKeyAction("prompt_start") === "set") tracker.add("ui", title || e.kind, title ? "title" : "kind");
  });
  pi.on("ui_prompt_end", async () => {
    if (uiKeyAction("prompt_end") === "clear") tracker.remove("ui");
  });
  // Pi 1.1 can orphan a dialog (a second one opened while the first is up replaces it without settling it), so its
  // ui_prompt_end never comes. Typed input proves no dialog holds the editor: release a stale "ui" source then.
  pi.on("input", async (e) => {
    if (uiKeyAction("input", (e as { source?: unknown }).source) === "clear") tracker.remove("ui");
  });
  // agent_end: an own ask cut short must not leave Herdr
  // blocked. An open Pi dialog is kept: it can outlive a turn (a command's dialog, or one an extension opens
  // from its own agent_end handler) and Pi always sends its ui_prompt_end, which then releases it.
  pi.on("agent_end", async () => tracker.clear({ keepUi: true }));
  pi.on("session_shutdown", async () => tracker.clear());
  return tracker;
}
