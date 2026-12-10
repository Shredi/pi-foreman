// Run one core script: `<python> -E -s <core>/scripts/<guard>.py`, hook JSON on stdin.
import * as path from "node:path";
import { asciiJson } from "./payload.ts";
import type { Spawner } from "./spawn.ts";
import { spawnScript } from "./board.ts";
import type { GuardName } from "./toolmap.ts";

export const GUARD_TIMEOUT_MS = 5_000;

/** The check-only guards a timeout may be retried for: they write telemetry or an idempotent marker only, and fail closed. `ledger_bind` writes the binding; `ledger_guard_stop` passes on failure. */
const RETRY_ON_TIMEOUT: ReadonlySet<GuardName> = new Set<GuardName>(["shell_write_guard", "ledger_guard_write", "ledger_guard_spawn"]);
export const retriesOnTimeout = (guard: GuardName): boolean => RETRY_ON_TIMEOUT.has(guard);

export type GuardRun =
  | { status: "ran"; code: number | null; stdout: string; stderr: string }
  | { status: "failed"; failure: "no-python" | "spawn" | "timeout"; detail: string };

export interface RunGuardInput {
  /** Interpreter path, or null when none was found. */
  python: string | null;
  coreDir: string;
  guard: GuardName;
  payload: unknown;
  /** Extra argv after the script path. */
  args?: string[];
  env: Record<string, string>;
  cwd: string;
  spawner: Spawner;
  timeoutMs?: number;
  /** After a timeout, run the guard once more with the same deadline (a second timeout fails as before); a spawn error or a verdict is never retried. */
  retryOnTimeout?: boolean;
  /** Called once when the retry starts (the trace `guard_retry`). */
  onRetry?: () => void;
  /** Agent dir of the calling process (for the parity recorder switch); default: Pi's. Never the child env. */
  agentDir?: string;
}

export async function runGuard(input: RunGuardInput): Promise<GuardRun> {
  if (!input.python) return { status: "failed", failure: "no-python", detail: "no Python >= 3.13 found" };
  const script = path.join(input.coreDir, "scripts", `${input.guard}.py`);
  // -E: ignore PYTHONPATH & co. (a stray json.py must not shadow the stdlib); -s: no user site.
  const once = () =>
    spawnScript({
      spawner: input.spawner,
      python: input.python as string,
      script,
      args: input.args ?? [],
      agentDir: input.agentDir,
      options: { input: asciiJson(input.payload), env: input.env, cwd: input.cwd, timeoutMs: input.timeoutMs ?? GUARD_TIMEOUT_MS },
    });
  let r = await once();
  if (r.timedOut && !r.error && input.retryOnTimeout) {
    input.onRetry?.();
    r = await once();
  }
  if (r.error) return { status: "failed", failure: "spawn", detail: r.error.message };
  if (r.timedOut) return { status: "failed", failure: "timeout", detail: `no answer within ${(input.timeoutMs ?? GUARD_TIMEOUT_MS) / 1000} s` };
  return { status: "ran", code: r.code, stdout: r.stdout, stderr: r.stderr };
}
