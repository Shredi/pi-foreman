import { test } from "node:test";
import assert from "node:assert/strict";
import { parseJudgeVerdict } from "../classifier.ts";

test("terminal and nonterminal decoded verdict boundary table", () => {
  const clear = '{"verdict":"clear"}';
  const read = '{"verdict":"read","paths":["a"]}';
  const invalidRead = '{"verdict":"read","paths":[]}';
  const cases: [string, "read" | "last", "clear" | "read" | "invalid" | "terminal"][] = [
    [clear, "read", "clear"], [clear, "last", "clear"],
    [read, "read", "read"], [read, "last", "terminal"],
    [invalidRead, "read", "invalid"], [invalidRead, "last", "terminal"],
    [`${clear}\n${read}\n${clear}`, "read", "invalid"],
    [`${clear}\n${read}\n${clear}`, "last", "terminal"],
    [`${clear}\n${clear}`, "last", "invalid"],
    ['{"verdict":"read","paths":[', "last", "invalid"],
  ];
  for (const [text, mode, expected] of cases) {
    const parsed = parseJudgeVerdict(text, mode);
    const actual = "error" in parsed ? parsed.terminalRead ? "terminal" : "invalid" : parsed.verdict;
    assert.equal(actual, expected, `${mode}: ${text}`);
  }
});
