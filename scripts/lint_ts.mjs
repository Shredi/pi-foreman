#!/usr/bin/env node
// `npm run lint:ts` starts the repo's oxlint through this file, which names a crash on a CPU the binary was not built for.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(script), "..");

/** Runs the tool with `args` from the repo root and returns the exit code of this step. */
export function run(args, tool = path.join(root, "node_modules", "oxlint", "bin", "oxlint")) {
  if (!fs.existsSync(tool)) {
    console.error(`${tool} is missing; run \`npm ci\``);
    return 1;
  }
  const r = spawnSync(process.execPath, [tool, ...args], { cwd: root, stdio: "inherit", windowsHide: true });
  if (r.error) {
    console.error(r.error.message);
    return 1;
  }
  // Windows reports an illegal instruction as the status 0xC000001D, signed or unsigned.
  if (r.signal === "SIGILL" || r.status === 132 || (r.status !== null && r.status >>> 0 === 0xc000001d)) {
    console.error("the lint tool cannot run on this CPU; CI checks it");
    return 132;
  }
  if (r.signal) return 128 + os.constants.signals[r.signal];
  return r.status;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(script)) process.exitCode = run(process.argv.slice(2));
