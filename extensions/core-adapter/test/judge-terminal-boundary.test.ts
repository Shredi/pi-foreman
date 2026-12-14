import { test } from "node:test";
import assert from "node:assert/strict";
import { parseJudgeVerdict } from "../classifier.ts";

test("terminal and nonterminal decoded verdict boundary table", () => {
  const clear = '{"verdict":"clear"}';
  const read = '{"verdict":"read","paths":["a"]}';
  const invalidRead = '{"verdict":"read","paths":[]}';
  const cases: [string, "read" | "last", "clear" | "read" | "invalid"][] = [
    [clear, "read", "clear"], [clear, "last", "clear"],
    [read, "read", "read"], [read, "last", "invalid"],
    [invalidRead, "read", "invalid"], [invalidRead, "last", "invalid"],
    [`${clear}\n${read}\n${clear}`, "read", "invalid"],
    [`${clear}\n${read}\n${clear}`, "last", "invalid"],
    [`${clear}\n${clear}`, "last", "invalid"],
    ['{"verdict":"read","paths":[', "last", "invalid"],
  ];
  for (const [text, mode, expected] of cases) {
    const parsed = parseJudgeVerdict(text, mode);
    const actual = "error" in parsed ? "invalid" : parsed.verdict;
    assert.equal(actual, expected, `${mode}: ${text}`);
  }
  assert.deepEqual(parseJudgeVerdict(read, "last"), { error: "invalid_verdict", detail: "the judge asked for files after its last round" });
  const malformed = '{"verdict":"read","paths":[],"extra":1}';
  for (const text of [malformed, `${clear}\n${malformed}\n${clear}`, `${clear}\n${malformed}`, `${clear}\n${clear}`, '{"verdict":"read"']) {
    const parsed = parseJudgeVerdict(text, "last");
    assert.ok("error" in parsed, text);
    assert.deepEqual(Object.keys(parsed).sort(), ["detail", "error"], text);
  }
  assert.deepEqual(parseJudgeVerdict(`${malformed}\n${clear}`, "last"), { verdict: "clear", reason: "" });
});
