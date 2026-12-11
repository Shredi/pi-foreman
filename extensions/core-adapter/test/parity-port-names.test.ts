// The parity tools key modules by the Python script name (replay `scriptOf`, export, `--module`): every registry key needs its script, and its data folder.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { PARITY_DATA_DIR, PORTS } from "../parity-ports.ts";
import { scriptOf } from "../parityreplay.ts";

describe("port keys are script names", () => {
  for (const key of Object.keys(PORTS)) {
    test(`${key}: a script ${key}.py exists`, () => {
      assert.ok(scriptOf(key), `no ${key}.py under scripts or core/scripts`);
    });
    test(`${key}: data folder parity/${key} has parity-volatile.json`, () => {
      assert.ok(fs.existsSync(path.join(PARITY_DATA_DIR, key, "parity-volatile.json")));
    });
  }
});
