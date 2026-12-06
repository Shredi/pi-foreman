import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { redactCommand } from "../trace.ts";

// The vector table is shared with tests/test_parity_hook.py: the hook's masking must give the same spans as trace.ts redactCommand.
const table = JSON.parse(fs.readFileSync(new URL("./parity-mask-vectors.json", import.meta.url), "utf8")) as { vectors: { input: string; masked: string }[] };

test("trace.ts redactCommand matches every shared mask vector", () => {
  assert.ok(table.vectors.length >= 20);
  for (const v of table.vectors) assert.equal(redactCommand(v.input).replaceAll("[redacted]", "[M]"), v.masked, JSON.stringify(v.input));
});
