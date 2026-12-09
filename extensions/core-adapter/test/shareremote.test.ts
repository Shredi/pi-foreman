// Joining a colleague's share (plan sharing D27): `/foreman share join|leave` through the real extension, the presence loop, and the
// foreman_share_remote tool, against a real HTTPS share server on 127.0.0.1. No secret reaches the model; the presence poll never wakes it.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { ShareClient, ShareClientError } from "../shareclient.ts";
import { ShareRemote, REMOTE_FIRST_LINE, JOIN_SENTENCE } from "../shareremote.ts";
import { authorDisplay } from "../sharedelivery.ts";
import { mkRig } from "./_shareharness.ts";
import type { Rig } from "./_shareharness.ts";
import { r11Rig } from "./_r11rig.ts";

type Out = { content: { text: string }[]; details: { ok: boolean } };
let share: Rig;
let savedHandoff: string | undefined;
beforeEach(async () => {
  share = await mkRig();
  savedHandoff = process.env.PI_FOREMAN_HANDOFF_DIR;
  process.env.PI_FOREMAN_HANDOFF_DIR = "/tmp/20261209-101010-helper-abcdef";
});
afterEach(() => {
  share.close();
  if (savedHandoff === undefined) delete process.env.PI_FOREMAN_HANDOFF_DIR;
  else process.env.PI_FOREMAN_HANDOFF_DIR = savedHandoff;
});

async function session(t: Parameters<typeof r11Rig>[0], o: { child?: boolean; hasUI?: boolean } = {}) {
  const notes: string[] = [];
  const titles: string[] = [];
  const answers: (string | undefined)[] = [];
  const sent: unknown[] = [];
  const tools = new Map<string, { execute: (...a: unknown[]) => Promise<Out> }>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const rig = await r11Rig(t, {}, {
    child: o.child,
    piExtra: {
      registerTool: (x: { name: string }) => void tools.set(x.name, x as never),
      registerCommand: (n: string, c: never) => void commands.set(n, c),
      sendMessage: (...a: unknown[]) => void sent.push(a),
      sendUserMessage: (...a: unknown[]) => void sent.push(a),
    },
    ctx: {
      hasUI: o.hasUI ?? true,
      ui: {
        notify: (x: string) => void notes.push(x),
        input: async (title: string) => (titles.push(title), answers.shift()),
        confirm: async () => true,
        select: async () => "approve",
        setStatus: () => undefined,
        setWidget: () => undefined,
      },
    },
  });
  const run = (a: Record<string, unknown>): Promise<Out> => tools.get("foreman_share_remote")!.execute("id", a, undefined, undefined, rig.ctx);
  const cmd = (w: string): Promise<void> => commands.get("foreman")!.handler(w, rig.ctx);
  return { rig, notes, titles, answers, sent, run, cmd, tools, fire: rig.fire };
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (await f()) return;
    await wait(20);
  }
  throw new Error(`timeout: ${what}`);
}
const agentsOf = async (): Promise<{ agent: string; name: string }[]> => {
  const o = await share.ctl("status", { sessionId: "s1" });
  const sh = o.json.share as { shareId: string };
  const t = await share.login(sh.shareId, (o.json.share as { pin: string }).pin, { name: "Watcher" });
  const st = await share.pub("GET", `/s/${sh.shareId}/api/state?after=0&wait=0`, { token: t.token });
  return (st.json!.agents as { agent: string; name: string }[]) ?? [];
};

test("join is refused in a child session and without a screen; no question is asked", async (t) => {
  const child = await session(t, { child: true });
  await child.cmd("share join");
  assert.match(child.notes.join("\n"), /foreman session only/);
  assert.deepEqual(child.titles, []);
  const r = await child.run({ action: "read" });
  assert.equal(r.details.ok, false);
  assert.match(r.content[0].text, /foreman only/);
});

test("join without UI is refused", async (t) => {
  const s = await session(t, { hasUI: false });
  await s.cmd("share join");
  assert.match(s.notes.join("\n"), /needs a screen/);
  assert.deepEqual(s.titles, []);
});

test("not joined: read, comment and leave are refused and say the user must type /foreman share join", async (t) => {
  const s = await session(t);
  for (const a of [{ action: "read" }, { action: "comment", text: "hi" }, { action: "leave" }]) {
    const r = await s.run(a);
    assert.equal(r.details.ok, false);
    assert.match(r.content[0].text, /\/foreman share join/);
  }
});

test("join: four questions (the first names the permission), read starts with the data line, a comment is posted as 'agent of'; nothing secret reaches the model", async (t) => {
  const o = await share.open();
  await share.ctl("plan", { shareId: o.shareId, version: 1, text: "# Plan\n\none\ntwo\n" });
  const link = `https://127.0.0.1:${share.server.publicPort}/s/${o.shareId}/`;
  const s = await session(t);
  s.answers.push(link, o.pin, o.fingerprint256, "Bo");
  await s.cmd("share join");
  assert.equal(s.titles.length, 4);
  assert.ok(s.titles[0].includes(JOIN_SENTENCE), "the first question holds the permission sentence");
  assert.match(s.notes.join("\n"), /joined the plan "A plan" as helper/);
  const read = await s.run({ action: "read" });
  assert.equal(read.details.ok, true);
  const text = read.content[0].text;
  assert.equal(text.split("\n")[0], REMOTE_FIRST_LINE);
  assert.match(text, /title: A plan/);
  assert.match(text, /plan version: 1/);
  assert.match(text, /one/);
  const posted = await s.run({ action: "comment", text: "step two is unclear", quote: "two" });
  assert.equal(posted.details.ok, true);
  const again = await s.run({ action: "read" });
  assert.match(again.content[0].text, /by helper \(agent of Bo\)/);
  assert.match(again.content[0].text, /on: "two"/);
  const pend = (await share.ctl("pending", { shareId: o.shareId })).json.comments as Parameters<typeof authorDisplay>[0][];
  assert.equal(authorDisplay(pend[0]), "helper (agent of Bo)");
  // no link, PIN, id, host or fingerprint in anything the model or the owner's notifications saw
  const seen = [text, again.content[0].text, posted.content[0].text, ...s.notes].join("\n");
  for (const v of [o.pin, o.shareId, "127.0.0.1", String(share.server.publicPort), o.fingerprint256, link]) assert.ok(!seen.includes(v), `leaked ${v}`);
  assert.deepEqual(s.sent, [], "nothing was sent to the model");
  await s.cmd("share leave");
  assert.match(s.notes.join("\n"), /left the shared plan/);
  assert.equal((await s.run({ action: "read" })).details.ok, false);
});

test("a wrong fingerprint or PIN gives a refusal without the typed values, and joins nothing", async (t) => {
  const o = await share.open();
  const link = `https://127.0.0.1:${share.server.publicPort}/s/${o.shareId}/`;
  const s = await session(t);
  s.answers.push(link, o.pin, "00".repeat(32), "Bo");
  await s.cmd("share join");
  assert.match(s.notes.join("\n"), /not joined: .*fingerprint/);
  s.answers.push(link, "999999", o.fingerprint256, "Bo");
  await s.cmd("share join");
  assert.match(s.notes.join("\n"), /not joined: the share refused the PIN/);
  for (const v of [o.pin, "999999", o.shareId, link]) assert.ok(!s.notes.join("\n").includes(v));
  assert.equal((await s.run({ action: "read" })).details.ok, false);
});

test("two joined agents are both listed in agents with their names; the presence poll never wakes the model; leave and shutdown log out", async (t) => {
  const o = await share.open();
  const link = `https://127.0.0.1:${share.server.publicPort}/s/${o.shareId}/`;
  const s = await session(t);
  s.answers.push(link, o.pin, o.fingerprint256, "Bo");
  await s.cmd("share join");
  const other = await ShareClient.join({ link, fingerprint: o.fingerprint256, pin: o.pin, name: "Cy", agent: "second" });
  await until(async () => (await agentsOf()).length === 2, "two agents");
  const names = (await agentsOf()).map((a) => `${a.agent}/${a.name}`).sort();
  assert.deepEqual(names, ["helper/Bo", "second/Cy"]);
  // news on the page wakes the presence poll, never the model
  const human = await share.login(o.shareId, o.pin, { name: "Ana" });
  await share.pub("POST", `/s/${o.shareId}/api/comments`, { token: human.token, body: { text: "from a person", planVersion: 1 } });
  await wait(150);
  assert.deepEqual(s.sent, [], "no message, no turn");
  const read = await s.run({ action: "read" });
  assert.match(read.content[0].text, /from a person/);
  assert.match(read.content[0].text, /by Ana/);
  await s.fire("session_shutdown", { reason: "reload" });
  await until(async () => (await agentsOf()).map((a) => a.agent).join() === "second", "first agent logged out at shutdown");
  await other.logout();
});

test("the share closes: the join ends, the user is told, the tool says not joined", async (t) => {
  const o = await share.open();
  const link = `https://127.0.0.1:${share.server.publicPort}/s/${o.shareId}/`;
  const s = await session(t);
  s.answers.push(link, o.pin, o.fingerprint256, "Bo");
  await s.cmd("share join");
  await wait(100);
  await share.ctl("close", { shareId: o.shareId });
  await until(() => s.notes.some((n) => /closed or this agent was logged out/.test(n)), "user notified");
  const r = await s.run({ action: "read" });
  assert.equal(r.details.ok, false);
  assert.match(r.content[0].text, /\/foreman share join/);
});

test("the presence loop backs off 5 s after a network error and ends at once on a gone share", async () => {
  let n = 0;
  const sleeps: number[] = [];
  const fake = {
    joined: true,
    title: "T",
    planVersion: 1,
    state: async () => {
      n += 1;
      if (n <= 2) throw new ShareClientError("network", "x");
      if (n === 3) return { seq: 1, planVersion: 1, commentsOpen: true, master: { name: "", connected: true }, agents: [], comments: [] };
      throw new ShareClientError("gone", "x", 404);
    },
    logout: async () => undefined,
  };
  const notes: string[] = [];
  const r = new ShareRemote({ isChild: false, config: async () => ({}), label: () => "lab", join: async () => fake as never, sleep: async (ms) => void sleeps.push(ms) });
  const answers = ["https://h/s/x", "123456", "00", "Bo"];
  await r.join({ hasUI: true, ui: { notify: (x: string) => void notes.push(x), input: async () => answers.shift() } } as never);
  await until(() => n >= 4 && !r.isJoined, "loop ended");
  assert.deepEqual(sleeps, [5000, 5000]);
  assert.ok(notes.some((x) => /closed or this agent was logged out/.test(x)));
});
