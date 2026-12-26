// An intercom message that arrives during a run (pi-intercom 0.20: `triggerTurn: false`, no extension message_end) is found in the session
// branch and handled once by the adapter, session.ts and close.ts (heldintercom.ts). Numbers are the conditions of the plan.
import { test } from "node:test";
import assert from "node:assert/strict";
import { IDENTITY_ENTRY } from "../identity.ts";
import { closeMsg, heldRig, intercomMessage, resultMsg, type Held, type Msg } from "./_heldrig.ts";

const CUSTOM_ENTRY = { customType: "subagent-notify" };

/** Each consumer handled its message once: the adapter's pause window sits at `edits`, one result notice, one accepted close and no refusal. */
async function once(h: Held, edits: number): Promise<void> {
  assert.equal((await h.window()).at, edits, "the adapter");
  assert.equal(h.results(), 1, "session.ts");
  assert.deepEqual(h.closes().filter((d) => d === "accepted" || d === "refused"), ["accepted"], "close.ts");
}
async function none(h: Held): Promise<void> {
  assert.equal(h.results(), 0, "session.ts");
  assert.deepEqual(h.closes(), [], "close.ts");
}
/** A later held message is still handled: the negative cases do not pass because the scan is missing. */
async function control(h: Held): Promise<void> {
  h.persist("toolResult");
  h.arrive(resultMsg("control"));
  await h.turnStart();
  assert.equal(h.results(), 1, "control: a held message is handled");
}

test("1: a message held during a run reaches all three consumers at the next turn_start", async (t) => {
  const h = await heldRig(t);
  await h.run();
  await h.edit();
  h.arrive(resultMsg());
  h.arrive(closeMsg());
  await h.turnStart();
  await once(h, 1);
  assert.equal(h.prompts(), 0, "the close waits for the end of the run");
  await h.settle();
  assert.equal(h.prompts(), 1);
});

for (const outcome of ["completed", "error"] as const) {
  test(`2: a message of the last turn is handled at agent_before_settle (${outcome}); a matching wait ends with the quiet line`, async (t) => {
    const h = await heldRig(t);
    await h.wait({ action: "start", kind: "child", label: "job", note: "n" });
    await h.run();
    await h.edit();
    await h.r.fire("agent_end", {});
    h.arrive(resultMsg());
    h.arrive(closeMsg());
    const res = await h.beforeSettle(outcome, { canContinue: true, contextMessages: [{ role: "assistant" }, resultMsg(), closeMsg()] });
    assert.deepEqual(res, outcome === "completed" ? { continue: true } : undefined, "an error run is continued by pi-intercom");
    assert.equal(h.quiet().length, 1);
    assert.deepEqual(h.quiet()[0].opts, { triggerTurn: false });
    assert.equal(h.wakes().length, 0);
    await h.r.fire("agent_start", {});
    await h.turnStart();
    await h.settle();
    assert.equal(h.wakes().length, 0, "no wake at the settle either");
    await once(h, 1);
  });
}

// ---- 4: exactly once per consumer, one test per pair of paths

test("4: message_end, then the scan", async (t) => {
  const h = await heldRig(t);
  await h.run();
  await h.edit();
  await h.messageEnd(resultMsg());
  await h.messageEnd(closeMsg());
  await h.edit();
  await h.turnStart();
  await once(h, 1);
  await control2(h);
});

test("4: before_agent_start and message_end, then the scan", async (t) => {
  const h = await heldRig(t);
  await h.edit();
  await h.beforeStart(resultMsg());
  h.state.idle = false;
  await h.r.fire("agent_start", {});
  await h.turnStart();
  assert.equal(h.results(), 0, "the starting message is left to its message_end");
  await h.messageEnd(resultMsg());
  await h.edit();
  await h.turnStart();
  assert.equal((await h.window()).at, 1);
  assert.equal(h.results(), 1);
  await control2(h);
});

test("4: the input catch-up, then the scan: the message keeps its partial handling", async (t) => {
  const h = await heldRig(t);
  h.arrive(closeMsg());
  await h.r.ownerPrompt();
  await h.turnStart();
  await none(h);
  await control(h);
});

test("4: the catch-up of a custom message_end, then the scan", async (t) => {
  const h = await heldRig(t);
  h.arrive(closeMsg());
  await h.r.fire("message_end", { message: { role: "custom", ...CUSTOM_ENTRY, content: "x" } });
  await h.turnStart();
  await none(h);
  await control(h);
});

test("4: the scan at two hooks, and the catch-up after it", async (t) => {
  const h = await heldRig(t);
  await h.run();
  await h.edit();
  h.arrive(resultMsg());
  h.arrive(closeMsg());
  await h.turnStart();
  await h.edit();
  await h.beforeSettle("completed", { canContinue: true, contextMessages: [resultMsg(), closeMsg()] });
  await h.turnStart();
  await h.settle(true);
  await once(h, 1);
  await h.r.fire("message_end", { message: { role: "custom", ...CUSTOM_ENTRY, content: "x" } });
  await once(h, 1);
});

test("4: two messages of equal text and different ids are both handled", async (t) => {
  const h = await heldRig(t);
  await h.run();
  h.arrive(resultMsg("a"));
  h.arrive(resultMsg("b"));
  await h.turnStart();
  assert.equal(h.results(), 2);
});

for (const id of [undefined, ""]) {
  test(`4: an entry with ${id === undefined ? "no" : "an empty"} id is left to today's paths`, async (t) => {
    const h = await heldRig(t);
    await h.run();
    h.arrive(intercomMessage("foreman:close .workflow/r.md", id));
    await h.turnStart();
    await none(h);
    await control(h);
  });
}

/** `control` for a case that already counted one result. */
async function control2(h: Held): Promise<void> {
  h.persist("toolResult");
  h.arrive(resultMsg("control"));
  await h.turnStart();
  assert.equal(h.results(), 2, "control: a held message is handled");
}

// ---- 5: what the branch already holds is never handled again

for (const reason of ["startup", "resume", "reload", "fork"]) {
  test(`5: session_start (${reason}) marks an old trailing foreman:close`, async (t) => {
    const h = await heldRig(t);
    h.arrive(closeMsg());
    await h.r.fire("session_start", { reason });
    await h.turnStart();
    await none(h);
    await control(h);
  });
}

test("5: session_tree marks an old trailing foreman:close", async (t) => {
  const h = await heldRig(t);
  h.arrive(closeMsg());
  await h.r.fire("session_tree", {});
  await h.turnStart();
  await none(h);
  await control(h);
});

test("5: a foreman:close that arrives while session_start still runs is handled; one from before it is not", async (t) => {
  const h = await heldRig(t, { briefWake: true });
  process.env.PI_INTERCOM_STABLE_ID = "held-child"; // the rig restores it; with it and the handoff dir the start appends the session's identity, after an await that follows the marking
  h.arrive(closeMsg("old"));
  let arrived = 0;
  h.appended.push = (e) => {
    if (e.type === IDENTITY_ENTRY && ++arrived === 1) h.arrive(closeMsg("new"));
    return Array.prototype.push.call(h.appended, e);
  };
  await h.r.fire("session_start", { reason: "reload" });
  assert.equal(arrived, 1, "the start reached the point of the arrival");
  await h.turnStart();
  assert.deepEqual(h.closes(), ["accepted", "turn"]);
});

// ---- 6, 8, 9: what the scan leaves alone

test("6: a subagent child session does nothing at any of the three points", async (t) => {
  const h = await heldRig(t, { child: true });
  await h.run();
  h.arrive(resultMsg());
  h.arrive(closeMsg());
  await h.turnStart();
  const res = await h.beforeSettle("completed", { canContinue: true, contextMessages: [closeMsg()] });
  assert.equal(res?.continue, undefined);
  await h.settle();
  await none(h);
  assert.deepEqual(h.sent, []);
});

test("8: another custom type with the same details is not scanned", async (t) => {
  const h = await heldRig(t);
  await h.run();
  h.arrive(intercomMessage("foreman:close .workflow/r.md", "x1", "other_message"));
  await h.turnStart();
  await none(h);
  await control(h);
});

test("9: an idle arrival that started no run keeps today's handling with the next run", async (t) => {
  const h = await heldRig(t);
  h.arrive(closeMsg());
  h.arrive(resultMsg("idle"));
  await h.beforeStart(CUSTOM_ENTRY); // a triggered run: no `input`, so only before_agent_start sees the idle arrival
  h.state.idle = false;
  await h.r.fire("agent_start", {});
  await h.turnStart();
  await none(h);
  await control(h);
  assert.deepEqual(h.closes(), []);
});

test("9: the control of the idle case: a message that arrives while the run starts is handled at its first turn_start", async (t) => {
  const h = await heldRig(t);
  await h.beforeStart();
  h.arrive(resultMsg() satisfies Msg);
  h.state.idle = false;
  await h.r.fire("agent_start", {});
  await h.turnStart();
  assert.equal(h.results(), 1);
});
