// Active-time limit of a builder or reviewer child: the run limit counts the time since the child started minus the time it
// waited in the shared test queue. The test wrapper (scripts/foreman_test_run.mjs) writes one marker per queued run to
// $FOREMAN_OUT/test-queue/<id>.json {id, pid, enqueued, acquired, ended} (ms epoch, null while open).
import * as nodeFs from "node:fs";
import * as path from "node:path";

/** A marker not touched for this long (and not closed) is a dead wait: it counts up to its last touch only. */
export const MARKER_FRESH_MS = 90_000;
/** The marker scan is cached this long. */
export const SCAN_CACHE_MS = 10_000;

export interface QueueFs {
  readdirSync(dir: string): string[];
  readFileSync(file: string, enc: "utf8"): string;
  statSync(file: string): { mtimeMs: number };
}

/** Milliseconds the child spent in the test queue: the union of its waits (overlapping waits count once). */
export function queueWaitMs(outDir: string, now: number, fs: QueueFs = nodeFs): number {
  const dir = path.join(outDir, "test-queue");
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  const spans: [number, number][] = [];
  for (const name of names) {
    if (!name.endsWith(".json") || name.startsWith(".")) continue;
    try {
      const file = path.join(dir, name);
      const m = JSON.parse(fs.readFileSync(file, "utf8")) as { enqueued?: unknown; acquired?: unknown; ended?: unknown };
      if (typeof m.enqueued !== "number") continue;
      const mtime = fs.statSync(file).mtimeMs;
      const end = typeof m.acquired === "number" ? m.acquired : typeof m.ended === "number" ? m.ended : now - mtime <= MARKER_FRESH_MS ? now : mtime;
      if (end > m.enqueued) spans.push([m.enqueued, end]);
    } catch {
      // an unreadable marker counts nothing
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let cur: [number, number] | undefined;
  for (const sp of spans) {
    if (cur && sp[0] <= cur[1]) cur[1] = Math.max(cur[1], sp[1]);
    else {
      if (cur) total += cur[1] - cur[0];
      cur = [sp[0], sp[1]];
    }
  }
  if (cur) total += cur[1] - cur[0];
  return total;
}

export interface ActiveLimitTrace extends Record<string, unknown> {
  event: "active_limit_reached";
  limit_ms: number;
  active_ms: number;
  queue_wait_ms: number;
}

export interface ActiveLimitState {
  over: boolean;
  activeMs: number;
}

/** Active time = elapsed since `startMs` minus the queue wait; over when it passes `limitMs`. */
export function activeLimitCheck(startMs: number, limitMs: number, waitMs: number, now: number): ActiveLimitState {
  const activeMs = Math.max(0, now - startMs - waitMs);
  return { over: activeMs > limitMs, activeMs };
}

const min = (ms: number): number => Math.round(ms / 60_000);

/** The refusal text of a child past its active-time limit. */
export function activeLimitNotice(limitMs: number, activeMs: number, waitMs: number): string {
  return `pi-foreman: time limit of ${min(limitMs)} min reached: active ${min(activeMs)} min (queue wait ${min(waitMs)} min not counted); stop now and end your turn.`;
}

/** The child's check: caches the marker scan, reports the trace once. */
export function activeLimiter(opts: { out: string; limitMs: number; startMs: number; now?: () => number; fs?: QueueFs}): (trace?: (r: ActiveLimitTrace) => void) => string | undefined {
  const now = opts.now ?? Date.now;
  let scanned = -Infinity;
  let wait = 0;
  let traced = false;
  return (trace) => {
    const t = now();
    if (t - scanned >= SCAN_CACHE_MS) {
      wait = queueWaitMs(opts.out, t, opts.fs);
      scanned = t;
    }
    const st = activeLimitCheck(opts.startMs, opts.limitMs, wait, t);
    if (!st.over) return undefined;
    if (!traced) {
      traced = true;
      trace?.({ event: "active_limit_reached", limit_ms: opts.limitMs, active_ms: st.activeMs, queue_wait_ms: wait });
    }
    return activeLimitNotice(opts.limitMs, st.activeMs, wait);
  };
}
