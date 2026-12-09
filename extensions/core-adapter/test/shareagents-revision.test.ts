// Revision round for share agents: the sleep shift never moves a poll into the future, the production sleep gap is pinned, and the join
// side holds no stale state after a shutdown or leave that came while a call was in flight.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { SESSION_GONE_MS, SLEEP_GAP_MS, TICK_MS } from "../shareserver.ts";
import { ShareClient } from "../shareclient.ts";
import { ShareRemote } from "../shareremote.ts";
import { mkRig } from "./_shareharness.ts";
import type { Rig } from "./_shareharness.ts";

let rig: Rig | null = null;
afterEach(() => {
  rig?.close();
  rig = null;
});
const MIN = 60_000;
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function closesAfterSleep(r: Rig): Promise<void> {
  const o = await r.open();
  await r.ctl("pending", { shareId: o.shareId });
  r.clock.advance(2 * 60 * MIN); // 2 h asleep (the share lasts 8 h)
  await r.ctl("pending", { shareId: o.shareId }); // a poll handled before the first tick after waking
  r.server.tick();
  assert.equal(r.server.store.get(o.shareId)!.closed ?? null, null, "a live share is not closed by the sleep");
  for (let waited = 0; waited < SESSION_GONE_MS + MIN; waited += TICK_MS) {
    r.clock.advance(TICK_MS);
    r.server.tick();
  }
  assert.equal(r.server.store.get(o.shareId)!.closed?.reason, "session-gone", "gone for 16 awake minutes: closed");
}

test("sleep: a poll handled after waking but before the first tick is not pushed into the future", async () => {
  rig = await mkRig({ sleepGapMs: 5000 });
  await closesAfterSleep(rig);
});

test("sleep with the production default gap (SLEEP_GAP_MS): the same rule holds", async () => {
  assert.equal(SLEEP_GAP_MS, 5000);
  rig = await mkRig({ sleepGapMs: null });
  await closesAfterSleep(rig);
});

const fakeState = (n: number, planVersion = 1) => ({ seq: n, planVersion, commentsOpen: true, master: { name: "", connected: true }, agents: [], comments: [] });
const ui = (notes: string[] = []) => {
  const answers = ["https://h/s/x", "123456", "00", "Bo"];
  return { hasUI: true, ui: { notify: (x: string) => void notes.push(x), input: async () => answers.shift() } } as never;
};
const mkRemote = (join: () => Promise<unknown>) => new ShareRemote({ isChild: false, config: async () => ({}), label: () => "lab", join: join as never });

test("join resolving after shutdown: logged out, not joined, no presence polls", async () => {
  let release: () => void = () => undefined;
  const pending = new Promise<void>((r) => (release = r));
  let polls = 0;
  let loggedOut = 0;
  const fake = {
    joined: true,
    title: "T",
    planVersion: 1,
    state: async () => (polls += 1, await wait(10), fakeState(polls)),
    logout: async () => void (loggedOut += 1),
  };
  const r = mkRemote(async () => (await pending, fake));
  const joining = r.join(ui());
  await wait(20);
  await r.shutdown();
  release();
  await joining;
  await wait(100);
  assert.equal(r.isJoined, false);
  assert.equal(polls, 0);
  assert.equal(loggedOut, 1, "the fresh token was logged out");
});

test("leave during a join in progress: the join is discarded, logged out, and the notices are accurate", async () => {
  let release: () => void = () => undefined;
  const pending = new Promise<void>((r) => (release = r));
  let polls = 0;
  let loggedOut = 0;
  const fake = { joined: true, title: "T", planVersion: 1, state: async () => (polls += 1, await wait(10), fakeState(polls)), logout: async () => void (loggedOut += 1) };
  const notes: string[] = [];
  const r = mkRemote(async () => (await pending, fake));
  const joining = r.join(ui(notes));
  await wait(20);
  await r.leave({ hasUI: true, ui: { notify: (x: string) => void notes.push(x) } } as never);
  assert.ok(notes.some((n) => /join in progress is cancelled/.test(n)), "leave does not claim there is nothing to leave");
  release();
  await joining;
  await wait(60);
  assert.equal(r.isJoined, false);
  assert.equal(polls, 0);
  assert.equal(loggedOut, 1);
  assert.ok(!notes.some((n) => /joined the plan/.test(n)), "no 'joined' notice");
});

test("a comment goes on the version of the agent's last read, not on the one the presence loop saw later", async () => {
  let version = 1;
  const posted: number[] = [];
  const fake = {
    joined: true,
    title: "T",
    planVersion: 1,
    plan: async () => ({ version, state: "draft", text: "x" }),
    state: async (_a: number, w: number) => (w === 0 ? fakeState(0, version) : (await wait(15), fakeState(1, version))),
    comment: async (o: { planVersion: number }) => (posted.push(o.planVersion), "c1"),
    logout: async () => undefined,
  };
  const r = mkRemote(async () => fake);
  await r.join(ui());
  // no read yet: the latest version the loop knows
  version = 2;
  await wait(60);
  await r.run({ action: "comment", text: "a" });
  version = 3;
  await r.run({ action: "read" }); // read sees 3
  version = 4;
  await wait(60); // the loop sees 4
  await r.run({ action: "comment", text: "b" });
  await r.shutdown();
  assert.deepEqual(posted, [2, 3]);
});

test("shutdown with an unreachable share delays the quit by about a second at most", async () => {
  rig = await mkRig();
  const o = await rig.open();
  const link = `https://127.0.0.1:${rig.server.publicPort}/s/${o.shareId}/`;
  const client = await ShareClient.join({ link, fingerprint: o.fingerprint256, pin: o.pin, name: "Bo", agent: "lab" });
  const hole = net.createServer(() => undefined); // accepts, never answers
  await new Promise<void>((res) => hole.listen(0, "127.0.0.1", res));
  (client as unknown as { target: { port: number } }).target.port = (hole.address() as net.AddressInfo).port;
  const r = mkRemote(async () => client);
  await r.join(ui());
  const t0 = Date.now();
  await r.shutdown();
  const took = Date.now() - t0;
  hole.close();
  assert.ok(took < 1500, `shutdown took ${took} ms`);
});
