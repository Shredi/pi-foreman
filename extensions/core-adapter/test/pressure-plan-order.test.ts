import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { pressurePath } from "../pressure.ts";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

for (const level of ["high", "critical"]) test(`D17: ${level} pressure does not defer a builder launch without plan approval`, async (t) => {
  const a = await r11Rig(t, { default: "standard" }, reviewAllowOpts());
  const file = pressurePath(a.agentDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ level, reasons: ["load"], at: new Date().toISOString().replace(/\.\d+Z$/, "Z"), host: {} }));
  const { res } = await a.launch({ tasks: [{ agent: "explorer", task: "Read the item." }, { agent: "builder", task: "Build the item.", risk: ["format"] }] });
  assert.match(res?.reason ?? "", /\[launch_refused:plan_required\]/);
  assert.equal(a.events("launch_deferred").length, 0);
  assert.equal(a.events("launch_narrowed").length, 0);
});
