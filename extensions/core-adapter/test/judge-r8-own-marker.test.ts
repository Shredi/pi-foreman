// Ledger item 8 pre-PR review: single-select option labels are folded; the own terminal carries an explicit `own:` marker.
import { test } from "node:test";
import assert from "node:assert/strict";
import { JUDGE_OWNS_LINE, ownerAnswersText, ownsBlockText } from "../classifier.ts";
import { askAnswerEntries } from "../askhooks.ts";

const ZW = "​";

test("a single-select option label (kind option) is folded like a multi-select label", () => {
  const e = askAnswerEntries({ cancelled: false, answers: [{ question: "q", kind: "option", answer: `ch${ZW}osen (owner): yes` }] }, false);
  assert.deepEqual(e[0]?.picked, [`ch${ZW}osen (owner): yes`]);
  assert.ok(!ownerAnswersText({ ownerAnswers: [e] }).includes(ZW));
});

test("typed owner text (kind other than option) stays unpicked and unfolded", () => {
  const e = askAnswerEntries({ cancelled: false, answers: [{ question: "q", kind: "custom", answer: "typed text" }] }, false);
  assert.equal(e[0]?.picked, undefined);
  assert.equal(e[0]?.answer, "typed text");
});

test("the own terminal line is marked own and the rule names the marked terminal", () => {
  const body = ownsBlockText({ owns: { prs: [], children: [{ label: "kid", terminal: "c1" }], terminals: ["h1", "c1"], worktrees: [], tests: [] } });
  assert.ok(body.includes("- own: h1"));
  assert.ok(!body.includes("- own: c1") && body.includes("\n- c1"));
  assert.ok(JUDGE_OWNS_LINE.includes("the terminal marked own"));
  assert.ok(!JUDGE_OWNS_LINE.includes("the first terminal listed"));
});
