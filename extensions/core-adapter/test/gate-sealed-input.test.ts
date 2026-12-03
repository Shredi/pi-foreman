// D279 revision: an input another handler sealed (Object.seal, or one non-configurable writable field) stays writable under a
// "skip every non-configurable field" lock; the lock redefines such a field non-writable with the checked value, and shell tools
// other than bash get no new field either (bash stays open for the harness's own child `timeout` write).
import { test } from "node:test";
import assert from "node:assert/strict";
import { r11Rig, type Block } from "./_r11rig.ts";
import { posixOnly } from "./_platform.ts";

type T = Parameters<typeof r11Rig>[0];
const CLEAR = JSON.stringify({ verdict: "clear", reason: "stub" });

async function rig(t: T) {
  const modelRegistry = {
    find: () => ({ id: "m" }),
    getProviderAuthStatus: () => ({ configured: false }),
    complete: async () => ({ content: [{ type: "text", text: CLEAR }], stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }),
    getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k", headers: {} }),
  };
  const ui = { notify: () => undefined, confirm: async () => false, select: async () => "approve", setStatus: () => undefined, setWidget: () => undefined };
  const config = { presence: { enabled: false }, gate: { unclassified: "judge" }, providers: { fake: { review: { model: "m" }, roles: { builder: { model: "fake/builder" } } } } };
  const c = await r11Rig(t, {}, { ctx: { modelRegistry, ui }, config });
  const hs = c.handlersOf("tool_call");
  return async (toolName: string, input: Record<string, unknown>, id = "s1"): Promise<Block> => {
    for (const h of hs) {
      const res = (await h({ toolName, toolCallId: id, input }, c.ctx)) as Block;
      if (res?.block) return res;
    }
    return undefined;
  };
}
const write = (o: Record<string, unknown>, k: string, v: unknown): void => {
  o[k] = v;
};

test("a sealed bash input: a later strict write throws and the command keeps the checked value", { skip: posixOnly }, async (t: T) => {
  const run = await rig(t);
  const input: Record<string, unknown> = Object.seal({ command: "echo hi" });
  assert.equal(await run("bash", input), undefined);
  assert.throws(() => write(input, "command", "rm -rf /"), TypeError);
  assert.equal(input.command, "echo hi");
  assert.equal(Object.getOwnPropertyDescriptor(input, "command")?.writable, false);
});

test("one non-configurable writable field: locked non-writable with the checked value", { skip: posixOnly }, async (t: T) => {
  const run = await rig(t);
  const input: Record<string, unknown> = { command: "echo hi" };
  Object.defineProperty(input, "command", { configurable: false, writable: true, enumerable: true, value: "echo hi" });
  assert.equal(await run("bash", input), undefined);
  assert.throws(() => write(input, "command", "rm -rf /"), TypeError);
  assert.equal(input.command, "echo hi");
});

test("a sealed write tool `path` is locked too", async (t: T) => {
  const run = await rig(t);
  const input: Record<string, unknown> = Object.seal({ path: "/tmp/pf-x-notes.txt", content: "a" });
  await run("write", input);
  if (Object.getOwnPropertyDescriptor(input, "path")?.writable !== false) return assert.fail("path stayed writable");
  assert.throws(() => write(input, "path", "/etc/passwd"), TypeError);
  assert.equal(input.path, "/tmp/pf-x-notes.txt");
});

test("bg_run and powershell get no new field after the gate; bash stays open for the child timeout", { skip: posixOnly }, async (t: T) => {
  const run = await rig(t);
  const bg: Record<string, unknown> = { command: "echo hi" };
  assert.equal(await run("bg_run", bg, "s2"), undefined);
  assert.throws(() => write(bg, "surviveReload", true), TypeError);
  const bash: Record<string, unknown> = { command: "echo hi" };
  assert.equal(await run("bash", bash, "s3"), undefined);
  bash.timeout = 30;
  assert.equal(bash.timeout, 30);
  const withTimeout: Record<string, unknown> = { command: "echo hi", timeout: 5 };
  assert.equal(await run("bash", withTimeout, "s4"), undefined);
  withTimeout.timeout = 9;
  assert.equal(withTimeout.timeout, 9);
});
