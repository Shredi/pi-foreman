// Presence file (radar item 12): <agent dir>/pi-foreman/state/live/<sessionId>.json, one per Pi
// session, rewritten atomically on state changes (at most once a second) and every 30 s.
// sessionId is the Pi session id, the stem of state/usage/<foremanSession>.jsonl for the same session.
import fs from "node:fs";
import path from "node:path";
import type { Rung, RunState, RunView } from "./runs.ts";
import { openerIntercomId } from "./session.ts";
import { readAllOwnAddonTasks } from "./bg.ts";
import type { AddonTask } from "./bg.ts";
import { UNCLASSED, uiKeyAction } from "./herdr.ts";
import type { BlockClass, BlockKind, BlockOn } from "./herdr.ts";
import { HEARTBEAT_MS, LIVE_DEAD_MS, liveDir } from "./paneresume-core.ts";
import { renameRetry } from "./hints.ts";

// the constants and the directory live in paneresume-core.ts (the pane-resume command reads live records without this module's imports)
export { HEARTBEAT_MS, LIVE_DEAD_MS, liveDir };
const WRITE_GAP_MS = 1000;
const HOLD_CLASS: BlockClass = { on: "owner", kind: "hold" };
const MAX_RUNS = 20;
const MAX_WAITS = 20;
const MAX_DOTS = 14;
/** An https URL of URL characters only: no whitespace, control characters or `" ' < > ^ | & \` and backtick. */
const SAFE_DOT_URL = /^https:\/\/[A-Za-z0-9][A-Za-z0-9\-._~:/?#[\]@!$()*+,;=%]*$/;

export type LiveMode = "tui" | "rpc" | "json" | "print";
export type LiveStateName = "working" | "blocked" | "waiting" | "idle" | "done";

/** One active foreman_wait (WaitRuntime.list()); Herdr's own status for the pane stays working. */
export interface LiveWait {
  id: string;
  kind: string;
  note: string;
  ageSeconds: number;
  leftSeconds: number;
  /** The synthetic `pr_watch` entry: the PR numbers being watched. */
  prs?: number[];
  /** The `pr_watch` entry: the watched PRs with their repository and host, so a session carries the chip of a PR in another repository. Absent in an older live file (`prs` alone keeps the same-repository rule). */
  prRefs?: { n: number; repo: string; host: string }[];
  /** The `pr_watch` entry: the watched PRs whose head moved past the session's last reviewer PASS (herdr-app shows `unreviewed head`). */
  unreviewed?: { n: number; repo: string; host: string }[];
  /** The `pr_watch` entry: the session's review facts of its owned PRs (the pill). `head` is the host head the fact is about; `noChecks` when the watch confirmed that the PR has no checks. Absent in an older live file. */
  review?: { n: number; repo: string; host: string; head: string; state: "ok" | "wip" | "unreviewed"; noChecks?: boolean }[];
}

/** One sidebar dot: a tracked PR (`src` pr, `n` its number). */
export interface LiveDot {
  n: number | null;
  state: "fail" | "run" | "ok" | "none";
  label: string;
  src: "pr";
  /** The https PR page URL of a `pr` dot; omitted when unknown or not https. */
  url?: string;
}

export interface LiveRun {
  launchId: string;
  role: string;
  rung: Rung;
  /** The launch's explicit model as given (`provider/id`), else null. */
  model: string | null;
  state: RunState;
  tokensIn: number;
  tokensOut: number;
  cost: number;
  /** ISO time the run ended; null while it runs. */
  endedAt: string | null;
}

export interface LiveFile {
  v: 1;
  sessionId: string;
  intercomId: string | null;
  parentIntercom: string | null;
  handoff: string | null;
  label: string | null;
  cwd: string;
  pid: number;
  mode: LiveMode;
  startedAt: string;
  heartbeatAt: string;
  lastEventAt: string;
  state: LiveStateName;
  runs: LiveRun[];
  /** Active long waits; ageSeconds is as of heartbeatAt. */
  waits: LiveWait[];
  /** This session's running bg_run add-on tasks (no log tails); present only while one runs. */
  tasks?: AddonTask[];
  /** Sidebar dots (PR states), at most 14; present only when there are any. */
  dots?: LiveDot[];
  /** `owner/name` of the origin remote and the checked-out branch; each present only when known. The radar and the herdr-app mod join a feed PR to this session by equal repo and head branch. */
  repo?: string;
  branch?: string;
  /** The owner's last answer to this session's plan checkpoint (decision word and ISO time; no plan or note text); present once an answer was given. */
  lastCheckpoint?: { decision: "approve" | "revise" | "reject"; at: string };
  /** The owner's last answer to any dialog of this session (kind word, ISO time, outcome); no dialog text. A parent says "answered" about a dialog only when this holds an answer at or after the episode start. Present once a dialog returned. */
  lastAnswer?: LiveAnswer;
  /** The pi-foreman code this session loaded (package version and checkout commit; null where unknown); `foreman setup` and the update check list a running session whose stamp differs from the installed code. */
  harness?: { version: string | null; commit: string | null };
  /** The Pi version this session runs (Pi's exported `VERSION`; null where unknown). Written together with `editorEmpty`, `scriptJob` and `shareJoined` (session restart tool): a record with this stamp and a missing boolean is a failed check, not older code. */
  pi?: { version: string | null };
  /** The input line holds no text (Ctrl+D would quit Pi instead of deleting a character). Always a boolean beside `pi`; false when it cannot be read. */
  editorEmpty?: boolean;
  /** A detached `foreman_script` job runs or its dialog is open (it dies on every session end). Always a boolean beside `pi`. */
  scriptJob?: boolean;
  /** This session joined a colleague's shared plan (it ends on every shutdown). Always a boolean beside `pi`. */
  shareJoined?: boolean;
  /** Written only by the last write of a session that ended on SIGHUP/SIGTERM (`LiveInit.endedBy`): its pane note stays, so a crash restart can read the record. */
  endedBy?: "signal";
  /** env HERDR_PANE_ID, else null. */
  paneId: string | null;
  /** env HC_TERMINAL_ID (the herdr-core terminal) when HERDR_PANE_ID is unset, else null: a herdr TUI inside an herdr-app pane would stamp every Pi with one terminal. */
  hcTerminal: string | null;
  /** The session's own usage as the footer shows it: in = input + cache read + cache write, out = output; cost = list price. */
  tokensIn: number;
  tokensOut: number;
  cost: number;
  /** ISO time the session became blocked (blockers empty -> non-empty); null when not blocked. */
  blockedSince: string | null;
  /** Sidebar presence (R11 P4); `state` stays for older readers: blocked = needs-you (an own dialog), waiting-external reads as working. */
  presence: PresenceName;
  /** Who the open sources wait on: `owner` while any owner source is open (a dialog, an owner question), else `parent`; present only while a classed source is open. */
  blockedOn?: BlockOn;
  /** The fixed kind word of the owner source that opened the episode (of the first parent source when none is owner); no dialog text. */
  blockedKind?: BlockKind;
  /** `foreman_hold` only: the hold's note (one line: what the owner has to do or decide), capped; present while a hold stands. */
  blockedNote?: string;
  /** ISO time the set of open owner sources went from empty to non-empty (an older dialog closing while a younger stays open keeps it); present only while an owner source is open. */
  ownerBlockedSince?: string;
  /** Host pressure (pressure.ts); present only when the level is high or critical. */
  pressure?: { level: "high" | "critical"; reasons: string[] };
  /** A foreman warm window is open and the owner is away (limited warms); present only then. */
  away?: true;
  /** The owner's presence as the warm tiers see it (presence probe plus the away grace); omitted when the adapter feeds none. */
  owner?: OwnerState;
  /** The show dir (show.ts) and the versions published there; `dir` is an absolute path and is never truncated. Absent when the scratch root is disabled. */
  show?: LiveShow;
}

/** One owner dialog that returned: `dismissed` when nothing came back (Esc, a cancel). */
export interface LiveAnswer {
  kind: BlockKind;
  at: string;
  outcome: "answered" | "dismissed";
}

/** The versions are hints: the reader re-reads plan.json and note.json in `dir`. */
export interface LiveShow {
  dir: string;
  plan?: number;
  note?: number;
}

export type OwnerState = "present" | "away" | "grace" | "unknown";

export type PresenceName = "working" | "waiting-owner" | "waiting-external" | "idle" | "done" | "needs-you";

/**
 * done > needs-you > working > waiting-external > idle. `owner` is an own dialog or hold, `asks` a forwarded child ask; either waits for the owner and beats the spinner states.
 */
export function presenceState(i: { done: boolean; owner: boolean; asks?: boolean; turn: boolean; children: boolean; externalWaits: boolean }): PresenceName {
  return i.done ? "done" : i.owner || i.asks ? "needs-you" : i.turn || i.children ? "working" : i.externalWaits ? "waiting-external" : "idle";
}

/** The synthetic `pr_watch` wait of a session's PR watches (numbers, `prRefs` with repository and host, `unreviewed` when any); null without a watch. */
export function prWatchWait(watches: { n: number; key: { repo: string; host: string } }[], unreviewed: { n: number; repo: string; host: string }[], review: NonNullable<LiveWait["review"]> = []): LiveWait | null {
  if (watches.length === 0) return null;
  const prs = watches.map((p) => p.n);
  const prRefs = watches.map((p) => ({ n: p.n, repo: p.key.repo, host: p.key.host }));
  return { id: "pr_watch", kind: "pr", note: `${prs.length} pr watch`, ageSeconds: 0, leftSeconds: 0, prs, prRefs, ...(unreviewed.length > 0 ? { unreviewed: unreviewed.map((k) => ({ n: k.n, repo: k.repo, host: k.host })) } : {}), ...(review.length > 0 ? { review } : {}) };
}

/** `<YYYYmmdd-HHMMSS>-<slug>[-<6hex>]` -> slug, else null. */
export function labelOfHandoff(handoff: string | null | undefined): string | null {
  if (!handoff) return null;
  const base = handoff.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
  const m = /^\d{8}-\d{6}-(.+?)(?:-[0-9a-f]{6})?$/.exec(base);
  return m ? m[1] : null;
}

/**
 * The id other sessions record as this session's parent: the same rule as `openerIntercomId` (session.ts) —
 * PI_INTERCOM_SESSION_ID, PI_INTERCOM_STABLE_ID, `stableId` in <agent dir>/intercom/config.json, else the Pi
 * session id — so radar can join an opened session to its opener.
 */
export function intercomIdOf(env: Record<string, string | undefined>, agentDir: string, sessionId: string): string {
  return openerIntercomId(env, agentDir, sessionId);
}

const short = (s: string, n = 80): string => (s.length > n ? s.slice(0, n) : s);

export interface SessionTotals {
  tokensIn: number;
  tokensOut: number;
  cost: number;
}

export interface LiveInit {
  agentDir: string;
  sessionId: string;
  cwd: string;
  mode: string | undefined;
  env: Record<string, string | undefined>;
  pid?: number;
  /** The code stamp written to the file (harnessid.mjs `harnessId`). */
  harness?: { version: string | null; commit: string | null };
  /** The Pi version stamp; when given, `editorEmpty`, `scriptJob` and `shareJoined` are written with it (a getter that is missing reads false; one that throws reads as busy: editorEmpty false, scriptJob and shareJoined true). */
  pi?: { version: string | null };
  editorEmpty?: () => boolean;
  scriptJob?: () => boolean;
  shareJoined?: () => boolean;
  /** Read by `stop()` for its last write: "signal" when the session ends on SIGHUP/SIGTERM. */
  endedBy?: () => "signal" | undefined;
  /** A running task that is not running any more (started before this boot, or its pid is gone): left out of the record's `tasks`. */
  taskEnded?: (task: AddonTask) => boolean;
}

export class LiveState {
  private readonly file: string;
  private readonly base: Omit<LiveFile, "heartbeatAt" | "lastEventAt" | "state" | "runs" | "waits" | "tasks" | "intercomId" | "tokensIn" | "tokensOut" | "cost" | "blockedSince" | "presence" | "editorEmpty" | "scriptJob" | "shareJoined">;
  private readonly flagOf: { editorEmpty?: () => boolean; scriptJob?: () => boolean; shareJoined?: () => boolean } | null;
  private readonly idOf: () => string;
  private readonly startedMs = Date.now();
  private readonly cwd: string;
  private readonly sessionId: string;
  private readonly endedByOf: (() => "signal" | undefined) | undefined;
  private readonly taskEnded: ((task: AddonTask) => boolean) | undefined;
  private endedBy: "signal" | undefined;
  private lastCheckpoint: { decision: "approve" | "revise" | "reject"; at: string } | undefined;
  private lastAnswer: LiveAnswer | undefined;
  private holdNote: string | undefined;
  private lastEventMs = this.startedMs;
  private working = false;
  /** Open blocking sources: "ui" (Pi's ui_prompt_start..end, released by typed input) and own:<n> (own asks). */
  private readonly blockers = new Set<string>();
  private holds = 0;
  private blockedSinceMs: number | null = null;
  /** Open sources by class (the `ui` key is an owner source of kind `dialog`); insertion order is open order. */
  private readonly ownerKinds = new Map<string, BlockKind>();
  private readonly parentKinds = new Map<string, BlockKind>();
  private readonly classOf = new Map<string, BlockClass>();
  private ownerSinceMs: number | null = null;
  private ownerKind: BlockKind | null = null;
  private uiSinceMs = 0;
  private done = false;
  private lastWrite = 0;
  private interval: ReturnType<typeof setInterval> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  /** Null when the mode writes no file (print, json, or unknown). */
  static start(init: LiveInit, runs: () => RunView[], totals?: () => SessionTotals | null, waits?: () => LiveWait[], pressure?: () => { level: string; reasons: string[] } | null, dots?: () => LiveDot[]): LiveState | null {
    const mode = init.mode;
    if (mode !== "tui" && mode !== "rpc") return null;
    const l = new LiveState(init, mode, runs, totals, waits, pressure, dots);
    l.write();
    l.interval = setInterval(() => l.write(), HEARTBEAT_MS);
    l.interval.unref?.();
    return l;
  }

  private readonly runs: () => RunView[];
  private readonly totals: (() => SessionTotals | null) | undefined;
  private readonly waits: (() => LiveWait[]) | undefined;
  private readonly pressure: (() => { level: string; reasons: string[] } | null) | undefined;
  private readonly dotsOf: (() => LiveDot[]) | undefined;
  private awayOf: (() => boolean) | null = null;
  private ownerOf: (() => OwnerState) | null = null;
  /** The adapter's owner-presence source (self-warm's view), read at write time. */
  setOwnerGetter(fn: () => OwnerState): void {
    this.ownerOf = fn;
  }
  /** The adapter's away source, read at write time like `pressure` so it cannot go stale. */
  setAwayGetter(fn: () => boolean): void {
    this.awayOf = fn;
  }
  /** Cached repo and branch of the checkout (where.ts); set by the adapter after start. */
  where: (() => { repo: string | null; branch: string | null }) | null = null;
  /** The show publisher's field (show.ts); set by the adapter after start. */
  show: (() => LiveShow | undefined) | null = null;
  private constructor(init: LiveInit, mode: LiveMode, runs: () => RunView[], totals?: () => SessionTotals | null, waits?: () => LiveWait[], pressure?: () => { level: string; reasons: string[] } | null, dots?: () => LiveDot[]) {
    this.runs = runs;
    this.dotsOf = dots;
    this.pressure = pressure;
    this.totals = totals;
    this.waits = waits;
    this.cwd = init.cwd;
    this.sessionId = init.sessionId;
    this.endedByOf = init.endedBy;
    this.taskEnded = init.taskEnded;
    this.flagOf = init.pi ? { editorEmpty: init.editorEmpty, scriptJob: init.scriptJob, shareJoined: init.shareJoined } : null;
    this.file = path.join(liveDir(init.agentDir), `${init.sessionId}.json`);
    const handoff = (init.env.PI_FOREMAN_HANDOFF_DIR ?? "").trim() || null;
    // Re-read on each write: pi-intercom publishes PI_INTERCOM_SESSION_ID after session_start.
    this.idOf = () => intercomIdOf(init.env, init.agentDir, init.sessionId);
    this.base = {
      v: 1,
      sessionId: init.sessionId,
      parentIntercom: (init.env.PI_FOREMAN_PARENT_INTERCOM ?? "").trim() || null,
      handoff,
      label: labelOfHandoff(handoff),
      cwd: init.cwd,
      pid: init.pid ?? process.pid,
      mode,
      startedAt: new Date(this.startedMs).toISOString(),
      ...(init.harness ? { harness: { version: init.harness.version, commit: init.harness.commit } } : {}),
      ...(init.pi ? { pi: { version: init.pi.version } } : {}),
      paneId: (init.env.HERDR_PANE_ID ?? "").trim() || null,
      hcTerminal: (init.env.HERDR_PANE_ID ?? "").trim() ? null : (init.env.HC_TERMINAL_ID ?? "").trim() || null,
    };
  }

  get intercomId(): string | null {
    return this.idOf();
  }

  /** Any event worth showing as activity; schedules a write. */
  touch(): void {
    this.lastEventMs = Date.now();
    this.schedule();
    for (const cb of [...this.observers]) {
      try {
        cb();
      } catch {
        // observers are best effort
      }
    }
  }

  /** Unsubscribes the terminal-input listener (index.ts); called by `stop()`. */
  inputUnsub: (() => void) | null = null;
  /**
   * A key was typed (Pi's `onTerminalInput`, which runs before the editor applies the key): the live write follows on the next tick, so it reads the
   * editor after the key, and then keeps the one-per-second limit. No event time moves and no observer runs.
   */
  onInput(): void {
    setImmediate(() => this.schedule());
  }

  private flag(name: "editorEmpty" | "scriptJob" | "shareJoined", fallback: boolean): boolean {
    try {
      return this.flagOf?.[name]?.() ?? fallback;
    } catch {
      // a getter that throws fails closed: the session reads as busy
      return name === "editorEmpty" ? fallback : true;
    }
  }

  private readonly observers = new Set<() => void>();
  /** Called after every event LiveState handles (touch and everything built on it). Returns the unsubscribe. */
  onChange(cb: () => void): () => void {
    this.observers.add(cb);
    return () => void this.observers.delete(cb);
  }

  /** The current state name without building a snapshot. */
  get stateName(): LiveStateName {
    return this.done ? "done" : this.blockers.size > 0 ? "blocked" : this.working || this.waitList().length > 0 ? "working" : "idle"; // a pending wait is work: never shown idle or done (R6 lane 7a)
  }

  /** Presence state: an open dialog or forwarded child ask (needs-you), a running turn or child, a pending external wait, else idle. */
  get presenceName(): PresenceName {
    let children = false;
    let asks = false;
    try {
      const live = this.runs().filter((r) => r.endedAt === null);
      children = live.some((r) => r.state === "working");
      asks = live.some((r) => r.state === "ask");
    } catch {
      // runs are best effort
    }
    return presenceState({ done: this.done, owner: this.blockers.size > 0, asks, turn: this.working, children, externalWaits: this.waitList().length > 0 });
  }

  private waitList(): LiveWait[] {
    try {
      return (this.waits?.() ?? []).slice(0, MAX_WAITS).map((w) => ({ id: short(w.id, 40), kind: short(w.kind, 20), note: short(w.note, 80), ageSeconds: Math.round(w.ageSeconds), leftSeconds: Math.round(w.leftSeconds), ...(Array.isArray(w.prs) ? { prs: w.prs.filter((n) => Number.isInteger(n)).slice(0, MAX_WAITS) } : {}), ...(Array.isArray(w.prRefs) ? { prRefs: w.prRefs.filter((u) => Number.isInteger(u.n) && typeof u.repo === "string" && u.repo).slice(0, MAX_WAITS).map((u) => ({ n: u.n, repo: short(u.repo, 200), host: short(u.host, 100) })) } : {}), ...(Array.isArray(w.unreviewed) ? { unreviewed: w.unreviewed.filter((u) => Number.isInteger(u.n)).slice(0, MAX_WAITS).map((u) => ({ n: u.n, repo: short(u.repo, 200), host: short(u.host, 100) })) } : {}), ...(Array.isArray(w.review) ? { review: w.review.filter((u) => Number.isInteger(u.n) && typeof u.head === "string" && (u.state === "ok" || u.state === "wip" || u.state === "unreviewed")).slice(0, MAX_WAITS).map((u) => ({ n: u.n, repo: short(u.repo, 200), host: short(u.host, 100), head: short(u.head, 64), state: u.state, ...(u.noChecks === true ? { noChecks: true } : {}) })) } : {}) }));
    } catch {
      return []; // waits are best effort
    }
  }

  private taskList(): AddonTask[] {
    try {
      const ended = this.taskEnded;
      return readAllOwnAddonTasks(this.cwd, this.sessionId).filter((t) => !ended?.(t)).slice(0, MAX_WAITS).map((t) => ({ ...t, tail: [] }));
    } catch {
      return []; // tasks are best effort
    }
  }

  private dotList(): LiveDot[] {
    try {
      const states = ["fail", "run", "ok", "none"];
      return (this.dotsOf?.() ?? []).filter((d) => d.src === "pr" && states.includes(d.state)).slice(0, MAX_DOTS).map((d) => ({ n: Number.isInteger(d.n) ? d.n : null, state: d.state, label: short(String(d.label), 20), src: "pr", ...(typeof d.url === "string" && d.url.length <= 2048 && SAFE_DOT_URL.test(d.url) ? { url: d.url } : {}) }));
    } catch {
      return []; // dots are best effort
    }
  }

  /** Write the presence file now, bypassing the 1 s throttle. */
  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.write();
  }

  onAgentStart(): void {
    this.working = true;
    this.touch();
  }

  /** `idle` = ctx.isIdle?.() at agent_settled; anything but true keeps the session working. */
  onSettled(idle: boolean | undefined): void {
    if (idle === true) this.working = false;
    this.touch();
  }

  /** One source on or off; the session is blocked while any source is open, so sources never clear each other. */
  setBlocked(active: boolean, source = "ui"): void {
    if (source !== "ui") this.track(active, source);
    const was = this.blockers.size > 0;
    if (active) this.blockers.add(source);
    else this.blockers.delete(source);
    if (!was && this.blockers.size > 0) this.blockedSinceMs = Date.now();
    else if (this.blockers.size === 0) this.blockedSinceMs = null;
    this.touch();
  }

  /** The owner answered the plan checkpoint: the decision word is published in the live file for the parent's information line. */
  recordCheckpoint(decision: "approve" | "revise" | "reject"): void {
    const at = new Date().toISOString();
    this.lastCheckpoint = { decision, at };
    this.lastAnswer = { kind: "checkpoint", at, outcome: "answered" };
    this.flush();
  }

  /** An owner dialog returned (an answer, or a dismissal): stored in the live file, no dialog text. */
  recordAnswer(kind: BlockKind, outcome: "answered" | "dismissed"): void {
    this.lastAnswer = { kind, at: new Date().toISOString(), outcome };
    // written at once (the answer must be on disk before a restart can read it) without flush(): that clears the throttle timer, which a stale handle can alias to another timer
    if (!this.done) this.write();
  }

  /** `foreman_hold` on or off: while on, the session waits on the owner (`blockedOn` owner, kind `hold`, presence needs-you) without a dialog. */
  setHold(on: boolean, note?: string): void {
    this.holdNote = on && note ? short(note, 200) : undefined;
    if (on) this.classOf.set("hold", HOLD_CLASS);
    this.setBlocked(on, "hold");
  }

  /** An own source opened or closed: filed under the class it declared (`holdOn`), an unclassed one counts as an owner wait. */
  private track(active: boolean, source: string): void {
    if (active) {
      const c = this.classOf.get(source) ?? UNCLASSED;
      const m = c.on === "owner" ? this.ownerKinds : this.parentKinds;
      if (!m.has(source)) m.set(source, c.kind);
    } else {
      this.ownerKinds.delete(source);
      this.parentKinds.delete(source);
      this.classOf.delete(source);
    }
    this.syncOwner();
  }

  /** The owner episode: starts when the owner set goes empty -> non-empty (with the kind of that source), ends when it is empty again. */
  private syncOwner(): void {
    if (this.ownerKinds.size === 0) {
      this.ownerSinceMs = null;
      this.ownerKind = null;
    } else if (this.ownerSinceMs === null) {
      this.ownerSinceMs = Date.now();
      this.ownerKind = [...this.ownerKinds.values()][0];
    }
  }

  /**
   * Pi's prompt events as the owner key (herdr.ts uiKeyAction: one key, set by a prompt start, cleared by a prompt end and by typed input, kept
   * across extension input and a turn end). `opened` on the set that was new, `waitedMs` on the clear that ended a dialog. `state` and
   * `blockedSince` follow `setBlocked` and its own clearing, not this key.
   */
  uiKey(event: "prompt_start" | "prompt_end" | "input" | "agent_end", inputSource?: unknown): { opened?: true; waitedMs?: number } {
    const action = uiKeyAction(event, inputSource);
    let out: { opened?: true; waitedMs?: number } = {};
    if (action === "set" && !this.ownerKinds.has("ui")) {
      this.ownerKinds.set("ui", "dialog");
      this.uiSinceMs = Date.now();
      out = { opened: true };
    } else if (action === "clear" && this.ownerKinds.delete("ui")) out = { waitedMs: Date.now() - this.uiSinceMs };
    if (out.opened || out.waitedMs !== undefined) {
      this.syncOwner();
      this.touch();
    }
    return out;
  }

  /** A prompt or own ask is open now (any blocker source): read by the warm tier. */
  isBlocked(): boolean {
    return this.blockers.size > 0;
  }

  /** An own ask: blocked until the returned release runs (idempotent), whatever Pi's prompt events do. */
  hold(): () => void {
    return this.holdOn();
  }

  /** `hold` for a source that declares who it waits on and its kind word (none: an owner wait of kind `dialog`). */
  holdOn(cls?: BlockClass): () => void {
    const key = `own:${++this.holds}`;
    if (cls) this.classOf.set(key, cls);
    this.setBlocked(true, key);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.setBlocked(false, key);
    };
  }

  snapshot(now = Date.now()): LiveFile {
    let runs: LiveRun[] = [];
    try {
      runs = this.runs().slice(-MAX_RUNS).map((r) => ({
        launchId: short(r.launchId, 40),
        role: short(r.role, 40),
        rung: r.rung,
        model: typeof r.model === "string" && r.model ? short(r.model, 80) : null,
        state: r.state,
        tokensIn: Math.round(r.tokensIn),
        tokensOut: Math.round(r.tokensOut),
        cost: Math.round(r.cost * 10000) / 10000,
        endedAt: r.endedAt === null ? null : new Date(r.endedAt).toISOString(),
      }));
    } catch {
      // runs are best effort
    }
    let t: SessionTotals | null = null;
    try {
      t = this.totals?.() ?? null;
    } catch {
      // totals are best effort
    }
    const state = this.stateName;
    let pressure: LiveFile["pressure"];
    try {
      const pr = this.pressure?.();
      if (pr && (pr.level === "high" || pr.level === "critical")) pressure = { level: pr.level, reasons: pr.reasons.slice(0, 6).map((r) => short(r, 40)) };
    } catch {
      // pressure is best effort
    }
    let away = false;
    try {
      away = this.awayOf?.() === true;
    } catch {
      // away is best effort
    }
    let owner: OwnerState | undefined;
    try {
      owner = this.ownerOf?.();
    } catch {
      // owner is best effort
    }
    const tasks = this.taskList();
    const dots = this.dotList();
    let where: { repo: string | null; branch: string | null } = { repo: null, branch: null };
    try {
      where = this.where?.() ?? where;
    } catch {
      // repo and branch are best effort
    }
    let show: LiveShow | undefined;
    try {
      show = this.show?.();
    } catch {
      // show is best effort
    }
    const blockedOn: BlockOn | undefined = this.ownerKinds.size > 0 ? "owner" : this.parentKinds.size > 0 ? "parent" : undefined;
    const blockedKind = blockedOn === "owner" ? this.ownerKind : blockedOn === "parent" ? [...this.parentKinds.values()][0] : null;
    const { v, sessionId, ...rest } = this.base; // v and sessionId lead the file, the rest of the base follows the intercom id
    return { v, sessionId, intercomId: this.idOf(), ...rest, cwd: short(this.base.cwd, 300), heartbeatAt: new Date(now).toISOString(), lastEventAt: new Date(this.lastEventMs).toISOString(), state, runs, waits: this.waitList(), ...(tasks.length ? { tasks } : {}), ...(dots.length ? { dots } : {}), ...(where.repo ? { repo: short(where.repo, 200) } : {}), ...(where.branch ? { branch: short(where.branch, 200) } : {}), tokensIn: Math.round(t?.tokensIn ?? 0), tokensOut: Math.round(t?.tokensOut ?? 0), cost: Math.round((t?.cost ?? 0) * 10000) / 10000, blockedSince: this.blockedSinceMs === null ? null : new Date(this.blockedSinceMs).toISOString(), presence: this.presenceName, ...(blockedOn ? { blockedOn } : {}), ...(blockedKind ? { blockedKind } : {}), ...(this.holdNote && blockedKind === "hold" ? { blockedNote: this.holdNote } : {}), ...(this.ownerSinceMs !== null ? { ownerBlockedSince: new Date(this.ownerSinceMs).toISOString() } : {}), ...(pressure ? { pressure } : {}), ...(away ? { away: true as const } : {}), ...(owner ? { owner } : {}), ...(show ? { show } : {}), ...(this.flagOf ? { editorEmpty: this.flag("editorEmpty", false), scriptJob: this.flag("scriptJob", false), shareJoined: this.flag("shareJoined", false) } : {}), ...(this.lastCheckpoint ? { lastCheckpoint: this.lastCheckpoint } : {}), ...(this.lastAnswer ? { lastAnswer: this.lastAnswer } : {}), ...(this.endedBy ? { endedBy: this.endedBy } : {}) };
  }

  private schedule(leastWait = 0): void {
    if (this.done || this.timer) return;
    const wait = Math.max(leastWait, this.lastWrite + WRITE_GAP_MS - Date.now());
    if (wait <= 0) return this.write();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.write();
    }, wait);
    this.timer.unref?.();
  }

  /** Atomic: temp file in the same folder, then rename. Never throws. */
  write(): void {
    this.lastWrite = Date.now();
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(this.snapshot(this.lastWrite)) + "\n", "utf8");
      const { error } = renameRetry(tmp, this.file, fs.renameSync);
      if (error) throw error;
    } catch {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // nothing to clean
      }
      this.schedule(WRITE_GAP_MS);
    }
  }

  /** session_shutdown: a last write with state done, timers cleared. */
  stop(): void {
    if (this.done) return;
    this.done = true;
    if (this.interval) clearInterval(this.interval);
    if (this.timer) clearTimeout(this.timer);
    this.interval = this.timer = null;
    try {
      this.inputUnsub?.();
    } catch {
      // best effort
    }
    this.inputUnsub = null;
    this.lastEventMs = Date.now();
    try {
      this.endedBy = this.endedByOf?.();
    } catch {
      // best effort: the record then reads as a normal end
    }
    this.write();
  }
}
