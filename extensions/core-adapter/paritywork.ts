// The shadow worker (step N4 of the ts move): one process per machine, started from the adapter when the parity recorder is on. It takes the
// lock, walks the corpus for new records and checks each in its own short-lived child process (`parity-cli.ts shadow-one`) that is killed with
// everything it started after 60 s. One outcome line per record goes to `parity/shadow/<module>.jsonl`. Temporary migration tooling (removed
// with the worker, step 31).
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { logHookError, recordFlag } from "./parityflag.mjs";
import { blobsDir, listIndexFiles, loadRecordJson, readNewLines, shadowDir, type RecordRef } from "./paritycorpus.ts";
import { acquireLock, currentToken, HEARTBEAT_MS, type LockDeps, type LockHandle } from "./paritylock.ts";
import { lineBase, type OutcomeLine } from "./parityreplay.ts";
import { fromHookRecord } from "./paritykit.ts";

export const KILL_MS = 60_000;
export const MAX_WAITING = 500;
export const IDLE_MS = 10 * 60_000;
export const POLL_MS = 5_000;
export const OUTCOME_CAP = 50 * 1024 * 1024;

const CLI = fileURLToPath(new URL("./parity-cli.ts", import.meta.url));

// ---------------------------------------------------------------------------------------------------------------------------------
// State, outcome files
// ---------------------------------------------------------------------------------------------------------------------------------

export interface WorkerState {
  /** `<module>/<day>` -> byte offset of the index file already handled. */
  cursors: Record<string, number>;
  /** Records skipped because more than 500 waited. */
  skipped: number;
}

const statePath = (parityDir: string): string => path.join(shadowDir(parityDir), "state.json");

export function loadState(parityDir: string): WorkerState {
  try {
    const s = JSON.parse(fs.readFileSync(statePath(parityDir), "utf8")) as Partial<WorkerState>;
    return { cursors: typeof s.cursors === "object" && s.cursors !== null ? s.cursors : {}, skipped: typeof s.skipped === "number" ? s.skipped : 0 };
  } catch {
    return { cursors: {}, skipped: 0 };
  }
}

/** Temp file + rename. */
export function saveState(parityDir: string, s: WorkerState): void {
  const file = statePath(parityDir);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export const outcomeFile = (parityDir: string, module: string): string => path.join(shadowDir(parityDir), `${module}.jsonl`);

const capLogged = new Set<string>();

/** One `appendFileSync`; a file at 50 MiB takes no more lines (one line in the error log says so). */
export function appendOutcome(parityDir: string, line: OutcomeLine): boolean {
  const file = outcomeFile(parityDir, line.module);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    // new file
  }
  if (size >= OUTCOME_CAP) {
    if (!capLogged.has(file)) {
      capLogged.add(file);
      logHookError(parityDir, line.module, `shadow outcome file reached ${OUTCOME_CAP} bytes: no more lines are appended`);
    }
    return false;
  }
  fs.appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
  return true;
}

/** A `{"kind":"skip","count":n}` line for the records the worker jumped over. */
export function appendSkipLine(parityDir: string, count: number, at: Date): void {
  const file = path.join(shadowDir(parityDir), "skips.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, `${JSON.stringify({ v: 1, kind: "skip", count, at: at.toISOString() })}\n`, { mode: 0o600 });
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------------------------------------------------------------

export interface QueueItem {
  ref: RecordRef;
  key: string;
  /** Where this line starts and ends in its index file. */
  start: number;
  end: number;
}

/** The new records waiting behind the cursors, oldest first, and where each index file ends. */
export function scanQueue(parityDir: string, state: WorkerState): { items: QueueItem[]; ends: Record<string, number> } {
  const items: QueueItem[] = [];
  const ends: Record<string, number> = {};
  for (const f of listIndexFiles(parityDir)) {
    const key = `${f.module}/${f.day}`;
    const { lines, end } = readNewLines(f.file, state.cursors[key] ?? 0);
    ends[key] = end;
    for (const l of lines) items.push({ ref: { module: f.module, day: f.day, id: l.id }, key, start: l.start, end: l.end });
  }
  return { items, ends };
}

/**
 * With more than `max` waiting only the newest record remains: every cursor jumps behind the skipped records. Returns the kept items and the
 * number skipped; the skipped records stay in the corpus for `foreman parity replay`.
 */
export function skipToNewest(
  items: QueueItem[],
  ends: Record<string, number>,
  state: WorkerState,
  max: number,
  timeOf: (item: QueueItem) => number = () => 0,
): { kept: QueueItem[]; skipped: number } {
  if (items.length <= max) return { kept: items, skipped: 0 };
  // The newest by the record's own clock (the list is day, then module order); a tie goes to the later list position.
  let best = items.length - 1;
  let bestTime = timeOf(items[best]!);
  for (let i = items.length - 2; i >= 0; i--) {
    const t = timeOf(items[i]!);
    if (t > bestTime) {
      best = i;
      bestTime = t;
    }
  }
  const kept = [items[best]!];
  const keptKey = kept[0]!.key;
  for (const key of Object.keys(ends)) state.cursors[key] = key === keptKey ? kept[0]!.start : ends[key]!;
  const skipped = items.length - kept.length;
  state.skipped += skipped;
  return { kept, skipped };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// One record in its own process
// ---------------------------------------------------------------------------------------------------------------------------------

/** Kills a child and everything it started: its process group on POSIX, `taskkill /T` on Windows. */
export function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { windowsHide: true, stdio: "ignore" });
    else process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // gone
    }
  }
}

/** The record's own clock in ms (0 when unreadable): what makes a record the newest. */
export function recordTime(parityDir: string, ref: RecordRef): number {
  const j = loadRecordJson(parityDir, ref) as { clock?: unknown } | undefined;
  const t = typeof j?.clock === "string" ? Date.parse(j.clock) : NaN;
  return Number.isFinite(t) ? t : 0;
}

/** The outcome line for a record that could not be checked (`timeout`, `shadow-fault`); a masked record stays `masked`, as after any other failed replay. */
export function skippedLine(parityDir: string, ref: RecordRef, reason: string, ms: number, now: Date = new Date()): OutcomeLine {
  const json = loadRecordJson(parityDir, ref);
  const hooked = json === undefined ? undefined : fromHookRecord(json, blobsDir(parityDir));
  return { ...lineBase(parityDir, ref, json, hooked?.record), at: now.toISOString(), outcome: hooked?.record.flags2.masked ? "masked" : "skipped", reason, faithful: false, ms };
}

/** Runs `shadow-one` for a record; a hang is killed after `killMs` with everything it started. */
export function spawnShadowOne(parityDir: string, ref: RecordRef, tmpDir: string, killMs: number = KILL_MS): Promise<OutcomeLine> {
  return new Promise((resolve) => {
    const started = Date.now();
    const args = ["--no-warnings", "--experimental-strip-types", CLI, "shadow-one", "--dir", parityDir, "--module", ref.module, "--day", ref.day, "--id", ref.id, "--tmp", tmpDir];
    const child = spawn(process.execPath, args, { detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: process.env });
    let out = "";
    let killed = false;
    let done = false;
    const finish = (line: OutcomeLine): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(line);
    };
    const timer = setTimeout(() => {
      killed = true;
      killTree(child);
    }, killMs);
    child.stdout?.on("data", (b: Buffer) => {
      out += b.toString("utf8");
    });
    child.stderr?.on("data", () => undefined);
    child.on("error", () => finish(skippedLine(parityDir, ref, "shadow-fault", Date.now() - started)));
    child.on("close", () => {
      if (killed) {
        // The group kill took the Python replay too; anything left in the tree dies with its parent.
        return finish(skippedLine(parityDir, ref, "timeout", Date.now() - started));
      }
      const last = out.split("\n").filter((l) => l.trim() !== "").pop() ?? "";
      try {
        const j = JSON.parse(last) as OutcomeLine;
        if (j && j.v === 1 && typeof j.outcome === "string" && j.id === ref.id) return finish(j);
      } catch {
        // below
      }
      finish(skippedLine(parityDir, ref, "shadow-fault", Date.now() - started));
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------------------------------------------------------------

export interface WorkerOptions {
  agentDir: string;
  now?: () => Date;
  idleMs?: number;
  pollMs?: number;
  maxWaiting?: number;
  killMs?: number;
  /** Checks one record; default `spawnShadowOne`. */
  runOne?: (ref: RecordRef, tmpDir: string) => Promise<OutcomeLine>;
  sleep?: (ms: number) => Promise<void>;
  lock?: LockDeps;
  /** Lower the process priority (default true). */
  lowPriority?: boolean;
  /** Called with the lock once it is held (tests). */
  onLock?: (l: LockHandle) => void;
  /** Stop the loop (tests). */
  stop?: () => boolean;
  /** The heartbeat interval; the loop beats at least this often. */
  heartbeatMs?: number;
}

/** Lowest scheduling priority: nice 19 on POSIX (children inherit); on Windows libuv maps it to IDLE_PRIORITY_CLASS, which children inherit. */
export function lowerPriority(): void {
  try {
    os.setPriority(0, os.constants.priority.PRIORITY_LOW);
  } catch {
    // ignored: a lower priority is a courtesy
  }
}

/** A folder this old belongs to no live worker: the 60 s overlap of two owners plus the kill time is far shorter. */
export const SWEEP_AGE_MS = 10 * 60_000;

/** Removes the folders under `shadow/tmp/` that belong to no current lock and are older than `SWEEP_AGE_MS` (a crashed worker's sandboxes). */
export function sweepTmp(parityDir: string, token: string, nowMs: number = Date.now()): void {
  const root = path.join(shadowDir(parityDir), "tmp");
  let names: string[] = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return;
  }
  for (const n of names) {
    if (n === token) continue;
    try {
      if (nowMs - fs.statSync(path.join(root, n)).mtimeMs < SWEEP_AGE_MS) continue;
      fs.rmSync(path.join(root, n), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // a folder a dead worker left stays until the next sweep
    }
  }
}

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The worker. Returns the exit code: 0 for every normal end (switch off, lock held, idle, lock lost). */
export async function runWorker(o: WorkerOptions): Promise<number> {
  const now = o.now ?? ((): Date => new Date());
  const sleep = o.sleep ?? realSleep;
  const flag = recordFlag(o.agentDir, now());
  if (!flag.on) return 0;
  const parityDir = flag.dir;
  const shadow = shadowDir(parityDir);
  const got = acquireLock(shadow, o.lock);
  if (!got.ok) return 0;
  const lock = got.lock;
  o.onLock?.(lock);
  if (o.lowPriority !== false) lowerPriority();
  let owned = true;
  try {
    sweepTmp(parityDir, lock.token);
    const state = loadState(parityDir);
    const idleMs = o.idleMs ?? IDLE_MS;
    const pollMs = o.pollMs ?? POLL_MS;
    const beatEvery = o.heartbeatMs ?? HEARTBEAT_MS;
    const runOne = o.runOne ?? ((ref, tmp): Promise<OutcomeLine> => spawnShadowOne(parityDir, ref, tmp, o.killMs));
    let lastWork = Date.now();
    let lastBeat = 0;
    const beat = (): boolean => {
      if (Date.now() - lastBeat < beatEvery && lastBeat !== 0) return true;
      lastBeat = Date.now();
      return lock.heartbeat();
    };
    for (;;) {
      if (o.stop?.()) return 0;
      if (!beat()) {
        owned = false; // another worker owns the lock now: leave its directory alone
        return 0;
      }
      if (!recordFlag(o.agentDir, now()).on) return 0;
      const { items, ends } = scanQueue(parityDir, state);
      const { kept, skipped } = skipToNewest(items, ends, state, o.maxWaiting ?? MAX_WAITING, (it) => recordTime(parityDir, it.ref));
      if (skipped > 0) {
        appendSkipLine(parityDir, skipped, now());
        saveState(parityDir, state);
      }
      if (kept.length === 0) {
        if (Date.now() - lastWork >= idleMs) return 0;
        await sleep(pollMs);
        continue;
      }
      for (const item of kept) {
        if (o.stop?.()) return 0;
        if (!beat()) {
          owned = false;
          return 0;
        }
        if (!recordFlag(o.agentDir, now()).on) return 0;
        const tmpDir = path.join(shadow, "tmp", lock.token, item.ref.id);
        fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
        let line: OutcomeLine;
        try {
          line = await runOne(item.ref, tmpDir);
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
        appendOutcome(parityDir, line);
        state.cursors[item.key] = item.end;
        saveState(parityDir, state);
        lastWork = Date.now();
      }
    }
  } catch (e) {
    logHookError(parityDir, "shadow", `worker stopped: ${(e as Error).message}`);
    return 0;
  } finally {
    // An exit from the owner check leaves the directory: it is another worker's now.
    if (owned && currentToken(shadow) === lock.token) lock.release();
  }
}
