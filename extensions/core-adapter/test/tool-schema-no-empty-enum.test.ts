import assert from "node:assert/strict";
import { test } from "node:test";
import { r11Rig } from "./_r11rig.ts";

function checkSchema(node: unknown, where: string): void {
  if (!node || typeof node !== "object") return;
  for (const [key, value] of Object.entries(node)) {
    const child = `${where}.${key}`;
    if (key === "enum" && Array.isArray(value)) assert.ok(!value.includes(""), `${child} contains an empty string`);
    checkSchema(value, child);
  }
}

test("registered tool schemas do not list empty strings in enums", async (t) => {
  const schemas = new Map<string, unknown>();
  await r11Rig(t, { ledgerHelper: "tool" }, { piExtra: {
    registerTool: (tool: { name: string; parameters: unknown }) => { schemas.set(tool.name, tool.parameters); },
  } });
  assert.ok(schemas.has("foreman_ledger"));
  for (const [name, schema] of schemas) checkSchema(schema, name);
});
