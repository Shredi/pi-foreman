// P3: the judge answer format lists `reason` before `verdict` in all four system-text variants; the parser reads keys in any order.
import { test } from "node:test";
import assert from "node:assert/strict";
import { judgeSystemPrompt, parseJudgeVerdict, verdictBlockText } from "../classifier.ts";

const SENTENCE = "Write the reason first and let the verdict follow from it.";

test("every JSON shape in the answer text lists reason first, then verdict, in all four variants", () => {
  for (const reads of [false, true]) {
    for (const sentences of [false, true]) {
      const t = judgeSystemPrompt(reads, sentences);
      const where = `reads=${reads} sentences=${sentences}`;
      assert.ok(t.includes(SENTENCE), where);
      assert.ok(!t.includes('{"verdict"'), `no verdict-first shape: ${where}`);
      assert.ok(t.includes('{"reason":"<=200 chars","verdict":"clear"|"refuse"|"owner"}'), where);
      assert.ok(t.includes('{"reason":"<=200 chars","verdict":"owner","class":'), where);
      assert.equal(t.includes('{"reason":"<=200 chars","verdict":"read","paths":["<path>"]}'), reads, where);
      assert.equal(t.includes('{"reason":"<=200 chars","verdict":"clear","sentence":"A<n>","lifts":"<class>"}'), sentences, where);
    }
  }
});

test("a reason-first reply parses for clear, refuse, owner, read and sentence answers", () => {
  assert.deepEqual(parseJudgeVerdict('{"reason":"harmless","verdict":"clear"}'), { verdict: "clear", reason: "harmless" });
  assert.deepEqual(parseJudgeVerdict('{"reason":"cannot see","verdict":"refuse"}'), { verdict: "refuse", reason: "cannot see" });
  assert.deepEqual(parseJudgeVerdict('{"reason":"push","verdict":"owner","class":"default-branch"}'), { verdict: "owner", class: "default-branch", reason: "push" });
  assert.deepEqual(parseJudgeVerdict('{"reason":"look","verdict":"read","paths":["a.sh"]}', "read"), { verdict: "read", paths: ["a.sh"], reason: "look" });
  assert.deepEqual(parseJudgeVerdict('{"reason":"covered","verdict":"clear","sentence":"A1","lifts":"outside-write"}', undefined, new Set(["A1"])), { verdict: "clear", reason: "covered", sentence: "A1", lifts: "outside-write" });
});

test("a block copied from the request is still found by verdictBlockText with the new shapes", () => {
  const shape = '{"reason":"<=200 chars","verdict":"clear"|"refuse"|"owner"}';
  assert.equal(verdictBlockText('{"reason":"ok","verdict":"clear"}'), '{"reason":"ok","verdict":"clear"}');
  assert.equal(verdictBlockText(`Answer: ${shape}`), null);
  const real = '{"reason":"ok","verdict":"refuse"}';
  assert.equal(verdictBlockText(`Text ${real}`), real);
});
