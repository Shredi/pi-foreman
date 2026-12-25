import "./_hermetic-env.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

test("npm pack ships the permission review skill and its script", () => {
  const r = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: ROOT, encoding: "utf8", shell: process.platform === "win32" });
  assert.ifError(r.error);
  assert.equal(r.status, 0, r.stderr);
  const packed = new Set(JSON.parse(r.stdout)[0].files.map((f) => f.path.replaceAll("\\", "/")));
  for (const name of ["SKILL.md", "scripts/permission-counts.mjs"]) {
    assert.ok(packed.has(`skills/reviewing-permissions/${name}`), `${name} is missing from the package`);
  }
});
