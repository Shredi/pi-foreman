// A fake-clock replay of many sessions on the SidebarLive publisher (D292): counts `pane.report_metadata` calls and Python spawns per session.
// The clock, the timers and Date come from node:test's mock timers, so 60 s of 50 sessions run in milliseconds.
import { mock } from "node:test";
import type { SidebarDeps, Tokens } from "../sidebarlive.ts";

export interface Counts {
  reports: number;
  spawns: number;
  /** Times at which a report carried each value of the `disk` token. */
  diskSeen: Map<string, number>;
  /** Times of every report. */
  at: number[];
  /** Times of every stamp write. */
  stampAt: number[];
  /** Most Python runs of this session in flight at once (`push` started, `done` not yet called). */
  maxRunning: number;
}

type Ctor = new (d: SidebarDeps) => { start(): void; request(): void; stop(): void };

export interface ReplayOpts {
  sessions?: number;
  working?: number;
  seconds?: number;
  /** At this second the disk the Python push reads changes for every session (no LiveState event: nothing calls request). */
  diskChangeAt?: number;
  stepMs?: number;
  /** Python run time per spawn (default 20 ms). */
  pythonMs?: number;
  /** Extra delay (0..jitterMs, deterministic) added to the Python run time of each spawn. */
  jitterMs?: number;
  /** Per spawn (1-based): overrides the Python run time and, with `out`, its output (a hang that ends empty at the timeout, or garbage) instead of the good answer. */
  pythonAt?: (spawn: number) => { ms: number; out?: string } | undefined;
  /** At these seconds every session gets one `request()` (a LiveState event), off the timer's phase. */
  requestAt?: number[];
  /** Per session: the seconds at which that session alone gets a `request()` (a sweep runs many request timings in one replay). */
  requestsBySession?: (i: number) => number[];
}

const flush = () => new Promise<void>((r) => setImmediate(r));

export async function replay(SidebarLive: Ctor, o: ReplayOpts = {}): Promise<{ counts: Counts[]; seconds: number }> {
  const n = o.sessions ?? 50;
  const working = o.working ?? 3;
  const seconds = o.seconds ?? 60;
  const step = o.stepMs ?? 50;
  mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000_000 });
  const counts: Counts[] = [];
  const live: { stop(): void; request(): void }[] = [];
  let disk = "d0";
  try {
    for (let i = 0; i < n; i++) {
      const c: Counts = { reports: 0, spawns: 0, diskSeen: new Map(), at: [], stampAt: [], maxRunning: 0 };
      counts.push(c);
      const isWorking = i < working;
      let running = 0;
      const s = new SidebarLive({
        pane: `w1:p${i}`,
        sessionId: `s${i}`,
        agentDir: "/a",
        symbols: "unicode",
        push: (args, done0) => {
          if (args.includes("--final")) return done0();
          c.spawns++;
          running++;
          c.maxRunning = Math.max(c.maxRunning, running);
          const done = (out?: string) => {
            running--;
            done0(out);
          };
          const d = disk; // Python reads the disk when it starts
          const run = (o.pythonMs ?? 20) + ((c.spawns * 7919 + i * 31) % 100) / 100 * (o.jitterMs ?? 0);
          const over = o.pythonAt?.(c.spawns);
          if (over) return void setTimeout(() => done(over.out), over.ms);
          setTimeout(() => done(JSON.stringify({ tokens: { fm_hd: isWorking ? "⠋ job" : "⏸ job", fm_meta: d }, fm_hd_tpl: isWorking ? "{spin} job" : null, stamp: `/s/${i}.stamp`, pane: `w1:p${i}` })), run);
        },
        report: async (tokens: Tokens) => {
          c.reports++;
          c.at.push(Date.now());
          if (typeof tokens.fm_meta === "string" && !c.diskSeen.has(tokens.fm_meta)) c.diskSeen.set(tokens.fm_meta, Date.now());
        },
        writeStamp: () => {
          c.stampAt.push(Date.now());
        },
        flush: () => {},
        finish: () => {},
      });
      live.push(s);
      s.start();
    }
    let changed = false;
    const reqs = [...(o.requestAt ?? [])].sort((a, b) => a - b);
    const own = live.map((_, i) => (o.requestsBySession?.(i) ?? []).map((x) => x * 1000).sort((a, b) => a - b));
    const ownAt = own.map(() => 0);
    const end = seconds * 1000 - 1; // the window is [0, seconds): a timer due at exactly `seconds` s is the next window's
    for (let t = 0; t < end; t += step) {
      if (o.diskChangeAt !== undefined && !changed && t >= o.diskChangeAt * 1000) {
        changed = true;
        disk = "d1";
        for (const c of counts) c.diskSeen.set("changedAt", Date.now());
      }
      while (reqs.length && t >= reqs[0]! * 1000) {
        reqs.shift();
        for (const s of live as { request(): void }[]) s.request();
      }
      for (let i = 0; i < own.length; i++) {
        while (ownAt[i]! < own[i]!.length && t >= own[i]![ownAt[i]!]!) {
          ownAt[i]!++;
          live[i]!.request();
        }
      }
      mock.timers.tick(Math.min(step, end - t));
      await flush();
    }
    return { counts, seconds };
  } finally {
    for (const s of live) s.stop();
    mock.timers.reset();
  }
}
