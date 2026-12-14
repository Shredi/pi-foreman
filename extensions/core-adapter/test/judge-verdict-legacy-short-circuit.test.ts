import { test } from "node:test";
import assert from "node:assert/strict";
import { extractVerdictBlock, parseJudgeVerdict, verdictBlockText } from "../classifier.ts";

test("custom extraction finds a duplicate while strict parsing ignores invalid predecessors", () => {
  const reply = '{"verdict":"clear","id":1}\n{"verdict":"read","paths":[]}\n{"verdict":"clear"}';
  const checked: unknown[] = [];
  const extracted = extractVerdictBlock(reply, (object) => { checked.push(object.id); return object.verdict === "clear"; });
  assert.deepEqual(extracted, { error: "reply holds more than one verdict" });
  assert.deepEqual(checked, [1]);
  const terminal = parseJudgeVerdict(reply, "last");
  assert.deepEqual(terminal, { verdict: "clear", reason: "" });
  assert.deepEqual(parseJudgeVerdict(reply, "read"), { verdict: "clear", reason: "" });
  assert.equal(verdictBlockText(reply), '{"verdict":"clear"}');
});
