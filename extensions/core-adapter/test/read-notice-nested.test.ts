// D284: a read nested in a codemode script gets the exact file text even when a read-budget notice is active; the notice goes on the outer result.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_READ_LIMITS } from "../budget.ts";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

const WARN = DEFAULT_READ_LIMITS.before.warn;
type Res = { content?: { type: string; text: string }[] } | undefined;

test("nested read keeps its exact text; the outer codemode result carries the read-budget notice", async (t) => {
  const a = await r11Rig(t, {}, reviewAllowOpts());
  let nestedHit: Res;
  let outer: Res;
  for (let i = 1; i <= WARN; i++) {
    const top = `call_${i}`;
    const nestedId = `${top}/1`;
    const input = { pattern: `src${i}`, path: "src" };
    await a.fire("tool_call", { toolName: "grep", toolCallId: nestedId, input });
    nestedHit = (await a.fire("tool_result", { toolName: "grep", toolCallId: nestedId, input, details: {}, content: [{ type: "text", text: "FILE TEXT" }], isError: false })) as Res;
    assert.equal(nestedHit, undefined, "the nested result is left as it is, no notice inside the file text");
    outer = (await a.fire("tool_result", { toolName: "codemode", toolCallId: top, input: {}, details: {}, content: [{ type: "text", text: "script done" }], isError: false })) as Res;
  }
  assert.equal(a.events("read_budget").filter((r) => r.action === "remind").length, 1);
  const texts = (outer?.content ?? []).map((c) => c.text);
  assert.equal(texts.length, 2, "notice plus the script result");
  assert.match(texts[0], /read/i);
  assert.equal(texts[1], "script done");
});

test("a plain (not nested) read still carries the notice on its own result", async (t) => {
  const a = await r11Rig(t, {}, reviewAllowOpts());
  let last: Res;
  for (let i = 1; i <= WARN; i++) {
    const input = { pattern: `src${i}`, path: "src" };
    await a.fire("tool_call", { toolName: "grep", toolCallId: `p${i}`, input });
    last = (await a.fire("tool_result", { toolName: "grep", toolCallId: `p${i}`, input, details: {}, content: [{ type: "text", text: "hit" }], isError: false })) as Res;
  }
  assert.equal(last?.content?.length, 2);
  assert.equal(last?.content?.[1].text, "hit");
});
