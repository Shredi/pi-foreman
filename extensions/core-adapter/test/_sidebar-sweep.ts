// D292 request-timing sweep on the fake clock: one idle session per request timing, every bound checked for ANY timing.
// Single request() at every 0.1 s from 15 to 32 s; pairs (first at 24..30 s, second 4.0..5.3 s later), 0.1 s step.
import { TTL_MS, REPUSH_MS, REFRESH_MS, FRESH_SLACK_MS } from "../sidebarlive.ts";
import { replay } from "./_sidebar-replay.ts";

type Ctor = Parameters<typeof replay>[0];

export interface SweepMax {
  /** Sessions (= request timings) replayed. */
  runs: number;
  /** Largest delay from a disk change to the report that carried it, over the change times. */
  lag: number;
  gap: number;
  stamp: number;
  spawns: number;
  /** Largest allowed spawns (per session: 80 s / TTL, rounded up, plus one per request). */
  spawnsAllowed: number;
  /** First failure text, or null. */
  failure: string | null;
}

const range = (from: number, to: number): number[] => {
  const out: number[] = [];
  for (let x = Math.round(from * 10); x <= Math.round(to * 10); x++) out.push(x / 10);
  return out;
};

export const SINGLE: number[][] = range(15, 32).map((t) => [t]);
export const PAIRS: number[][] = range(24, 30).flatMap((a) => range(4.0, 5.3).map((d) => [a, Math.round((a + d) * 10) / 10]));

export async function sweep(SidebarLive: Ctor, o: { pythonMs: number; jitterMs: number; timings: number[][]; diskChangeAt: number }): Promise<SweepMax> {
  const seconds = 80;
  const { counts } = await replay(SidebarLive, { sessions: o.timings.length, working: 0, seconds, stepMs: 100, pythonMs: o.pythonMs, jitterMs: o.jitterMs, diskChangeAt: o.diskChangeAt, requestsBySession: (i) => o.timings[i]! });
  const run = o.pythonMs + o.jitterMs;
  const worst = (xs: number[]): number => Math.max(...xs.slice(1).map((t, k) => t - xs[k]!));
  const m: SweepMax = { runs: counts.length, lag: 0, gap: 0, stamp: 0, spawns: 0, spawnsAllowed: 0, failure: null };
  for (const [i, c] of counts.entries()) {
    const at = c.diskSeen.get("changedAt");
    const seen = c.diskSeen.get("d1");
    const lag = seen === undefined || at === undefined ? Infinity : seen - at;
    const gap = worst(c.at);
    const stamp = worst(c.stampAt);
    const allowed = Math.ceil(seconds / (TTL_MS / 1000)) + o.timings[i]!.length;
    m.lag = Math.max(m.lag, lag);
    m.gap = Math.max(m.gap, gap);
    m.stamp = Math.max(m.stamp, stamp);
    m.spawns = Math.max(m.spawns, c.spawns);
    m.spawnsAllowed = Math.max(m.spawnsAllowed, allowed);
    const why = (what: string): string => `requests ${o.timings[i]!.join("+")} s, Python ${o.pythonMs}+${o.jitterMs} ms, disk change ${o.diskChangeAt} s: ${what}`;
    if (lag > TTL_MS + run + 100) m.failure ??= why(`disk lag ${lag} ms`);
    if (gap > REPUSH_MS + FRESH_SLACK_MS + run || gap >= TTL_MS) m.failure ??= why(`report gap ${gap} ms`);
    if (stamp > REFRESH_MS + FRESH_SLACK_MS) m.failure ??= why(`stamp gap ${stamp} ms`);
    if (c.spawns > allowed) m.failure ??= why(`${c.spawns} spawns (allowed ${allowed})`);
  }
  return m;
}
