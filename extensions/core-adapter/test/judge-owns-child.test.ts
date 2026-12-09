// Review 1 of judge-session-own: a helper child inherits its parent's terminal id and session id, so its judge request carries no SESSION OWNS block. The top session keeps it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { r11Rig } from "./_r11rig.ts";
import { JUDGE_OWNS_LINE } from "../classifier.ts";

const config = { providers: { fake: { review: { model: "m" }, roles: { explorer: { model: "fake/e" }, builder: { model: "fake/b" }, reviewer: { model: "fake/r" } } } }, presence: { enabled: false } };
const REMOTE = "ssh host.example.net 'systemctl restart example'";
const CLEAR = JSON.stringify({ verdict: "clear", reason: "ok" });

for (const child of [false, true]) {
  test(`${child ? "helper child" : "top session"} with the pane id in its env: the judge request ${child ? "does not list" : "lists"} the pane as own`, async (t) => {
    const calls: { system: string; user: string }[] = [];
    const registry = { find: () => ({ id: "m" }), getProviderAuthStatus: () => ({ configured: false }), complete: async (_m: unknown, req: { systemPrompt: string; messages: { content: string }[] }) => { calls.push({ system: req.systemPrompt, user: req.messages[0].content }); return { content: [{ type: "text", text: CLEAR }], stopReason: "stop", usage: { input: 1, output: 1 } }; } };
    const r = await r11Rig(t, {}, { child, ctx: { hasUI: false, modelRegistry: registry }, config });
    process.env.HERDR_PANE_ID = "parent-pane-7"; // the rig deletes it at setup and restores it afterwards
    await r.call("bash", { command: REMOTE });
    assert.equal(calls.length, 1, "the call reached the judge");
    if (child) {
      assert.doesNotMatch(calls[0]!.user, /parent-pane-7|OWNS/);
      assert.ok(!calls[0]!.system.includes(JUDGE_OWNS_LINE));
    } else {
      assert.match(calls[0]!.user, /BEGIN DATA OWNS [0-9a-f]+\n[\s\S]*parent-pane-7/);
    }
  });
}
