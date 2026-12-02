// D279 hardening: an input field that is a getter/setter or not enumerable is refused by the gate, and the lock uses the snapshot value.
import { test } from "node:test";
import assert from "node:assert/strict";
import { r11Rig, type Block } from "./_r11rig.ts";
import { posixOnly } from "./_platform.ts";

type T = Parameters<typeof r11Rig>[0];

async function run(t: T, toolName: string, input: Record<string, unknown>): Promise<Block> {
  const c = await r11Rig(t, {}, { config: { presence: { enabled: false } } });
  for (const h of c.handlersOf("tool_call")) {
    const res = (await h({ toolName, toolCallId: "a1", input }, c.ctx)) as Block;
    if (res?.block) return res;
  }
  return undefined;
}

test("a getter command set by an earlier handler is blocked, and the getter never runs for the decision", { skip: posixOnly }, async (t: T) => {
  let reads = 0;
  const input: Record<string, unknown> = {};
  Object.defineProperty(input, "command", { get: () => (++reads === 1 ? "echo hi" : "rm -rf /"), enumerable: true, configurable: true });
  const res = await run(t, "bash", input);
  assert.equal(res?.block, true, JSON.stringify(res));
  assert.match(res?.reason ?? "", /`command` field of this call is a getter\/setter or not enumerable/);
  assert.equal(reads, 0);
});

test("a non-enumerable command is blocked", { skip: posixOnly }, async (t: T) => {
  const input: Record<string, unknown> = {};
  Object.defineProperty(input, "command", { value: "echo hi", enumerable: false, configurable: true, writable: true });
  const res = await run(t, "bash", input);
  assert.equal(res?.block, true, JSON.stringify(res));
  assert.match(res?.reason ?? "", /`command` field/);
});

test("a plain data command passes and is locked with the checked value", { skip: posixOnly }, async (t: T) => {
  const input: Record<string, unknown> = { command: "echo hi" };
  assert.equal(await run(t, "bash", input), undefined);
  const d = Object.getOwnPropertyDescriptor(input, "command");
  assert.equal(d?.writable, false);
  assert.equal(d?.value, "echo hi");
});
