// Long wait with a batching governor (plan D9, ledger items 13-15, 22, 23, 39).
//
// `foreman_wait` (foreman only) starts a model-free wait on a timer, a file appearing or changing, a process
// ending or a GitHub Actions run completing, and returns at once with a wait id. Polling is
// plain unref'd one-shot timers, started with the first wait and all cleared at
// session_shutdown; no model turn runs while waiting. The first resolved outcome is delivered at
// once as a `foreman_wake` custom message; outcomes resolving within `wait.batchWindowSeconds`
// (0 = immediate) after a delivery are batched into the next wake, and same-tick outcomes share
// one wake (metadata only: no file contents, no CI logs). The wake is an ordinary custom message: its turn meets the same context-event drift
// check, triage gate, permission system and launch checks as any other turn (no bypass here).
//
// File bound (item 39): the path (as given and with symlinks resolved, triage.ts realDeep) must
// sit inside the workspace (its .workflow/ included) or `<agentDir>/pi-foreman/state/wait/`;
// inside the workspace the gate's write protection (floors, self-modification, protected folders) refuses it too. Owned dirs (owned.ts readWrite:
// the handoff dirs, subagent-artifacts, the round worktree dir) are accepted when the caller passes them.
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { rulingFresh } from "./ruling.ts";
import { get } from "./config.ts";
import { underOwned } from "./owned.ts";
import { baseFloorEnv } from "./gate.ts";
import { pathFloors } from "./floors.ts";
import { folderProtected } from "./pathrules.ts";
import type { GateRoots } from "./pathrules.ts";
import { pathSelfmod } from "./selfmod.ts";
import { resolveToolPath } from "./payload.ts";
import { underTask } from "./recheckexempt.ts";
import { workspaceOf } from "./python.ts";
import { realDeep, under } from "./triage.ts";
import { resolveBin, resolveGh } from "./ghbin.ts";
import { pressureOutcome } from "./pressure.ts";
import { WAKE_MESSAGE_TYPE } from "./usage.ts";
import { TimerStore, WAITS_ENTRY, latestWaits, lostWaitsMessage, sweepTimerFiles, waitsEntry } from "./waitstate.ts";
import type { StoredTimer } from "./waitstate.ts";
import { dueFirings, formatLocal, nextFiring, NOTE_MAX, oneLine, parseTimerFields, ruleText, spanText, systemZone, validZone, COUNT_CAP, MAX_AHEAD_MS, MAX_AHEAD_TEXT, WEEKDAYS } from "./waitschedule.ts";
import type { Schedule } from "./waitschedule.ts";
import { ciAnswer, parseGhRunView } from "./waitci.ts";
import type { CiStatus, CiWaitState } from "./waitci.ts";

export const WAIT_TOOL = "foreman_wait";
/** The custom message type of the quiet line that ends a child wait taken by a notice inside a run (no turn cause: usage.ts causeOfCustom knows none). */
export const WAIT_NOTE_TYPE = "foreman_wait_note";
export const WAIT_KINDS = ["timer", "file", "pid", "ci", "child", "pressure"] as const;
/** The kinds `foreman_wait start` accepts; `pressure` waits are started by the adapter (pressure.ts). */
export const TOOL_WAIT_KINDS = WAIT_KINDS.filter((k) => k !== "pressure");
export type WaitKind = (typeof WAIT_KINDS)[number];
export const RUN_ID = /^\d{1,20}$/;
export { NOTE_MAX };
export const POLL_MS: Record<WaitKind, number> = { timer: 0, file: 2000, pid: 2000, ci: 60_000, child: 0, pressure: 0 };
export const CI_TIMEOUT_MS = 30_000;
const GH_MISSING = "gh was not found on PATH outside the workspace (empty, relative and workspace PATH entries are skipped).";
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface WaitLimits {
  batchWindowSeconds: number;
  /** Caps held launch results (launchwait.ts holdCap) and pressure waits; timers and event waits have no cap. */
  maxSeconds: number;
  /** Open event waits (file, pid, ci, child, pressure). */
  maxActive: number;
  /** Open timers and schedules, a series counting once (default 16). Optional so a literal that predates the key still compiles. */
  maxTimers?: number;
  ci: boolean;
}

const DEFAULTS = { batchWindowSeconds: 300, maxSeconds: 86400, maxActive: 8, maxTimers: 16, ci: true };
/** Open timers allowed when a limits value has no `maxTimers`. */
export const DEFAULT_MAX_TIMERS = DEFAULTS.maxTimers;

/** `wait.*` config keys with the shipped defaults for missing or malformed values. */
export function waitLimits(read: (key: keyof WaitLimits) => unknown): WaitLimits {
  const num = (k: "batchWindowSeconds" | "maxSeconds" | "maxActive" | "maxTimers", min: number): number => {
    const v = read(k);
    return typeof v === "number" && Number.isFinite(v) && v >= min ? Math.floor(v) : DEFAULTS[k];
  };
  return { batchWindowSeconds: num("batchWindowSeconds", 0), maxSeconds: num("maxSeconds", 1), maxActive: num("maxActive", 1), maxTimers: num("maxTimers", 1), ci: read("ci") !== false };
}

export type ValidSpec =
  /** `seconds` (due at the runtime's clock + seconds), `dueAt` (an `at`), or `schedule` with its first firing `first`; `zone` shows local times (default: the system zone). */
  | { kind: "timer"; note: string; seconds?: number; dueAt?: number; schedule?: Schedule; first?: number; zone?: string }
  | { kind: "file"; path: string; note: string }
  | { kind: "pid"; pid: number; note: string; log?: string }
  | { kind: "ci"; runId: string; note: string; log?: string }
  | { kind: "child"; label: string; note: string }
  /** Adapter-started: critical = wake when the level drops below critical (or after `boundSeconds`); queue = wake when no run is active. */
  | { kind: "pressure"; mode: "critical" | "queue"; args: unknown[]; pollMs: number; boundSeconds: number; note: string };

/** Registry child label (or `any`) a `child` wait names. */
export const CHILD_LABEL = /^[A-Za-z0-9._-]{1,40}$/;

export interface PathBoundOpts {
  cwd: string;
  home: string;
  agentDir: string;
  platform: string;
  /** The session's gate roots (write protection: floors, self-modification, protected folders); null = unavailable, workspace paths are refused. */
  roots: GateRoots | null;
  /** ownedRoots(...).readWrite: a file wait may also watch a path under these (default: none). */
  owned?: string[];
  /** R14 item 1: the session's own bg_run task dirs (roundsurface.ts ownTaskReadable): a pid/ci `log` may be a file there. */
  ownTasks?: string[];
}

export { oneLine };

/** `ci` run id: digits only (a GitHub Actions run id), as a string. */
export function checkRunId(v: unknown): { runId: string } | { error: string } {
  const s = typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? String(v) : v;
  if (typeof s === "string" && RUN_ID.test(s)) return { runId: s };
  return { error: `${WAIT_TOOL}: ci runId must be 1 to 20 digits (a GitHub Actions run id).` };
}

/** Item 39: the file a `file` wait may watch, resolved, or why not. */
export function checkWaitPath(raw: unknown, o: PathBoundOpts): { path: string } | { error: string } {
  const abs = resolveToolPath(raw, o.cwd, o.home);
  if (!abs) return { error: `${WAIT_TOOL}: file needs a path.` };
  const real = realDeep(abs);
  const rootsOf = (p: string): string[] => [path.resolve(p), realDeep(path.resolve(p))];
  const inside = (roots: string[]): boolean => roots.some((r) => under(r, abs, o.platform)) && roots.some((r) => under(r, real, o.platform));
  const shown = oneLine(raw, 160);
  if (inside(rootsOf(path.join(o.agentDir, "pi-foreman", "state", "wait")))) return { path: abs };
  const ownedHit = (r: string): boolean => {
    const roots = rootsOf(r);
    return roots.some((x) => underOwned(x, abs, o.platform)) && roots.some((x) => underOwned(x, real, o.platform));
  };
  if ((o.owned ?? []).some(ownedHit)) return { path: abs };
  if (inside(rootsOf(workspaceOf(o.cwd).root))) {
    const roots = o.roots;
    if (!roots) return { error: `pi-foreman: ${WAIT_TOOL} on '${shown}' refused: the gate roots are unavailable, so the write protection cannot be checked. Run /foreman doctor.` };
    const env = baseFloorEnv(o.cwd, { home: o.home, platform: o.platform, agentDir: o.agentDir, scratch: roots.scratch, ...(roots.pkgRoot ? { pkgRoot: roots.pkgRoot } : {}), ...(roots.sessionDir ? { sessionDir: roots.sessionDir } : {}), ...(roots.child ? { child: true } : {}) });
    // `<worktree>/.pi/tasks/`: only the session's own task dirs pass (path as given and resolved); another session's output is refused
    const taskRoots = [o.cwd, workspaceOf(o.cwd).root].flatMap((r) => rootsOf(path.join(r, ".pi", "tasks")));
    const inTasks = (p: string): boolean => taskRoots.some((r) => under(r, p, o.platform));
    if (inTasks(abs) || (real !== null && inTasks(real))) {
      const own = (p: string): boolean => (o.ownTasks ?? []).some((pat) => underTask(pat, p, o.platform) || underTask(path.join(realDeep(path.dirname(pat)), path.basename(pat)), p, o.platform));
      if (real !== null && own(abs) && own(real)) return { path: abs };
      return { error: `pi-foreman: ${WAIT_TOOL} on '${shown}' refused: the path is under the write protection (another session's task output).` };
    }
    const protectedAt = (p: string): boolean => !!pathFloors({ path: p }, env, "write") || !!pathSelfmod("write", { path: p }, o.cwd, roots, o.platform) || folderProtected(roots, o.platform, p);
    if (protectedAt(abs) || (real !== null && protectedAt(real))) {
      return { error: `pi-foreman: ${WAIT_TOOL} on '${shown}' refused: the path is under the write protection (git internals, agent or harness configuration).` };
    }
    return { path: abs };
  }
  return { error: `pi-foreman: ${WAIT_TOOL} on '${shown}' refused: a file wait must resolve (symlinks followed) inside the workspace, its .workflow/ or <agentDir>/pi-foreman/state/wait/.` };
}

/**
 * The optional `log` of a pid or ci wait (shown by `/foreman waits`, its last lines): a path the file wait bound accepts,
 * or one under `<agentDir>/pi-foreman/state/scratch/`. Absent or empty = none.
 */
export function checkLogPath(raw: unknown, o: PathBoundOpts): { log?: string } | { error: string } {
  if (raw === undefined || raw === null || raw === "") return {};
  const abs = resolveToolPath(raw, o.cwd, o.home);
  if (!abs) return { error: `${WAIT_TOOL}: log must be a path.` };
  const real = realDeep(abs);
  const roots = [path.resolve(path.join(o.agentDir, "pi-foreman", "state", "scratch")), realDeep(path.resolve(path.join(o.agentDir, "pi-foreman", "state", "scratch")))];
  if (roots.some((r) => under(r, abs, o.platform)) && roots.some((r) => under(r, real, o.platform))) return { log: abs };
  // R14 item 1: the session's own bg_run output (`.pi/tasks/<own session>-<pid>/…`), symlinks followed; another session's stays refused
  // the resolved path is compared against the patterns as given and with their dir resolved (a win32 8.3 temp name differs from the long one)
  const realPat = (p: string): string => path.join(realDeep(path.dirname(p)), path.basename(p));
  const tasks = o.ownTasks ?? [];
  if (tasks.some((p) => underTask(p, abs, o.platform)) && tasks.some((p) => underTask(p, real, o.platform) || underTask(realPat(p), real, o.platform))) return { log: abs };
  const r = checkWaitPath(raw, o);
  return "error" in r ? { error: r.error.replace(`${WAIT_TOOL} on`, `${WAIT_TOOL} log on`) } : { log: r.path };
}

const TIMER_ONLY_FIELDS = ["at", "every", "on", "until", "timeZone"] as const;

/** Validate a `start` call; the result is safe to hand to the runtime. `clock`: the instant and zone clock times are read in (default: now, the system zone). */
export function parseStart(params: Record<string, unknown>, limits: WaitLimits, bound: PathBoundOpts, clock: { now: number; zone: string } = { now: Date.now(), zone: systemZone() }): ValidSpec | { error: string } {
  const note = oneLine(params.note, NOTE_MAX);
  if (params.kind !== "timer") {
    const field = TIMER_ONLY_FIELDS.find((f) => params[f] !== undefined);
    if (field) return { error: `${WAIT_TOOL}: ${field} is only for kind "timer".` };
  }
  switch (params.kind) {
    case "timer": {
      if (params.seconds !== undefined) {
        const s = params.seconds;
        if (params.at !== undefined || params.every !== undefined || params.on !== undefined || params.until !== undefined) return { error: `${WAIT_TOOL}: give one of seconds, at or every, not seconds together with at, every, on or until.` };
        if (typeof s !== "number" || !Number.isInteger(s) || s < 1) return { error: `${WAIT_TOOL}: timer seconds must be an integer of at least 1.` };
        if (s * 1000 > MAX_AHEAD_MS) return { error: `${WAIT_TOOL}: timer seconds must not be more than ${MAX_AHEAD_TEXT} ahead.` };
        if (params.timeZone !== undefined && !validZone(params.timeZone)) return { error: `${WAIT_TOOL}: timeZone must be an IANA time zone name such as "Europe/Berlin" or "UTC".` };
        return { kind: "timer", seconds: s, note, ...(typeof params.timeZone === "string" ? { zone: params.timeZone } : {}) };
      }
      const plan = parseTimerFields(params, clock.now, clock.zone);
      if ("error" in plan) return plan;
      return plan.kind === "once" ? { kind: "timer", dueAt: plan.dueAt, zone: plan.zone, note } : { kind: "timer", schedule: plan.schedule, first: plan.first, zone: plan.zone, note };
    }
    case "file": {
      const r = checkWaitPath(params.path, bound);
      return "error" in r ? r : { kind: "file", path: r.path, note };
    }
    case "pid": {
      const p = params.pid;
      if (typeof p !== "number" || !Number.isSafeInteger(p) || p <= 1) return { error: `${WAIT_TOOL}: pid must be an integer greater than 1.` };
      const lg = checkLogPath(params.log, bound);
      if ("error" in lg) return lg;
      return { kind: "pid", pid: p, note, ...(lg.log ? { log: lg.log } : {}) };
    }
    case "ci": {
      if (!limits.ci) return { error: `${WAIT_TOOL}: ci waits are off (wait.ci is false).` };
      const r = checkRunId(params.runId);
      if ("error" in r) return r;
      const lg = checkLogPath(params.log, bound);
      if ("error" in lg) return lg;
      return { kind: "ci", runId: r.runId, note, ...(lg.log ? { log: lg.log } : {}) };
    }
    case "child": {
      const label = oneLine(params.label, 40);
      if (!CHILD_LABEL.test(label)) return { error: `${WAIT_TOOL}: child needs a label (a registry session label, or any).` };
      return { kind: "child", label, note };
    }
    default:
      return { error: `${WAIT_TOOL}: kind must be timer, file, pid, ci or child.` };
    // (a `pressure` kind is rejected here too: the adapter starts those)
  }
}

export interface Outcome {
  id: string;
  kind: WaitKind;
  note: string;
  outcome: string;
}

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(h: unknown): void;
}

export const realTimers: Timers = {
  set(fn, ms) {
    const h = setTimeout(fn, Math.min(Math.max(0, ms), MAX_TIMER_MS));
    (h as { unref?: () => void }).unref?.();
    return h;
  },
  clear(h) {
    clearTimeout(h as ReturnType<typeof setTimeout>);
  },
};

/**
 * Batches resolved triggers into one wake (item 14). Leading edge: an outcome with no window open is delivered at once; when
 * another wait is still active a window opens then, and outcomes resolving inside it go out together when it closes (or as soon
 * as no wait is active). After a window closes the next outcome is delivered at once again.
 */
export class Governor {
  private pending: Outcome[] = [];
  private timer: unknown = null;
  /** The leading-edge wake of a pressure outcome waits one macrotask so outcomes resolving in the same tick join it. */
  private lead: unknown = null;
  private readonly d: { windowMs: () => number; active: () => number; timers: Timers; send: (o: Outcome[]) => void };

  constructor(d: { windowMs: () => number; active: () => number; timers: Timers; send: (o: Outcome[]) => void }) {
    this.d = d;
  }

  resolved(o: Outcome): void {
    this.pending.push(o);
    if (this.d.active() === 0) return this.flush();
    if (this.timer !== null || this.lead !== null) return;
    // Pressure polls of one level change resolve together in one tick: their leading-edge wake waits one macrotask so they share it.
    if (o.kind !== "pressure") return this.openWindow();
    this.lead = this.d.timers.set(() => {
      this.lead = null;
      this.openWindow();
    }, 0);
  }

  private openWindow(): void {
    this.flush();
    const ms = this.d.windowMs();
    if (ms > 0) this.timer = this.d.timers.set(() => this.flush(), ms);
  }

  /** After a cancel: no wait left means the window closes now. */
  check(): void {
    if (this.pending.length && this.d.active() === 0) this.flush();
  }

  flush(): void {
    if (this.timer !== null) this.d.timers.clear(this.timer);
    if (this.lead !== null) this.d.timers.clear(this.lead);
    this.timer = null;
    this.lead = null;
    const out = this.pending;
    this.pending = [];
    if (out.length) this.d.send(out);
  }

  dispose(): void {
    if (this.timer !== null) this.d.timers.clear(this.timer);
    if (this.lead !== null) this.d.timers.clear(this.lead);
    this.timer = null;
    this.lead = null;
    this.pending = [];
  }
}

export interface RuntimeDeps {
  timers: Timers;
  now: () => number;
  limits: () => WaitLimits;
  /** Size of an existing file, else null (never reads contents). */
  stat: (p: string) => number | null;
  /** Stat signature of a file (size, mtime, ctime, inode), else null; a file wait fires when it differs from its arm-time one. Absent = built from stat and mtime. */
  signature?: (p: string) => string | null;
  /** False once the process is gone (ESRCH). */
  alive: (pid: number) => boolean;
  gh: (runId: string) => Promise<CiStatus>;
  /** Why `gh` cannot be run (not found outside the workspace), else null. Absent = no check. */
  ghRefusal?: () => string | null;
  wake: (outcomes: Outcome[]) => void;
  trace: (rec: Record<string, unknown>) => void;
  /** pressure waits: the current pressure level and reasons (reads the pressure file). */
  pressure?: () => { level: string; reasons: string[] };
  /** pressure queue waits: true when no child run is active. */
  idle?: () => boolean;
  /** Called after the set of active waits changed (a wait started, resolved or cancelled). */
  changed?: () => void;
  /** Called when only the stored set changed (a resolved wait was delivered): persist without telling observers. */
  persist?: () => void;
  /** Modification time (ms) of a file, else null; lets a ruling wait ignore a ruling older than its ask.md. */
  mtime?: (p: string) => number | null;
  /** True while a run is in progress (the adapter's own record, agent_start .. agent_end). Absent = never. */
  inRun?: () => boolean;
  /** A carried child notice ended a wait inside a run: the wait ends with this one quiet line, not a wake. */
  taken?: (outcome: Outcome) => void;
  /** The session's timer file and lock (waitstate.ts TimerStore); absent = timers are not stored. */
  store?: TimerStore;
  /** Timers armed from the timer file (a restore, or a takeover from another process): the handoff marking runs for them again. */
  restored?: (ids: string[]) => void;
  /** The quiet daily note on event waits open for 24 hours or more (no model turn). */
  note?: (text: string) => void;
  /** The timer file could not be read when this runtime took the lock later (a restore reports it through `restoreTimers`). */
  storeError?: (reason: string) => void;
  /** One visible notice (a stored timer got another id or was dropped on a takeover). */
  notice?: (text: string) => void;
}

/** The wall-clock tick: the longest gap between two looks at the clock (a sleep, a clock change or a clamped timer cannot delay a firing by more). */
export const TICK_MS = 60_000;
/** The shortest re-arm after a tick that fired nothing. */
const MIN_REARM_MS = 1000;
/** An event wait open this long is listed in the daily note; the note repeats at this interval. */
export const REMINDER_MS = 24 * 3600_000;
/** A one-shot timer later than this when handled says so (Pi was off or the computer slept). */
const LATE_MS = 120_000;
export const BY_OTHER_PROCESS = "run by another Pi process";

interface Entry {
  id: string;
  kind: WaitKind;
  note: string;
  /** child waits: the registry label to wake on, or `any`. */
  label?: string;
  /** pid and ci waits: a log file shown by `/foreman waits` and named in the wake line. */
  log?: string;
  /** pid waits: the watched process (a second wait on it dedupes). */
  pid?: number;
  /** file waits: the signature taken when the wait started (null = absent); a poll resolves only on a different one. */
  baseline?: string | null;
  started: number;
  /** timers: the next firing (ms); a one-shot's due time. */
  nextAt?: number;
  /** timers: the zone local times are shown in. */
  zone?: string;
  /** timers of a series: its rule, zone and end. */
  schedule?: Schedule;
  /** timers: held in memory only (the lock is another window's, the timer is not in the file): this runtime fires it itself. */
  mem?: true;
  handles: unknown[];
  /** The current poll timer only (replaced on each poll, so finished handles are not retained). */
  pollHandle?: unknown;
  ci?: CiWaitState;
  ghErrors: number;
  ghFirstError: string;
  /** pressure waits: mode and the launch arguments to hand back (a shared array a queue may still grow). */
  press?: { mode: "critical" | "queue"; args: unknown[] };
}

/** Active waits of one foreman session. */
export class WaitRuntime {
  private readonly waits = new Map<string, Entry>();
  /** Resolved waits whose wake is not delivered yet (batch window or held while busy): kept in the stored set, not active. */
  private readonly undelivered = new Map<string, Outcome>();
  private seq = 0;
  private disposed = false;
  /** The one wall-clock tick of this runtime (timers, the daily note, the lock retry). */
  private tickHandle: unknown = null;
  /** With a store: `holder` runs the timers; `passive` shows them only (another live process holds the lock); `free` has not touched the store yet. */
  private floorTraced = false;
  private role: "free" | "holder" | "passive" = "free";
  /** A free runtime that found no timer file at session start: its tick looks for a file another window writes later (then it behaves as a passive window). */
  private watching = false;
  /** Series outcomes not delivered yet: how many firings each stands for (the newer firing replaces the older line, so an id never has two lines in one wake). */
  private readonly pendingSeries = new Map<string, { count: number; capped: boolean }>();
  private lastNote: number | null = null;
  readonly governor: Governor;
  private readonly d: RuntimeDeps;

  constructor(d: RuntimeDeps) {
    this.d = d;
    this.governor = new Governor({ windowMs: () => d.limits().batchWindowSeconds * 1000, active: () => this.waits.size, timers: d.timers, send: (o) => this.sendWake(o) });
  }

  get active(): number {
    return this.waits.size;
  }

  /** Why a wait of this kind cannot start now (timers: wait.maxTimers; every other kind: wait.maxActive), else null. */
  capacityError(kind: WaitKind = "file"): string | null {
    const limits = this.d.limits();
    const all = [...this.waits.values()];
    if (kind === "timer") {
      const n = all.filter((w) => w.kind === "timer").length;
      const max = limits.maxTimers ?? DEFAULT_MAX_TIMERS;
      return n >= max ? `${WAIT_TOOL}: ${n} timers are open (wait.maxTimers ${max}); cancel one first.` : null;
    }
    const n = all.filter((w) => w.kind !== "timer").length;
    return n >= limits.maxActive ? `${WAIT_TOOL}: ${n} waits are active (wait.maxActive ${limits.maxActive}); cancel one first.` : null;
  }

  start(spec: ValidSpec): { id: string; deduped?: true; nextAt?: number; zone?: string } | { error: string } {
    if (spec.kind === "pid") {
      const same = [...this.waits.values()].find((w) => w.kind === "pid" && w.pid === spec.pid);
      if (same) return { id: same.id, deduped: true };
    }
    if (spec.kind === "child") {
      const same = [...this.waits.values()].find((w) => w.kind === "child" && w.label === spec.label);
      if (same) return { id: same.id, deduped: true };
    }
    const limits = this.d.limits();
    if (spec.kind === "timer" && this.d.store && !this.holdTimers()) {
      this.d.trace({ event: "wait", decision: "refused", toolFamily: spec.kind });
      return { error: `${WAIT_TOOL}: this session's timers are ${BY_OTHER_PROCESS}; a timer cannot be started here until that Pi window closes.` };
    }
    const full = this.capacityError(spec.kind);
    if (full) {
      this.d.trace({ event: "wait", decision: "refused", toolFamily: spec.kind });
      return { error: full };
    }
    const refusal = spec.kind === "ci" ? this.d.ghRefusal?.() ?? null : null;
    if (refusal) {
      this.d.trace({ event: "wait", decision: "refused", toolFamily: spec.kind });
      return { error: `${WAIT_TOOL}: ${refusal}` };
    }
    // a window that only shows another process's timers still never reuses a number the file has seen
    this.seq = Math.max(this.seq, this.d.store?.peek()?.seq ?? 0);
    const id = `w${++this.seq}`;
    const now = this.d.now();
    const e: Entry = { id, kind: spec.kind, note: spec.note, started: now, handles: [], ghErrors: 0, ghFirstError: "" };
    if (spec.kind === "child") e.label = spec.label;
    else if ((spec.kind === "pid" || spec.kind === "ci") && spec.log) e.log = spec.log;
    if (spec.kind === "pid") e.pid = spec.pid;
    if (spec.kind === "file") e.baseline = this.sign(spec.path);
    if (spec.kind === "pressure") e.press = { mode: spec.mode, args: spec.args };
    this.waits.set(id, e);
    if (spec.kind === "pressure") {
      const bound = Math.min(spec.boundSeconds, limits.maxSeconds);
      e.handles.push(this.d.timers.set(() => this.resolve(id, pressureOutcome(spec.mode, "timeout", spec.args)), bound * 1000));
      this.pollPressure(e, spec);
      this.d.trace({ event: "wait", decision: "start", toolFamily: spec.kind });
      this.notify();
      return { id };
    }
    if (spec.kind === "timer") {
      e.zone = spec.zone ?? systemZone();
      if (spec.schedule) {
        e.schedule = spec.schedule;
        e.nextAt = spec.first ?? nextFiring(spec.schedule, now) ?? now;
      } else e.nextAt = spec.dueAt ?? now + (spec.seconds ?? 0) * 1000;
      this.writeTimers();
    } else if (spec.kind !== "child") this.poll(e, spec, 0);
    this.d.trace({ event: "wait", decision: "start", toolFamily: spec.kind });
    this.notify();
    this.arm();
    return { id, ...(e.nextAt !== undefined ? { nextAt: e.nextAt, zone: e.zone } : {}) };
  }

  /** Re-checks the pressure file every `pollMs`: a critical wait ends below critical, a queue wait when no run is active or the level is ok. */
  private pollPressure(e: Entry, spec: Extract<ValidSpec, { kind: "pressure" }>): void {
    e.pollHandle = this.d.timers.set(() => {
      if (!this.waits.has(e.id)) return;
      const p = this.d.pressure?.() ?? { level: "ok", reasons: [] };
      const level = (p.level === "high" || p.level === "critical" ? p.level : "ok") as "ok" | "high" | "critical";
      if (spec.mode === "critical" ? level !== "critical" : level === "ok" || (this.d.idle?.() ?? true)) return this.resolve(e.id, pressureOutcome(spec.mode, level, spec.args));
      this.pollPressure(e, spec);
    }, spec.pollMs);
  }

  /** The file's signature now, else null (absent). */
  private sign(p: string): string | null {
    if (this.d.signature) return this.d.signature(p);
    const size = this.d.stat(p);
    return size === null ? null : `${size}:${this.d.mtime?.(p) ?? ""}`;
  }

  private poll(e: Entry, spec: Exclude<ValidSpec, { kind: "child" | "pressure" }>, delay: number): void {
    e.pollHandle = this.d.timers.set(() => {
        if (!this.waits.has(e.id)) return;
        if (spec.kind === "file") {
          // Fires on a file that is there and differs from the arm-time signature. A poll that finds it absent resets the baseline,
          // so a re-created file fires even when its stat matches the old one.
          const size = this.d.stat(spec.path);
          const sig = size === null ? null : this.sign(spec.path);
          if (sig === null) e.baseline = null;
          else if (sig !== e.baseline && (!this.d.mtime || rulingFresh(spec.path, this.d.mtime))) {
            return this.resolve(e.id, `exists, ${size} bytes`);
          }
        } else if (spec.kind === "pid") {
          if (!this.d.alive(spec.pid)) return this.resolve(e.id, "exited (exit code not knowable)");
        } else if (spec.kind === "ci") {
          this.d.gh(spec.runId).then(
            (r) => {
              if (!this.waits.has(e.id)) return;
              e.ghErrors = 0;
              const answer = ciAnswer(e.ci, r, e.started);
              e.ci = answer;
              if (answer.outcome) return this.resolve(e.id, oneLine(answer.outcome, 300));
              this.poll(e, spec, POLL_MS.ci);
            },
            (err: unknown) => {
              if (!this.waits.has(e.id)) return;
              if (e.ghErrors++ === 0) e.ghFirstError = oneLine(String((err as Error)?.message ?? err).split(/\r?\n/)[0], 120);
              if (e.ghErrors >= 3) return this.resolve(e.id, `poll-error: ${e.ghFirstError}`);
              this.poll(e, spec, POLL_MS.ci);
            },
          );
          return;
        }
        this.poll(e, spec, POLL_MS[spec.kind]);
      }, delay);
  }

  private drop(id: string): Entry | undefined {
    const e = this.waits.get(id);
    if (!e) return undefined;
    for (const h of e.handles) this.d.timers.clear(h);
    if (e.pollHandle !== undefined) this.d.timers.clear(e.pollHandle);
    this.waits.delete(id);
    if (e.kind === "timer") this.writeTimers();
    this.notify();
    return e;
  }

  private notify(): void {
    if (this.disposed) return;
    try {
      this.d.changed?.();
    } catch {
      // observers are best effort
    }
  }

  resolve(id: string, outcome: string): void {
    if (this.disposed) return;
    const w = this.waits.get(id);
    if (!w) return;
    const o: Outcome = { id: w.id, kind: w.kind, note: w.note, outcome: w.log ? `${outcome}; log ${w.log}` : outcome };
    if (w.kind !== "pressure") this.undelivered.set(id, o);
    const e = this.drop(id);
    if (!e) return;
    this.d.trace({ event: "wait", decision: "resolved", toolFamily: e.kind });
    this.governor.resolved(o);
  }

  /** The wake carrying these outcomes was sent: they leave the stored set. */
  delivered(ids: string[]): void {
    let any = false;
    for (const id of ids) {
      any = this.undelivered.delete(id) || any;
      this.pendingSeries.delete(id);
    }
    if (!any || this.disposed) return;
    try {
      this.d.persist?.();
    } catch {
      // best effort
    }
  }

  /** Resolved waits whose wake is not delivered yet (for the stored set). */
  pendingOutcomes(): Outcome[] {
    return [...this.undelivered.values()];
  }

  cancel(id: string): boolean {
    return this.cancelWith(id);
  }

  /** The ids of the open critical pressure waits whose one relaunch argument equals `args` (deep JSON equality). */
  pressureIds(args: unknown): string[] {
    return [...this.waits.values()].filter((e) => e.press?.mode === "critical" && e.press.args.length === 1 && isDeepStrictEqual(e.press.args[0], args)).map((e) => e.id);
  }

  /** Cancels those waits; returns their ids. */
  dropPressure(args: unknown): string[] {
    return this.pressureIds(args).filter((id) => this.cancel(id));
  }

  private cancelWith(id: string): boolean {
    const e = this.drop(id);
    if (!e) return false;
    this.d.trace({ event: "wait", decision: "cancelled", toolFamily: e.kind });
    this.governor.check();
    return true;
  }

  /**
   * A plan, result, update, ask or closed notice of the registry child `label` (a remote child passes its mirror path): resolves the first child wait
   * naming that label (else the first naming `any`). A notice before the wait starts is not replayed. `carried`: the notice came as an intercom message;
   * with a run in progress that message is already in the run, so the wait ends through `taken` (one quiet line) and nothing is woken.
   */
  childNotice(label: string, kind: string, notePath: string, carried = false): boolean {
    const waits = [...this.waits.values()].filter((e) => e.kind === "child");
    const hit = waits.find((e) => e.label === label) ?? waits.find((e) => e.label === "any");
    if (!hit) return false;
    const outcome = `child ${label}: ${kind}${notePath ? ` ${oneLine(notePath, 300)}` : ""}`;
    if (!carried || !this.d.inRun?.() || this.disposed) {
      this.resolve(hit.id, outcome);
      return true;
    }
    this.drop(hit.id);
    this.d.trace({ event: "wait", decision: "taken", toolFamily: hit.kind });
    this.d.taken?.({ id: hit.id, kind: hit.kind, note: hit.note, outcome });
    this.governor.check();
    return true;
  }

  /** Cancels every active wait (a close of the session); the cancelled ids. The holder also deletes the timer file and releases the lock; a passive runtime leaves both alone. */
  cancelAll(): string[] {
    const ids = [...this.waits.keys()].filter((id) => this.cancelWith(id));
    const store = this.d.store;
    if (store && this.role === "holder" && !this.disposed) {
      if (store.holds()) store.remove();
      store.release();
      this.role = "free";
    }
    return ids;
  }

  /**
   * The open waits. Timers carry `nextAt` (ms), `next` (its local time) and, in a series, `rule`; `leftSeconds` is the seconds to the next firing and 0 for
   * every other wait (no deadline: the convention of the pr_watch row).
   */
  list(): WaitInfo[] {
    const now = this.d.now();
    return [...this.waits.values()].map((e) => this.info(e, now));
  }

  private info(e: Entry, now: number): WaitInfo {
    const timer = e.kind === "timer" && e.nextAt !== undefined;
    return {
      id: e.id,
      kind: e.kind,
      note: e.note,
      ageSeconds: Math.round((now - e.started) / 1000),
      leftSeconds: timer ? Math.max(0, Math.round((e.nextAt! - now) / 1000)) : 0,
      ...(e.log ? { log: e.log } : {}),
      ...(timer ? { nextAt: e.nextAt, next: formatLocal(e.nextAt!, e.zone ?? systemZone()), ...(e.schedule ? { rule: ruleText(e.schedule) } : {}) } : {}),
    };
  }

  /**
   * What keeps the cache warm: every event wait (its end is unknown) and the timers firing at or before `untilMs` (the end of the warm span; null =
   * no timer counts), so a timer that fires in days does not raise the tier.
   */
  warmActive(untilMs: number | null): WaitInfo[] {
    const now = this.d.now();
    return [...this.waits.values()].filter((e) => e.kind !== "timer" || (untilMs !== null && e.nextAt !== undefined && e.nextAt <= untilMs)).map((e) => this.info(e, now));
  }

  /** The timers the file lists while another process runs them (this runtime is passive), else none. */
  passiveTimers(): { id: string; note: string; next: string; rule?: string }[] {
    if (this.role !== "passive" || !this.d.store) return [];
    return (this.d.store.peek()?.timers ?? []).map((t) => ({ id: t.id, note: t.note, next: formatLocal(t.nextAt, t.zone), ...(t.rule ? { rule: ruleText({ rule: t.rule, zone: t.zone, until: t.until }) } : {}) }));
  }

  // ---- timers: the wall-clock tick, firing, the timer file ----------------------------------------------------------------------------

  /** One timer per runtime: it looks at the wall clock at least every 60 s, so a sleep, a clock change or the 2^31 ms clamp cannot delay a firing. */
  private arm(floorZero = false): void {
    if (this.tickHandle !== null) this.d.timers.clear(this.tickHandle);
    this.tickHandle = null;
    if (this.disposed) return;
    const now = this.d.now();
    let need = this.role === "passive" || this.watching;
    let delay = TICK_MS;
    for (const e of this.waits.values()) {
      if (e.kind === "pressure") continue;
      need = true;
      if (e.kind === "timer" && e.nextAt !== undefined) delay = Math.min(delay, Math.max(0, e.nextAt - now));
    }
    if (floorZero && delay === 0) {
      // a tick that fired nothing never re-arms at 0 ms (a timer this runtime cannot fire would spin)
      delay = MIN_REARM_MS;
      if (!this.floorTraced) {
        this.floorTraced = true;
        this.d.trace({ event: "wait", decision: "tick_floor" });
      }
    }
    if (need) this.tickHandle = this.d.timers.set(() => this.onTick(), delay);
  }

  private onTick(): void {
    this.tickHandle = null;
    if (this.disposed) return;
    let progress = false;
    try {
      const sig = (): string => [...this.waits.values()].map((e) => `${e.id}:${e.nextAt ?? ""}`).join(",");
      const before = sig();
      const store = this.d.store;
      if (store && this.watching) {
        if (store.exists()) this.takeOver();
      } else if (store && this.role === "passive") this.takeOver();
      else if (store && this.role === "holder") {
        if (store.holds()) store.touch();
        else this.demote();
      }
      this.fireDue();
      progress = sig() !== before;
      this.remind(this.d.now());
    } catch {
      // one fault must not stop every timer and the daily note
      this.d.trace({ event: "wait", decision: "tick_error" });
    } finally {
      this.arm(!progress);
    }
  }

  private fireDue(): void {
    const now = this.d.now();
    const due = [...this.waits.values()].filter((e) => e.kind === "timer" && e.nextAt !== undefined && e.nextAt <= now).sort((a, b) => a.nextAt! - b.nextAt!);
    for (const e of due) {
      if (!this.waits.has(e.id)) continue;
      // another process may have taken the lock (a long sleep): it fires from now on, this one must not fire again
      // a memory-only timer is not in the file, so no other window can fire it: this runtime does
      if (this.d.store && !e.mem && !this.holdTimers()) return;
      if (e.schedule) this.fireSeries(e, now);
      else this.resolve(e.id, e.nextAt! + LATE_MS < now ? `elapsed (due ${formatLocal(e.nextAt!, e.zone ?? systemZone())}, while Pi was off or the computer slept)` : "elapsed");
    }
  }

  /** One outcome for all firings due since `nextAt`; a firing still undelivered (batch window, busy hold) is replaced by it, with the missed count raised. */
  private fireSeries(e: Entry, now: number): void {
    const s = e.schedule!;
    const zone = e.zone ?? s.zone;
    let due: ReturnType<typeof dueFirings> | null = null;
    let next: number | null = null;
    try {
      due = dueFirings(s, e.nextAt!, now);
      next = nextFiring(s, now);
      // a next firing that is not after the one handled would re-arm at 0 ms: the series ends instead
      if (next !== null && !(next > now && next > e.nextAt!)) due = null;
    } catch {
      due = null;
    }
    if (due === null) return this.resolve(e.id, "series ended: its next firing could not be computed (the stored schedule is invalid)");
    const n = Math.max(1, due.count);
    const prev = this.pendingSeries.get(e.id);
    const total = (prev?.count ?? 0) + n;
    const capped = (prev?.capped ?? false) || due.count >= COUNT_CAP;
    const missed = total - 1;
    const text = `fired ${formatLocal(due.last ?? e.nextAt!, zone)}${missed > 0 ? `; ${missed}${capped ? "+" : ""} earlier firing${missed === 1 && !capped ? "" : "s"} missed (Pi off or computer asleep)` : ""}; ${next === null ? "last firing" : `next ${formatLocal(next, zone)}`}`;
    this.pendingSeries.set(e.id, { count: total, capped });
    const old = this.undelivered.get(e.id);
    const o: Outcome = old ?? { id: e.id, kind: "timer", note: e.note, outcome: text };
    o.outcome = text;
    this.undelivered.set(e.id, o);
    if (next === null) this.drop(e.id);
    else {
      e.nextAt = next;
      this.writeTimers();
      this.notify();
    }
    this.d.trace({ event: "wait", decision: "resolved", toolFamily: "timer" });
    // an older outcome of this id is still waiting in the governor or the busy hold: it was updated in place, nothing new goes out
    if (old) this.governor.check();
    else this.governor.resolved(o);
  }

  /** Daily, while an event wait has been open for 24 hours or more: one quiet note naming the open event waits. */
  private remind(now: number): void {
    const open = [...this.waits.values()].filter((e) => e.kind !== "timer" && e.kind !== "pressure" && now - e.started >= REMINDER_MS);
    if (open.length === 0 || (this.lastNote !== null && now - this.lastNote < REMINDER_MS)) return;
    this.lastNote = now;
    const one = (e: Entry): string => `${e.id} (${e.kind}${e.kind === "child" && e.label ? ` "${e.label}"` : ""})${e.note ? ` "${e.note}"` : ""} for ${Math.floor((now - e.started) / 3600_000)}h`;
    this.d.trace({ event: "wait", decision: "reminder" });
    this.d.note?.(`${WAIT_TOOL}: still open: ${open.map(one).join(", ")}. Cancel any you no longer need.`);
  }

  /** True when this runtime runs the timers: it holds the lock (taking it, and arming what the file holds, when it does not yet). */
  private holdTimers(): boolean {
    const store = this.d.store;
    if (!store) return true;
    if (this.role === "holder" && store.holds()) return true;
    if (this.role === "holder") this.demote();
    const a = this.acquire();
    if (a.error !== null) this.d.storeError?.(a.error);
    return a.held;
  }

  /** The lock was lost: nothing here may fire or write; the timers are dropped from memory (the file is read again on a takeover). */
  private demote(): void {
    this.role = "passive";
    let any = false;
    for (const [id, e] of [...this.waits]) {
      if (e.kind !== "timer") continue;
      this.waits.delete(id);
      this.pendingSeries.delete(id);
      any = true;
    }
    if (any) this.notify();
    this.arm();
  }

  private takeOver(): void {
    const a = this.acquire();
    if (a.error !== null) this.d.storeError?.(a.error);
  }

  /** Takes the lock, then reads the file and arms every stored timer this runtime does not hold yet. */
  private acquire(): { held: boolean; listed: string[]; error: string | null } {
    const store = this.d.store!;
    this.watching = false;
    if (this.role === "holder" && store.holds()) return { held: true, listed: [], error: null };
    let took = false;
    try {
      took = store.take();
    } catch {
      // the state folder is not writable: the timers run from memory only (not stored)
      this.d.trace({ event: "wait", decision: "persist_error" });
      this.role = "free";
      return { held: true, listed: [], error: null };
    }
    if (!took) {
      const wasHolder = this.role === "holder";
      this.role = "passive";
      // a runtime that held the lock until now: its stored timers belong to the new holder (it fires them), only the rest run from memory
      const stored = wasHolder ? new Map((this.d.store!.peek()?.timers ?? []).map((t) => [t.id, t.createdAt])) : new Map<string, number>();
      let dropped = false;
      for (const [id, e] of [...this.waits]) {
        if (e.kind !== "timer") continue;
        if (stored.get(id) === e.started) {
          this.waits.delete(id);
          this.pendingSeries.delete(id);
          dropped = true;
        } else e.mem = true;
      }
      if (dropped) this.notify();
      this.arm();
      return { held: false, listed: [], error: null };
    }
    this.role = "holder";
    // timers this runtime already runs (memory mode) join the file with the next write
    const own = [...this.waits.values()].filter((e) => e.kind === "timer");
    for (const e of own) delete e.mem;
    const r = store.read();
    if (r.status === "bad") {
      this.d.trace({ event: "wait", decision: "restore_error" });
      if (own.length > 0) this.writeTimers();
      return { held: true, listed: [], error: r.reason };
    }
    if (r.status === "none") {
      if (own.length > 0) this.writeTimers();
      return { held: true, listed: [], error: null };
    }
    const armed: string[] = [];
    const notes: string[] = [];
    this.seq = Math.max(this.seq, r.doc.seq, ...r.doc.timers.map((t) => Number(t.id.slice(1))));
    // the file never arms more timers than wait.maxTimers: the rest are dropped with a notice
    const max = this.d.limits().maxTimers ?? DEFAULT_MAX_TIMERS;
    const stored = r.doc.timers.slice(0, max);
    const extra = r.doc.timers.slice(max);
    if (extra.length > 0) notes.push(`${extra.length} stored timer${extra.length === 1 ? "" : "s"} over wait.maxTimers (${max}) dropped: ${extra.map((t) => t.id).join(", ")} (to get them back, raise wait.maxTimers and start them again: ${extra.map((t) => `${t.id}${t.note ? ` "${t.note}"` : ""} next ${formatLocal(t.nextAt, t.zone)}`).join("; ")})`);
    for (const t of stored) {
      let id = t.id;
      const have = this.waits.get(id);
      // skipped only when it is provably this runtime's own timer (same id, creation, note and rule), never by id alone
      if (have?.kind === "timer" && have.started === t.createdAt && have.note === t.note && isDeepStrictEqual(have.schedule?.rule ?? null, t.rule)) continue;
      if (have || this.undelivered.has(id)) {
        // another wait of this window (open, or resolved with its wake still pending) has the id: the stored timer gets a fresh one, never dropped
        id = `w${++this.seq}`;
        notes.push(`stored timer ${t.id} runs as ${id} (${t.id} is ${have ? `an open ${have.kind} wait` : "a resolved wait with its wake pending"} here)`);
      }
      this.waits.set(id, { id, kind: "timer", note: t.note, started: t.createdAt, nextAt: t.nextAt, zone: t.zone, ...(t.rule ? { schedule: { rule: t.rule, zone: t.zone, until: t.until } } : {}), handles: [], ghErrors: 0, ghFirstError: "" });
      armed.push(id);
    }
    if (notes.length > 0 || own.length > 0) {
      this.writeTimers();
    }
    if (notes.length > 0) {
      this.d.notice?.(`${WAIT_TOOL}: ${notes.join("; ")}.`);
    }
    if (armed.length > 0) {
      this.d.trace({ event: "wait", decision: "restored", toolFamily: "timer" });
      this.d.restored?.(armed);
      this.notify();
    }
    this.arm();
    return { held: true, listed: stored.map((t) => t.id), error: null };
  }

  /**
   * session_start of the same Pi session: arms the timers of the session's file (when there is one). `seqFloor`: the highest wait number the session entry
   * names, so ids do not repeat. `ids`: the timers the file lists, restored here or run by the other process; `error`: why an unreadable file was set aside.
   */
  restoreTimers(seqFloor: number): { ids: string[]; error: string | null } {
    const store = this.d.store;
    if (!store || this.disposed) return { ids: [], error: null };
    this.seq = Math.max(this.seq, seqFloor);
    if (!store.exists()) {
      // another window may write the file later: this one then lists its timers and takes them over when that window closes
      if (this.role === "free") {
        this.watching = true;
        this.arm();
      }
      return { ids: [], error: null };
    }
    const a = this.acquire();
    if (a.held) return { ids: a.listed, error: a.error };
    return { ids: store.peek()?.timers.map((t) => t.id) ?? [], error: null };
  }

  /** Writes the timer file (holder only, lock re-checked); deletes it when no timer is left. Never at dispose. */
  private writeTimers(): void {
    const store = this.d.store;
    if (!store || this.role !== "holder" || this.disposed) return;
    try {
      if (!store.holds()) return this.demote();
      const timers: StoredTimer[] = [...this.waits.values()]
        .filter((e) => e.kind === "timer" && e.nextAt !== undefined)
        .map((e) => ({ id: e.id, note: e.note, rule: e.schedule?.rule ?? null, zone: e.zone ?? systemZone(), until: e.schedule?.until ?? null, nextAt: e.nextAt!, createdAt: e.started }));
      if (timers.length === 0) store.remove();
      else store.write(this.seq, timers);
    } catch {
      this.d.trace({ event: "wait", decision: "persist_error" });
    }
  }

  private sendWake(outcomes: Outcome[]): void {
    if (this.disposed) return;
    const kinds = [...new Set(outcomes.map((o) => o.kind))];
    this.d.trace({ event: "wait", decision: "wake", wakeKinds: kinds.join(",") });
    this.d.wake(outcomes);
  }

  /** Releases the lock but writes and deletes nothing: the timers continue in the next runtime of this session. */
  dispose(): void {
    this.disposed = true;
    if (this.tickHandle !== null) this.d.timers.clear(this.tickHandle);
    this.tickHandle = null;
    for (const id of [...this.waits.keys()]) this.drop(id);
    this.governor.dispose();
    if (this.role === "holder") this.d.store?.release();
  }
}

/** One open wait as `list` and the live state report it. */
export interface WaitInfo {
  id: string;
  kind: WaitKind;
  note: string;
  ageSeconds: number;
  leftSeconds: number;
  log?: string;
  /** timers: the next firing (ms), its local time, and a series' rule. */
  nextAt?: number;
  next?: string;
  rule?: string;
}

/** The wake message: one line per outcome (id, kind, note, outcome). */
export function wakeMessage(outcomes: Outcome[]): { customType: string; content: string; display: true; details: { kinds: WaitKind[]; ids: string[] } } {
  const content = outcomes.map((o) => `${WAIT_TOOL} ${o.id} (${o.kind})${o.note ? ` "${o.note}"` : ""}: ${o.outcome}`).join("\n");
  return { customType: WAKE_MESSAGE_TYPE, content, display: true, details: { kinds: outcomes.map((o) => o.kind), ids: outcomes.map((o) => o.id) } };
}

// resolveBin and resolveGh live in ghbin.ts (no Pi import there); re-exported for the importers of this module.
export { resolveBin, resolveGh };

/** Read the latest Actions attempt and its jobs (no shell; gh resolved by resolveGh, cwd = workspace). */
export function ghRunView(runId: string, cwd: string): Promise<CiStatus> {
  return new Promise((resolve, reject) => {
    const gh = resolveGh(cwd);
    if (!gh) return reject(new Error(GH_MISSING));
    execFile(gh, ["run", "view", runId, "--json", "status,conclusion,url,attempt,jobs"], { cwd, timeout: CI_TIMEOUT_MS, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr || "").trim() || err.message));
      try {
        resolve(parseGhRunView(stdout));
      } catch (e) {
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  });
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function fileMtime(p: string): number | null {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return null;
  }
}

function fileSize(p: string): number | null {
  try {
    return fs.statSync(p).size;
  } catch {
    return null;
  }
}

/** Size, mtime, ctime and inode of a file as one string, else null (never reads contents). */
function fileSignature(p: string): string | null {
  try {
    const s = fs.statSync(p);
    return `${s.size}:${s.mtimeMs}:${s.ctimeMs}:${s.ino}`;
  } catch {
    return null;
  }
}

export interface WaitSession {
  id: string;
  isChild: boolean;
  cwd: string;
  agentDir: string;
  /** The gate roots of this session (index.ts gateRootsOf), for the file wait's write protection. */
  roots: GateRoots | null;
  /** The merged config (read at each use, so a reload applies). */
  config: () => unknown;
  trace: (rec: Record<string, unknown>) => void;
  /** ownedRoots(...).readWrite, read at each use (the foreman only). */
  owned?: () => string[];
  /** R14 item 1: the session's own bg_run task dir patterns for this cwd (roundsurface.ts ownTaskReadable; the foreman only). */
  ownTasks?: (cwd: string) => string[];
  /** Called with a started wait's spec (the finish gate's waiting_for_parent state). */
  onStart?: (spec: ValidSpec, id: string) => void;
  /** Called after a wait was cancelled (the finish gate may leave waiting_for_parent). */
  onCancel?: (id: string) => void;
  /** Appends a pending steer.md (steer.ts) to a wake message text. */
  steer?: (text: string) => string;
  /** The current pressure level and reasons (pressure waits). */
  pressure?: () => { level: string; reasons: string[] };
  /** True when no child run is active (pressure queue waits). */
  idle?: () => boolean;
  /** True while the active run was started by an intercom message (turn cause intercom): a wake then merges into it as a follow-up. */
  intercomRun?: () => boolean;
  /** True while a run is in progress (agent_start .. agent_end): a child notice that came as an intercom message is then already in that run. */
  inRun: () => boolean;
}

const PARAMS = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["start", "list", "cancel"] },
    kind: { type: "string", enum: [...TOOL_WAIT_KINDS], description: "start: what to wait for." },
    seconds: { type: "integer", minimum: 1, description: "timer: seconds to wait (at most 10 years, 3650 days). Give one of seconds, at or every." },
    at: { type: "string", description: "timer: a clock time to wake at, \"YYYY-MM-DD HH:MM\" (local time of timeZone) or ISO with an offset such as \"2026-12-04T19:00+01:00\"; more than a minute in the past is refused. With every \"day\": the daily time \"HH:MM\". With an interval every: the first firing (default now plus the interval)." },
    every: { type: "string", description: "timer: repeat. \"day\" (needs at as HH:MM) or an interval such as \"30m\" or \"2h\" (10m to 168h, which is 7 days). The schedule survives a reload or restart of this session and runs until cancelled or until; firings missed while Pi was off wake once with a count." },
    on: { type: "array", items: { type: "string", enum: [...WEEKDAYS] }, description: "timer, only with every \"day\": the weekdays it fires (default every day). Example: {kind: \"timer\", every: \"day\", at: \"19:00\", on: [\"mon\", \"tue\", \"wed\", \"thu\", \"fri\"], until: \"2026-12-04\"}." },
    until: { type: "string", description: "timer, only with every: the last day \"YYYY-MM-DD\" (inclusive) or a date-time as for at; the last firing says so, then the series ends." },
    timeZone: { type: "string", description: "timer: an IANA time zone name such as \"Europe/Berlin\" for at, on and until (default: this computer's zone)." },
    path: { type: "string", description: "file: resolves when this file appears or changes after the wait started (its size, mtime, ctime or inode differs from the arm-time one); a file already there that never changes does not wake it. Inside the workspace, its .workflow/ or <agentDir>/pi-foreman/state/wait/." },
    pid: { type: "integer", minimum: 2, description: "pid: resolves when this process has exited." },
    runId: { type: "string", description: "ci: GitHub Actions run id (digits); reports a completion no earlier than the start of the wait, or says that none is confirmed." },
    label: { type: "string", description: "child: the label of a session opened by `foreman session open`, or any; resolves on its next plan, result, update, ask or closed notice (a remote child's wake names its mirror path; a notice that came before the wait started is not replayed)." },
    note: { type: "string", maxLength: NOTE_MAX, description: "start: shown back in the wake message." },
    log: { type: "string", description: "start, pid or ci: a log file shown by `/foreman waits` (last 5 lines) and named in the wake message." },
    id: { type: "string", description: "cancel: the wait id." },
  },
  required: ["action"],
  additionalProperties: false,
};

/** Register `foreman_wait` (foreman sessions only) and its shutdown cleanup. */
export function registerWait(pi: ExtensionAPI, deps: { session: (ctx: ExtensionContext) => Promise<WaitSession>; home: string; platform: string; /** The pid and liveness check the timer lock uses (default: this process); tests stand two runtimes for two processes. */ pid?: number; alive?: (pid: number) => boolean }): { active: (sessionId: string) => ReturnType<WaitRuntime["list"]>; warmActive: (sessionId: string, untilMs: number | null) => ReturnType<WaitRuntime["list"]>; childNotice: (sessionId: string, label: string, kind: string, notePath: string, carried?: boolean) => boolean; cancelAll: (sessionId: string) => string[]; onChange: (sessionId: string, cb: () => void) => () => void; startPressure: (ctx: ExtensionContext, spec: Extract<ValidSpec, { kind: "pressure" }>) => Promise<{ id: string } | { error: string }>; hasPressure: (ctx: ExtensionContext, args: unknown) => boolean; dropPressure: (ctx: ExtensionContext, args: unknown) => Promise<number>; restore: (ctx: ExtensionContext) => Promise<void>; settled: (sessionId: string) => void } {
  /** `held`: outcomes that resolved while a run was active; `settled` sends them as one wake that starts a run of its own. */
  const runtimes = new Map<string, { rt: WaitRuntime; ctx: ExtensionContext; held: Outcome[]; send: (outcomes: Outcome[], followUp?: boolean) => void }>();
  const listeners = new Map<string, Set<() => void>>();
  const handle = {
    onChange: (sessionId: string, cb: () => void) => {
      const set = listeners.get(sessionId) ?? new Set<() => void>();
      listeners.set(sessionId, set);
      set.add(cb);
      return () => void set.delete(cb);
    },
    active: (sessionId: string) => runtimes.get(sessionId)?.rt.list() ?? [],
    warmActive: (sessionId: string, untilMs: number | null) => runtimes.get(sessionId)?.rt.warmActive(untilMs) ?? [],
    childNotice: (sessionId: string, label: string, kind: string, notePath: string, carried?: boolean) => runtimes.get(sessionId)?.rt.childNotice(label, kind, notePath, carried) ?? false,
    // Called by the close sequence only (session_shutdown and a reload just dispose the runtime).
    cancelAll: (sessionId: string) => {
      const rt = runtimes.get(sessionId)?.rt;
      return rt?.cancelAll() ?? [];
    },
    startPressure: async (_ctx: ExtensionContext, _spec: Extract<ValidSpec, { kind: "pressure" }>): Promise<{ id: string } | { error: string }> => ({ error: "pressure waits are for the foreman only" }),
    hasPressure: (_ctx: ExtensionContext, _args: unknown): boolean => false,
    dropPressure: async (_ctx: ExtensionContext, _args: unknown): Promise<number> => 0,
    /** agent_settled (after the adapter reset its per-run state): a wake held during the run goes out as one message that triggers its own run. */
    settled: (sessionId: string): void => {
      const h = runtimes.get(sessionId);
      if (!h || h.held.length === 0) return;
      h.send(h.held.splice(0));
    },
    /** session_start of the foreman: report the waits a restart of this Pi session lost (called from the adapter's own handler). */
    restore: async (_ctx: ExtensionContext): Promise<void> => undefined,
  };
  pi.on("session_shutdown", async (_event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    runtimes.get(id)?.rt.dispose();
    runtimes.delete(id);
    listeners.delete(id);
  });
  if (process.env.PI_SUBAGENT_CHILD === "1") return handle;
  const timerDir = (s: WaitSession): string => path.join(s.agentDir, "pi-foreman", "state", "wait-timers");
  const storeOf = (s: WaitSession): TimerStore => new TimerStore({ dir: timerDir(s), sessionId: s.id, now: () => Date.now(), pid: deps.pid ?? process.pid, alive: deps.alive ?? processAlive });
  // A restart of the same Pi session: timers continue from the session's timer file (waitstate.ts); the other waits died with the old
  // process: one visible notice names them, then the stored set holds what continues.
  handle.restore = async (ctx) => {
    const s = await deps.session(ctx);
    if (s.isChild) return;
    try {
      sweepTimerFiles(timerDir(s), Date.now());
    } catch {
      // best effort
    }
    const r = latestWaits((ctx.sessionManager.getBranch?.() ?? []) as unknown[], ctx.sessionManager.getSessionId());
    let listed = new Set<string>();
    let error: string | null = null;
    if (ctx.mode !== "print" && ctx.mode !== "json") {
      const floor = r.status === "ok" ? Math.max(0, ...r.waits.map((w) => Number(/^w(\d+)$/.exec(w.id)?.[1] ?? 0))) : 0;
      const res = ensureRuntime(s, ctx).restoreTimers(floor);
      listed = new Set(res.ids);
      error = res.error;
    }
    const lost = lostWaitsMessage(r, listed);
    if (!lost && error === null) return;
    const msg = { customType: WAKE_MESSAGE_TYPE, display: true as const, details: lost?.details ?? { lost: [] }, content: [lost?.content, error !== null ? `${WAIT_TOOL}: timer file unreadable, timers not restored: ${error}` : ""].filter(Boolean).join("\n") };
    if (lost) {
      try {
        pi.appendEntry(WAITS_ENTRY, waitsEntry(s.id, runtimes.get(s.id)?.rt.list() ?? []));
      } catch {
        // the session file is not writable now
      }
      s.trace({ event: "wait", decision: "lost" });
    }
    let idle = true;
    try {
      idle = ctx.isIdle();
    } catch {
      // a stale context: treat as idle
    }
    pi.sendMessage(msg, idle ? { triggerTurn: true } : { deliverAs: "followUp" });
  };
  const limitsOf = (s: WaitSession) => () => waitLimits((k) => get(s.config(), `wait.${k}`));
  /** The session's runtime, created with its first wait; foreman_wait uses it. */
  const ensureRuntime = (s: WaitSession, ctx: ExtensionContext): WaitRuntime => {
    const have = runtimes.get(s.id);
    if (have) {
      have.ctx = ctx;
      return have.rt;
    }
    const holder = { ctx, held: [] as Outcome[] } as { rt: WaitRuntime; ctx: ExtensionContext; held: Outcome[]; send: (outcomes: Outcome[], followUp?: boolean) => void };
    const sendNotice = (content: string): void => {
      let idle = true;
      try {
        idle = holder.ctx.isIdle();
      } catch {
        // a stale context: treat as idle
      }
      pi.sendMessage({ customType: WAKE_MESSAGE_TYPE, content, display: true, details: { lost: [] } }, idle ? { triggerTurn: true } : { deliverAs: "followUp" });
    };
    holder.send = (outcomes, followUp) => {
      const msg = wakeMessage(outcomes);
      if (s.steer) msg.content = s.steer(msg.content);
      pi.sendMessage(msg, followUp ? { deliverAs: "followUp" } : { triggerTurn: true });
      holder.rt.delivered(outcomes.map((o) => o.id));
    };
    const quiet = (o: Outcome): void => {
      const line = wakeMessage([{ ...o, outcome: `ended by the notice above: ${o.outcome}` }]);
      pi.sendMessage({ customType: WAIT_NOTE_TYPE, content: s.steer ? s.steer(line.content) : line.content, display: true }, { triggerTurn: false });
    };
    // dispose() silences changed() and persist(): a shutdown keeps the last stored set, which is what the resumed session reports as lost
    const persist = (): void => {
      try {
        pi.appendEntry(WAITS_ENTRY, waitsEntry(s.id, [...holder.rt.list(), ...holder.rt.pendingOutcomes()]));
      } catch {
        // the session file is not writable now
      }
    };
    holder.rt = new WaitRuntime({
      timers: realTimers,
      now: () => Date.now(),
      limits: limitsOf(s),
      stat: fileSize,
      signature: fileSignature,
      mtime: fileMtime,
      alive: processAlive,
      gh: (runId) => ghRunView(runId, workspaceOf(s.cwd).root),
      ghRefusal: () => (resolveGh(workspaceOf(s.cwd).root) ? null : `ci waits are refused: ${GH_MISSING}`),
      trace: s.trace,
      inRun: s.inRun,
      taken: quiet,
      ...(s.isChild ? {} : { store: storeOf(s) }),
      restored: (ids) => {
        for (const id of ids) s.onStart?.({ kind: "timer", note: "" }, id);
      },
      note: (text) => pi.sendMessage({ customType: WAIT_NOTE_TYPE, content: text, display: true }, { triggerTurn: false }),
      notice: sendNotice,
      storeError: (reason) => sendNotice(`${WAIT_TOOL}: timer file unreadable, timers not restored: ${reason}`),
      pressure: s.pressure,
      idle: s.idle,
      changed: () => {
        for (const cb of [...(listeners.get(s.id) ?? [])]) cb();
        persist();
      },
      persist,
      wake: (outcomes) => {
        let idle = true;
        try {
          idle = holder.ctx.isIdle();
        } catch {
          // a stale context: treat as idle
        }
        // A wake that merged into a running run would share its stop hold: hold it until the run settled (an intercom-triggered run takes it as a follow-up).
        if (!idle && s.intercomRun?.()) {
          holder.send([...holder.held.splice(0), ...outcomes], true);
          return;
        }
        if (!idle) {
          holder.held.push(...outcomes);
          return;
        }
        holder.send([...holder.held.splice(0), ...outcomes]);
      },
    });
    runtimes.set(s.id, holder);
    return holder.rt;
  };
  handle.startPressure = async (ctx, spec) => {
    const s = await deps.session(ctx);
    if (s.isChild) return { error: "pressure waits are for the foreman only" };
    const r = ensureRuntime(s, ctx).start(spec);
    if (!("error" in r)) s.onStart?.(spec, r.id);
    return r;
  };
  handle.hasPressure = (ctx, args) => (runtimes.get(ctx.sessionManager.getSessionId())?.rt.pressureIds(args).length ?? 0) > 0;
  handle.dropPressure = async (ctx, args) => {
    const s = await deps.session(ctx);
    const ids = runtimes.get(s.id)?.rt.dropPressure(args) ?? [];
    for (const id of ids) s.onCancel?.(id);
    return ids.length;
  };
  const waitTool = {
    name: WAIT_TOOL,
    label: "Long wait",
    description:
      "Wait without model turns for a timer (seconds, a clock time `at`, or a repeating schedule `every` with `on`, `until`, `timeZone`; schedules survive a reload or restart of this session; a due time or until is at most 10 years, 3650 days, ahead), a file to appear or change after the wait started (a file already there that never changes does not wake it), a process to exit, a GitHub Actions run to complete or a child session to report (kind child + label; one wait per label). Returns at once with a wait id; you are woken later by ONE message listing every outcome (triggers that resolve close together are batched). action start (kind + its argument, optional note), list, or cancel {id}.",
    parameters: PARAMS as never,
    async execute(_id: string, params: Record<string, unknown>, _signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionContext) {
      const s = await deps.session(ctx);
      const text = (t: string, details: Record<string, unknown>, isError = false) => ({ content: [{ type: "text" as const, text: t }], details, ...(isError ? { isError: true } : {}) });
      const refuse = (t: string, kind?: unknown) => {
        s.trace({ event: "wait", decision: "refused", toolFamily: typeof kind === "string" && (WAIT_KINDS as readonly string[]).includes(kind) ? kind : null });
        return text(t, { decision: "refused" }, true);
      };
      if (s.isChild) return refuse(`${WAIT_TOOL} is for the foreman only.`);
      if (ctx.mode === "print" || ctx.mode === "json") return refuse(`${WAIT_TOOL}: long wait needs a TUI or RPC session.`, params.kind);
      const limits = limitsOf(s);
      let slot = runtimes.get(s.id);
      if (slot) slot.ctx = ctx;
      const ensure = (): WaitRuntime => {
        const rt = ensureRuntime(s, ctx);
        slot = runtimes.get(s.id);
        return rt;
      };
      if (params.action === "list") {
        const list = slot?.rt.list() ?? [];
        // Resolved waits whose wake is not sent yet (batch window or held during a run) stay visible until the wake goes out.
        const pending = slot?.rt.pendingOutcomes() ?? [];
        const passive = slot?.rt.passiveTimers() ?? [];
        const lines = [
          ...list.map((w) => `${w.id} ${w.kind}${w.note ? ` "${w.note}"` : ""}: ${w.kind === "timer" && w.next ? `next ${w.next} (in ${spanText(w.leftSeconds)})${w.rule ? `, ${w.rule}` : ""}` : `open for ${spanText(w.ageSeconds)}`}`),
          ...passive.map((t) => `${t.id} timer${t.note ? ` "${t.note}"` : ""}: ${BY_OTHER_PROCESS}, next ${t.next}${t.rule ? `, ${t.rule}` : ""}`),
          ...pending.map((o) => `${o.id} ${o.kind}${o.note ? ` "${o.note}"` : ""} resolved, wake pending: ${o.outcome}`),
        ];
        return text(lines.length ? lines.join("\n") : "No active waits.", { decision: "list", waits: list, pending, ...(passive.length ? { passive } : {}) });
      }
      if (params.action === "cancel") {
        const id = typeof params.id === "string" ? params.id : "";
        if (!slot?.rt.cancel(id)) {
          if (slot?.rt.passiveTimers().some((t) => t.id === id)) return refuse(`${WAIT_TOOL}: timer ${oneLine(id, 40)} is ${BY_OTHER_PROCESS}; it cannot be cancelled from this window.`);
          return refuse(`${WAIT_TOOL}: no active wait '${oneLine(id, 40)}'.`);
        }
        s.onCancel?.(id);
        return text(`Wait ${id} cancelled.`, { decision: "cancelled", id });
      }
      if (params.action !== "start") return refuse(`${WAIT_TOOL}: action must be start, list or cancel.`);
      const l = limits();
      const spec = parseStart(params, l, { cwd: ctx.cwd, home: deps.home, agentDir: s.agentDir, platform: deps.platform, roots: s.roots, owned: s.owned?.(), ownTasks: s.ownTasks?.(ctx.cwd) });
      if ("error" in spec) return refuse(spec.error, params.kind);
      const r = ensure().start(spec);
      if ("error" in r) return text(r.error, { decision: "refused" }, true);
      if ("deduped" in r) return text(spec.kind === "child" ? `Wait ${r.id} (child) already waits on child ${spec.label}; no second wait started, and the first wait's note stays. End your turn: you will be woken by one message.` : `Wait ${r.id} (${spec.kind}) already watches this pid; no second wait started. End your turn: you will be woken by one message.`, { decision: "start", id: r.id, kind: spec.kind, deduped: true });
      s.onStart?.(spec, r.id);
      const win = l.batchWindowSeconds;
      const opened = spec.kind === "timer" && r.nextAt !== undefined ? `first firing ${formatLocal(r.nextAt, r.zone ?? systemZone())}.` : "it stays open until it resolves or is cancelled.";
      return text(`Wait ${r.id} (${spec.kind}) started; ${opened} End your turn: you will be woken by one message${win > 0 ? ` (outcomes within ${win}s are batched)` : ""}.`, { decision: "start", id: r.id, kind: spec.kind, ...(r.nextAt !== undefined ? { nextAt: r.nextAt } : {}) });
    },
  } as never;
  pi.registerTool(waitTool);
  return handle;
}
