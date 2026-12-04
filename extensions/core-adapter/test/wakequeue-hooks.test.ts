// The wake-queue hooks of index.ts: a session child takes the queue at agent_settled (not aborted) and once after a restart when idle; a subagent,
// a session without the handoff env and a fresh launch send nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { r11Rig } from "./_r11rig.ts";
import { rmTestTmp } from "./_tmpbase.ts";

type Sent = [string, unknown];
type Rig = Awaited<ReturnType<typeof r11Rig>>;

function handoff(t: { after(fn: () => void): void }, withEntry = true): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-wakeh-")));
  t.after(() => rmTestTmp(dir));
  if (withEntry) {
    fs.mkdirSync(path.join(dir, "wake-queue"));
    fs.writeFileSync(path.join(dir, "wake-queue", "1-a.json"), JSON.stringify({ v: 1, sender: "opener-1", path: path.join(dir, "brief-1.md"), at: "x" }));
  }
  return dir;
}
const text = (dir: string): string => `Brief from opener-1: read ${path.join(dir, "brief-1.md").split(path.sep).join("/")} and act on it`;
function withEnv(t: { after(fn: () => void): void }, dir: string | undefined): void {
  const prev = process.env.PI_FOREMAN_HANDOFF_DIR;
  if (dir === undefined) delete process.env.PI_FOREMAN_HANDOFF_DIR;
  else process.env.PI_FOREMAN_HANDOFF_DIR = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.PI_FOREMAN_HANDOFF_DIR;
    else process.env.PI_FOREMAN_HANDOFF_DIR = prev;
  });
}
async function rig(t: Parameters<typeof r11Rig>[0], sent: Sent[], opts: { child?: boolean; entries?: unknown[]; idle?: boolean } = {}): Promise<Rig> {
  const entries = opts.entries ?? [];
  return r11Rig(t, {}, {
    child: opts.child,
    piExtra: { sendUserMessage: (m: string, o: unknown) => void sent.push([m, o]) },
    ctx: { isIdle: () => opts.idle ?? true, sessionManager: { getSessionId: () => "wake-hooks", getSessionFile: () => undefined, getEntries: () => entries, getBranch: () => entries } },
  });
}
const settled = async (r: Rig, aborted: boolean): Promise<void> => {
  for (const h of r.handlersOf("agent_settled")) await h({ type: "agent_settled", aborted }, r.ctx);
};
const start = async (r: Rig, reason: string): Promise<void> => {
  for (const h of r.handlersOf("session_start")) await h({ type: "session_start", reason }, r.ctx);
};
const userMsg = { type: "message", message: { role: "user", content: "go" } };
const FOLLOW = { deliverAs: "followUp" };

test("agent_settled: a session child sends each queued wake as a follow-up", async (t) => {
  const dir = handoff(t);
  withEnv(t, dir);
  const sent: Sent[] = [];
  const r = await rig(t, sent);
  await settled(r, false);
  assert.deepEqual(sent, [[text(dir), FOLLOW]]);
  await settled(r, false);
  assert.equal(sent.length, 1, "taken once");
});

test("agent_settled: skipped when aborted; the entry stays for the next settle", async (t) => {
  const dir = handoff(t);
  withEnv(t, dir);
  const sent: Sent[] = [];
  const r = await rig(t, sent);
  await settled(r, true);
  assert.deepEqual(sent, []);
  await settled(r, false);
  assert.equal(sent.length, 1);
});

test("agent_settled: a subagent child sends nothing even with the env inherited", async (t) => {
  const dir = handoff(t);
  withEnv(t, dir);
  const sent: Sent[] = [];
  const r = await rig(t, sent, { child: true });
  await settled(r, false);
  assert.deepEqual(sent, []);
  assert.ok(fs.existsSync(path.join(dir, "wake-queue", "1-a.json")), "left for the session child");
});

test("agent_settled: without PI_FOREMAN_HANDOFF_DIR nothing is sent", async (t) => {
  withEnv(t, undefined);
  const sent: Sent[] = [];
  const r = await rig(t, sent);
  await settled(r, false);
  assert.deepEqual(sent, []);
});

test("restart: resume checks the queue once after 5 s, only when idle", async (t) => {
  const dir = handoff(t);
  withEnv(t, dir);
  const sent: Sent[] = [];
  let idle = false;
  const r = await rig(t, sent, { idle: false });
  (r.ctx as { isIdle: () => boolean }).isIdle = () => idle;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await start(r, "resume");
  t.mock.timers.tick(4999);
  assert.deepEqual(sent, []);
  t.mock.timers.tick(1);
  assert.deepEqual(sent, [], "busy at the check: nothing taken");
  assert.ok(fs.existsSync(path.join(dir, "wake-queue", "1-a.json")));
  idle = true;
  await start(r, "resume");
  t.mock.timers.tick(5000);
  assert.deepEqual(sent, [[text(dir), FOLLOW]]);
});

test("restart: startup with user messages in the history checks the queue when idle", async (t) => {
  const dir = handoff(t);
  withEnv(t, dir);
  const sent: Sent[] = [];
  const r = await rig(t, sent, { entries: [userMsg] });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await start(r, "startup");
  t.mock.timers.tick(5000);
  assert.deepEqual(sent, [[text(dir), FOLLOW]]);
});

test("fresh startup (no user message in the history) sends nothing", async (t) => {
  const dir = handoff(t);
  withEnv(t, dir);
  const sent: Sent[] = [];
  const r = await rig(t, sent, { entries: [{ type: "custom", customType: "x", data: {} }] });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await start(r, "startup");
  t.mock.timers.tick(10000);
  assert.deepEqual(sent, []);
  assert.ok(fs.existsSync(path.join(dir, "wake-queue", "1-a.json")));
});

test("restart check: a subagent child does not schedule it", async (t) => {
  const dir = handoff(t);
  withEnv(t, dir);
  const sent: Sent[] = [];
  const r = await rig(t, sent, { child: true, entries: [userMsg] });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await start(r, "resume");
  t.mock.timers.tick(10000);
  assert.deepEqual(sent, []);
});
