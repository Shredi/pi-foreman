// Carry-over 1: a wall-clock jump alone (the machine slept) does not close a live share; a session that is really gone still closes after 15 awake minutes.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { SESSION_GONE_MS, TICK_MS } from "../shareserver.ts";
import { mkRig } from "./_shareharness.ts";
import type { Rig } from "./_shareharness.ts";

let rig: Rig;
beforeEach(async () => {
  rig = await mkRig({ sleepGapMs: 5000 });
});
afterEach(() => rig.close());

const MIN = 60_000;
const alive = async (shareId: string, token: string): Promise<boolean> => (await rig.pub("GET", `/s/${shareId}/api/plan`, { token })).status === 200;

test("a clock jump of 20 minutes before the next poll does not close a live share", async () => {
  const o = await rig.open();
  const t = await rig.login(o.shareId, o.pin);
  await rig.ctl("pending", { shareId: o.shareId });
  rig.clock.advance(20 * MIN);
  rig.server.tick();
  assert.equal(await alive(o.shareId, t.token), true);
  assert.equal(rig.server.store.get(o.shareId)!.closed ?? null, null);
});

test("after the sleep the session still has to poll: 15 awake minutes without a poll close the share", async () => {
  const o = await rig.open();
  const t = await rig.login(o.shareId, o.pin);
  await rig.ctl("pending", { shareId: o.shareId });
  rig.clock.advance(20 * MIN);
  rig.server.tick();
  for (let waited = 0; waited < SESSION_GONE_MS - 2 * TICK_MS; waited += TICK_MS) {
    rig.clock.advance(TICK_MS);
    rig.server.tick();
  }
  assert.equal(await alive(o.shareId, t.token), true);
  for (let i = 0; i < 3; i++) {
    rig.clock.advance(TICK_MS);
    rig.server.tick();
  }
  assert.equal(await alive(o.shareId, t.token), false);
  assert.equal(rig.server.store.get(o.shareId)!.closed!.reason, "session-gone");
});

test("the time limit of the share stays wall clock: a sleep past expiresAt closes it as expired", async () => {
  const o = await rig.open({ hours: 1 });
  await rig.ctl("pending", { shareId: o.shareId });
  rig.clock.advance(61 * MIN);
  rig.server.tick();
  assert.equal(rig.server.store.get(o.shareId)!.closed!.reason, "expired");
});
