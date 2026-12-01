// D257: a hold with open PR watches still sets; its result adds a warning line. Without a watch the text is the old one.
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { world } from "./_r46world.ts";
import { HOLD_DESCRIPTION, HOLD_SET_TEXT, holdPrWatchWarning } from "../hold.ts";
import { PRWATCH_ENTRY } from "../prwatch.ts";

const state = { head: "abc", failedIds: [], ci: "", mergeable: "", commentIds: [], updatedAt: "t0", noCi: 0, noCiHead: "", readyHead: "", last: "watching" };
const rec = (n: number) => ({ key: { host: "github.com", repo: "acme/app", n }, cwd: "/tmp/x", startedAt: 1, state });
type Res = { details: { decision: string }; content: { text: string }[] };

test("without a watch the set text is unchanged", async (t) => {
  const w = world(t, {});
  const a = await w.adapter();
  const r = (await a.tool("foreman_hold")!.execute("h", { note: "pick one" }, undefined, undefined, a.ctx)) as Res;
  assert.equal(r.details.decision, "set");
  assert.equal(r.content[0].text, HOLD_SET_TEXT);
});

test("with an open watch the hold sets and the result adds the warning", async (t) => {
  const w = world(t, {});
  const a = await w.adapter();
  const id = (a.ctx as { sessionManager: { getSessionId(): string } }).sessionManager.getSessionId();
  w.entries.push({ type: "custom", customType: PRWATCH_ENTRY, data: { v: 2, piSessionId: id, watches: [rec(7)], merged: [] } });
  await a.fire("session_start", { reason: "reload" });
  const r = (await a.tool("foreman_hold")!.execute("h", { note: "wait for merge" }, undefined, undefined, a.ctx)) as Res;
  assert.equal(r.details.decision, "set");
  assert.equal(r.content[0].text, `${HOLD_SET_TEXT}\n${holdPrWatchWarning(1)}`);
});

test("the warning names the count and the way out; the description says a PR wait is no hold", () => {
  assert.match(holdPrWatchWarning(2), /2 pull request watches are open/);
  assert.match(holdPrWatchWarning(1), /1 pull request watch is open.*foreman_hold\(\{off: true\}\)/);
  assert.match(HOLD_DESCRIPTION, /review or merge of a pull request is not a hold/);
});
