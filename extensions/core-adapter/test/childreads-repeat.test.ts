import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { ChildReads, type ChildLimits } from "../childreads.ts";
import { BINDING_NS, BINDINGS_ENV } from "../usage.ts";
import { world } from "./_r46world.ts";

const settle = (c: ChildReads, tool: string, id: string, text: string, error = false) => c.settle(tool, id, text, error);
const limits = { warn: 8, deny: 10, max: 120 };
function result(c: ChildReads, tool: string, id: string, text: string, o: { command?: string; error?: boolean; limits?: ChildLimits } = {}) {
  assert.notEqual(c.check(tool, id, { command: o.command }, o.limits ?? limits).kind, "deny");
  return settle(c, tool, id, text, o.error);
}

test("whole file then pieces leaves one counted read, also with CRLF", () => {
  const c = new ChildReads();
  assert.equal(result(c, "read", "file", "  first line\r\n\r\nsecond line  \r\n"), false);
  for (const [id, text] of [["one", "first line\n"], ["two", "\tsecond line\r\n"]]) result(c, "read", id, text);
  assert.equal(c.count, 1);
});

test("a diff copy with a small header and sed of part of it are repeats", () => {
  const c = new ChildReads();
  const line = "+new explanation of the exit status for a missing file";
  const diff = `diff --git a/file.txt b/file.txt\n${line}\n-old explanation\n`;
  result(c, "bash", "diff", diff, { command: "git diff" });
  result(c, "read", "copy", `copy\n${diff}`);
  result(c, "bash", "part", line, { command: "sed -n '2p' copy.txt" });
  assert.equal(c.count, 1);
});

test("new grep text, empty results and errors each count", () => {
  const c = new ChildReads();
  assert.equal(result(c, "grep", "match", "src/file.ts:7: matching text"), false);
  assert.equal(result(c, "read", "empty", "\r\n \n"), false);
  assert.equal(result(c, "read", "error", "src/file.ts:7: matching text\n!", { error: true }), false);
  assert.equal(c.count, 3);
  assert.equal(result(c, "read", "again", "!"), true, "delivered error text can be recognized by a later successful read");
  assert.equal(c.count, 3);
});

test("exactly ten percent new text is free but just above it counts", () => {
  const c = new ChildReads();
  result(c, "read", "known", "123456789");
  assert.equal(result(c, "read", "edge", "123456789\na"), true);
  assert.equal(result(c, "read", "above", "123456789\nbc"), false);
  assert.equal(c.count, 2);
});

test("total cap refuses even repeats, reports the total, and lets previously allowed ids through", () => {
  for (const role of ["builder", "reviewer"]) {
    const c = new ChildReads();
    const l = { warn: 1, deny: 2, max: 3, role };
    settle(c, "other", "seed", "known");
    for (const id of ["one", "two", "three"]) result(c, "read", id, "known", { limits: l });
    assert.equal(c.count, 0);
    assert.deepEqual(c.check("read", "one", {}, l), { kind: "allow" });
    const d = c.check("read", "four", {}, l);
    assert.equal(d.kind, "deny");
    if (d.kind !== "deny") continue;
    assert.equal(d.count, 3);
    assert.match(d.reason, /\[child_read_budget_exceeded\].*3.*maximum/i);
    assert.match(d.reason, /all read calls.*repeats included/i);
    assert.match(d.reason, /no higher allowance is possible/i);
    if (role === "builder") {
      assert.match(d.reason, /make your edits now/i);
      assert.doesNotMatch(d.reason, /return your report/i);
    } else assert.match(d.reason, /return your report/i);
  }
});

test("nested codemode reads count once and only the outer result seeds repeats", () => {
  const c = new ChildReads();
  const known = "already delivered".repeat(12);
  settle(c, "other", "seed", known);
  assert.equal(result(c, "read", "script/1", known), false);
  assert.equal(result(c, "read", "script/2", "private to script"), false);
  assert.equal(settle(c, "codemode", "script", `${known}\nvisible from script`), false);
  assert.equal(c.count, 1);
  assert.equal(result(c, "read", "visible", "visible from script"), true);
  assert.equal(result(c, "read", "private", "private to script"), false);
  assert.equal(c.count, 2);
});

test("adapter warns once at the result, traces repeats instead, and leaves other sessions alone", async (t) => {
  const w = world(t, { ceremony: { childReads: { reviewer: { warn: 1, deny: 4 } }, foremanReads: { before: { warn: 1, every: 1 } } } });
  const saved = process.env[BINDINGS_ENV];
  t.after(() => { if (saved === undefined) delete process.env[BINDINGS_ENV]; else process.env[BINDINGS_ENV] = saved; });
  process.env[BINDINGS_ENV] = JSON.stringify({ [BINDING_NS]: { foremanSession: "parent", role: "reviewer", launchId: "read-test" } });
  const child = await w.adapter("startup", { independent: true, roleChild: true });
  delete process.env[BINDINGS_ENV];
  const events = async () => (await w.traceEvents()).filter((e) => e.event === "child_read_budget").map(({ role, action, count, allowance }) => ({ role, action, count, allowance }));
  const call = (id: string, toolName = "read") => ({ toolName, toolCallId: id, input: { path: path.join(w.project, "file.txt") } });
  const deliver = async (session: typeof child, e: ReturnType<typeof call>, text: string) => {
    const r = await session.fire("tool_result", { ...e, details: {}, content: [{ type: "text", text }], isError: false }) as { content?: { text?: string }[] } | undefined;
    return (r?.content ?? []).map((p) => p.text).join("\n");
  };
  const seen = call("seed", "codemode");
  await deliver(child, seen, "visible to the reviewer");
  const repeated = call("repeat");
  assert.equal(await child.fire("tool_call", repeated), undefined);
  assert.deepEqual(await events(), [], "no trace at check time");
  assert.doesNotMatch(await deliver(child, repeated, "visible to the reviewer"), /read budget/);
  const outer = call("outer", "codemode");
  const nested = call("outer/1");
  assert.equal(await child.fire("tool_call", nested), undefined);
  assert.equal(await deliver(child, nested, "visible to the reviewer"), "", "the nested result is not rewritten");
  assert.match(await deliver(child, outer, "visible to the reviewer"), /read budget 1 of 4/);
  assert.deepEqual(await events(), [
    { role: "reviewer", action: "repeat", count: 0, allowance: 4 },
    { role: "reviewer", action: "warn", count: 1, allowance: 4 },
  ]);
  const spy = t.mock.method(ChildReads.prototype, "settle");
  const noBudget = await w.adapter("startup", { independent: true, roleChild: true });
  const free = call("no-budget");
  assert.equal(await noBudget.fire("tool_call", free), undefined);
  assert.equal(await deliver(noBudget, free, "another result"), "");
  const foreman = await w.adapter("startup", { independent: true });
  for (const id of ["foreman-1", "foreman-2"]) {
    const e = call(id);
    assert.equal(await foreman.fire("tool_call", e), undefined);
    assert.match(await deliver(foreman, e, "one answer"), /read/i);
  }
  assert.equal(spy.mock.callCount(), 0, "neither the unbudgeted child nor the foreman retains text");
  assert.equal((await events()).length, 2);
});

test("once stored text reaches eight million characters new text still counts", () => {
  const c = new ChildReads();
  const full = "x".repeat(8_000_000);
  settle(c, "other", "fill", full);
  assert.equal(result(c, "read", "retained", full), true);
  assert.equal(result(c, "read", "first", "not stored"), false);
  assert.equal(result(c, "read", "second", "not stored"), false);
  assert.equal(c.count, 2);
});
