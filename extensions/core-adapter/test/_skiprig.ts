import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import type { TestContext } from "node:test";
import { setup, type Rig } from "./_hsrig.ts";

export const A = "example/quick:low", B = "alternate/quick:low";
export const HIGH = "example/deep:high", MID = "alternate/deep:high", FIRST = "reserve/deep:high";
export const LIMIT = "The usage limit has been reached";
export const LOGIN = "OAuth session expired";
export const SAFETY = "This content was flagged for possible safety risk.";
export const PLAN = ".workflow/scratch/plan-widget.md";
export const ranked = [A, B, FIRST, MID, HIGH];
const base = (ref: string) => ref.split(":")[0];
const ranks = [
  { match: "foreman", tier: 0 }, { match: "*/deep", tier: 1 }, { match: "*/quick", tier: 2 }, { match: "*/review", tier: 2 },
];

export async function fixture(t: TestContext, { list = [A, B], catalog = list, repo = false }: { list?: string[]; catalog?: string[]; repo?: boolean } = {}) {
  const roles = { builder: { model: list }, explorer: { model: list }, reviewer: { model: ["example/review", "alternate/review"] } };
  const cfg = { providers: {
    fake: { review: { model: "fake/review" }, roles, ranks },
    mirror: { review: { model: "fake/review" }, roles, ranks },
    switcher: { review: { model: "fake/review" }, roles: { ...roles, explorer: { model: [...list, "reserve/research"] } }, ranks },
  } };
  const { a, root, w } = await setup(t, { cfg, noRepo: !repo,
    ceremony: { highStakes: {}, reviewPerRevision: false, revisionRounds: { standard: 30 } },
    before: repo ? (project) => fs.writeFileSync(path.join(project, "change.ts"), "export {};\n") : undefined });
  Object.assign(a.ctx.modelRegistry, { getAvailable: () => [...catalog, ...roles.reviewer.model].map((ref) => {
    const [provider, id] = base(ref).split("/");
    return { provider, id };
  }) });
  return { a, w, file: path.join(root, "record.jsonl") };
}

let n = 0;
export async function call(a: Rig, input: Record<string, unknown>, expected?: string | string[]) {
  const id = `skip${++n}`;
  const event = { toolName: "subagent", toolCallId: id, input };
  await a.fire("message_end", { message: { role: "assistant", content: [{ type: "toolCall", id, name: "subagent", arguments: input }] } });
  const block = await a.fire("tool_call", event) as { reason?: string } | undefined;
  if (expected !== undefined) {
    assert.equal(block, undefined, block?.reason);
    if (typeof expected === "string") assert.equal(input.model, expected);
    else assert.deepEqual(((input.tasks ?? input.chain) as { model: string }[]).map((e) => e.model), expected);
  }
  const result = block ? undefined : await a.fire("tool_result", { ...event, details: { runId: `run-${id}` }, isError: false, content: [{ type: "text", text: "started" }] }) as { content?: { text: string }[] } | undefined;
  return { id, blocked: block?.reason, receipt: result?.content?.map((row) => row.text).join("\n") ?? "", input };
}
export const start = (a: Rig, agent: string, model?: string, extra: Record<string, unknown> = {}) => call(a, { agent, task: "Inspect the change.", ...extra }, model);

export function finish(a: Rig, id: string, agent: string, file: string, error: string | null, actual: string, extra: Record<string, unknown> = {}, requestedModel?: string) {
  const [provider, model] = base(actual).split("/");
  fs.writeFileSync(file, JSON.stringify({ type: "message", message: { role: "assistant", provider, model, stopReason: error ? "error" : "stop", errorMessage: error } }) + "\n");
  a.endEvent({ runId: `run-${id}`, agent, success: !error, results: [{ agent, sessionFile: file, requestedModel, success: !error }], ...extra });
}
