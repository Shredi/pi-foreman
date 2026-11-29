// The final idle compaction waits while the owner's script dialog is open (WarmSignals.scriptDialog, selfwarm.ts finalBusy); a hold or other dialog does not.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SelfWarm, settleGraceMs, type WarmReply, type WarmSignals } from "../selfwarm.ts";
import { Presence } from "../presence.ts";
import { CompactionGate } from "../compaction.ts";
import type { CachePolicy } from "../cachepolicy.ts";
import type { UsageLine } from "../usage.ts";

const MIN = 60_000;
const RATES = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 10 };
const HIT: WarmReply = { provider: "p", model: "m", usage: { input: 5, output: 1, cacheRead: 100_000, cacheWrite: 0 }, timestamp: 0 };
const NONE: WarmSignals = { strongA: null, turn: false, question: false, dialog: false, command: false };
const policy = (ttl: number, over: Partial<CachePolicy> = {}): CachePolicy => ({
  active: false, ttlSeconds: ttl, intervalSeconds: 0, windowMinutes: 0, effectiveWindowMinutes: 0, warmCompact: true, budgetShare: 0.5, keepaliveOwned: true, ...over,
});
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

interface Slot {
  fn: () => void;
  at: number;
  dead: boolean;
}
interface Opts {
  ttl?: number;
  policy?: Partial<CachePolicy>;
}

function make(o: Opts = {}) {
  const clock = { t: 10_000_000 };
  const slots: Slot[] = [];
  const timers = {
    set: (fn: () => void, ms: number) => {
      const s: Slot = { fn, at: clock.t + ms, dead: false };
      slots.push(s);
      return s;
    },
    clear: (h: unknown) => {
      if (h) (h as Slot).dead = true;
    },
  };
  const traces: Record<string, unknown>[] = [];
  const f = { sig: { ...NONE } as WarmSignals, queued: false, compacts: 0, replays: 0 };
  const presence = new Presence({
    now: () => clock.t,
    timers,
    config: () => ({ enabled: true, awayAfterMinutes: 11, command: null }),
    probe: async () => {
      return 0;
    },
    trace: (r) => void traces.push(r),
  });
  const gate = new CompactionGate();
  const sw = new SelfWarm({
    now: () => clock.t,
    timers,
    isChild: false,
    policy: () => policy(o.ttl ?? 300, o.policy),
    presence,
    signals: () => f.sig,
    queued: () => f.queued,
    rates: () => RATES,
    compact: () => {
      if (!gate.decideFinal("s", { tokens: 700_000, contextWindow: 1_000_000 })) return null;
      f.compacts += 1;
      return { point: 100_000, model: "p/m" };
    },
    contextTokens: () => 700_000,
    contextWindow: () => 1_000_000,
    trace: (r) => void traces.push(r),
    replayable: () => true,
    replay: async () => {
      f.replays += 1;
      return HIT;
    },
    record: () => ({ cost: { total: 0.05 } }) as UsageLine,
  });
  const advance = async (ms: number): Promise<void> => {
    const target = clock.t + ms;
    for (;;) {
      const due = slots.filter((s) => !s.dead && s.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.dead = true;
      clock.t = Math.max(clock.t, due.at);
      due.fn();
      await flush();
    }
    clock.t = target;
  };
  const request = (): void => {
    sw.capture([{ role: "system", content: "sys" }, { role: "user", content: "hi" }]);
    sw.noteRequest(100_000);
  };
  const open = (): void => {
    request();
    sw.start();
  };
  const ev = (event: string) => traces.filter((r) => r.event === event);
  return { sw, f, clock, traces, advance, open, request, ev, gate };
}


test("a script dialog open at the final check: no compaction; with only a dialog (a hold) set: compaction", async () => {
  const open = make({ ttl: 300, policy: { budgetShare: 0.01 } });
  open.open();
  open.f.sig = { ...NONE, scriptDialog: true };
  await open.advance(settleGraceMs(300) + 1000);
  assert.equal(open.f.compacts, 0, "the script dialog keeps the final compaction off");
  const hold = make({ ttl: 300 });
  hold.open();
  hold.f.sig = { ...NONE, dialog: true };
  await hold.advance(60 * MIN);
  assert.equal(hold.f.compacts, 1, "a hold or another dialog does not change finalBusy");
  const absent = make({ ttl: 300 });
  absent.open();
  absent.f.sig = { ...NONE };
  await absent.advance(60 * MIN);
  assert.equal(absent.f.compacts, 1, "an absent scriptDialog counts as false");
});
