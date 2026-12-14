import "./_sandbox-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const runner = fileURLToPath(new URL("../../scripts/foreman_test_run.mjs", import.meta.url));
test("foreground leaves old foreign temp and cache siblings intact", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "own-roots-test-"));
  try {
    const temp = path.join(base, "temp"), home = path.join(base, "home"), cache = path.join(home, ".cache", "pi-foreman-tests");
    fs.mkdirSync(temp); fs.mkdirSync(cache, { recursive: true });
    for (const b of [temp, cache]) {
      const p = path.join(b, "pf-foreign"); fs.mkdirSync(p); fs.writeFileSync(path.join(p, "data"), "keep");
      const old = new Date(Date.now() - 3 * 86400000); fs.utimesSync(p, old, old);
    }
    const env = { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp, HOME: home, USERPROFILE: home, FOREMAN_TEST_LOCK_DIR: path.join(base, "lock"), FOREMAN_TEST_REUSE: "0" };
    delete env.FOREMAN_TEST_TMP_ROOT; delete env.PI_FOREMAN_TEST_TMP; delete env.FOREMAN_TEST_OUTER_RUN; delete env.CI;
    const r = spawnSync(process.execPath, [runner, "--exec", "--", process.execPath, "-e", ""], { env, cwd: base, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    for (const b of [temp, cache]) assert.equal(fs.readFileSync(path.join(b, "pf-foreign", "data"), "utf8"), "keep");
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});
