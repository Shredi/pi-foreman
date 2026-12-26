// Condition 3 of the held intercom messages: after Escape the message is handled at agent_settled, in the adapter's real handler order, and a
// wake queued in the same event runs before the close turn (`settleTurnQueued` and its release timer, heldintercom.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { CLOSE_START_DEADLINE_MS, registerClose } from "../close.ts";
import { closeMsg, heldRig, intercomMessage, PROMPT, resultMsg, type Held } from "./_heldrig.ts";

const refused = (h: Held) => h.closes().includes("refused");
/** The wake's run comes first, then exactly one close turn, no refusal. */
async function wakeFirst(h: Held): Promise<void> {
  assert.equal(h.prompts(), 0, "the close waits behind the queued turn");
  assert.deepEqual(h.closes(), ["accepted"]);
  await h.nextRun(h.sent.at(-1)!);
  assert.equal(h.prompts(), 1, "the settle of the wake's run starts the close turn");
  assert.deepEqual(h.closes(), ["accepted", "turn"]);
  await h.nextRun({ content: PROMPT });
  assert.equal(h.prompts(), 1);
  assert.equal(refused(h), false);
  assert.equal(h.shutdowns.length, 1);
}
/** Escape during a run, with these messages held. */
async function escaped(h: Held, ...messages: ReturnType<typeof closeMsg>[]): Promise<void> {
  h.persist("assistant");
  for (const m of messages) h.arrive(m);
  await h.settle(true);
}

test("3: after Escape a foreman:close closes the session and is not refused in the same event", async (t) => {
  const h = await heldRig(t);
  await h.run();
  await escaped(h, closeMsg());
  assert.deepEqual(h.closes(), ["accepted", "turn"]);
  assert.equal(h.prompts(), 1);
  await h.nextRun({ content: PROMPT });
  assert.equal(refused(h), false);
  assert.equal(h.shutdowns.length, 1);
});

test("3: after Escape any other message is recorded and starts no turn", async (t) => {
  const h = await heldRig(t);
  await h.run();
  await escaped(h, resultMsg());
  assert.equal(h.results(), 1);
  assert.deepEqual(h.sent, []);
});

test("3: after Escape a matching wait ends with one wake, although agent_before_settle had set the run flag", async (t) => {
  const h = await heldRig(t);
  await h.wait({ action: "start", kind: "child", label: "job", note: "n" });
  await h.run();
  await h.r.fire("agent_end", {});
  await h.beforeSettle("error", { canContinue: true, contextMessages: [intercomMessage("hello", "h1")] }); // the extra turn is aborted before it starts
  h.arrive(resultMsg());
  h.state.idle = true;
  await h.r.fire("agent_settled", { aborted: true });
  await h.flush();
  assert.equal(h.wakes().length, 1);
  assert.deepEqual(h.wakes()[0].opts, { triggerTurn: true });
  assert.match(h.wakes()[0].content, /child job: result/);
  assert.equal(h.quiet().length, 0);
});

test("3: another active wait with an open batch window: the outcome comes when the window closes", async (t) => {
  const h = await heldRig(t, { config: { wait: { batchWindowSeconds: 30 } } });
  await h.wait({ action: "start", kind: "child", label: "job", note: "n" });
  await h.wait({ action: "start", kind: "child", label: "other", note: "n" });
  await h.wait({ action: "start", kind: "child", label: "third", note: "n" });
  await h.run();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  h.endOther(); // opens the window; its own outcome is held for the settle
  await escaped(h, resultMsg());
  assert.equal(h.wakes().length, 1);
  assert.doesNotMatch(h.wakes()[0].content, /child job/);
  t.mock.timers.tick(30_000);
  await h.flush();
  assert.equal(h.wakes().length, 2);
  assert.match(h.wakes()[1].content, /child job: result/);
});

// ---- a wake queued first in the same agent_settled

test("3: a held wait outcome goes out first, then one close turn", async (t) => {
  const h = await heldRig(t);
  await h.wait({ action: "start", kind: "child", label: "other", note: "n" });
  await h.run();
  h.endOther();
  assert.equal(h.wakes().length, 0, "held during the run");
  await escaped(h, closeMsg());
  assert.equal(h.wakes().length, 1);
  await wakeFirst(h);
});

test("3: a queued brief wake goes out first (a settle that was not aborted), then one close turn", async (t) => {
  const h = await heldRig(t, { briefWake: true });
  await h.run();
  h.queueBrief();
  h.persist("assistant");
  h.arrive(closeMsg());
  await h.settle();
  assert.match(h.sent.at(-1)!.content, /^Brief from opener-1/);
  await wakeFirst(h);
});

test("3: an older held message that ends a child wait wakes first, then one close turn", async (t) => {
  const h = await heldRig(t);
  await h.wait({ action: "start", kind: "child", label: "job", note: "n" });
  await h.run();
  await escaped(h, resultMsg(), closeMsg());
  assert.equal(h.wakes().length, 1);
  await wakeFirst(h);
});

test("3: a close already waiting for idle stays there when the settle sends a wake", async (t) => {
  const h = await heldRig(t);
  await h.wait({ action: "start", kind: "child", label: "other", note: "n" });
  await h.run();
  h.endOther();
  h.arrive(closeMsg());
  await h.turnStart();
  assert.deepEqual(h.closes(), ["accepted"], "waits for idle");
  await h.settle();
  assert.equal(h.wakes().length, 1);
  await wakeFirst(h);
});

test("3: a started close turn that finishes while a brief wake is queued ends as today", async (t) => {
  const h = await heldRig(t, { briefWake: true });
  await h.run();
  await escaped(h, closeMsg());
  h.queueBrief();
  await h.nextRun({ content: PROMPT });
  assert.match(h.sent.at(-1)!.content, /^Brief from opener-1/);
  assert.equal(refused(h), false);
  assert.equal(h.shutdowns.length, 1);
});

test("3: the release of a queued turn does nothing to a close turn that has not replied yet", async () => {
  const handlers = new Map<string, (e: unknown, c: unknown) => Promise<unknown>>();
  const log: string[] = [];
  const prompts: string[] = [];
  const close = registerClose({ on: (n: string, f: never) => void handlers.set(n, f), sendUserMessage: (m: string) => void prompts.push(m), events: { emit: () => undefined, on: () => () => undefined } } as never, {
    platform: process.platform, activeWaits: () => [], activeRuns: () => 0,
    session: async () => ({ id: "s1", isChild: false, cwd: process.cwd(), config: () => ({}), trace: (x) => void log.push(String(x.decision)), markCause: () => undefined, runSync: async () => ({ text: "", ok: true }), retro: async () => "" }),
  });
  const ctx = { hasUI: true, isIdle: () => true, shutdown: () => undefined, ui: { notify: () => undefined }, sessionManager: { getSessionId: () => "s1", getBranch: () => [] } } as never;
  await close.command(".workflow/r.md", ctx);
  assert.deepEqual([log, prompts], [["accepted", "turn"], [PROMPT]]);
  close.resume("s1");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(log, ["accepted", "turn"], "no refusal");
  assert.equal(close.closing("s1"), true);
  await handlers.get("session_shutdown")!({}, ctx);
});

// ---- the release timer: a queued wake that starts no run

/** A close behind a wake, with setTimeout mocked before the settle that arms the timer. */
async function behindWake(t: Parameters<typeof heldRig>[0] & { mock: { timers: { enable(o: { apis: ["setTimeout"] }): void; tick(ms: number): void } } }): Promise<{ h: Held; tick: () => Promise<void> }> {
  const h = await heldRig(t);
  await h.wait({ action: "start", kind: "child", label: "job", note: "n" });
  await h.run();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await escaped(h, resultMsg(), closeMsg());
  assert.equal(h.wakes().length, 1);
  assert.equal(h.prompts(), 0);
  return { h, tick: async () => (t.mock.timers.tick(CLOSE_START_DEADLINE_MS), h.flush()) };
}

test("3: a queued wake that starts no run: the timer starts the close turn, once", async (t) => {
  const { h, tick } = await behindWake(t);
  await tick();
  assert.equal(h.prompts(), 1);
  assert.deepEqual(h.closes(), ["accepted", "turn"]);
});

test("3: the wake's agent_start clears the timer: nothing fires later", async (t) => {
  const { h, tick } = await behindWake(t);
  h.state.idle = false;
  await h.r.fire("agent_start", {});
  h.state.idle = true; // no settle: only the timer could start the close here
  await tick();
  await tick();
  assert.equal(h.prompts(), 0);
  assert.deepEqual(h.closes(), ["accepted"]);
});

test("3: the timer fires during a compaction: it is armed again and the close turn starts after it", async (t) => {
  const { h, tick } = await behindWake(t);
  h.state.idle = false;
  await tick();
  assert.equal(h.prompts(), 0);
  h.state.idle = true;
  await tick();
  assert.equal(h.prompts(), 1);
  assert.equal(refused(h), false);
});

for (const event of ["session_start", "session_shutdown"]) {
  test(`3: ${event} clears the timer`, async (t) => {
    const { h, tick } = await behindWake(t);
    await h.r.fire(event, { reason: "new" });
    await tick();
    assert.equal(h.prompts(), 0);
  });
}
