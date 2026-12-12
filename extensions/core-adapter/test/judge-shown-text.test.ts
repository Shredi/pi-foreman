// judge-asks item 2: the judge request says how much of each task text it sees (full, cut, none, withheld, not sent); a main session's owner message has its own block;
// the system text names the values and carries the rule for a cut text.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Classifier, MAX_BRIEF_CHARS, WITHHELD_TEXT, judgeRequestText, judgeSystemPrompt } from "../classifier.ts";
import { LEDGER_ITEMS_CLOSE, LEDGER_ITEMS_OPEN_PREFIX } from "../blockmarkers.ts";
import type { ClassifierCtx, JudgeCall } from "../classifier.ts";

const BASE: JudgeCall = { tool: "bash", payload: "git push --force origin topic", reason: "danger-git-push: x", kind: "child", role: "builder", cwd: "/w", worktree: "/w", defaultBranch: "main" };
const MAIN: JudgeCall = { ...BASE, kind: "owner", role: "foreman", ownerBlock: "" };
const lines = (t: string): string[] => t.split("\n").filter((l) => /^(task line|session brief|owner message|task text withheld for this call): /.test(l));
const long = (n: number, c = "x"): string => c.repeat(n);

test("task line: full, cut, none; a launch task with leading blocks is measured after the blocks are stripped", () => {
  assert.deepEqual(lines(judgeRequestText({ ...MAIN, ownerMessage: "short" }, "zq9")).slice(0, 1), ["task line: full"]);
  assert.deepEqual(lines(judgeRequestText({ ...MAIN, ownerMessage: long(161) }, "zq9")).slice(0, 1), ["task line: cut"]);
  assert.deepEqual(lines(judgeRequestText({ ...MAIN, ownerMessage: long(160) }, "zq9")).slice(0, 1), ["task line: full"]);
  assert.deepEqual(lines(judgeRequestText(MAIN, "zq9")).slice(0, 1), ["task line: none"]);
  // whitespace is flattened before it is counted: 200 spaces and newlines around a short text stay full
  assert.deepEqual(lines(judgeRequestText({ ...MAIN, ownerMessage: `${" \n".repeat(100)}short` }, "zq9")).slice(0, 1), ["task line: full"]);
  const blocks = `${LEDGER_ITEMS_OPEN_PREFIX} The ledger text of the items this task cites; it is the contract.\n${long(500, "l")}\n${LEDGER_ITEMS_CLOSE}\n`;
  const t = judgeRequestText({ ...BASE, launchTask: `${blocks}Push the topic branch.` }, "zq9");
  assert.deepEqual(lines(t)[0], lines(judgeRequestText({ ...BASE, launchTask: "Push the topic branch." }, "zq9"))[0]);
});

test("session brief: none without a launch task, full under the cap, cut over it with the brief marker, withheld on a withheld call", () => {
  assert.equal(lines(judgeRequestText(BASE, "zq9"))[1], "session brief: none");
  assert.equal(lines(judgeRequestText({ ...BASE, launchTask: long(MAX_BRIEF_CHARS) }, "zq9"))[1], "session brief: full");
  const cut = judgeRequestText({ ...BASE, launchTask: long(MAX_BRIEF_CHARS + 1) }, "zq9");
  assert.equal(lines(cut)[1], "session brief: cut");
  assert.match(cut, /\[\.\.\. middle of the brief left out \.\.\.\]/);
  assert.equal(lines(judgeRequestText({ ...BASE, launchTask: "task", withhold: true }, "zq9"))[1], "session brief: withheld");
});

test("a withheld call: task line withheld (or none), brief withheld, owner message not sent, task text withheld: yes; the owner block is left out", () => {
  const t = judgeRequestText({ ...MAIN, launchTask: "the handoff brief", withhold: true, ownerMessage: "owner words" }, "zq9");
  assert.deepEqual(lines(t), ["task line: withheld", "session brief: withheld", "owner message: not sent", "task text withheld for this call: yes"]);
  assert.ok(t.includes(WITHHELD_TEXT));
  assert.doesNotMatch(t, /owner's last message/);
  const noTask = judgeRequestText({ ...BASE, withhold: true }, "zq9");
  assert.deepEqual(lines(noTask), ["task line: none", "session brief: none", "task text withheld for this call: yes"]);
  // a withheld main call without a handoff brief keeps its owner task line, as before
  const keep = judgeRequestText({ ...MAIN, withhold: true, ownerMessage: "owner words" }, "zq9");
  assert.match(keep, /BEGIN DATA TASK zq9\nowner words\nEND DATA TASK zq9/);
  assert.deepEqual(lines(keep), ["task line: full", "session brief: none", "owner message: not sent", "task text withheld for this call: yes"]);
});

test("a withheld request is the same as today's apart from the shown-text section", () => {
  const withheld = judgeRequestText({ ...MAIN, launchTask: "brief", withhold: true, ownerMessage: "owner words" }, "zq9");
  const noSection = withheld.split("\n").filter((l) => !/^(## Task text shown|task line: |session brief: |owner message: |task text withheld for this call: )/.test(l)).join("\n");
  const today = judgeRequestText({ ...BASE, kind: "owner", role: "foreman", launchTask: "brief", withhold: true, ownerMessage: "owner words" }, "zq9").split("\n").filter((l) => !/^(## Task text shown|task line: |session brief: |owner message: |task text withheld for this call: )/.test(l)).join("\n");
  assert.equal(noSection, today, "ownerBlock changes nothing on a withheld call");
});

test("the owner message of a main session: own block, its own marker, full or cut; a main call without a message says none; a child request has no owner line", () => {
  const short = judgeRequestText({ ...MAIN, ownerMessage: "do the push", ownerBlock: "do the push" }, "zq9");
  assert.match(short, /## The owner's last message \(context only\)\nBEGIN DATA OWNER MESSAGE zq9\ndo the push\nEND DATA OWNER MESSAGE zq9/);
  assert.equal(lines(short)[2], "owner message: full");
  assert.doesNotMatch(short, /## The session brief/);
  const big = judgeRequestText({ ...MAIN, ownerMessage: "x", ownerBlock: `${long(2000, "a")}${long(2500, "b")}` }, "zq9");
  assert.equal(lines(big)[2], "owner message: cut");
  assert.match(big, /\[\.\.\. middle of the owner message left out \.\.\.\]/);
  assert.doesNotMatch(big, /middle of the brief/);
  assert.equal(lines(judgeRequestText(MAIN, "zq9"))[2], "owner message: none");
  const child = judgeRequestText({ ...BASE, ownerMessage: "owner words" }, "zq9");
  assert.deepEqual(lines(child).filter((l) => l.startsWith("owner message")), []);
  assert.doesNotMatch(child, /owner's last message/);
});

test("a main session with a handoff brief: the owner message sits in the owner block, not in the brief block", () => {
  const t = judgeRequestText({ ...MAIN, launchTask: "Read the handoff brief and proceed. Push the topic branch.", ownerBlock: "Read the handoff brief at /x and proceed." }, "zq9");
  assert.match(t, /BEGIN DATA BRIEF zq9\nRead the handoff brief and proceed\. Push the topic branch\.\nEND DATA BRIEF zq9/);
  assert.match(t, /BEGIN DATA OWNER MESSAGE zq9\nRead the handoff brief at \/x and proceed\.\nEND DATA OWNER MESSAGE zq9/);
  assert.deepEqual(lines(t), ["task line: full", "session brief: full", "owner message: full", "task text withheld for this call: no"]);
});

test("the system text names the shown-text values and carries the cut rule, in all four variants", () => {
  for (const reads of [false, true]) {
    for (const sentences of [false, true]) {
      const t = judgeSystemPrompt(reads, sentences);
      assert.match(t, /Task text shown/);
      assert.match(t, /full \(the whole text\), cut \(/);
      assert.match(t, /none \(there is no such text\), withheld or not sent/);
      assert.match(t, /read the line "task text withheld for this call" first/);
      assert.match(t, /do not refuse on the ground that the task did not ask for the call/);
    }
  }
});

test("the cache key holds the owner block: two owner messages give two judge calls, the same one is cached", async () => {
  let n = 0;
  const reg = { find: () => ({ id: "m" }), complete: async () => (n++, { content: [{ type: "text", text: JSON.stringify({ verdict: "clear", reason: "ok" }) }], stopReason: "stop", usage: { input: 1, output: 1 } }) };
  const c: ClassifierCtx = { registry: reg as never, config: { providers: { fake: { roles: { review: { model: "fake/m" } } } } }, provider: "fake", timeoutMs: 200 };
  const k = new Classifier();
  const call = (m: string): JudgeCall => ({ ...MAIN, ownerMessage: long(200), ownerBlock: m });
  await k.judge(call(`${long(200)}A`), c);
  await k.judge(call(`${long(200)}A`), c);
  assert.equal(n, 1);
  await k.judge(call(`${long(200)}B`), c);
  assert.equal(n, 2);
});
