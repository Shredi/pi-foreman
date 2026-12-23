// Windows entry point for the labelled, ownerless browser viewer terminal.
import { spawnSync } from "node:child_process";
import { existsSync, unlinkSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { constants } from "node:os";
import { performance } from "node:perf_hooks";

const [browserBin, signalPath] = process.argv.slice(2);
if (!browserBin || !signalPath) process.exit(1);
const env = { ...process.env };
delete env.HERDR_ENV;
delete env.HERDR_PANE_ID;
const deadline = performance.now() + 15000;
while (!existsSync(signalPath)) {
  const left = deadline - performance.now();
  if (left <= 0) process.exit(1);
  await sleep(Math.min(50, left));
}
try { unlinkSync(signalPath); } catch { process.exit(1); }
const { status, signal } = spawnSync(browserBin, ["view"], { stdio: "inherit", env, shell: false });
if (signal) {
  // Re-raise on Unix; Windows cannot report Unix child termination signals.
  process.exitCode = 128 + (constants.signals[signal] ?? 0);
  try { process.kill(process.pid, signal); } catch { /* use the conventional exit code */ }
} else process.exitCode = status ?? 1;
