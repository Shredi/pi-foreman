import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pageLinks } from "../pagelinks.ts";
import { parsePagesJson } from "../pages.ts";
import { endRecord, launch, type Rig } from "./_hsrig.ts";
import type { RecSpec } from "./_verdict-rig.ts";

export const fail = { verdict: "fail", findings: [{ kind: "defect", file: "src/x.ts", line: 7, text: "a defect" }] } satisfies RecSpec;
export const start = (a: Rig, cwd: string) => launch(a, "reviewer", "[pre-pr] review this branch", { cwd });
export async function review(a: Rig, cwd: string) {
  const run = await start(a, cwd);
  assert.equal(run.blocked, null);
  await endRecord(a, run, "reviewer", fail, cwd);
}
export const ask = (a: Rig) => a.fire("tool_execution_end", { toolName: "ask_user_question", toolCallId: "q1", isError: false,
  result: { details: { answers: [{ questionIndex: 0, question: "Go on?", kind: "option", answer: "yes" }], cancelled: false } } });
export const refuse = async (a: Rig, cwd: string) => (await launch(a, "builder", "fix the work", { cwd, size: { files: ["src/x.ts"] } })).blocked ?? "";
export const pages = (project: string, a: Rig) => path.join(project, ".workflow", "scratch", "show", a.ctx.sessionManager.getSessionId(), "pages");
export function entry(dir: string, n: number) {
  try { return parsePagesJson(fs.readFileSync(path.join(dir, "pages.json"), "utf8"))?.pages.find((p) => p.id === `note-${n}`); } catch { return undefined; }
}
export const html = (dir: string, n: number) => fs.readFileSync(path.join(dir, `note-${n}.html`), "utf8");
export async function until(fn: () => boolean | Promise<boolean>, hint: string) {
  const end = Date.now() + 3000;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(20);
  }
  assert.fail(hint);
}
export const settled = (dir: string, n: number) => until(() => entry(dir, n)?.state === "settled", `note-${n} not settled`);
export function mockUrl(t: TestContext, url: typeof pageLinks.url = async () => null) {
  const mock = t.mock.method(pageLinks, "url", url);
  t.after(() => mock.mock.restore());
}
