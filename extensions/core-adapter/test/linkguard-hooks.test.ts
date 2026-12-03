// The tool_call / tool_result hooks run the link guard on the session's own checkout: a node_modules link into the harness's packages is replaced and that
// call's result carries one notice (once); a checkout without a link gets none.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { r11Rig } from "./_r11rig.ts";

const PKG = path.resolve(import.meta.dirname, "..", "..", "..");

test("a node_modules link into the package root is replaced before the call and the result says so once", async (t) => {
  const rig = await r11Rig(t);
  const nm = path.join(rig.project, "node_modules");
  fs.symlinkSync(path.join(PKG, "node_modules"), nm, process.platform === "win32" ? "junction" : "dir");
  const input = { command: "echo ok" };
  await rig.fire("tool_call", { toolName: "bash", toolCallId: "l1", input });
  assert.equal(fs.lstatSync(nm).isSymbolicLink(), false);
  const res = (await rig.fire("tool_result", { toolName: "bash", toolCallId: "l1", input, content: [{ type: "text", text: "ok" }], isError: false })) as { content?: { text: string }[] } | undefined;
  const text = (res?.content ?? []).map((c) => c.text).join("\n");
  assert.equal((text.match(/per-package links/g) ?? []).length, 1, text);
  assert.ok(fs.lstatSync(path.join(PKG, "node_modules")).isDirectory(), "the package root's node_modules is untouched");
  await rig.fire("tool_call", { toolName: "bash", toolCallId: "l2", input });
  const again = (await rig.fire("tool_result", { toolName: "bash", toolCallId: "l2", input, content: [{ type: "text", text: "ok" }], isError: false })) as { content?: { text: string }[] } | undefined;
  assert.doesNotMatch((again?.content ?? []).map((c) => c.text).join("\n"), /per-package links/);
});

test("a checkout with no node_modules link gets no notice", async (t) => {
  const rig = await r11Rig(t);
  const input = { command: "echo ok" };
  await rig.fire("tool_call", { toolName: "bash", toolCallId: "n1", input });
  const res = (await rig.fire("tool_result", { toolName: "bash", toolCallId: "n1", input, content: [{ type: "text", text: "ok" }], isError: false })) as { content?: { text: string }[] } | undefined;
  assert.doesNotMatch((res?.content ?? []).map((c) => c.text).join("\n"), /per-package links/);
});
