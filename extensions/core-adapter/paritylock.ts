// The one-worker-per-machine lock of the shadow worker (step N4 of the ts move): a lock DIRECTORY `parity/shadow/worker.lock/` made with `mkdir`
// (atomic on Linux, macOS and Windows) that holds `owner.json` {pid, start, token}. The owner touches `owner.json` at least every 60 s.
// Stale = heartbeat older than 5 min and the pid dead (or started before the last boot); a live pid is never taken over. A takeover moves the
// directory aside first, so two starters can not both delete and recreate it. Temporary migration tooling (removed with the worker, step 31).
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const LOCK_NAME = "worker.lock";
export const HEARTBEAT_MS = 60_000;
export const STALE_MS = 5 * 60_000;

export interface Owner {
  pid: number;
  /** Process start, ms since the epoch. */
  start: number;
  token: string;
}

export interface LockDeps {
  now?: () => number;
  pid?: number;
  /** Is the process alive? Default `process.kill(pid, 0)` (EPERM = alive). */
  alive?: (pid: number) => boolean;
  /** Last boot, ms since the epoch. */
  bootMs?: () => number;
  /** The start of this process (default now minus uptime). */
  startMs?: () => number;
  /** Called between the snapshot of a stale lock and its rename: lets a test run a second starter in the gap. */
  afterSnapshot?: () => void;
  /** Called between a starter's owner write and its re-read: lets a test move the fresh folder aside, as a takeover does. */
  afterWrite?: () => void;
  /** Wait between two owner re-reads (default about 100 ms); a test uses it to move the folder back. */
  sleep?: () => void;
}

export interface LockHandle {
  token: string;
  dir: string;
  /** Touches `owner.json`; false when the lock is no longer this worker's (the caller exits and leaves the directory alone). */
  heartbeat(): boolean;
  /** Removes the lock directory when it is still this worker's. */
  release(): void;
}

export type Acquired = { ok: true; lock: LockHandle } | { ok: false; reason: "held" | "race" };

const defaultAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

const ownerFile = (lockDir: string): string => path.join(lockDir, "owner.json");

function readOwnerText(lockDir: string): string | null {
  try {
    return fs.readFileSync(ownerFile(lockDir), "utf8");
  } catch {
    return null;
  }
}

function parseOwner(text: string | null): Owner | null {
  if (text === null) return null;
  try {
    const o = JSON.parse(text) as Partial<Owner>;
    return typeof o.pid === "number" && typeof o.start === "number" && typeof o.token === "string" ? (o as Owner) : null;
  } catch {
    return null;
  }
}

/** `owner.json` through a temp file and a rename (a reader never sees half of it). */
function writeOwner(lockDir: string, o: Owner): void {
  const tmp = path.join(lockDir, `owner.json.tmp-${randomBytes(4).toString("hex")}`);
  fs.writeFileSync(tmp, JSON.stringify(o), { mode: 0o600 });
  fs.renameSync(tmp, ownerFile(lockDir));
}

function mtimeMs(p: string): number | null {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return null;
  }
}

/** Is the lock directory abandoned? */
export function lockIsStale(lockDir: string, d: LockDeps = {}): boolean {
  const now = (d.now ?? Date.now)();
  const text = readOwnerText(lockDir);
  const owner = parseOwner(text);
  if (!owner) {
    // No owner.json: a starter is about to write it; it counts as fresh only while the directory is young.
    const m = mtimeMs(lockDir);
    return m === null ? false : now - m > STALE_MS;
  }
  const beat = mtimeMs(ownerFile(lockDir));
  if (beat === null || now - beat <= STALE_MS) return false;
  const bootMs = (d.bootMs ?? ((): number => Date.now() - os.uptime() * 1000))();
  return !(d.alive ?? defaultAlive)(owner.pid) || owner.start < bootMs;
}

/** Is a worker holding the lock right now (a lock that is not stale)? */
export function lockHeld(shadowDir: string, d: LockDeps = {}): boolean {
  const lockDir = path.join(shadowDir, LOCK_NAME);
  return fs.existsSync(lockDir) && !lockIsStale(lockDir, d);
}

function handleFor(lockDir: string, token: string, d: LockDeps): LockHandle {
  const mine = (): boolean => parseOwner(readOwnerText(lockDir))?.token === token;
  return {
    token,
    dir: lockDir,
    heartbeat(): boolean {
      if (!mine()) return false;
      const t = new Date((d.now ?? Date.now)());
      try {
        fs.utimesSync(ownerFile(lockDir), t, t);
      } catch {
        return false;
      }
      return mine();
    },
    release(): void {
      if (!mine()) return;
      try {
        fs.rmSync(lockDir, { recursive: true, force: true });
      } catch {
        // a lock directory that stays is taken over once stale
      }
    },
  };
}

/** Try to become the worker. `held`: a live worker has the lock. `race`: another starter won the takeover. */
export function acquireLock(shadowDir: string, d: LockDeps = {}): Acquired {
  const lockDir = path.join(shadowDir, LOCK_NAME);
  fs.mkdirSync(shadowDir, { recursive: true, mode: 0o700 });
  const token = randomBytes(8).toString("hex");
  const me: Owner = { pid: d.pid ?? process.pid, start: (d.startMs ?? ((): number => Date.now() - process.uptime() * 1000))(), token };
  const take = (): Acquired | null => {
    // null: the directory exists already
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return null;
      throw e;
    }
    try {
      writeOwner(lockDir, me);
    } catch (e) {
      // a racing takeover moved the fresh directory away before the owner file was written: not acquired
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EINVAL") return { ok: false, reason: "race" };
      throw e;
    }
    d.afterWrite?.();
    // A takeover moves the fresh folder aside to compare it and then back: a missing folder or owner.json is not yet a lost race.
    // ok only when the token is ours; another token, or a folder that stays missing through the retries, is a race.
    for (let i = 0; i < 10; i++) {
      const seen = parseOwner(readOwnerText(lockDir));
      if (seen) {
        if (seen.token !== token) return { ok: false, reason: "race" };
        return { ok: true, lock: handleFor(lockDir, token, d) };
      }
      if (i < 9) (d.sleep ?? ((): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)))();
    }
    return { ok: false, reason: "race" };
  };
  const first = take();
  if (first) return first;
  if (!lockIsStale(lockDir, d)) return { ok: false, reason: "held" };
  // Takeover: snapshot, move the directory aside, check that it still is what was judged stale, then delete it.
  const snapshot = readOwnerText(lockDir);
  d.afterSnapshot?.();
  const aside = `${lockDir}.stale-${randomBytes(4).toString("hex")}`;
  try {
    fs.renameSync(lockDir, aside);
  } catch {
    return { ok: false, reason: "race" };
  }
  if (readOwnerText(aside) !== snapshot) {
    try {
      fs.renameSync(aside, lockDir);
    } catch {
      // someone made a new lock meanwhile; the moved one is not ours to judge any more
      fs.rmSync(aside, { recursive: true, force: true });
    }
    return { ok: false, reason: "race" };
  }
  fs.rmSync(aside, { recursive: true, force: true });
  return take() ?? { ok: false, reason: "race" };
}

/** The token of the current lock owner, or null. */
export function currentToken(shadowDir: string): string | null {
  return parseOwner(readOwnerText(path.join(shadowDir, LOCK_NAME)))?.token ?? null;
}
