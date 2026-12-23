import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = new URL("../../", import.meta.url);
const RULE = "eslint/max-lines";

test("oxlint max-lines pins match the current file sizes", () => {
  const { config, error } = ts.readConfigFile(fileURLToPath(new URL(".oxlintrc.json", ROOT)), ts.sys.readFile);
  assert.equal(error, undefined, error && ts.flattenDiagnosticMessageText(error.messageText, "\n"));

  // Later overrides take precedence over the shared extensions/setup limit.
  const [limit, ...pins] = (config.overrides ?? []).filter(({ rules }) => rules?.[RULE]);
  assert.equal(limit?.rules[RULE][1].max, 1000, "missing the shared max-lines limit");
  for (const { files, rules } of pins) {
    for (const file of files) {
      const source = readFileSync(new URL(file, ROOT), "utf8");
      // Like oxlint, count blank and comment lines, but not a phantom line after the final LF.
      const lines = source === "" ? 0 : source.split("\n").length - Number(source.endsWith("\n"));
      assert.equal(lines, rules[RULE][1].max, `${file}: update the max-lines pin to ${lines}`);
    }
  }
});
