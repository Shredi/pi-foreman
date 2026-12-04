// D307: the close flow marks its own shutdown before the flow resets, so the session_shutdown handler can tell a pi-foreman close from an interruption.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { closePrompt, INTERCOM_OUTBOX_EVENT, registerClose } from "../close.ts";
import { trackedTmp } from "./_tmpbase.ts";

type H = (e: unknown, c: unknown) => Promise<unknown>;
const cwd = fs.realpathSync.native(trackedTmp("pf-close-mark-"));
fs.mkdirSync(path.join(cwd, ".workflow"));

test("a foreman:close that ends in ctx.shutdown() is reported once by shutdownByClose, also after the flow reset; without a close it is false", async () => {
  const handlers = new Map<string, H>();
  const pi = {
    on: (n: string, h: H) => void handlers.set(n, h),
    sendUserMessage: () => undefined,
    events: {
      on: (_ev: string, fn: (d: unknown) => void) => {
        (pi as unknown as { fn: (d: unknown) => void }).fn = fn;
        return () => undefined;
      },
      emit: (ev: string, d: unknown) => {
        if (ev !== INTERCOM_OUTBOX_EVENT) return;
        queueMicrotask(() => (pi as unknown as { fn: (d: unknown) => void }).fn({ requestId: (d as { requestId: string }).requestId, status: "sent" }));
      },
    },
  };
  const c = registerClose(pi as never, {
    platform: process.platform,
    activeWaits: () => [],
    activeRuns: () => 0,
    session: async () => ({ id: "s1", isChild: false, cwd, config: () => ({}), trace: () => undefined, markCause: () => undefined, runSync: async () => ({ text: "", ok: true }), retro: async () => "" }),
  });
  assert.equal(c.shutdownByClose("s1"), false);
  const seen: boolean[] = [];
  const ctx = { hasUI: true, isIdle: () => true, shutdown: () => void seen.push(c.closing("s1")), ui: { notify: () => undefined }, sessionManager: { getSessionId: () => "s1", getBranch: () => [] } };
  const file = ".workflow/r.md";
  const msg = { role: "custom", customType: "intercom_message", details: { from: { id: "parent-1", name: "p" }, message: { id: "m1", content: { text: `foreman:close ${file}` } } } };
  const before = [process.env.PI_FOREMAN_PARENT_INTERCOM, process.env.PI_FOREMAN_HANDOFF_DIR, process.env.PI_SUBAGENT_CHILD];
  process.env.PI_FOREMAN_PARENT_INTERCOM = "parent-1";
  delete process.env.PI_FOREMAN_HANDOFF_DIR;
  delete process.env.PI_SUBAGENT_CHILD;
  try {
    await handlers.get("message_end")!({ message: msg }, ctx);
    await handlers.get("input")!({ text: closePrompt(file), source: "extension" }, ctx);
    await handlers.get("message_end")!({ message: { role: "assistant", stopReason: "stop" } }, ctx);
    await handlers.get("agent_settled")!({}, ctx);
    await new Promise((r) => setImmediate(r));
  } finally {
    const [a, b, d] = before;
    for (const [k, v] of [["PI_FOREMAN_PARENT_INTERCOM", a], ["PI_FOREMAN_HANDOFF_DIR", b], ["PI_SUBAGENT_CHILD", d]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  assert.deepEqual(seen, [false], "the flow is already reset when ctx.shutdown() runs: closing() alone cannot tell");
  assert.equal(c.shutdownByClose("s1"), true);
  assert.equal(c.shutdownByClose("s1"), false, "read once");
});
