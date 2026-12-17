// Teardown for the fake test-run wrappers whose "hang" is deliberately not stopped by the test. On Windows a live process keeps its cwd (the temp dir) busy, so the
// `rmSync` of the dir fails with EBUSY. The fake records its pid in `<dir>/pids` and leaves the dir (`process.chdir`); the test's teardown ends those processes and removes the dir.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/** Lines a fake wrapper script starts with: record the pid and move out of the temp dir (the dir comes from FAKE_DIR). */
export const FAKE_HEAD = [
  'import fs from "node:fs";',
  'import os from "node:os";',
  'fs.appendFileSync(process.env.FAKE_DIR + "/pids", process.pid + "\\n");',
  "process.chdir(os.tmpdir());",
];

/** Ends every process the fake recorded (process tree on win32), then removes the dir with retries. Call after the test's assertions. */
export function endFakeAndRemove(dir: string): void {
  const file = path.join(dir, "pids");
  const pids = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map(Number) : [];
  for (const pid of pids) {
    try {
      if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      else process.kill(pid, "SIGKILL");
    } catch { /* already gone */ }
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
