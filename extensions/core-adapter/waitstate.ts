// foreman_wait across a restart (docs/sessions.md): the active waits are written to a custom session entry on every change; at
// session_start of the same Pi session id a non-empty stored set means those waits died with the old process, so the agent gets
// ONE visible notice naming them (no reattach: a pid cannot be reattached safely). The entry carries the Pi session id (a fork or a
// copied session file has another id and is ignored, as identity.ts). Pressure waits are not stored (the sampler re-arms them).
import * as fs from "node:fs";
import * as path from "node:path";
import { WAKE_MESSAGE_TYPE } from "./usage.ts";
import { dropLock, ownsLock, takeWaitLock, writeAtomic } from "./statefile.ts";
import { NOTE_MAX, oneLine, validInstant, validRule, validZone } from "./waitschedule.ts";
import type { Rule } from "./waitschedule.ts";

export const WAITS_ENTRY = "pi-foreman-waits";

export interface WaitDescriptor {
  id: string;
  kind: string;
  note: string;
  /** Set on a wait that resolved but whose wake was not delivered yet: its outcome line (absent on older entries = still unresolved). */
  outcome?: string;
}
export interface WaitsEntry {
  v: 1;
  piSessionId: string;
  waits: WaitDescriptor[];
}
export type WaitsRestore = { status: "none" } | { status: "other_session" } | { status: "malformed" } | { status: "ok"; waits: WaitDescriptor[] };

const str = (v: unknown): v is string => typeof v === "string";

export function waitsEntry(piSessionId: string, active: { id: string; kind: string; note: string; outcome?: string }[]): WaitsEntry {
  return { v: 1, piSessionId, waits: active.filter((w) => w.kind !== "pressure").map((w) => ({ id: w.id, kind: w.kind, note: w.note, ...(w.outcome !== undefined ? { outcome: w.outcome } : {}) })) };
}

/** The latest `pi-foreman-waits` entry of the branch for this Pi session id. Pure. */
export function latestWaits(entries: unknown[], piSessionId: string): WaitsRestore {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i] as { type?: unknown; customType?: unknown; data?: unknown } | null;
    if (!e || e.type !== "custom" || e.customType !== WAITS_ENTRY) continue;
    const d = e.data as Record<string, unknown> | null | undefined;
    if (!d || typeof d !== "object" || d.v !== 1 || !str(d.piSessionId) || !d.piSessionId) return { status: "malformed" };
    if (d.piSessionId !== piSessionId) return { status: "other_session" };
    if (!Array.isArray(d.waits)) return { status: "malformed" };
    const waits: WaitDescriptor[] = [];
    for (const w of d.waits as Record<string, unknown>[]) {
      if (!w || !str(w.id) || !str(w.kind)) return { status: "malformed" };
      waits.push({ id: w.id, kind: w.kind, note: str(w.note) ? w.note : "", ...(str(w.outcome) ? { outcome: w.outcome } : {}) });
    }
    return { status: "ok", waits };
  }
  return { status: "none" };
}

/**
 * The one notice for the waits a restart lost, or null when there is nothing to say. `listed`: the ids of the timers the session's timer file
 * names (restored here or run by another Pi process): those did not die. A timer id the file does not list (an entry written before timer files,
 * a file that was unreadable) is still reported lost.
 */
export function lostWaitsMessage(r: WaitsRestore, listed: ReadonlySet<string> = new Set()): { customType: string; content: string; display: true; details: { lost: string[]; undelivered?: string[] } } | null {
  if (r.status === "none" || r.status === "other_session") return null;
  if (r.status === "malformed") return { customType: WAKE_MESSAGE_TYPE, content: "foreman_wait lost on restart: the stored wait state is unreadable; start any wait you still need again.", display: true, details: { lost: [] } };
  const waits = r.waits.filter((w) => !(w.outcome === undefined && w.kind === "timer" && listed.has(w.id)));
  if (waits.length === 0) return null;
  const line = (w: WaitDescriptor): string => `- ${w.id} (${w.kind})${w.note ? ` "${w.note.replace(/\s+/g, " ").slice(0, 120)}"` : ""}`;
  const lost = waits.filter((w) => w.outcome === undefined);
  const done = waits.filter((w) => w.outcome !== undefined);
  const out: string[] = [];
  if (lost.length) out.push(`foreman_wait lost on restart: ${lost.length} wait${lost.length === 1 ? "" : "s"} died with the old process and will not wake you; start again what you still need (foreman_wait / bg_run).`, ...lost.map(line));
  if (done.length) out.push(`foreman_wait finished before the restart, result not delivered: ${done.length} wait${done.length === 1 ? "" : "s"}.`, ...done.map((w) => `${line(w)}: ${w.outcome!.replace(/\s+/g, " ").slice(0, 300)}`));
  return { customType: WAKE_MESSAGE_TYPE, content: out.join("\n"), display: true, details: { lost: lost.map((w) => w.id), undelivered: done.map((w) => w.id) } };
}

// ---- timer file ---------------------------------------------------------------------------------------------------------------------
// Timers (every `seconds`, `at` and `every` wait) survive a /reload or a restart of the same Pi session: each is stored with its next firing in
// `<agentDir>/pi-foreman/state/wait-timers/<sessionId>.json`. One Pi process runs them: it holds `<file>.lock`; another process on the same
// session only shows them. The file is written on start, firing, cancel and series end, and deleted when empty; closing the session deletes it.

/** A lock whose holder pid is alive but whose file was not touched for this long counts as abandoned (a pid the OS reused). */
export const WAIT_LOCK_STALE_MS = 24 * 3600_000;
/** A timer file whose timers all ended longer ago than this belongs to a session that never came back. */
export const ORPHAN_AFTER_MS = 30 * 24 * 3600_000;

export interface StoredTimer {
  id: string;
  note: string;
  /** null = a one-shot due at `nextAt`. */
  rule: Rule | null;
  zone: string;
  /** A series' last instant, else null. */
  until: number | null;
  nextAt: number;
  createdAt: number;
}
export interface TimerDoc {
  v: 1;
  sessionId: string;
  seq: number;
  timers: StoredTimer[];
}
export type TimerRead = { status: "none" } | { status: "ok"; doc: TimerDoc } | { status: "bad"; reason: string };

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** A stored document checked field by field (the file is data); the reason it is unreadable, else the document. */
export function parseTimerDoc(raw: unknown, sessionId: string): TimerDoc | string {
  const d = raw as Record<string, unknown> | null;
  if (!d || typeof d !== "object" || d.v !== 1) return "unknown format";
  if (d.sessionId !== sessionId) return "belongs to another session";
  if (!num(d.seq) || !Number.isSafeInteger(d.seq) || d.seq < 0 || !Array.isArray(d.timers)) return "missing fields";
  const timers: StoredTimer[] = [];
  for (const t of d.timers as Record<string, unknown>[]) {
    if (!t || typeof t.id !== "string" || !/^w\d+$/.test(t.id) || typeof t.note !== "string" || !validZone(t.zone) || !num(t.nextAt) || !validInstant(t.nextAt) || !num(t.createdAt) || !validInstant(t.createdAt)) return "a timer entry is malformed";
    if (t.rule !== null && !validRule(t.rule)) return "a timer rule is malformed";
    if (t.until !== null && (!num(t.until) || !validInstant(t.until))) return "a timer end is malformed";
    timers.push({ id: t.id, note: oneLine(t.note, NOTE_MAX), rule: t.rule as Rule | null, zone: t.zone, until: t.until as number | null, nextAt: t.nextAt, createdAt: t.createdAt });
  }
  return { v: 1, sessionId, seq: d.seq, timers };
}

/** The timer file and lock of one session. `pid` and `alive` are injected so two runtimes of one process can stand for two processes. */
export class TimerStore {
  readonly file: string;
  readonly lockFile: string;
  private token: string | null = null;
  private readonly o: { sessionId: string; now: () => number; pid: number; alive: (pid: number) => boolean };

  constructor(o: { dir: string; sessionId: string; now: () => number; pid: number; alive: (pid: number) => boolean }) {
    this.o = o;
    this.file = path.join(o.dir, `${timerFileName(o.sessionId)}.json`);
    this.lockFile = `${this.file}.lock`;
  }

  exists(): boolean {
    return fs.existsSync(this.file);
  }

  /** True once this store holds the lock (taking it now when it is free or stale). */
  take(): boolean {
    if (this.holds()) return true;
    this.token = takeWaitLock(this.lockFile, this.o.now(), { pid: this.o.pid, alive: this.o.alive, staleMs: WAIT_LOCK_STALE_MS });
    return this.token !== null;
  }

  /** True while the lock file still holds this store's token. */
  holds(): boolean {
    return this.token !== null && ownsLock(this.lockFile, this.token);
  }

  /** Keeps the lock young for the 24 h bound. */
  touch(): void {
    try {
      const t = this.o.now() / 1000;
      fs.utimesSync(this.lockFile, t, t);
    } catch {
      // best effort
    }
  }

  release(): void {
    if (this.token !== null) dropLock(this.lockFile, this.token);
    this.token = null;
  }

  /** The stored document; an unreadable file is renamed to `<file>.bad` (kept for inspection) and reported. */
  read(): TimerRead {
    let text: string;
    try {
      text = fs.readFileSync(this.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { status: "none" };
      return this.bad(`cannot read the file (${(err as NodeJS.ErrnoException)?.code ?? "error"})`);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return this.bad("not valid JSON");
    }
    const doc = parseTimerDoc(raw, this.o.sessionId);
    return typeof doc === "string" ? this.bad(doc) : { status: "ok", doc };
  }

  private bad(reason: string): TimerRead {
    try {
      fs.renameSync(this.file, `${this.file}.bad`);
    } catch {
      // the notice still goes out
    }
    return { status: "bad", reason };
  }

  /** The stored timers without touching the file (a passive window listing what another process runs); empty when there is none or it is unreadable. */
  peek(): TimerDoc | null {
    try {
      const doc = parseTimerDoc(JSON.parse(fs.readFileSync(this.file, "utf8")), this.o.sessionId);
      return typeof doc === "string" ? null : doc;
    } catch {
      return null;
    }
  }

  /** Writes the timers (the caller holds the lock). Throws on failure. */
  write(seq: number, timers: StoredTimer[]): void {
    writeAtomic(this.file, { v: 1, sessionId: this.o.sessionId, seq, timers } satisfies TimerDoc);
  }

  remove(): void {
    try {
      fs.unlinkSync(this.file);
    } catch {
      // already gone
    }
  }
}

/** The file stem of a session id: `[A-Za-z0-9._-]` only. */
export function timerFileName(sessionId: string): string {
  const s = sessionId.replace(/[^A-Za-z0-9._-]/g, "_");
  return s === "" || /^\.+$/.test(s) ? "_" : s;
}

/**
 * Best effort, at session_start: deletes the timer files (and their locks) of sessions that never came back: every timer in them ended more than
 * 30 days ago (a one-shot's due time, a series' `until`). A file with a live timer, or a series without an end, is never deleted.
 */
export function sweepTimerFiles(dir: string, now: number): string[] {
  const gone: string[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return gone;
  }
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    const file = path.join(dir, n);
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { timers?: unknown };
      if (!Array.isArray(raw.timers)) continue;
      let latest = -Infinity;
      let open = false;
      for (const t of raw.timers as Record<string, unknown>[]) {
        const end = t.rule == null ? t.nextAt : t.until;
        if (!num(end)) open = true;
        else latest = Math.max(latest, end);
      }
      if (open || now - latest <= ORPHAN_AFTER_MS) continue;
      fs.unlinkSync(file);
      gone.push(n);
      try {
        fs.unlinkSync(`${file}.lock`);
      } catch {
        // no lock
      }
    } catch {
      // unreadable or gone: leave it
    }
  }
  return gone;
}
