// An ordinary send to the parent is not an ask file.
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { world } from "./_r46world.ts";

const parented = { ceremony: { default: "standard" }, handoff: true, parent: true };

test("a send to the parent changes no live-file field and writes no ask or seen file", async (t) => {
  const w = world(t, parented);
  const a = await w.adapter("startup");
  const snap = () => {
    const out: Record<string, string> = {};
    const walk = (d: string) => {
      for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.json$|^\.ask$|^\.seen$|^ask/.test(e.name)) out[p] = fs.readFileSync(p, "utf8").replace(/"(heartbeatAt|updatedAt)":"[^"]*"/g, "");
      }
    };
    walk(path.join(process.env.PI_CODING_AGENT_DIR ?? "", "pi-foreman"));
    return out;
  };
  const before = snap();
  const input = { action: "send", to: "parent-session", message: "Question: which?" };
  await a.checkCall("intercom", input);
  await a.fire("tool_result", { toolName: "intercom", toolCallId: "s1", input, details: { delivered: true }, content: [{ type: "text", text: "Message sent to parent-session" }], isError: false });
  assert.deepEqual(snap(), before);
  assert.equal(fs.existsSync(path.join(w.handoff, ".ask")), false);
});
