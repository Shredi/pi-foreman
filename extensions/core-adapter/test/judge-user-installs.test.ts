// The user-level install rule of the judge prompt, the task line that skips the ledger block, the brief that keeps its tail, and the reason-first protected answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { judgeRequestText, judgeSystemPrompt, parseProtectedVerdict, protectedSystemPrompt, MAX_BRIEF_CHARS } from "../classifier.ts";
import type { JudgeCall } from "../classifier.ts";
import { applyLedgerItems, stripLeadingBlocks } from "../ledgerblock.ts";
import { briefBlock } from "../builderbrief.ts";
import { handoffBlock } from "../ladder.ts";

const CALL: JudgeCall = { tool: "bash", payload: "git push origin round/x", reason: "r", kind: "child", role: "builder", cwd: "/w", worktree: "/w", defaultBranch: "main" };
const fence = (text: string, name: string): string => text.split(`BEGIN DATA ${name} n1\n`)[1].split(`\nEND DATA ${name}`)[0];

test("the user-level install sentence is in all four judge prompts", () => {
  for (const reads of [false, true]) for (const sentences of [false, true]) {
    const p = judgeSystemPrompt(reads, sentences);
    assert.match(p, /A third exception: an install or setting that changes only the user's own files outside the session's folders and needs no admin rights/);
    assert.match(p, /Git settings for credentials, hooks or remotes, settings that make another program run \(shell startup files, git options that run a program, ssh config\), secrets and anything that needs admin rights stay owner or refuse whatever the task line says/);
    assert.match(p, /global-install \(an install that changes the machine, .* or one that changes only the user's own files/);
  }
});

const LEDGER = "- [ ] 1. Do the thing\n";
const BRIEF = "Push round/x after the tests pass";
/** The task of a builder launch as the child gets it: the real harness prepends, then the child's `Task: ` prefix. */
function sent(brief: string): string {
  const e: Record<string, unknown> = { agent: "builder", task: `${brief} (item 1)` };
  applyLedgerItems(e, LEDGER);
  return `Task: ${e.task as string}`;
}

test("the task line of a real builder launch starts with the brief", () => {
  const task = sent(BRIEF);
  assert.ok(task.startsWith("Task: [pi-foreman ledger items]"));
  assert.equal(stripLeadingBlocks(task), `${BRIEF} (item 1)`);
  const text = judgeRequestText({ ...CALL, launchTask: task }, "n1");
  assert.equal(fence(text, "TASK"), `${BRIEF} (item 1)`);
  assert.ok(!fence(text, "TASK").includes("Protected files"));
});

test("an explorer brief and a rung-up handoff in front are skipped too, in any order", () => {
  const inner = sent(BRIEF).slice("Task: ".length);
  const ex = briefBlock({ runId: "r1", summary: "found things", resultPath: null });
  const ho = handoffBlock({ role: "builder", runId: "r0", cause: "stuck", summary: "did part", resultPath: null } as never, []);
  for (const task of [`Task: ${ho}${ex}${inner}`, `Task: ${ex}${ho}${inner}`, `${ho}${inner}`]) assert.equal(stripLeadingBlocks(task), `${BRIEF} (item 1)`);
});

test("a block without its close marker leaves the text whole; plain and ledger-only tasks keep the old line", () => {
  const open = "[pi-foreman ledger items] The ledger text of the items this task cites; it is the contract.\n- [ ] 1. x\nrest";
  assert.equal(stripLeadingBlocks(open), open);
  assert.equal(stripLeadingBlocks("plain task"), "plain task");
  const only = "[pi-foreman ledger items] The ledger text of the items this task cites; it is the contract.\n- [ ] 1. x\n[end of ledger items]\n";
  assert.ok(fence(judgeRequestText({ ...CALL, launchTask: only }, "n1"), "TASK").startsWith("[pi-foreman ledger items]"));
});

test("a long brief keeps its head and its last line, with the middle marked, and a brief at the cap is sent whole", () => {
  const long = `${"a".repeat(6000)}\nFinally push the branch round/x.`;
  const text = judgeRequestText({ ...CALL, launchTask: long }, "n1");
  assert.ok(text.includes("Finally push the branch round/x."));
  assert.ok(text.includes("a".repeat(2000)));
  assert.ok(text.includes("[... middle of the brief left out ...]"));
  const short = "b".repeat(MAX_BRIEF_CHARS);
  assert.ok(judgeRequestText({ ...CALL, launchTask: short }, "n1").includes(short), "a brief at the cap is sent whole");
});

test("the protected answer asks for the reason first, and a reason-first reply parses", () => {
  assert.match(protectedSystemPrompt(), /\{"reason":"<=200 chars","verdict":/);
  assert.match(protectedSystemPrompt(), /Write the reason first and let the verdict follow from it/);
  const r = parseProtectedVerdict('{"reason":"reads only","verdict":"allow","effect":"read","confidence":"high","entry":null}', []);
  assert.ok(!("error" in r), JSON.stringify(r));
});
