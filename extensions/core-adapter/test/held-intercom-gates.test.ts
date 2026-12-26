// Condition 7 of the held intercom messages: at agent_before_settle with an unread intercom message and `canContinue`, the ledger hold and the
// finish gate wait one turn; their two counters stay unspent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { world } from "./_r46world.ts";
import { intercomMessage } from "./_heldrig.ts";

const OPEN = "# Ledger: x\nTier: standard\n\n- [ ] 1. item\n- [ ] V. fresh-eyes verification passed\n";
type R = { continue?: boolean; entries?: { customType?: string }[] } | undefined;
const types = (r: R) => (r?.entries ?? []).map((e) => e.customType);
const message = () => {
  const m = intercomMessage("hello", "m1");
  m.details.from.id = "someone"; // not the parent: its message opens no pause window
  return m;
};

async function rig(t: Parameters<typeof world>[0]) {
  const w = world(t, { ceremony: { default: "standard" }, parent: true });
  const a = await w.adapter();
  await a.writeLedger(OPEN);
  await a.ownerPrompt();
  const b = await a.agentLaunch("builder", "build it");
  assert.equal(b.blocked, null);
  a.endRunAs(b.id, "builder", "done", undefined, "built");
  await new Promise((r) => setTimeout(r, 50));
  const settle = async (context?: { canContinue: boolean; contextMessages?: unknown[]; pendingMessages?: unknown[] }): Promise<R> =>
    (await a.fire("agent_before_settle", { outcome: "completed", entries: [], ...(context ? { context: { contextMessages: [], pendingMessages: [], ...context } } : {}) })) as R;
  const count = async (event: string) => (await w.traceEvents()).filter((e) => e.event === event).length;
  /** The ledger hold, two finish refusals, then the settle passes: nothing was spent before. */
  const allGates = async () => {
    assert.deepEqual(types(await settle()), ["pi-foreman-stop-gate"]);
    assert.deepEqual(types(await settle()), ["pi-foreman-ceremony-gate"]);
    assert.deepEqual(types(await settle()), ["pi-foreman-ceremony-gate"]);
    assert.deepEqual(types(await settle()), ["pi-foreman-ceremony-incomplete"]);
  };
  return { a, settle, count, allGates };
}

for (const [name, context] of [
  ["after the last assistant message", { contextMessages: [{ role: "assistant" }, message()] }],
  ["pending, not in the branch yet", { pendingMessages: [message()] }],
] as const) {
  test(`7: an unread message (${name}) takes the settle; the gates run at the next one with their counters unspent`, async (t) => {
    const r = await rig(t);
    for (let i = 0; i < 3; i++) assert.deepEqual(await r.settle({ canContinue: true, contextMessages: [], pendingMessages: [], ...(context as object) } as never), { continue: true });
    assert.equal(await r.count("stop_hold"), 0);
    assert.equal(await r.count("finish_refused"), 0);
    await r.allGates();
  });
}

test("7: without canContinue, or with the message already answered, the gates run at once", async (t) => {
  const r = await rig(t);
  assert.deepEqual(types(await r.settle({ canContinue: false, contextMessages: [message()] })), ["pi-foreman-stop-gate"]);
  assert.deepEqual(types(await r.settle({ canContinue: true, contextMessages: [message(), { role: "assistant" }] })), ["pi-foreman-ceremony-gate"]);
});

test("7: a pending message is handled in the extra turn, and the gates run at its settle", async (t) => {
  const r = await rig(t);
  const m = message();
  assert.deepEqual(await r.settle({ canContinue: true, pendingMessages: [m] }), { continue: true });
  await r.a.fire("agent_start", {});
  await r.a.fire("turn_start", {});
  await r.a.fire("message_end", { message: m });
  await r.a.fire("agent_end", {});
  assert.equal((await r.count("turn")), 1);
  await r.allGates();
});
