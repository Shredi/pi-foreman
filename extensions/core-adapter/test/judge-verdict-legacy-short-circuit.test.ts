import { test } from "node:test";
import assert from "node:assert/strict";
import { extractVerdictBlock, parseJudgeVerdict, verdictBlockText } from "../classifier.ts";

test("legacy extraction stops checking at the first duplicate while terminal parsing scans all candidates", () => {
  const reply = '{"verdict":"clear","id":1}\n{"verdict":"read","paths":[]}\n{"verdict":"clear"}';
  const checked: unknown[] = [];
  const extracted = extractVerdictBlock(reply, (object) => { checked.push(object.id); return object.verdict === "clear"; });
  assert.deepEqual(extracted, { error: "reply holds more than one verdict" });
  assert.deepEqual(checked, [1]);
  const terminal = parseJudgeVerdict(reply, "last");
  assert.ok("error" in terminal && terminal.terminalRead);
  assert.deepEqual(parseJudgeVerdict(reply, "read"), { verdict: "clear", reason: "" });
  assert.equal(verdictBlockText(reply), '{"verdict":"clear"}');
});
