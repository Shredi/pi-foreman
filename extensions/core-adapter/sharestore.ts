// The share store (plan-sharing D8, D9): one record file per share and an append-only event log. Single writer: the share server.
//   <share state>/shares/<shareId>.json            the record (0600): PIN, expiry, counters
//   <share state>/shares/<shareId>/events.jsonl    comment, delivered, reply, pin-changed, comments-closed, closed; each with `seq` (1..n) and `at`
// The server rebuilds its state from these files at start. A closed share's files are deleted 7 days after it closed.
import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes, randomInt } from "node:crypto";
import { writeAtomic } from "./statefile.ts";

export const SHARE_KEEP_MS = 7 * 24 * 3_600_000;
const B32 = "abcdefghijklmnopqrstuvwxyz234567";
export const SHARE_ID_RE = /^[a-z2-7]{26}$/;
const win = process.platform === "win32";

/** 16 random bytes as lowercase base32 without padding: 26 chars of [a-z2-7] (the generator of the page server's root ids). */
export function newShareId(): string {
  let bits = 0;
  let acc = 0;
  let out = "";
  for (const b of randomBytes(16)) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += B32[(acc << (5 - bits)) & 31];
  return out;
}

/** Six digits from the crypto generator, leading zeros kept. */
export const newPin = (): string => String(randomInt(0, 1_000_000)).padStart(6, "0");

export interface ShareRecord {
  v: 1;
  shareId: string;
  sessionId: string;
  /** Absolute path of the session's show pages/plan.html. */
  planFile: string;
  /** Absolute path of the pages.json beside it. */
  pagesIndex: string;
  title: string;
  pin: string;
  pinFails: number;
  createdAt: number;
  expiresAt: number;
  commentsOpen: boolean;
  /** The display name of the owner's main agent. */
  master: string;
  host: string;
  port: number;
}

export type EventKind = "comment" | "delivered" | "reply" | "pin-changed" | "comments-closed" | "closed";
export type Outcome = "accepted" | "declined" | "noted";
export const OUTCOMES: readonly string[] = ["accepted", "declined", "noted"];
export interface Anchor {
  quote: string;
  occurrence: number;
}
export interface ShareEvent {
  seq: number;
  at: number;
  kind: EventKind;
  /** comment: */
  id?: string;
  name?: string;
  authorKind?: "human" | "agent";
  agent?: string;
  anchor?: Anchor | null;
  text?: string;
  planVersion?: number;
  /** delivered: */
  ids?: string[];
  /** reply: */
  outcome?: Outcome;
  /** closed: */
  reason?: string;
}

export interface CommentState {
  id: string;
  /** Seq of the comment event. */
  seq: number;
  /** Seq of the newest event that changed this comment. */
  lastSeq: number;
  at: number;
  name: string;
  kind: "human" | "agent";
  agent?: string;
  anchor: Anchor | null;
  text: string;
  planVersion: number;
  deliveredAt?: number;
  reply?: { outcome: Outcome; text: string; planVersion: number; at: number };
}

/** One share in memory: the record and what the log says. */
export class Share {
  rec: ShareRecord;
  lastSeq = 0;
  commentsOpen: boolean;
  closed: { at: number; reason: string } | null = null;
  readonly comments = new Map<string, CommentState>();
  constructor(rec: ShareRecord) {
    this.rec = rec;
    this.commentsOpen = rec.commentsOpen;
  }
  /** Applies one event to the derived state (used live and at rebuild). */
  apply(e: ShareEvent): void {
    this.lastSeq = Math.max(this.lastSeq, e.seq);
    if (e.kind === "comment" && typeof e.id === "string") {
      this.comments.set(e.id, {
        id: e.id,
        seq: e.seq,
        lastSeq: e.seq,
        at: e.at,
        name: e.name ?? "",
        kind: e.authorKind === "agent" ? "agent" : "human",
        ...(e.agent ? { agent: e.agent } : {}),
        anchor: e.anchor ?? null,
        text: e.text ?? "",
        planVersion: e.planVersion ?? 0,
      });
    } else if (e.kind === "delivered" && Array.isArray(e.ids)) {
      for (const id of e.ids) {
        const c = this.comments.get(id);
        if (c && c.deliveredAt === undefined) {
          c.deliveredAt = e.at;
          c.lastSeq = e.seq;
        }
      }
    } else if (e.kind === "reply" && typeof e.id === "string" && e.outcome && OUTCOMES.includes(e.outcome)) {
      const c = this.comments.get(e.id);
      if (c) {
        c.reply = { outcome: e.outcome, text: e.text ?? "", planVersion: e.planVersion ?? 0, at: e.at };
        c.lastSeq = e.seq;
      }
    } else if (e.kind === "comments-closed") {
      this.commentsOpen = false;
      this.rec.commentsOpen = false;
    } else if (e.kind === "closed") {
      this.closed = { at: e.at, reason: e.reason ?? "closed" };
    }
  }
  undelivered(): CommentState[] {
    return [...this.comments.values()].filter((c) => c.deliveredAt === undefined);
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);

/** A record read from disk, strictly; null when it is not one. */
export function parseRecord(text: string): ShareRecord | null {
  try {
    const j = JSON.parse(text) as unknown;
    if (!isObj(j) || j.v !== 1 || typeof j.shareId !== "string" || !SHARE_ID_RE.test(j.shareId)) return null;
    for (const k of ["sessionId", "planFile", "pagesIndex", "title", "pin", "master", "host"]) if (typeof j[k] !== "string") return null;
    for (const k of ["pinFails", "createdAt", "expiresAt", "port"]) if (!isInt(j[k])) return null;
    if (typeof j.commentsOpen !== "boolean") return null;
    return j as unknown as ShareRecord;
  } catch {
    return null;
  }
}

/** The events of a log, in order; a torn or foreign line is skipped. */
export function parseEvents(text: string): ShareEvent[] {
  const out: ShareEvent[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line) as unknown;
      if (isObj(j) && isInt(j.seq) && isInt(j.at) && typeof j.kind === "string") out.push(j as unknown as ShareEvent);
    } catch {
      // a torn last line
    }
  }
  return out;
}

/** The unclosed, unexpired share of one session in the state folder, read only (no folder is created); null when there is none. */
export function findOpenShare(stateDir: string, sessionId: string, now: number): ShareRecord | null {
  const store = new ShareStore(stateDir, () => now);
  store.load();
  for (const s of store.shares.values()) {
    if (s.rec.sessionId === sessionId && !s.closed && s.rec.expiresAt > now) return s.rec;
  }
  return null;
}

export class ShareStore {
  readonly shares = new Map<string, Share>();
  readonly stateDir: string;
  readonly now: () => number;
  constructor(stateDir: string, now: () => number = Date.now) {
    this.stateDir = stateDir;
    this.now = now;
  }

  sharesDir = (): string => path.join(this.stateDir, "shares");
  recordFile = (id: string): string => path.join(this.sharesDir(), `${id}.json`);
  shareDir = (id: string): string => path.join(this.sharesDir(), id);
  eventsFile = (id: string): string => path.join(this.shareDir(id), "events.jsonl");

  private ensureDir(d: string): void {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    if (!win) {
      try {
        fs.chmodSync(d, 0o700);
      } catch {
        // not ours to change
      }
    }
  }

  /** Rebuilds the state from the files; returns the number of shares read. */
  load(): number {
    this.shares.clear();
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.sharesDir());
    } catch {
      return 0;
    }
    for (const n of names) {
      if (!n.endsWith(".json")) continue;
      let rec: ShareRecord | null = null;
      try {
        rec = parseRecord(fs.readFileSync(path.join(this.sharesDir(), n), "utf8"));
      } catch {
        rec = null;
      }
      if (!rec || `${rec.shareId}.json` !== n) continue;
      const s = new Share(rec);
      let text = "";
      try {
        text = fs.readFileSync(this.eventsFile(rec.shareId), "utf8");
      } catch {
        // no events yet
      }
      for (const e of parseEvents(text)) s.apply(e);
      this.shares.set(rec.shareId, s);
    }
    return this.shares.size;
  }

  get = (id: string): Share | undefined => this.shares.get(id);

  /** Creates a share: the record is written (0600), the log starts empty. */
  create(rec: ShareRecord): Share {
    this.ensureDir(this.sharesDir());
    this.ensureDir(this.shareDir(rec.shareId));
    writeAtomic(this.recordFile(rec.shareId), rec);
    const s = new Share(rec);
    this.shares.set(rec.shareId, s);
    return s;
  }

  /** Rewrites the record (PIN, fail counter, comments flag). */
  saveRecord(s: Share): void {
    s.rec.commentsOpen = s.commentsOpen;
    writeAtomic(this.recordFile(s.rec.shareId), s.rec);
  }

  /** Appends one event with the next seq and applies it; throws when the log cannot be written. */
  append(s: Share, kind: EventKind, data: Omit<ShareEvent, "seq" | "at" | "kind"> = {}): ShareEvent {
    const e: ShareEvent = { seq: s.lastSeq + 1, at: this.now(), kind, ...data };
    this.ensureDir(this.shareDir(s.rec.shareId));
    fs.appendFileSync(this.eventsFile(s.rec.shareId), `${JSON.stringify(e)}\n`, { mode: 0o600 });
    s.apply(e);
    return e;
  }

  /** Deletes the files of shares closed more than 7 days ago; returns how many. */
  sweep(): number {
    let n = 0;
    for (const [id, s] of this.shares) {
      if (!s.closed || this.now() - s.closed.at < SHARE_KEEP_MS) continue;
      try {
        fs.rmSync(this.shareDir(id), { recursive: true, force: true });
        fs.rmSync(this.recordFile(id), { force: true });
        this.shares.delete(id);
        n++;
      } catch {
        // retried at the next sweep
      }
    }
    return n;
  }
}
