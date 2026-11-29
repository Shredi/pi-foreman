// An own source that declares `outlivesTurn` (the owner's script dialog) survives the agent_end clear; session_shutdown and its own release drop it.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { installBlockedShim } from "../herdr.ts";

type Sent = { active: boolean; label?: string };

function install() {
  const piHandlers = new Map<string, ((e: unknown) => unknown)[]>();
  const sent: Sent[] = [];
  const events = { emit: (ch: string, d: unknown) => void (ch === "herdr:blocked" && sent.push(d as Sent)), on: () => () => undefined };
  const pi = { events, on: (ev: string, h: (e: unknown) => unknown) => void piHandlers.set(ev, [...(piHandlers.get(ev) ?? []), h]) };
  const tracker = installBlockedShim(pi as never, { env: { HERDR_ENV: "1" }, agentDir: path.join(os.tmpdir(), "no-such-pi-agent-dir") });
  const fire = async (ev: string) => {
    for (const h of piHandlers.get(ev) ?? []) await h({});
  };
  return { tracker, sent, fire };
}

test("an outlivesTurn source survives the agent_end clear and is dropped by its own release", async () => {
  const { tracker, sent, fire } = install();
  const release = tracker.ownOn("script dialog", { on: "owner", kind: "script" }, { outlivesTurn: true });
  assert.equal(tracker.active, true);
  await fire("agent_end");
  assert.equal(tracker.active, true, "kept across the turn end");
  assert.deepEqual(sent, [{ active: true, label: "script dialog" }]);
  release("answered");
  assert.equal(tracker.active, false);
  assert.deepEqual(sent.map((x) => x.active), [true, false]);
});

test("an ordinary own source is still cleared at agent_end, an outlivesTurn one stays with it", async () => {
  const { tracker, sent, fire } = install();
  tracker.ownOn("plain", { on: "owner", kind: "question" });
  const keep = tracker.ownOn("script dialog", { on: "owner", kind: "script" }, { outlivesTurn: true });
  await fire("agent_end");
  assert.equal(tracker.active, true, "only the outlivesTurn source is left");
  assert.deepEqual(sent.map((x) => x.active), [true]);
  keep();
  assert.equal(tracker.active, false);
});

test("session_shutdown drops an outlivesTurn source", async () => {
  const { tracker, sent, fire } = install();
  tracker.ownOn("script dialog", { on: "owner", kind: "script" }, { outlivesTurn: true });
  await fire("agent_end");
  assert.equal(tracker.active, true);
  await fire("session_shutdown");
  assert.equal(tracker.active, false);
  assert.deepEqual(sent.map((x) => x.active), [true, false]);
});
