import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { defaultSpawner } from "../spawn.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const nativePlatform = process.platform;
const descendantScript = `
process.stdout.write('descendant stdout');
process.stderr.write('descendant stderr');
setTimeout(() => {}, 12_000);`;

for (const platform of nativePlatform === "win32" ? [nativePlatform] : [nativePlatform, "win32"]) {
  for (const exitsEarly of [false, true]) {
    const scenario = exitsEarly ? "direct child already exited" : "timeout kills direct child";
    test(`timeout bounds inherited pipe drain (${platform}, ${scenario})`, async (t) => {
      const cwd = mkTestTmp("pf-inherited-pipe-");
      const pidFile = path.join(cwd, "descendant.pid");
      t.after(() => {
        try {
          if (fs.existsSync(pidFile)) {
            try { process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGKILL"); }
            catch (e) { assert.equal((e as NodeJS.ErrnoException).code, "ESRCH"); }
          }
        } finally {
          rmTestTmp(cwd);
        }
      });
      const script = `
const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendantScript)}], {
  stdio: ['ignore', 1, 2], windowsHide: true,
});
require('node:fs').writeFileSync('descendant.pid', String(child.pid));
child.unref();
${exitsEarly ? "" : "setTimeout(() => {}, 12_000);"}`;
      const deadline = new AbortController();
      const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
      const spawning = defaultSpawner(process.execPath, ["-e", script], { cwd, timeoutMs: 2000 });
      // Exercise the win32 timeout path locally without changing how Node spawns the fixture.
      if (platform !== nativePlatform) Object.defineProperty(process, "platform", { ...descriptor, value: platform });
      try {
        const res = await Promise.race([
          spawning,
          delay(6000, undefined, { signal: deadline.signal }).then(() => assert.fail("inherited pipes kept the timed-out call pending")),
        ]);
        assert.equal(res.timedOut, true);
        assert.equal(res.code, null);
        if (exitsEarly) assert.equal(res.signal, undefined);
        assert.equal(res.stdout, "descendant stdout");
        assert.equal(res.stderr, "descendant stderr");
        assert.equal(process.kill(Number(fs.readFileSync(pidFile, "utf8")), 0), true, "descendant still holds the pipes");
      } finally {
        deadline.abort();
        if (platform !== nativePlatform) Object.defineProperty(process, "platform", descriptor);
      }
    });
  }
}
