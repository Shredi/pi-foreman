// Teardown for the fake test-run wrappers whose "hang" is deliberately not stopped by the test. On Windows a live process keeps its cwd (the temp dir) busy, so the
// `rmSync` of the dir fails with EBUSY. The fake leaves the dir (`process.chdir`) and a hanging fake polls for a stop marker in the dir (or the dir's disappearance) and
// exits; it also exits on its own after FAKE_MAX_MS. Teardown only writes the marker and removes the dir: it never signals a process by pid.
import * as fs from "node:fs";
import * as path from "node:path";

/** Marker file name that tells hanging fakes to exit. */
export const STOP_MARKER = "stop";
/** Upper bound for a hanging fake's life when teardown never runs. */
export const FAKE_MAX_MS = 60_000;

/** Lines a fake wrapper script starts with: move out of the temp dir (the dir comes from FAKE_DIR) and define `hang()`, which keeps the process alive until teardown. */
export const FAKE_HEAD = [
  'import fs from "node:fs";',
  'import os from "node:os";',
  "process.chdir(os.tmpdir());",
  `function hang() { const d = process.env.FAKE_DIR; const t0 = Date.now(); setInterval(() => { if (fs.existsSync(d + "/${STOP_MARKER}") || !fs.existsSync(d) || Date.now() - t0 > ${FAKE_MAX_MS}) process.exit(0); }, 100); }`,
];

/** Tells the hanging fakes to exit, then removes the dir with retries. Call after the test's assertions. */
export function endFakeAndRemove(dir: string): void {
  try { fs.writeFileSync(path.join(dir, STOP_MARKER), ""); } catch { /* dir already gone: the fakes see that too */ }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
