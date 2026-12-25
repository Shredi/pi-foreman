// registerHeldIntercom on its own: the child guard and the shutdown of the release timer. In the full adapter a second guard further down hides both
// (every consumer checks for a child, and a shutdown drops the close flow), so held-intercom*.test.ts cannot see them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { HandledIntercom, SettleTurn, registerHeldIntercom, type HeldSession } from "../heldintercom.ts";
import { CustomSeen } from "../idlecustom.ts";

const entry = { type: "custom_message", customType: "intercom_message", content: "x", details: { from: { id: "p" }, message: { id: "m1", content: { text: "x" } } } };

function rig(isChild: boolean) {
  const handlers = new Map<string, (e: unknown, c: unknown) => Promise<void>>();
  const calls: string[] = [];
  const s: HeldSession = {
    isChild, inRun: true, turn: {}, customSeen: new CustomSeen(), handledIntercom: new HandledIntercom(),
    settleTurn: new SettleTurn({ ms: 1000, isIdle: () => true, released: () => void calls.push("released") }),
  };
  const ctx = { sessionManager: { getBranch: () => [entry] } } as never;
  const scan = registerHeldIntercom({ on: (n: string, f: never) => void handlers.set(n, f) } as never, {
    session: () => s, sessions: () => [s], custom: () => void calls.push("custom"),
    inbound: [async () => void calls.push("session"), async () => void calls.push("close")],
  });
  return { s, calls, scan: () => scan(s, ctx), fire: (n: string) => handlers.get(n)!({}, ctx) };
}

test("6: in a subagent child no consumer is called at any of the three points; in a foreman each one is, the close last", async () => {
  for (const point of ["turn_start", "agent_before_settle", "agent_settled"]) {
    for (const isChild of [true, false]) {
      const r = rig(isChild);
      await (point === "agent_before_settle" ? r.scan() : r.fire(point));
      assert.deepEqual(r.calls, isChild ? [] : ["custom", "session", "close"], `${point}, child ${isChild}`);
    }
  }
});

test("3: session_shutdown clears the release timer; without it the timer fires", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const shutdown of [true, false]) {
    const r = rig(false);
    r.s.settleTurn.begin();
    r.s.settleTurn.sent();
    if (shutdown) await r.fire("session_shutdown");
    assert.equal(r.s.settleTurn.queued, !shutdown);
    t.mock.timers.tick(1000);
    assert.deepEqual(r.calls, shutdown ? [] : ["released"]);
  }
});
