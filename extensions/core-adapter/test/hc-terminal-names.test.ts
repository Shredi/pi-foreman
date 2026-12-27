import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as watcher from "../remotewatch.ts";

const cases = JSON.parse(readFileSync(new URL("../../../tests/fixtures/hc-terminal-names.json", import.meta.url), "utf8")) as [string, string, string, string][];

test("terminal names match the shared Python cases", () => {
  for (const [machine, child, remoteName, attachName] of cases) {
    assert.equal(watcher.hcName(child), remoteName, child);
    assert.equal(watcher.hcAttachName(machine, child), attachName, machine);
  }
});
