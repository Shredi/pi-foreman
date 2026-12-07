// Starts the shadow worker (step N4 of the ts move) from a Pi session: only when the parity recorder's switch file exists and its end date is
// today or later, and only when no live worker holds the lock. The worker is its own Node process at the lowest priority
// (`parity-cli.ts shadow`); a fault here goes to the recorder's error log and never reaches the session. Flag off: no process, no file.
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { homeFor, piAgentDir } from "./env.ts";
import { logHookError, recordFlag } from "./parityflag.mjs";
import { shadowDir } from "./paritycorpus.ts";
import { lockHeld } from "./paritylock.ts";
import { spawnDetached } from "./selffinish.ts";

const CLI = fileURLToPath(new URL("./parity-cli.ts", import.meta.url));

export interface StartDeps {
  agentDir?: string;
  now?: () => Date;
  spawn?: (cmd: string, args: string[], cwd: string) => void;
}

/** Starts the worker when it is due. Returns what it did (tests); never throws. */
export function startShadowWorker(deps: StartDeps = {}): "started" | "off" | "held" | "fault" {
  let dir = "";
  try {
    const agentDir = deps.agentDir ?? piAgentDir(process.env, homeFor(process.env));
    const f = recordFlag(agentDir, deps.now?.() ?? new Date());
    if (!f.on) return "off";
    dir = f.dir;
    if (lockHeld(shadowDir(dir))) return "held";
    (deps.spawn ?? ((cmd, args, cwd): void => spawnDetached(cmd, args, cwd)))(process.execPath, ["--no-warnings", "--experimental-strip-types", CLI, "shadow"], dir);
    return "started";
  } catch (e) {
    if (dir) logHookError(dir, "shadow", `worker start failed: ${(e as Error).message}`);
    return "fault";
  }
}

/** The adapter's one line: start the worker at every session start. */
export function startParityShadow(pi: ExtensionAPI, deps: StartDeps = {}): void {
  pi.on("session_start", async () => {
    startShadowWorker(deps);
  });
}
