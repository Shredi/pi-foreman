// the no-model refusal names the provider, the missing setting and the way out (set it and restart the session, or switch back).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Classifier, NO_MODEL_NOTICE } from "../classifier.ts";
import type { ClassifierCtx, JudgeCall } from "../classifier.ts";
import { noClassifierModelText } from "../reviewwarn.ts";

const CALL: JudgeCall = { tool: "bash", payload: "git config core.hooksPath x", reason: "danger-git-config: changes git config", kind: "owner", role: "foreman", cwd: "/w", worktree: "/w", defaultBranch: "main", ownerMessage: "set the hooks path" };

test("the judge refusal without a model names the provider, the key and the restart", async () => {
  const c: ClassifierCtx = { registry: { find: () => undefined, complete: async () => ({}) } as never, config: {}, provider: "fake", notify: () => undefined, timeoutMs: 200 };
  const r = await new Classifier().judge(CALL, c);
  assert.equal(r.clear, false);
  assert.match(r.reason, /provider fake/);
  assert.match(r.reason, /providers\.<p>\.roles\.review\.model/);
  assert.match(r.reason, /restart the session/);
  assert.match(r.reason, /switch back/);
});

test("the notice and the doctor text carry the restart sentence and keep the key and the head", () => {
  assert.match(NO_MODEL_NOTICE, /providers\.<p>\.roles\.review\.model/);
  assert.match(NO_MODEL_NOTICE, /restart the session/);
  const t = noClassifierModelText("fake");
  assert.ok(t.startsWith("no classifier model for provider fake"), t);
  assert.match(t, /providers\.<p>\.roles\.review\.model/);
  assert.match(t, /restart the session/);
});
