// The SESSION OWNS line says that answering a dialog or typing a slash command in a listed terminal is not own work; a cut block never ends on a bare section title.
import { test } from "node:test";
import assert from "node:assert/strict";
import { JUDGE_OWNS_LINE, MAX_OWNS_CHARS, judgeSystemPrompt, ownsBlockText } from "../classifier.ts";
import type { OwnFacts } from "../sessionowns.ts";

const SENTENCE = "Keys or text that answer a dialog or menu (Enter, a number or letter choice, y/n, Escape) or type a slash command into a listed terminal are not own work and are judged as without the block.";

test("the owns line carries the dialog sentence; the system text without the block does not", () => {
  assert.ok(JUDGE_OWNS_LINE.includes(SENTENCE));
  assert.ok(`${judgeSystemPrompt()}\n${JUDGE_OWNS_LINE}`.includes(SENTENCE));
  assert.ok(!judgeSystemPrompt().includes("answer a dialog or menu"));
});

test("a cap that lands right after a section title drops the dangling title", () => {
  let hit = 0;
  for (let n = MAX_OWNS_CHARS - 500; n < MAX_OWNS_CHARS; n++) {
    const facts: OwnFacts = { prs: [], children: [{ label: "x".repeat(n) }], terminals: ["t1", "t2"], worktrees: [{ path: "/r/one" }], tests: [] };
    const b = ownsBlockText({ owns: facts });
    assert.ok(b.length <= MAX_OWNS_CHARS);
    const lines = b.split("\n");
    if (!b.endsWith("(more omitted)")) continue;
    const last = lines[lines.length - 2];
    if (last !== undefined) assert.ok(last.startsWith("- "), `ends on title at n=${n}: ${last}`);
    if (b.includes("\nterminals:") === false && lines.length >= 2) hit++;
  }
  assert.ok(hit > 0);
});
