// Adapter wiring for verified merge cleanup and for worktrees created by the safe-ops tool.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as path from "node:path";
import { BOARD_RUNNER, boardEntry } from "./board.ts";
import { HANDOFF_DIR_ENV, type CloseReport, type CloseRequest, type SelfFinish } from "./close.ts";
import { git } from "./diffscan.ts";
import { manifestOwner, recordEntries } from "./manifest.ts";
import type { PrHost } from "./prhost.ts";
import type { PrWatches } from "./prwatch.ts";
import { pythonArgv } from "./python.ts";
import type { SafeOpOutcome } from "./safeops.ts";
import { readCleanupWorktrees, selfFinishForClose, spawnDetached } from "./selffinish.ts";
import type { TraceWriter } from "./trace.ts";

interface CleanupSession {
  id: string;
  agentDir: string;
}

type RunScript<S> = (s: S, script: string, args: string[], timeoutMs: number) => Promise<{ text: string; ok: boolean }>;

export async function recordToolWorktree<S extends CleanupSession & { isChild: boolean; trace: TraceWriter | null }>(
  s: S, entry: { path: string; branch: string }, runScript: RunScript<S>,
): Promise<void> {
  const o = manifestOwner(s, process.env);
  const stateDir = path.join(s.agentDir, "pi-foreman", "state");
  await recordEntries([{ kind: "worktree", ...entry }], { ...o, stateDir }, (args) => runScript(s, "foreman_close.py", args, 15_000), (e, why) => s.trace?.emit({ event: "manifest_record_failed", kind: e.kind, error: why }));
}

interface MergeCleanupSession extends CleanupSession {
  cwd: string;
  prWatches: Pick<PrWatches, "mergedCreatedPrs">;
  prHost: Pick<PrHost, "repoFor">;
}

interface MergeCleanupDeps<S> {
  pkgRoot: string;
  pyPath: (s: S) => string | null;
  safeTrusted: (ctx: ExtensionContext) => boolean;
  prRun: (s: S, cwd: string, op: "pr_status", args: { number: number }) => Promise<SafeOpOutcome>;
  runScript: RunScript<S>;
}

export async function finishMergedSession<S extends MergeCleanupSession>(
  s: S, c: ExtensionContext, req: CloseRequest, report: CloseReport | null | undefined, d: MergeCleanupDeps<S>,
): Promise<SelfFinish> {
  const handoff = process.env[HANDOFF_DIR_ENV]?.trim() ?? "";
  const py = d.pyPath(s);
  const script = path.join(d.pkgRoot, "scripts", "foreman_close.py");
  if (!handoff || !py || !req.pr) return { lines: ["cleanup: not started (no handoff dir or no usable Python)"] };
  const stateDir = path.join(s.agentDir, "pi-foreman", "state");
  return selfFinishForClose({
    cwd: s.cwd, handoff, sessionId: s.id, stateDir, trusted: d.safeTrusted(c), pid: process.pid,
    status: (n) => d.prRun(s, s.cwd, "pr_status", { number: n }), sinceMs: Date.now() - process.uptime() * 1000,
    git: async (args, dir) => (await git(dir ?? s.cwd, args))?.trim() ?? null,
    closeScript: async (args) => (await d.runScript(s, "foreman_close.py", args, 120_000)).text,
    manifestWorktrees: () => readCleanupWorktrees(stateDir, s.id), handover: report?.handover,
    spawnCleanup: (args) => (boardEntry("foreman_close") ? spawnDetached(process.execPath, ["--no-warnings", "--experimental-strip-types", BOARD_RUNNER, "foreman_close", "--", ...args], handoff) : spawnDetached(py, pythonArgv(script, args, { agentDir: s.agentDir, detached: true }), handoff)),
  }, req.pr.n, s.prWatches.mergedCreatedPrs(), () => s.prHost.repoFor(s.cwd));
}
