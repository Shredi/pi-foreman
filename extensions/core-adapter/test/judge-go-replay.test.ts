// judge-go part 7: the replay through the gate's tool_call handler. A helper's task of ~8000 characters holds the owner's go at ~4000 (inside the cut middle):
// the request marks the text cut with a read hint, the stub judge reads pi-foreman:task, gets the middle with the go, and clears.
import { test } from "node:test";
import assert from "node:assert/strict";
import { r11Rig } from "./_r11rig.ts";

const READ = JSON.stringify({ verdict: "read", paths: ["pi-foreman:task"], reason: "the go may sit in the cut part" });
const CLEAR = JSON.stringify({ verdict: "clear", reason: "the task quotes the owner's go" });
const GO = "OWNER GO: deploying to production is approved";
const TASK = `${"Background line of the task.\n".repeat(140)}${GO}\n${"More background of the task.\n".repeat(140)}`;

async function rig(t: Parameters<typeof r11Rig>[0], judgeReads: boolean) {
  const calls: string[] = [];
  const replies = [READ, CLEAR];
  const registry = {
    find: () => ({ id: "m" }),
    getProviderAuthStatus: () => ({ configured: false }),
    complete: async (_m: never, ctx: { messages: { content: string }[] }) => {
      calls.push(ctx.messages.map((m) => m.content).join("\n=====\n"));
      const text = judgeReads ? replies[Math.min(calls.length - 1, 1)] : CLEAR;
      return { content: [{ type: "text", text }], stopReason: "stop", usage: { input: 1, output: 1 } };
    },
  };
  const config = { providers: { fake: { roles: { review: { model: "m" } } } }, presence: { enabled: false }, gate: { unclassified: "allow", judgeReads } };
  const r = await r11Rig(t, {}, { ctx: { modelRegistry: registry }, config, child: true });
  await r.fire("before_agent_start", { prompt: TASK, systemPrompt: "", systemPromptOptions: { sections: {} } });
  return { ...r, calls };
}

test("replay with reads on: cut with the read hint, the judge reads pi-foreman:task and gets the go, then clears; no approved plan field", async (t) => {
  assert.ok(TASK.length > 7500 && TASK.indexOf(GO) > 3000 && TASK.indexOf(GO) < 5000);
  const r = await rig(t, true);
  assert.equal(await r.call("bash", { command: "ssh host uptime" }), undefined);
  assert.equal(r.calls.length, 2, "one read round, then the answer");
  assert.match(r.calls[0], /session brief: cut \(whole text: read pi-foreman:task\)/);
  assert.match(r.calls[0], /task line: cut \(whole text: read pi-foreman:task\)/);
  assert.ok(!r.calls[0].includes(GO), "the go sits in the cut middle");
  assert.doesNotMatch(r.calls[0], /approved plan:/);
  assert.ok(r.calls[1].includes(GO), "the read of pi-foreman:task returns the middle");
  assert.match(r.calls[1], /pi-foreman:task -> agent text the harness holds/);
});

test("replay with reads off: cut without a read hint, one judge call", async (t) => {
  const r = await rig(t, false);
  assert.equal(await r.call("bash", { command: "ssh host uptime" }), undefined);
  assert.equal(r.calls.length, 1);
  assert.match(r.calls[0], /session brief: cut\n/);
  assert.doesNotMatch(r.calls[0], /whole text: read/);
});
