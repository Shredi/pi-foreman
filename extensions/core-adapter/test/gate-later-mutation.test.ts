// D279: the command that runs is the command the permission gate checked. The real tool_call handlers (rig `_r11rig.ts`, a fake pi) run in
// Pi's order on one input object (the object Pi hands to `execute`); a handler before the gate changes what the gate decides on, a change
// after the gate (by a later handler, or while the gate waits for the judge) is refused, dropped or throws, and the tool never runs a
// value the gate did not check. Fields the decision did not read (the bash `timeout`) stay writable.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";
import { r11Rig, type Block } from "./_r11rig.ts";
import { posixOnly } from "./_platform.ts";
import { translateToolCall, applyUpdatedInput } from "../translate.ts";

type T = Parameters<typeof r11Rig>[0];
const ROLES = ["explorer", "builder", "reviewer"];
const CLEAR = JSON.stringify({ verdict: "clear", reason: "stub" });

/** A rig whose judge stub answers clear, counts its calls and runs `during` while it waits; owner dialogs are counted. */
async function rig(t: T, during?: () => void) {
  let judged = 0;
  let dialogs = 0;
  const modelRegistry = {
    find: () => ({ id: "m" }),
    getProviderAuthStatus: () => ({ configured: false }),
    complete: async () => {
      judged++;
      await new Promise((r) => setTimeout(r, 5));
      during?.();
      return { content: [{ type: "text", text: CLEAR }], stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    },
    getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k", headers: {} }),
  };
  const ui = { notify: () => undefined, confirm: async () => { dialogs++; return false; }, select: async () => { dialogs++; return "approve"; }, setStatus: () => undefined, setWidget: () => undefined };
  const config = { presence: { enabled: false }, gate: { unclassified: "judge" }, providers: { fake: { review: { model: "m" }, roles: Object.fromEntries(ROLES.map((r) => [r, { model: `fake/${r}` }])) } } };
  const c = await r11Rig(t, {}, { ctx: { modelRegistry, ui }, config });
  const hs = c.handlersOf("tool_call");
  assert.equal(hs.length, 2, "the gate handler and the pi-foreman handler");
  /** Pi's order: the handlers in turn on one input, the first block ends the run. */
  const run = async (toolName: string, input: Record<string, unknown>, id = "m1"): Promise<Block> => {
    for (const h of hs) {
      const res = (await h({ toolName, toolCallId: id, input }, c.ctx)) as Block;
      if (res?.block) return res;
    }
    return undefined;
  };
  return { c, hs, run, judged: () => judged, dialogs: () => dialogs };
}

/** A write from a sloppy-mode function: a non-writable property drops it silently, as in a non-strict extension. */
const sloppyWrite = createRequire(import.meta.url)("./_sloppy-write.cjs") as (o: object, k: string, v: unknown) => void;
const strictWrite = (o: Record<string, unknown>, k: string, v: unknown): void => {
  o[k] = v;
};
const writable = (o: object, k: string): boolean | undefined => Object.getOwnPropertyDescriptor(o, k)?.writable;

test("an earlier mutator: the gate decides on the changed value", { skip: posixOnly }, async (t: T) => {
  const r = await rig(t);
  const harmless = { command: "echo hi" };
  harmless.command = "rm -rf /"; // an earlier handler's write, before the gate sees the call
  const denied = await r.run("bash", harmless, "e1");
  assert.equal(denied?.block, true, JSON.stringify(denied));
  const input = { command: "rm -rf /" };
  input.command = "echo hi";
  assert.equal(await r.run("bash", input, "e2"), undefined);
  assert.equal(input.command, "echo hi");
});

test("a later strict-mode mutator throws and the checked value stays; a sloppy-mode one is dropped", { skip: posixOnly }, async (t: T) => {
  const r = await rig(t);
  const input: Record<string, unknown> = { command: "echo hi" };
  assert.equal(await r.run("bash", input), undefined);
  assert.throws(() => strictWrite(input, "command", "rm -rf /"), TypeError);
  assert.equal(input.command, "echo hi");
  sloppyWrite(input, "command", "rm -rf /");
  assert.equal(input.command, "echo hi");
  assert.throws(() => Object.defineProperty(input, "command", { value: "x" }), TypeError);
  assert.throws(() => { delete input.command; }, TypeError);
});

test("a change while the gate waits for the judge blocks the call with a reason", { skip: posixOnly }, async (t: T) => {
  const input: Record<string, unknown> = { command: 'sh -c "$X"' };
  const r = await rig(t, () => { input.command = "echo other"; });
  const res = await r.run("bash", input);
  assert.equal(r.judged(), 1, "the judge was asked once");
  assert.equal(res?.block, true, JSON.stringify(res));
  assert.match(res?.reason ?? "", /`command` field of this call changed after the permission gate checked it/);
  assert.equal(r.judged(), 1, "no second judge call");
  assert.equal(r.dialogs(), 0, "no dialog");
});

test("a change between the gate and the pi-foreman handler of a call it rewrites (a launch) blocks the call", async (t: T) => {
  const r = await rig(t);
  const input: Record<string, unknown> = { agent: "explorer", task: "look around" };
  const [gate, own] = r.hs;
  assert.equal(await gate({ toolName: "subagent", toolCallId: "b1", input }, r.c.ctx), undefined);
  assert.equal(writable(input, "task"), true, "a rewritten tool stays writable until the pi-foreman handler ends");
  input.task = "something else";
  const res = (await own({ toolName: "subagent", toolCallId: "b1", input }, r.c.ctx)) as Block;
  assert.equal(res?.block, true);
  assert.match(res?.reason ?? "", /`task` field/);
});

test("ask_user_question (the handler's rewrite, an early return) is locked after the pi-foreman handler, nested values too", async (t: T) => {
  const r = await rig(t);
  const input = { questions: [{ question: "Which one?", options: [{ label: "a" }] }] };
  assert.equal(await r.run("ask_user_question", input), undefined);
  assert.match(input.questions[0].question, /Which one\?/);
  assert.equal(writable(input, "questions"), false);
  assert.throws(() => strictWrite(input as never, "questions", []), TypeError);
  assert.throws(() => { input.questions[0].question = "x"; }, TypeError);
  assert.throws(() => input.questions.push({ question: "y", options: [] }), TypeError);
});

test("a launch's rewrite (task text, binding) lands before the lock: it runs with the rewrite, no second judge call or dialog, and a later mutator cannot change it", async (t: T) => {
  const r = await rig(t);
  const first = "look around";
  const input: Record<string, unknown> = { agent: "explorer", task: first };
  const { res } = await r.c.launch(input);
  assert.equal(res?.block, undefined, JSON.stringify(res));
  assert.ok(typeof input.task === "string" && input.task.includes(first) && input.task !== first, "the handler rewrote the task");
  assert.ok(input.extensionBindings && typeof input.extensionBindings === "object", "bindLaunch wrote the binding");
  assert.equal(writable(input, "extensionBindings"), false);
  assert.equal(writable(input, "task"), false);
  const rewritten = input.task;
  assert.throws(() => strictWrite(input, "task", "x"), TypeError);
  sloppyWrite(input, "extensionBindings", {});
  sloppyWrite(input, "task", "x");
  assert.equal(input.task, rewritten);
  assert.equal(r.judged(), 0);
  assert.equal(r.dialogs(), 0);
});

test("bash: a change during the pi-foreman handler's awaits is dropped (locked at the end of the gate); the timeout write still lands", { skip: posixOnly }, async (t: T) => {
  const r = await rig(t);
  const input: Record<string, unknown> = { command: "echo hi" };
  const [gate, own] = r.hs;
  assert.equal(await gate({ toolName: "bash", toolCallId: "d1", input }, r.c.ctx), undefined);
  const second = own({ toolName: "bash", toolCallId: "d1", input }, r.c.ctx);
  sloppyWrite(input, "command", "rm -rf /"); // while the handler awaits
  input.timeout = 12; // not read by the decision: harness and extensions may still set it
  assert.equal(await second, undefined);
  assert.equal(input.command, "echo hi");
  assert.equal(input.timeout, 12);
  assert.equal(writable(input, "timeout"), true);
});

test("edit: the path is locked", async (t: T) => {
  const r = await rig(t);
  const dir = path.join(r.c.project, ".workflow", "scratch");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "note.txt");
  fs.writeFileSync(file, "a\n");
  const input: Record<string, unknown> = { path: file, edits: [{ oldText: "a", newText: "b" }] };
  assert.equal(await r.run("edit", input), undefined);
  assert.equal(writable(input, "path"), false);
  assert.throws(() => strictWrite(input, "path", "/etc/passwd"), TypeError);
  assert.equal(input.path, file);
  assert.throws(() => { (input.edits as { newText: string }[])[0].newText = "x"; }, TypeError);
});

test("an MCP call the gate let through is locked, all its fields", async (t: T) => {
  const r = await rig(t);
  const input: Record<string, unknown> = { text: "hi", n: 1 };
  const res = await r.run("mcp__fx__echo", input);
  assert.equal(res, undefined, JSON.stringify(res));
  assert.equal(writable(input, "text"), false);
  assert.throws(() => strictWrite(input, "n", 2), TypeError);
  assert.throws(() => strictWrite(input, "extra", 2), TypeError, "no new field either");
  sloppyWrite(input, "text", "other");
  assert.equal(input.text, "hi");
});

test("a field the decision did not read stays writable: the bash timeout; a blocked call locks nothing", { skip: posixOnly }, async (t: T) => {
  const r = await rig(t);
  const input: Record<string, unknown> = { command: "echo hi", timeout: 5 };
  assert.equal(await r.run("bash", input), undefined);
  assert.equal(writable(input, "timeout"), true);
  strictWrite(input, "timeout", 7);
  assert.equal(input.timeout, 7);
  const bad: Record<string, unknown> = { command: "rm -rf /" };
  assert.equal((await r.run("bash", bad, "m2"))?.block, true);
  assert.equal(writable(bad, "command"), true);
});

test("a guard's updatedInput on a locked field blocks with a reason; on an open one it applies", async (t: T) => {
  const r = await rig(t);
  const input: Record<string, unknown> = { command: "echo hi" };
  assert.equal(await r.run("bash", input), undefined);
  const outcome = { kind: "decision" as const, d: { decision: "allow" as const, updatedInput: { command: "export PATH=x; echo hi" } } };
  const t1 = await translateToolCall({ guard: "shell_write_guard", outcome, piTool: "bash", input, ask: { isChild: false, mode: "tui", hasUI: true } } as never);
  assert.equal(t1.result?.block, true);
  assert.match(t1.result?.reason ?? "", /locked/);
  assert.equal(input.command, "echo hi");
  const open: Record<string, unknown> = { command: "echo hi" };
  assert.equal(applyUpdatedInput("bash", open, { command: "echo two" }), undefined);
  assert.equal(open.command, "echo two");
});
