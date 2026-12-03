// D268/D275: one long-call notice per run, tool and window: the context filter, both delivery paths, the test_run tool and the defaults.
import { test } from "node:test";
import * as fs from "node:fs";
import assert from "node:assert/strict";
import { OPEN_NOTICE_WINDOW_MS, dedupeToolCallNotices } from "../notices.ts";
import { DEFAULT_LONG_COMMANDS, isLongCommand } from "../opencommand.ts";
import { SUBAGENT_WAKE_TEXT } from "../idlecustom.ts";
import { r11Rig } from "./_r11rig.ts";

const notice = (runId: string, toolCallId: string | undefined, timestamp: number | undefined, currentTool = "bash") => ({
  role: "custom",
  customType: "subagent_control_notice",
  content: "Subagent needs attention: builder run-1",
  display: true,
  ...(timestamp !== undefined ? { timestamp } : {}),
  details: { noticeText: "n", event: { type: "needs_attention", reason: "tool_open_threshold", runId, ...(toolCallId ? { toolCallId } : {}), currentTool } },
});

test("context filter: a repeat of another call id within the window is dropped; after the window, another tool and another run stay", () => {
  const first = notice("r1", "c1", 1000);
  const out = dedupeToolCallNotices([first, notice("r1", "c2", 1000 + 60_000), notice("r1", undefined, 1000 + 61_000)]);
  assert.equal(out?.dropped, 2);
  assert.deepEqual(out?.messages, [first]);
  const later = notice("r1", "c3", 1000 + OPEN_NOTICE_WINDOW_MS);
  const read = notice("r1", "c4", 1500, "read");
  const other = notice("r2", "c5", 1500);
  const kept = dedupeToolCallNotices([first, later, notice("r1", "c6", 1000 + OPEN_NOTICE_WINDOW_MS + 10), read, other]);
  assert.deepEqual(kept?.messages, [first, later, read, other]);
});

test("context filter: a notice without a timestamp is kept and starts no window", () => {
  const a = notice("r1", "c1", undefined);
  const b = notice("r1", "c2", undefined);
  assert.equal(dedupeToolCallNotices([a, b]), null);
  const stamped = notice("r1", "c3", 5000);
  assert.equal(dedupeToolCallNotices([a, stamped, b]), null, "the unstamped ones neither start nor join a window");
});

test("adapter, busy path: the second long call of the tool in the window is hidden and leaves the context", async (t) => {
  const r = await r11Rig(t, { default: "standard" });
  const now = Date.now();
  const a = notice("run-1", "tc1", now);
  const b = notice("run-1", "tc2", now + 1000);
  const shownA = (await r.fire("message_end", { message: a })) as { message?: { display: boolean } } | undefined;
  assert.notEqual(shownA?.message?.display, false);
  const shownB = (await r.fire("message_end", { message: b })) as { message: { display: boolean } };
  assert.equal(shownB.message.display, false);
  const ctx = (await r.fire("context", { messages: [a, b, { role: "user", content: "x" }] })) as { messages: unknown[] } | undefined;
  assert.deepEqual(ctx?.messages, [a, { role: "user", content: "x" }]);
});

test("adapter, idle-wake path: a repeat with another call id starts no turn and is absent from the filtered context", async (t) => {
  const r = await r11Rig(t, { default: "standard" });
  const now = Date.now();
  const a = notice("run-1", "tc1", now);
  const b = notice("run-1", "tc2", now + 1000);
  r.ctx.sessionManager.getBranch = () => [{ type: "custom_message", ...a }] as never[];
  assert.notDeepEqual(await r.inputRun("extension", SUBAGENT_WAKE_TEXT), { action: "handled" });
  r.ctx.sessionManager.getBranch = () => [{ type: "custom_message", ...b }] as never[];
  assert.deepEqual(await r.inputRun("extension", SUBAGENT_WAKE_TEXT), { action: "handled" });
  const ctx = (await r.fire("context", { messages: [a, b] })) as { messages: unknown[] } | undefined;
  assert.deepEqual(ctx?.messages, [a]);
});

test("adapter: a notice for the test_run tool is hidden by its name and traced", async (t) => {
  const r = await r11Rig(t, { default: "standard" });
  const n = notice("run-1", "tc1", Date.now(), "test_run");
  const out = (await r.fire("message_end", { message: n })) as { message: { display: boolean } };
  assert.equal(out.message.display, false);
  const ev = r.events("attention_suppressed");
  assert.equal(ev.length, 1);
  assert.equal(ev[0].rule, "test_run");
  const ctx = (await r.fire("context", { messages: [n, { role: "user", content: "x" }] })) as { messages: unknown[] } | undefined;
  assert.equal(ctx?.messages.length, 1);
});

test("defaults: longCommands holds the two test-run patterns; isLongCommand matches the wrapper forms", () => {
  assert.ok(DEFAULT_LONG_COMMANDS.includes("foreman test-run"));
  assert.ok(DEFAULT_LONG_COMMANDS.includes("(?:\\S*/)?bin/foreman test-run"));
  assert.ok(isLongCommand("foreman test-run --wait x", DEFAULT_LONG_COMMANDS));
  assert.ok(isLongCommand("bin/foreman test-run -- npm test", DEFAULT_LONG_COMMANDS));
  assert.ok(isLongCommand("/opt/pf/bin/foreman test-run --targeted a.test.ts", DEFAULT_LONG_COMMANDS));
  const cfg = JSON.parse(fs.readFileSync(new URL("../../../config/foreman.defaults.json", import.meta.url), "utf8")) as { ceremony: { longCommands: string[] } };
  assert.deepEqual(cfg.ceremony.longCommands, [...DEFAULT_LONG_COMMANDS]);
});
