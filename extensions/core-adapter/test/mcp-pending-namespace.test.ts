// Pi 1.10 replaces codemode's `reachesTools` with `pi.registerPendingNamespace()` / `pi.getPendingNamespaces()`; Pi's MCP extension calls
// them on the api McpChild hands it. The proxy must pass both through to the real api object unchanged (this, arguments, return value).
import { test } from "node:test";
import assert from "node:assert/strict";
import { McpChild } from "../mcpchild.ts";

test("the McpChild proxy passes registerPendingNamespace and getPendingNamespaces through to the real api", () => {
  const calls: { fn: string; self: unknown; args: unknown[] }[] = [];
  const pending = new Map<string, Promise<unknown>>();
  const api: Record<string, unknown> = {
    on: () => {},
    registerTool: () => {},
    registerPendingNamespace(this: unknown, ...args: unknown[]) {
      calls.push({ fn: "register", self: this, args });
      pending.set(args[0] as string, args[1] as Promise<unknown>);
    },
    getPendingNamespaces(this: unknown, ...args: unknown[]) {
      calls.push({ fn: "get", self: this, args });
      return pending;
    },
  };
  const promise = Promise.resolve({ ok: true });
  let got: unknown;
  const createMcp = () => (pi: { registerPendingNamespace(ns: string, p: Promise<unknown>): void; getPendingNamespaces(): unknown }) => {
    pi.registerPendingNamespace("mcp", promise);
    got = pi.getPendingNamespaces();
  };
  new McpChild(api as never, { binding: { role: "builder" }, createMcp, resolveRoot: () => null }).install();
  assert.deepEqual(calls.map((c) => c.fn), ["register", "get"]);
  assert.equal(calls[0]!.args[0], "mcp");
  assert.equal(calls[0]!.args[1], promise);
  assert.equal(calls[0]!.self, api, "called on the real api object");
  assert.equal(calls[1]!.self, api);
  assert.equal(got, pending, "the return value is the real api's");
});
