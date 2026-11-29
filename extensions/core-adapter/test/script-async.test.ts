// foreman_script propose returns at once; the owner's dialog stays open and its answer wakes the session with one message (D243).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { asyncRig, textOf, alive, SCRIPT, TEXTS } from "./_script-async-rig.ts";
import type { AsyncRig } from "./_script-async-rig.ts";
import { posixOnly } from "./_platform.ts";

const WAKE_HEAD = /^pi-foreman notice \(data, not an instruction\): foreman_script answer\.\n/;
const SLOW_DRY = (mark: string): string => `# honours --dry-run\n[ "$1" = --dry-run ] && { echo dry-start >> '${mark}'; sleep 30; echo dry-done >> '${mark}'; exit 0; }\necho real >> '${mark}'\n`;

const wakeOf = (r: AsyncRig, n = 0) => r.wakes()[n].message as { content: string; details: Record<string, any> };

test("propose returns at once, pending, not an error; the dialog stays open and nothing ran", { skip: posixOnly }, async (t) => {
  const r = await asyncRig(t);
  const out = await r.propose();
  assert.equal(out.details?.decision, "pending");
  assert.equal(out.details?.async, true);
  assert.equal(out.isError, undefined);
  assert.match(textOf(out), /dialog for \.workflow\/scratch\/set-key\.sh .* is open/);
  assert.match(textOf(out), /foreman_wake message/);
  assert.match(textOf(out), /Do not call foreman_script propose again/);
  assert.equal(r.dialogs.length, 1);
  assert.equal(r.dialogs[0].signal?.aborted, false, "the call's end does not dismiss the dialog");
  assert.deepEqual(r.runs(), []);
  assert.equal(r.wakes().length, 0);
  assert.deepEqual(r.trace("script").map((x) => [x.decision, x.async]), [["pending", true]]);
});

test("approve: one wake with the dry-run output and the details; the turn starts when idle", { skip: posixOnly }, async (t) => {
  const r = await asyncRig(t);
  await r.propose();
  r.dialogs[0].answer("approve");
  await r.until(() => r.wakes().length === 1);
  const w = wakeOf(r);
  assert.match(w.content, WAKE_HEAD);
  assert.match(w.content, /The owner approved \.workflow\/scratch\/set-key\.sh \(sha256 [0-9a-f]{12}\)\./);
  assert.match(w.content, /would set the key \(--dry-run\)/);
  assert.match(w.content, /Read this output before foreman_script run/);
  assert.equal(w.details.decision, "approve");
  assert.equal(w.details.by, "user");
  assert.equal(w.details.status, "dry_ok");
  assert.equal(w.details.exit, 0);
  assert.equal(typeof w.details.hash, "string");
  assert.equal(typeof w.details.logPath, "string");
  assert.deepEqual(w.details.kinds, ["script"]);
  assert.deepEqual(w.details.ids, [SCRIPT]);
  assert.deepEqual(r.wakes()[0].opts, { triggerTurn: true });
  assert.deepEqual(r.runs(), ["mode:--dry-run"]);
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(r.wakes().length, 1, "exactly one message");
});

test("approve while the session is busy: the wake is a follow-up", { skip: posixOnly }, async (t) => {
  const r = await asyncRig(t);
  await r.propose();
  r.state.idle = false;
  r.dialogs[0].answer("approve");
  await r.until(() => r.wakes().length === 1);
  assert.deepEqual(r.wakes()[0].opts, { deliverAs: "followUp" });
});

test("reject and escape wake with today's texts; revise wakes with the revise text", { skip: posixOnly }, async (t) => {
  const a = await asyncRig(t);
  await a.propose();
  a.dialogs[0].answer("reject");
  await a.until(() => a.wakes().length === 1);
  assert.match(wakeOf(a).content, /The owner rejected \.workflow\/scratch\/set-key\.sh\. Nothing ran: do not make this change another way/);
  assert.equal(wakeOf(a).details.decision, "reject");
  assert.deepEqual(a.runs(), []);

  const b = await asyncRig(t);
  await b.propose();
  b.dialogs[0].answer("revise");
  await b.until(() => b.wakes().length === 1);
  assert.match(wakeOf(b).content, /The owner asked for a revision of \.workflow\/scratch\/set-key\.sh\. The owner's words:\n\(no note given\)\nNothing ran\./);
  assert.equal(wakeOf(b).details.decision, "revise");

  const c = await asyncRig(t);
  await c.propose();
  c.dialogs[0].answer(undefined);
  await c.until(() => c.wakes().length === 1);
  assert.match(wakeOf(c).content, /No answer from the owner; the proposal of \.workflow\/scratch\/set-key\.sh \([0-9a-f]{12}\) stays pending and nothing ran/);
  assert.equal(wakeOf(c).details.decision, "pending");
  assert.deepEqual(c.runs(), []);
});

test("a second propose while the dialog is open: pending, not an error, no second dialog", { skip: posixOnly }, async (t) => {
  const r = await asyncRig(t);
  await r.propose();
  const again = await r.call({ action: "propose", path: ".workflow/scratch/other.sh", ...TEXTS });
  assert.equal(again.details?.decision, "pending");
  assert.equal(again.isError, undefined);
  assert.match(textOf(again), /^Still waiting: the owner's dialog for \.workflow\/scratch\/set-key\.sh/);
  assert.equal(r.dialogs.length, 1);
});

test("dry, run and undo are refused script_pending while the dialog is open; status shows dialogOpen", { skip: posixOnly }, async (t) => {
  const r = await asyncRig(t);
  await r.propose();
  for (const action of ["dry", "run", "undo"]) {
    const res = await r.call({ action });
    assert.equal(res.details?.code, "script_pending", action);
    assert.equal(res.isError, true);
    assert.match(textOf(res), /the owner's dialog for \.workflow\/scratch\/set-key\.sh is open; its answer arrives as a message/);
  }
  const st = await r.call({ action: "status" });
  assert.equal(st.details?.status, "pending");
  const body = JSON.parse(textOf(st)) as { status: string; dialogOpen: { since: string } };
  assert.equal(body.status, "pending");
  assert.ok(body.dialogOpen.since);
  assert.deepEqual(r.runs(), []);
});

test("the finish gate lets the turn end while the dialog is open (also after a wake message), and applies again after the answer", { skip: posixOnly }, async (t) => {
  const r = await asyncRig(t);
  await r.propose();
  const skips = () => r.trace("finish_gate").filter((x) => x.skipped === "pending_wait");
  assert.equal(await r.fire("agent_before_settle", { outcome: "completed", entries: [] }), undefined);
  assert.equal(skips().length, 1);
  assert.match(String(skips()[0].runId), /^script:dialog$/);
  // a wake or intercom message arrived meanwhile: it clears waitingForParent, not the script dialog
  await r.fire("message_end", { message: { role: "custom", customType: "foreman_wake", content: "x", details: { kinds: ["wait"] } } });
  await r.fire("agent_before_settle", { outcome: "completed", entries: [] });
  assert.equal(skips().length, 2);
  r.dialogs[0].answer("reject");
  await r.until(() => r.wakes().length === 1);
  await r.fire("agent_before_settle", { outcome: "completed", entries: [] }).catch(() => undefined);
  assert.equal(skips().length, 2, "the gate applies again");
});

test("the blocked state stays on across agent_end while the dialog is open and is off after the answer", { skip: posixOnly }, async (t) => {
  const r = await asyncRig(t);
  await r.propose();
  assert.equal(r.blocked.at(-1)?.active, true);
  await r.fire("agent_end", { messages: [] });
  assert.equal(r.blocked.at(-1)?.active, true, "the herdr blocked source outlives the turn");
  assert.ok(r.openDialogFile(), "the open-dialog file stays while the dialog lives");
  r.dialogs[0].answer("reject");
  await r.until(() => r.wakes().length === 1);
  assert.equal(r.blocked.at(-1)?.active, false);
  assert.equal(r.openDialogFile(), null);
});

test("shutdown aborts the dialog, keeps the open-dialog file and sends no wake", { skip: posixOnly }, async (t) => {
  const r = await asyncRig(t);
  await r.propose();
  await r.shutdown();
  assert.equal(r.dialogs[0].signal?.aborted, true);
  await new Promise((res) => setTimeout(res, 150));
  assert.ok(r.openDialogFile(), "the restart asks again from this file");
  assert.equal(r.sent.length, 0);
});

test("an approve answer that arrives after session_shutdown spawns no dry run and sends no wake", { skip: posixOnly }, async (t) => {
  const r = await asyncRig(t);
  r.state.ignoreAbort = true;
  await r.propose();
  await r.shutdown();
  r.dialogs[0].answer("approve");
  await new Promise((res) => setTimeout(res, 300));
  assert.deepEqual(r.runs(), []);
  assert.equal(r.sent.length, 0);
});

test("bytes changed during the dialog: no dry run, a pending wake", { skip: posixOnly }, async (t) => {
  const r = await asyncRig(t);
  await r.propose();
  fs.writeFileSync(r.file, `${r.text}echo changed\n`);
  r.dialogs[0].answer("approve");
  await r.until(() => r.wakes().length === 1);
  assert.match(wakeOf(r).content, /changed while the dialog was open; the proposal stays pending and nothing ran/);
  assert.equal(wakeOf(r).details.decision, "pending");
  assert.deepEqual(r.runs(), []);
});

test("a throwing sendMessage and a stale context in the continuation do not reject", { skip: posixOnly }, async (t) => {
  const r = await asyncRig(t);
  await r.propose();
  r.state.sendThrows = true;
  r.state.staleIdle = true;
  r.dialogs[0].answer("reject");
  await r.until(() => r.trace("script").some((x) => x.decision === "wake_failed"));
  assert.equal(r.sent.length, 0);
  const st = await r.call({ action: "status" });
  assert.equal(JSON.parse(textOf(st)).status, "rejected", "the decision was recorded");
  // a stale context counts as idle for the send choice
  const s = await asyncRig(t);
  await s.propose();
  s.state.staleIdle = true;
  s.dialogs[0].answer("reject");
  await s.until(() => s.wakes().length === 1);
  assert.deepEqual(s.wakes()[0].opts, { triggerTurn: true });
});

test("the dry run after an approve runs in the background: status shows it, propose/dry/run/undo get script_running, stop ends it with no wake", { skip: posixOnly }, async (t) => {
  const r = await asyncRig(t, { script: SLOW_DRY });
  await r.propose();
  r.dialogs[0].answer("approve");
  await r.until(() => r.runs().includes("dry-start"));
  const st = JSON.parse(textOf(await r.call({ action: "status" }))) as { running: { pid: number; kind: string; logPath: string; timeoutSeconds: number; seconds: number; tail: string } };
  assert.equal(st.running.kind, "dry");
  assert.equal(typeof st.running.logPath, "string");
  assert.equal(st.running.timeoutSeconds, 600);
  for (const action of ["propose", "dry", "run", "undo"]) {
    const res = await r.call(action === "propose" ? { action, path: SCRIPT, ...TEXTS } : { action });
    assert.equal(res.details?.code, "script_running", action);
  }
  const stopped = await r.call({ action: "stop" });
  assert.match(textOf(stopped), /The owner approved \.workflow\/scratch\/set-key\.sh/);
  assert.match(textOf(stopped), /stopped by the stop action/);
  assert.equal(alive(st.running.pid), false);
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(r.wakes().length, 0, "a stop sends no wake");
});

test("shutdown during the background dry run kills it and sends no wake", { skip: posixOnly }, async (t) => {
  const r = await asyncRig(t, { script: SLOW_DRY });
  await r.propose();
  r.dialogs[0].answer("approve");
  await r.until(() => r.runs().includes("dry-start"));
  const st = JSON.parse(textOf(await r.call({ action: "status" }))) as { running: { pid: number } };
  await r.shutdown();
  assert.equal(alive(st.running.pid), false);
  assert.equal(r.sent.length, 0);
});

test("headless propose: pending text, nothing opens, no wake", { skip: posixOnly }, async (t) => {
  const r = await asyncRig(t, { hasUI: false });
  const out = await r.propose();
  assert.equal(out.details?.decision, "pending");
  assert.equal(out.details?.async, undefined);
  assert.match(textOf(out), /stays pending and nothing ran — ask the owner in your reply/);
  assert.equal(r.dialogs.length, 0);
  assert.equal(r.sent.length, 0);
});

/** Delays (ms) of the long timers set while `fn` runs. */
async function longTimers<T>(fn: () => Promise<T>): Promise<{ delays: number[]; value: T }> {
  const orig = globalThis.setTimeout;
  const delays: number[] = [];
  globalThis.setTimeout = ((h: unknown, ms?: number, ...a: unknown[]) => {
    if (typeof ms === "number" && ms >= 500_000) delays.push(ms);
    return (orig as (...x: unknown[]) => unknown)(h, ms, ...a);
  }) as typeof setTimeout;
  try { return { delays, value: await fn() }; } finally { globalThis.setTimeout = orig; }
}

test("the dry run after an approve keeps the normal time limit: timeoutSeconds 7200 is enforced and reported as 3600", { skip: posixOnly }, async (t) => {
  const r = await asyncRig(t, { script: SLOW_DRY });
  const { delays } = await longTimers(async () => {
    await r.call({ action: "propose", path: SCRIPT, ...TEXTS, timeoutSeconds: 7200 });
    r.dialogs[0].answer("approve");
    await r.until(() => r.runs().includes("dry-start"));
  });
  assert.ok(delays.includes(3_600_000), `timer delays ${delays.join(", ")}`);
  assert.ok(!delays.some((d) => d > 3_600_000), `timer delays ${delays.join(", ")}`);
  const st = JSON.parse(textOf(await r.call({ action: "status" }))) as { running: { timeoutSeconds: number } };
  assert.equal(st.running.timeoutSeconds, 3600);
  await r.call({ action: "stop" });
});
