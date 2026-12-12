// The refusal text of a no_model judge answer (judgeRefusalText): a missing review model vs a configured id the registry does not find.
import { test } from "node:test";
import assert from "node:assert/strict";
import { r11Rig } from "./_r11rig.ts";

const DANGER = "git branch -D old-topic"; // danger-git: judge-first
const registry = (found: boolean) => ({ find: () => (found ? { id: "m" } : undefined), getProviderAuthStatus: () => ({ configured: false }), complete: async () => ({ content: [], stopReason: "stop", usage: { input: 1, output: 1 } }) });
async function refusal(t: Parameters<typeof r11Rig>[0], roles: Record<string, unknown>, found: boolean): Promise<string> {
  const r = await r11Rig(t, {}, { ctx: { modelRegistry: registry(found), hasUI: false }, config: { providers: { fake: { roles } }, presence: { enabled: false } } });
  const res = await r.call("bash", { command: DANGER });
  assert.equal(res?.block, true);
  return String(res?.reason);
}

test("no review role model: the refusal names the cause, the setting, the restart and the switch back", async (t) => {
  const text = await refusal(t, {}, true);
  assert.match(text, /no permission judge model/);
  assert.match(text, /no review role model is set for provider fake,/);
  assert.match(text, /providers\.<p>\.roles\.review\.model/);
  assert.match(text, /restart the session/);
  assert.match(text, /switch back to a provider that has one/);
  assert.doesNotMatch(text, /not found/);
});

test("a configured model id the registry does not find: the refusal names the model and says to fix the id, not to set the key", async (t) => {
  const text = await refusal(t, { review: { model: "m" } }, false);
  assert.match(text, /no permission judge model/);
  assert.match(text, /fake\/m was not found/);
  assert.match(text, /fix the model id in providers\.<p>\.roles\.review\.model/);
  assert.match(text, /restart the session/);
  assert.match(text, /switch back to a provider/);
  assert.doesNotMatch(text, /no permission judge model is configured|is set for the current provider/);
});
