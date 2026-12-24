// The session side of the package update check: the start line and the detached daily check of a new main session, and `/foreman update-check`.
// Display only (`ctx.ui.notify`): nothing of it reaches the system prompt or a message. The check runs in a process of its own (pkgcheck.ts).
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { MergedConfig } from "./config.ts";
import { runningPiRoot } from "./piroot.ts";
import { attemptedToday, currentUpdates, interruptedText, isOffline, offerText, readUpdateState, updatePackages, type CurrentUpdates, type ReaderDeps } from "./pkgupdates.ts";
import { spawnDetached } from "./selffinish.ts";
import type { Spawner } from "./spawn.ts";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "foreman_pkg_updates.mjs");
const nodeArgs = (...args: string[]): string[] => ["--no-warnings", "--experimental-strip-types", SCRIPT, ...args];

/** The start line, or null when nothing waits. A run that stopped halfway comes alone: until it is undone no other update may start. */
export function startLine(current: Pick<CurrentUpdates, "updates" | "interrupted">): string | null {
  if (current.interrupted.length) return current.interrupted.map((r) => interruptedText(r).replace(/^u/, "U")).join("\n");
  return current.updates.length ? `Update available: ${current.updates.map(offerText).join("; ")}. Sidebar or /foreman update-check.` : null;
}

export interface StartInput {
  reason: string;
  session: { isChild: boolean; agentDir: string; config: Pick<MergedConfig, "config" | "errors" | "safetyFallback"> };
  /** The session's entries: one with messages is an older session opened again (`pi --continue` starts with the reason `startup`). */
  entries: readonly unknown[];
  notify: (text: string, level: "info" | "warning") => void;
  env?: Record<string, string | undefined>;
  spawn?: (cmd: string, args: string[], cwd: string) => void;
  piRoot?: () => Promise<string | null>;
  reader?: ReaderDeps;
}

/** At the start of a new main session: starts the daily check when it is due and shows the start line of the last result. Never throws; the session does not wait for it. */
export async function updatesAtStart(d: StartInput): Promise<void> {
  const env = d.env ?? process.env;
  const { isChild, agentDir, config } = d.session;
  // a session opened by another one has a parent, as for the start note
  if (isChild || env.PI_FOREMAN_HANDOFF_DIR?.trim() || (d.reason !== "startup" && d.reason !== "new")) return;
  if (d.entries.some((e) => (e as { type?: unknown } | null)?.type === "message")) return;
  try {
    const names = updatePackages(config);
    const state = readUpdateState(agentDir);
    if (names.length && !isOffline(env) && !attemptedToday(state, d.reader?.now ?? Date.now())) {
      const root = await (d.piRoot ?? runningPiRoot)();
      if (root) (d.spawn ?? spawnDetached)(process.execPath, nodeArgs("--daily", "--pi-root", root), agentDir);
    }
    const current = await currentUpdates(agentDir, names, d.reader, state);
    const line = startLine(current);
    if (line) d.notify(line, current.interrupted.length ? "warning" : "info");
  } catch {
    // a start without the line is better than a failed start
  }
}

export interface UpdateCheckInput {
  /** The words after `update-check`. */
  args: string[];
  agentDir: string;
  spawner: Spawner;
  /** The report on Pi and the bundled packages. */
  bundled: () => Promise<{ text: string; ok: boolean }>;
  piRoot?: () => Promise<string | null>;
}

/** `/foreman update-check [--now]`: Pi and the bundled packages, then the user's packages. */
export async function updateCheckReport(d: UpdateCheckInput): Promise<{ text: string; ok: boolean }> {
  if (d.args.some((a) => a !== "--now")) return { text: "Usage: /foreman update-check [--now]", ok: false };
  const packages = async (): Promise<{ text: string; ok: boolean }> => {
    const root = await (d.piRoot ?? runningPiRoot)();
    const env = Object.fromEntries(Object.entries({ ...process.env, PI_CODING_AGENT_DIR: d.agentDir }).filter((e): e is [string, string] => e[1] !== undefined));
    const args = nodeArgs("--packages", ...(d.args.length ? ["--now"] : []), ...(root ? ["--pi-root", root] : []));
    const r = await d.spawner(process.execPath, args, { timeoutMs: 180_000, cwd: d.agentDir, env });
    return { text: r.stdout.trim() || (r.timedOut ? "The package check timed out." : "The package check gave no answer."), ok: !r.error && !r.timedOut && r.code === 0 };
  };
  const [own, yours] = await Promise.all([d.bundled(), packages()]);
  return { text: `Pi and bundled packages\n${own.text}\n\nYour packages\n${yours.text}`, ok: own.ok && yours.ok };
}
