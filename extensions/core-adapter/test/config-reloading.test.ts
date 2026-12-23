import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { loadMergedConfig } from "../config.ts";
import { ReloadingConfig } from "../openprs.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

test("ReloadingConfig pairs the initial merged config with its pre-read fingerprint", async (t) => {
  const dir = mkTestTmp("config-reloading-");
  t.after(() => rmTestTmp(dir));
  const file = path.join(dir, "foreman.json");
  fs.writeFileSync(file, '{"setting":"before"}');
  let loads = 0;
  const load = () => loadMergedConfig({ python: "python3", pkgRoot: dir, agentDir: dir, projectDir: dir, trusted: false,
    spawner: async () => {
      const config = fs.readFileSync(file, "utf8");
      if (++loads === 1) fs.writeFileSync(file, '{"setting":"changed"}');
      return { code: 0, stdout: `{"config":${config}}`, stderr: "", timedOut: false };
    } });
  const cache = new ReloadingConfig(dir, await load(), load);
  assert.equal(cache.current().config.setting, "before");
  await cache.refresh();
  assert.equal(cache.current().config.setting, "changed");
  await cache.refresh();
  assert.equal(loads, 2);
});
