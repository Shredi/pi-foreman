// foreman_script run with detach: true: a background job (call returns at once, status shows the log tail, stop ends it, the end wakes the
// session), its limits (default 1 h, at most 24 h), and the lines for what the script left in its process group.
import { test } from "node:test";
import assert from "node:assert/strict";
import { asyncRig, textOf, alive, SCRIPT, TEXTS } from "./_script-async-rig.ts";
import type { AsyncRig } from "./_script-async-rig.ts";
import { posixOnly } from "./_platform.ts";
import { scriptDetachTimeoutSeconds, scriptTimeoutSeconds, SCRIPT_DETACH_TIMEOUT_DEFAULT_S, SCRIPT_DETACH_TIMEOUT_MAX_S } from "../scriptrun.ts";

const JOB = (seconds: number, extra = "") => (mark: string): string => `# honours --dry-run\n[ "$1" = --dry-run ] && exit 0\necho started >> '${mark}'\necho job-line\n${extra}sleep ${seconds}\necho done >> '${mark}'\n`;

/** Propose, approve, wait for the dry-run wake and drop it. */
async function ready(r: AsyncRig): Promise<void> {
  await r.propose();
  r.dialogs[0].answer("approve");
  await r.until(() => r.wakes().length === 1);
  r.sent.length = 0;
}

test("detach: the call returns at once with pid, limit and log; the end wakes with the exit code", { skip: posixOnly }, async (t) => {
  const r = await asyncRig(t, { script: JOB(1) });
  await ready(r);
  const out = await r.call({ action: "run", detach: true });
  assert.match(textOf(out), /^Script running in the background as a job \(pid \d+, time limit 3600 s, log .*script-set-key\.sh-[0-9a-f]{8}-run-1\.log\); its end arrives as a message\. status shows its log, stop ends it\./);
  assert.equal(out.details?.status, "running");
  assert.equal(out.details?.timeoutSeconds, 3600);
  assert.equal(r.wakes().length, 0, "the call returned before the end");
  await r.until(() => r.wakes().length === 1, 10_000);
  const w = r.wakes()[0].message as { content: string; details: Record<string, any> };
  assert.match(w.content, /Real run of \.workflow\/scratch\/set-key\.sh .*: exit 0 after/);
  assert.match(w.content, /job-line/);
  assert.equal(w.details.exit, 0);
  assert.deepEqual(w.details.kinds, ["script"]);
  assert.deepEqual(r.wakes()[0].opts, { triggerTurn: true });
  assert.equal(r.wakes().length, 1, "exactly one end message");
});

test("detach: a script that leaves `sleep 300 &` in its group: the end message names it", { skip: posixOnly }, async (t) => {
  const r = await asyncRig(t, { script: JOB(1, "sleep 300 &\nsleep 1\n") });
  await ready(r);
  await r.call({ action: "run", detach: true });
  await r.until(() => r.wakes().length === 1, 10_000);
  const w = r.wakes()[0].message as { content: string; details: Record<string, any> };
  assert.match(w.content, /Processes still running in the script's process group were ended: \d+ sleep 300/);
  assert.equal(w.details.leftovers.ended.length, 1);
  assert.equal(alive(w.details.leftovers.ended[0].pid), false);
});

test("detach: status shows kind, seconds, limit and the log tail; stop ends the job with no wake", { skip: posixOnly }, async (t) => {
  const r = await asyncRig(t, { script: JOB(30) });
  await ready(r);
  const out = await r.call({ action: "run", detach: true, timeoutSeconds: 7200 });
  assert.equal(out.details?.timeoutSeconds, 7200);
  await r.until(() => r.runs().includes("started"));
  const st = JSON.parse(textOf(await r.call({ action: "status" }))) as { running: { pid: number; kind: string; seconds: number; timeoutSeconds: number; tail: string; logPath: string } };
  assert.equal(st.running.kind, "run");
  assert.equal(st.running.timeoutSeconds, 7200);
  assert.equal(typeof st.running.seconds, "number");
  assert.match(st.running.tail, /job-line/);
  const stopped = await r.call({ action: "stop" });
  assert.match(textOf(stopped), /stopped by the stop action/);
  assert.equal(alive(st.running.pid), false);
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(r.wakes().length, 0);
});

test("detach: the limits: default 3600, at most 86400; the normal limits are unchanged", () => {
  assert.equal(SCRIPT_DETACH_TIMEOUT_DEFAULT_S, 3600);
  assert.equal(SCRIPT_DETACH_TIMEOUT_MAX_S, 86400);
  assert.equal(scriptDetachTimeoutSeconds(undefined), 3600);
  assert.equal(scriptDetachTimeoutSeconds(10), 10);
  assert.equal(scriptDetachTimeoutSeconds(100000), 86400);
  assert.equal(scriptDetachTimeoutSeconds(-1), 3600);
  assert.equal(scriptTimeoutSeconds(undefined), 600);
  assert.equal(scriptTimeoutSeconds(100000), 3600);
});

test("a normal run asked for 7200 s runs at 3600 and says so", { skip: posixOnly }, async (t) => {
  const r = await asyncRig(t, { script: JOB(0) });
  await ready(r);
  const out = await r.call({ action: "run", timeoutSeconds: 7200 });
  assert.equal(out.details?.exit, 0, textOf(out));
  assert.match(textOf(out), /Time limit 3600 s \(asked: 7200; more needs detach: true\)\./);
  const dry = await r.call({ action: "dry", timeoutSeconds: 100 });
  assert.doesNotMatch(textOf(dry), /Time limit/);
});

test("detach with propose, dry, undo, status or stop is refused script_detach", { skip: posixOnly }, async (t) => {
  const r = await asyncRig(t, { script: JOB(0) });
  for (const action of ["propose", "dry", "undo", "status", "stop"]) {
    const res = await r.call({ action, detach: true, ...(action === "propose" ? { path: SCRIPT, ...TEXTS } : {}) });
    assert.equal(res.details?.code, "script_detach", action);
    assert.equal(res.isError, true);
  }
  assert.equal(r.dialogs.length, 0, "nothing opened");
});

test("detach: session end kills the job and sends no wake", { skip: posixOnly }, async (t) => {
  const r = await asyncRig(t, { script: JOB(30) });
  await ready(r);
  await r.call({ action: "run", detach: true });
  await r.until(() => r.runs().includes("started"));
  const st = JSON.parse(textOf(await r.call({ action: "status" }))) as { running: { pid: number } };
  await r.shutdown();
  assert.equal(alive(st.running.pid), false);
  assert.equal(r.sent.length, 0);
});

test("detach: the finish gate lets the turn end while the job runs", { skip: posixOnly }, async (t) => {
  const r = await asyncRig(t, { script: JOB(30) });
  await ready(r);
  await r.call({ action: "run", detach: true });
  await r.until(() => r.runs().includes("started"));
  assert.equal(await r.fire("agent_before_settle", { outcome: "completed", entries: [] }), undefined);
  const skips = r.trace("finish_gate").filter((x) => x.skipped === "pending_wait");
  assert.equal(skips.length, 1);
  assert.match(String(skips[0].runId), /^script:run:\d+$/);
  await r.call({ action: "stop" });
});

test("detach: the real timer limit is 3600 s by default and up to 86400 s", { skip: posixOnly }, async (t) => {
  const orig = globalThis.setTimeout;
  const delays: number[] = [];
  globalThis.setTimeout = ((h: unknown, ms?: number, ...a: unknown[]) => {
    if (typeof ms === "number" && ms >= 500_000) delays.push(ms);
    return (orig as (...x: unknown[]) => unknown)(h, ms, ...a);
  }) as typeof setTimeout;
  t.after(() => { globalThis.setTimeout = orig; });
  const r = await asyncRig(t, { script: JOB(1) });
  await ready(r);
  const a = await r.call({ action: "run", detach: true });
  assert.equal(a.details?.timeoutSeconds, 3600);
  assert.ok(delays.includes(3_600_000), `timer delays ${delays.join(", ")}`);
  await r.call({ action: "stop" });
  const r2 = await asyncRig(t, { script: JOB(1) });
  await ready(r2);
  const b = await r2.call({ action: "run", detach: true, timeoutSeconds: 100000 });
  assert.equal(b.details?.timeoutSeconds, 86400);
  assert.ok(delays.includes(86_400_000), `timer delays ${delays.join(", ")}`);
  await r2.call({ action: "stop" });
});
