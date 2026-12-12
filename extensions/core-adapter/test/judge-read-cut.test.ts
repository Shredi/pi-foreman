// the judge's read rule tells it what to do with a script that comes back cut.
import { test } from "node:test";
import assert from "node:assert/strict";
import { judgeSystemPrompt } from "../classifier.ts";

const SENTENCE = "When a script the command runs comes back cut (a line [more of this file: ask <path>#L<from>-<to>] follows it), ask for that window before you decide";

test("both read variants carry the cut-script sentence, the no-read variants do not", () => {
  for (const sentences of [false, true]) {
    assert.ok(judgeSystemPrompt(true, sentences).includes(SENTENCE), `reads, sentences ${sentences}`);
    assert.ok(!judgeSystemPrompt(false, sentences).includes("comes back cut"), `no reads, sentences ${sentences}`);
  }
});
