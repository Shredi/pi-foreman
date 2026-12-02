// `foreman watch poll [--json]` (bin/foreman, .cmd): runs the watch sources named in `sidebar.watch.sources` (docs/herdr.md#watch-window)
// and writes <agent dir>/pi-foreman/state/watch.json, which `foreman radar --json` reads. herdr-app runs it per machine that has sources.
// Sources run one after another through the spawner of the usage sources (no shell, own process group, timeout, stdout cap). One run
// takes the lock watch.json.lock (a held lock: exit 0, nothing done), starts no further source after 120 s, and on SIGTERM or SIGINT
// kills the running source's group, writes what it has and exits.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadMergedConfig, pythonPathHint } from "./config.ts";
import type { MergedConfig } from "./config.ts";
import { piAgentDir } from "./env.ts";
import { defaultStatusSpawner, killGroup, resolveProgram, splitCommandLine } from "./extstatus.ts";
import type { StatusSpawner } from "./extstatus.ts";
import { NO_PYTHON_FIX, resolvePython } from "./python.ts";
import type { PythonResolution } from "./python.ts";
import { defaultSpawner } from "./spawn.ts";
import { dropLock, takeLock, writeAtomic } from "./statefile.ts";
import { STATE_LOCK_STALE_MS } from "./prstore.ts";
import { MAX_STDERR, MAX_STDOUT, RUN_BUDGET_MS, filterItems, nextSourceState, parseWatchOutput, readWatchDoc, watchConfigOf } from "./watch-model.ts";
import type { RunOutcome, SourceState, WatchConfig, WatchDoc, WatchSource } from "./watch-model.ts";

export const USAGE = "usage: foreman watch poll [--json]";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(HERE, "..", "..");

export const watchFile = (agentDir: string): string => path.join(agentDir, "pi-foreman", "state", "watch.json");

export interface WatchDeps {
  agentDir: string;
  /** A program must lie outside this folder; sources run with it as the working directory. */
  workspace: string;
  env: NodeJS.ProcessEnv;
  platform: string;
  now: () => number;
  loadConfig: () => Promise<MergedConfig>;
  spawner: StatusSpawner;
  /** Aborts the run: the running source's group is killed, the doc is written. */
  signal?: AbortSignal;
}

export interface WatchResult {
  /** Sources that ran now. */
  ran: number;
  /** Sources left as they were (not due yet, or no time left). */
  kept: number;
  /** Sources a run did not start for lack of time. */
  skipped: number;
  /** Sources in the doc after the run. */
  sources: number;
  /** The lock was held: nothing was done. */
  busy?: boolean;
  /** A run ended early on a signal. */
  stopped?: boolean;
  /** Settings skipped, for a manual run. */
  warnings: string[];
  error?: string;
}

const reasonOf = (r: { code: number | null; timedOut: boolean; overflow: boolean; error?: Error }, stdout: string): RunOutcome | null => {
  if (r.timedOut) return { error: "timeout" };
  if (r.error) return { error: "not found" };
  if (r.overflow || stdout.length > MAX_STDOUT) return { error: "bad output" };
  if (r.code !== 0) return { error: `exit ${r.code ?? "?"}` };
  return null;
};

async function runSource(src: WatchSource, d: WatchDeps, track: (pid: number | undefined) => void): Promise<RunOutcome> {
  const argv = splitCommandLine(src.command);
  const program = argv ? resolveProgram(argv[0], { workspace: d.workspace, env: d.env, platform: d.platform }) : null;
  if (!argv || !program) return { error: "not found" };
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(d.env)) if (typeof v === "string") env[k] = v;
  const r = await d.spawner(program, argv.slice(1), { cwd: d.workspace, env, timeoutMs: src.timeoutSeconds * 1000, maxStdout: MAX_STDOUT, maxStderr: MAX_STDERR, onSpawn: track });
  const bad = reasonOf(r, r.stdout);
  if (bad) return bad;
  const items = parseWatchOutput(r.stdout);
  return items ? { items: filterItems(src, items) } : { error: "bad output" };
}

function readDoc(file: string): WatchDoc {
  try {
    return readWatchDoc(JSON.parse(fs.readFileSync(file, "utf8")) as unknown);
  } catch {
    return readWatchDoc(null);
  }
}

/** One poll; never throws. */
export async function pollWatch(d: WatchDeps): Promise<WatchResult> {
  const res: WatchResult = { ran: 0, kept: 0, skipped: 0, sources: 0, warnings: [] };
  let cfg: WatchConfig;
  try {
    const merged = await d.loadConfig();
    if (merged.safetyFallback) return { ...res, error: `config load failed: ${merged.errors[0] ?? "safety fallback"}` };
    cfg = watchConfigOf(merged.config);
  } catch (err) {
    return { ...res, error: `config load failed: ${(err as Error)?.message ?? "error"}` };
  }
  res.warnings = cfg.errors;
  const file = watchFile(d.agentDir);
  const lock = `${file}.lock`;
  const token = takeLock(lock, d.now(), STATE_LOCK_STALE_MS);
  if (!token) return { ...res, busy: true };
  let child: number | undefined;
  const onAbort = (): void => killGroup(child, d.platform);
  d.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const old = readDoc(file);
    const start = d.now();
    const next: WatchDoc = { v: 1, at: start, sources: {} };
    for (const src of cfg.sources) {
      const prev = old.sources[src.name];
      // The kind is the config's, also on an entry kept this run: a changed setting shows at once, not after the next run.
      const withKind = (st: SourceState): SourceState => {
        const { kind: _old, ...rest } = st;
        return src.kind === "issues" ? { ...rest, kind: "issues" } : rest;
      };
      if (prev) next.sources[src.name] = withKind(prev);
      if (prev && d.now() - prev.lastRun < src.seconds * 1000) {
        res.kept++;
        continue;
      }
      if (d.signal?.aborted) {
        res.stopped = true;
        res.kept++;
        continue;
      }
      if (d.now() - start >= RUN_BUDGET_MS) {
        res.skipped++;
        res.kept++;
        continue;
      }
      let outcome: RunOutcome;
      try {
        outcome = await runSource(src, d, (pid) => {
          child = pid;
        });
      } catch {
        outcome = { error: "not found" };
      }
      child = undefined;
      if (d.signal?.aborted) {
        // the killed run says nothing about the source: it keeps its last state and stays due
        res.stopped = true;
        res.kept++;
        continue;
      }
      next.sources[src.name] = withKind(nextSourceState(prev, outcome, d.now()));
      res.ran++;
    }
    next.at = d.now();
    res.sources = Object.keys(next.sources).length;
    try {
      writeAtomic(file, next);
    } catch (err) {
      res.error = `cannot write watch.json: ${(err as Error)?.message ?? "error"}`;
    }
  } finally {
    d.signal?.removeEventListener("abort", onAbort);
    dropLock(lock, token);
  }
  return res;
}

export function line(r: WatchResult): string {
  if (r.busy) return "watch poll: another run holds the lock";
  return `watch poll: ran ${r.ran}, kept ${r.kept}${r.skipped ? ` (${r.skipped} not started: out of time)` : ""}, sources ${r.sources}${r.stopped ? ", stopped on a signal" : ""}${r.error ? `, error ${r.error}` : ""}`;
}

export function realDeps(env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal): WatchDeps {
  const agentDir = piAgentDir(env, env.HOME ?? env.USERPROFILE ?? "");
  const spawner = defaultSpawner;
  return {
    agentDir,
    workspace: agentDir,
    env,
    platform: process.platform,
    now: Date.now,
    spawner: defaultStatusSpawner,
    ...(signal ? { signal } : {}),
    loadConfig: async () => {
      const hint = pythonPathHint(PKG_ROOT, agentDir);
      const py: PythonResolution = await resolvePython({ configPath: hint, envPath: env.PI_FOREMAN_PYTHON, platform: process.platform, spawner });
      if (!py.ok) throw new Error(`no Python >= 3.13 found (${py.rejected.join("; ") || "none tried"}). ${NO_PYTHON_FIX}`);
      const loaded = await loadMergedConfig({ python: py.info.executable, pkgRoot: PKG_ROOT, agentDir, projectDir: agentDir, trusted: false, spawner });
      return loaded;
    },
  };
}

/** The CLI: argv after `watch`. Returns the exit code: 0 after a run (also a held lock), 1 when the config or the file failed, 2 for usage. */
export async function main(argv: string[], out: (s: string) => void, err: (s: string) => void, deps: (signal: AbortSignal) => WatchDeps = (s) => realDeps(process.env, s)): Promise<number> {
  if (argv[0] !== "poll" || argv.slice(1).some((a) => a !== "--json")) {
    err(`${USAGE}\n`);
    return 2;
  }
  const ctl = new AbortController();
  const stop = (): void => ctl.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  let r: WatchResult;
  try {
    r = await pollWatch(deps(ctl.signal));
  } finally {
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
  }
  for (const w of r.warnings) err(`watch poll: ${w}\n`);
  out(argv.includes("--json") ? `${JSON.stringify({ ran: r.ran, kept: r.kept, skipped: r.skipped, sources: r.sources, ...(r.busy ? { busy: true } : {}), ...(r.stopped ? { stopped: true } : {}), ...(r.warnings.length ? { warnings: r.warnings } : {}), ...(r.error ? { error: r.error } : {}) })}\n` : `${line(r)}\n`);
  if (r.error) {
    err(`${r.error}\n`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2), (s) => process.stdout.write(s), (s) => process.stderr.write(s));
}
