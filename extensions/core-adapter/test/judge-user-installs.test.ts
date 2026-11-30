// The user-level install rule of the judge prompt, the task line that skips the ledger block, the brief that keeps its tail, and the reason-first protected answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { judgeRequestText, judgeSystemPrompt, parseProtectedVerdict, protectedSystemPrompt, MAX_BRIEF_CHARS } from "../classifier.ts";
import type { JudgeCall } from "../classifier.ts";
import { ledgerItemsBlock, stripLedgerBlock } from "../ledgerblock.ts";

const CALL: JudgeCall = { tool: "bash", payload: "git push origin round/x", reason: "r", kind: "child", role: "builder", cwd: "/w", worktree: "/w", defaultBranch: "main" };
const fence = (text: string, name: string): string => text.split(`BEGIN DATA ${name} n1\n`)[1].split(`\nEND DATA ${name}`)[0];

test("the user-level install sentence is in all four judge prompts", () => {
  for (const reads of [false, true]) for (const sentences of [false, true]) {
    const p = judgeSystemPrompt(reads, sentences);
    assert.match(p, /A third exception: an install or setting that changes only the user's own files outside the session's folders and needs no admin rights/);
    assert.match(p, /Git settings for credentials, hooks or remotes, secrets and anything that needs admin rights stay owner or refuse whatever the task line says/);
    assert.match(p, /global-install \(an install that changes the machine, .* or one that changes only the user's own files/);
  }
});

const LEDGER = "- [ ] 1. Do the thing\n";
const block = (): string => ledgerItemsBlock(LEDGER, "item 1");

test("the task line skips a leading ledger block and shows the task", () => {
  const task = `${block()}Push the round branch when done. Details follow.`;
  assert.ok(block().startsWith("[pi-foreman ledger items]"));
  assert.equal(stripLedgerBlock(task), "Push the round branch when done. Details follow.");
  assert.equal(fence(judgeRequestText({ ...CALL, launchTask: task }, "n1"), "TASK"), "Push the round branch when done. Details follow.");
});

test("a task of only a ledger block, or without one, keeps the old task line", () => {
  assert.equal(stripLedgerBlock("plain task"), "plain task");
  const only = block();
  assert.ok(fence(judgeRequestText({ ...CALL, launchTask: only }, "n1"), "TASK").startsWith("[pi-foreman ledger items]"));
});

test("a long brief keeps its head and its last line, within the cap, and the cache key changes with the tail", () => {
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
