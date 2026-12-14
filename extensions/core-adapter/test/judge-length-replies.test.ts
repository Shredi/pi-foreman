import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Classifier } from "../classifier.ts";
import type { JudgeCall } from "../classifier.ts";
import { judgeReadScope } from "../judgereads.ts";

const read = (p: string) => JSON.stringify({ verdict: "read", paths: [p] });
const clear = JSON.stringify({ verdict: "clear", reason: "understood" });
const config = { providers: { fake: { roles: { review: { model: "fake/m" } } } } };

test("complete nonterminal length read retries instead of reading", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "judge-length-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scope = judgeReadScope({ cwd: root, worktree: root, agentDir: path.join(root, "agent"), config: {} })!;
  const call: JudgeCall = { tool: "bash", payload: "script", reason: "unknown", kind: "owner", role: "foreman", cwd: root, worktree: root, defaultBranch: "main", readScope: scope };
  const requests: string[] = [];
  const registry = { find: () => ({ id: "m" }), complete: async (_m: never, req: { messages: { content: string }[] }) => {
    requests.push(req.messages[0].content);
    return { content: [{ type: "text", text: requests.length === 1 ? read("missing") : clear }], stopReason: requests.length === 1 ? "length" : "stop" };
  } };
  const result = await new Classifier().judge(call, { registry: registry as never, config, provider: "fake", timeoutMs: 200 });
  assert.equal(result.clear, true);
  assert.equal(requests.length, 2);
  assert.match(requests[1], /reply was cut off/);
  assert.doesNotMatch(requests[1], /BEGIN DATA FILE/);
});

test("decoded terminal reads stop without retry, even when malformed, ambiguous or cut off", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "judge-terminal-decoded-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scope = judgeReadScope({ cwd: root, worktree: root, agentDir: path.join(root, "agent"), config: {} })!;
  const call: JudgeCall = { tool: "bash", payload: "script", reason: "unknown", kind: "owner", role: "foreman", cwd: root, worktree: root, defaultBranch: "main", readScope: scope };
  const malformed = '{"verdict":"read","paths":[],"extra":1}';
  for (const [reply, stopReason] of [[malformed, "stop"], [`${malformed}\n${clear}`, "stop"], [`${clear}\n${malformed}\n${clear}`, "stop"], [`${clear}\n${malformed}`, "stop"], [malformed, "length"]]) {
    let calls = 0;
    const registry = { find: () => ({ id: "m" }), complete: async () => {
      calls++;
      return { content: [{ type: "text", text: calls <= 20 ? read(`missing${calls}`) : reply }], stopReason: calls <= 20 ? "stop" : stopReason };
    } };
    const result = await new Classifier().judge(call, { registry: registry as never, config, provider: "fake", timeoutMs: 200 });
    assert.equal(result.clear, false, reply);
    assert.equal(!result.clear && result.cause, "model", reply);
    assert.equal(!result.clear && result.ask, undefined, reply);
    assert.match(result.reason, /read limit/);
    assert.equal(calls, 21, reply);
  }
});

test("complete terminal length non-read is discarded and retried", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "judge-length-final-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scope = judgeReadScope({ cwd: root, worktree: root, agentDir: path.join(root, "agent"), config: {} })!;
  const call: JudgeCall = { tool: "bash", payload: "script", reason: "unknown", kind: "owner", role: "foreman", cwd: root, worktree: root, defaultBranch: "main", readScope: scope };
  const requests: string[] = [];
  const registry = { find: () => ({ id: "m" }), complete: async (_m: never, req: { messages: { content: string }[] }) => {
    requests.push(req.messages[0].content);
    const n = requests.length;
    return { content: [{ type: "text", text: n <= 20 ? read(`missing${n}`) : clear }], stopReason: n === 21 ? "length" : "stop" };
  } };
  const result = await new Classifier().judge(call, { registry: registry as never, config, provider: "fake", timeoutMs: 200 });
  assert.equal(result.clear, true);
  assert.equal(requests.length, 22);
  assert.match(requests[21], /reply was cut off/);
});
