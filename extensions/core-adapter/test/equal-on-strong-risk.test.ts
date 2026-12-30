import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

async function rig(t: Parameters<typeof r11Rig>[0]) {
  const base = reviewAllowOpts();
  const roles = { builder: { model: ["fake/foreman", "fake/strong"] } };
  return r11Rig(t, { default: "standard" }, { ...base, config: { ...base.config, providers: { fake: { roles } } } });
}

test("D10: a size-only launch keeps the everyday entry even when it matches the foreman", async (t) => {
  const a = await rig(t);
  fs.writeFileSync(path.join(a.project, "big.py"), "pass\n".repeat(3000));
  const input: Record<string, unknown> = { agent: "builder", task: "Build.", size: { files: ["big.py"] } };
  assert.equal((await a.launch(input)).res, undefined);
  assert.equal(input.model, "fake/foreman");
  assert.deepEqual(a.events("rung_top"), []);
  assert.deepEqual(a.events("launch_refused"), []);
});

test("D6: a named everyday entry with a reason cannot bypass a risk floor", async (t) => {
  const a = await rig(t);
  const { res } = await a.launch({ agent: "builder", task: "Build.", model: "fake/foreman", reason: "One-line fix.", risk: ["guard"] });
  assert.equal(res?.block, true);
  assert.match(res?.reason ?? "", /\[model_below_floor\]/);
});
