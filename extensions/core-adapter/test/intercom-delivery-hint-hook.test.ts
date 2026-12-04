// The tool_result hook of index.ts that appends the delivery hint (intercomguard.ts intercomDeliveryHint): append-only, only for the failed hc case.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { r11Rig } from "./_r11rig.ts";

type Out = { content?: { type: string; text: string }[] } | undefined;

test("a failed hc send gets one appended hint line; a local or successful one is untouched", async (t) => {
  const r = await r11Rig(t, {}, { config: {} });
  fs.mkdirSync(path.join(r.agentDir, "intercom"), { recursive: true });
  fs.writeFileSync(path.join(r.agentDir, "intercom", "config.json"), JSON.stringify({ crossMachine: { transport: "hc" } }));
  const original = [{ type: "text", text: "Explicit cross-machine message to \"w@<machine>\" was not delivered: hc: cannot start" }];
  const fire = (input: unknown, details: unknown) => r.fire("tool_result", { toolName: "intercom", toolCallId: "i1", input, details, content: original, isError: false }) as Promise<Out>;
  const failed = await fire({ action: "send", to: "w@<machine>", message: "x" }, { error: true, crossMachine: false });
  assert.equal(failed?.content?.length, 2);
  assert.deepEqual(failed?.content?.[0], original[0]);
  assert.match(failed?.content?.[1].text ?? "", /^pi-foreman: check crossMachine\.machines\.<machine>\.remoteArgv \(fallback crossMachine\.remoteArgv\) in .*config\.json; run foreman doctor$/);
  const local = await fire({ action: "send", to: "w", message: "x" }, { error: true, crossMachine: false });
  assert.equal(local?.content, undefined);
  const sent = await fire({ action: "send", to: "w@<machine>", message: "x" }, { delivered: true, crossMachine: true });
  assert.equal(sent?.content, undefined);
});
