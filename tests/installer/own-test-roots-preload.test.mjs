import "./_sandbox-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const preload = fileURLToPath(new URL("./_hermetic-env.mjs", import.meta.url));
test("preload leaves an inherited root and its contents alive on exit", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "preload-inherited-"));
  try {
    fs.writeFileSync(path.join(root, "keep"), "data");
    const env = { ...process.env, FOREMAN_TEST_TMP_ROOT: root, PI_FOREMAN_TEST_TMP: root, TMPDIR: root, TMP: root, TEMP: root };
    const r = spawnSync(process.execPath, ["--import", preload, "-e", "if (!process.env.FOREMAN_TEST_TMP_ROOT) process.exit(1)"], { cwd: root, env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readFileSync(path.join(root, "keep"), "utf8"), "data");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
