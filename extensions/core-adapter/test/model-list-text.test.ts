import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { createSubagentParamsSchema } from "../../../node_modules/pi-subagents/src/extension/schemas.js";
import { r11Rig } from "./_r11rig.ts";
import { misplacedHint } from "../sizing.ts";

const retired = /model\s*:\s*["'`](?:default|strong|top)["'`]|`["'](?:default|strong|top)["']`|<!--(?:ladder|sizing)=|strong_no_reason|model_not_allowed|sizing_below|top_not_allowed|rank_policy|childPolicy|rolePolicy|equalOnStrongRisk|ladder\.sizing|factCriticalRung|fact-critical|strongOnRevision|launch_top/;

test("instruction files do not advertise retired launch terms", () => {
  const dir = path.join(import.meta.dirname, "../../../instructions");
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith(".md"))) {
    assert.equal(retired.exec(fs.readFileSync(path.join(dir, name), "utf8"))?.[0], undefined, name);
  }
});

test("the live subagent tool and schema explain model lists without retired launch terms", async (t) => {
  const declared = [{ name: "subagent", description: "Launch a child.", parameters: createSubagentParamsSchema() as { properties: Record<string, { description?: string }> } }];
  const seen: { name: string; prepareLoadout?: (input: { declared: typeof declared }) => { descriptions: Record<string, string> } }[] = [];
  await r11Rig(t, {}, { piExtra: { registerTool: (tool: typeof seen[number]) => seen.push(tool) } });
  const description = seen.find((tool) => tool.name === "foreman_triage")?.prepareLoadout?.({ declared })?.descriptions.subagent;
  assert.ok(description);
  assert.equal(retired.exec(description)?.[0], undefined, "tool description");
  assert.equal(retired.exec(JSON.stringify(declared[0].parameters).replaceAll('\\"', '"'))?.[0], undefined, "schema descriptions");
  const fields = declared[0].parameters.properties;
  assert.match(fields.model.description ?? "", /role's model list/);
  assert.match(fields.reason.description ?? "", /risk floor cannot be lowered/);
  assert.match(fields.occasion.description ?? "", /omit.*model.*retry/i);
  assert.match(fields.risk.description ?? "", /recorded risks/);
  for (const message of ["unknown options key 'reason'", "unknown options key 'size'", "args requires workflow"]) {
    const hint = misplacedHint(message);
    assert.ok(hint);
    assert.equal(retired.exec(hint)?.[0], undefined, message);
  }
});
