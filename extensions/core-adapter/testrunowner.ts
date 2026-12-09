// Owner tag of test runs (ledger test-run-stop): every session and every child run gets a tag in env FOREMAN_TEST_OWNER, which the test-run wrapper
// (scripts/foreman_test_run.mjs) writes into the record of each run it starts. The wrapper's `--stop-owner <tag> [--since <ms>] --json` stops the runs
// of one tag and answers one JSON line {stopped, still, before}; this module starts that call and reads the line with JSON.parse (the wrapper's own data
// format, never command text). No Pi imports; the spawn is injectable.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

export const OWNER_ENV = "FOREMAN_TEST_OWNER";
/** The wrapper's own stop wait is 15 s; the margin covers its start. */
export const STOP_TIMEOUT_MS = 20_000;

export interface StopResult {
  /** Run ids stopped by this call. */
  stopped: string[];
  /** Run ids still alive after the wrapper's wait. */
  still: string[];
  /** Run ids of this owner that ended on a stop request since `since` (stopped earlier, e.g. by the child's own quit step). */
  before: string[];
  /** Set when the call itself failed (spawn error, no valid JSON line, timeout): the lists are empty. */
  error?: string;
}

export interface StopOpts {
  script: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Epoch ms: also list runs of the owner stopped since then (`before`). */
  since?: number;
  timeoutMs?: number;
}

/** The two stop calls the adapter makes; tests inject a fake. */
export interface TestRunStopper {
  stop(tag: string, o: { since?: number }): Promise<StopResult>;
  stopDetached(tag: string): void;
}

export interface OwnerRule {
  /** The value already in env (set by this process before a reload, or inherited). */
  existing?: string;
  pid: number;
  /** A child session of pi-subagents (PI_SUBAGENT_CHILD=1). */
  child: boolean;
  /** The child's launch id from its binding, when readable. */
  launchId?: string;
  random?: () => string;
}

/**
 * The tag for this process. A child with a launch id: `launch:<id>`. A child whose binding is gone (its reload) keeps an existing `launch:` tag.
 * Otherwise `session:<pid>:<random>`, kept only when the existing value names this same pid (survives reload, /new, /resume, fork); a value
 * inherited from another process is replaced.
 */
export function ownerTagFor(r: OwnerRule): string {
  if (r.child && r.launchId) return `launch:${r.launchId}`;
  if (r.child && r.existing?.startsWith("launch:")) return r.existing;
  if (r.existing?.startsWith(`session:${r.pid}:`)) return r.existing;
  return `session:${r.pid}:${(r.random ?? (() => randomBytes(6).toString("hex")))()}`;
}

/** Sets env FOREMAN_TEST_OWNER by `ownerTagFor` and returns the tag. */
export function setOwnerEnv(env: NodeJS.ProcessEnv, r: Omit<OwnerRule, "existing">): string {
  const tag = ownerTagFor({ ...r, existing: env[OWNER_ENV] });
  env[OWNER_ENV] = tag;
  return tag;
}

const argvOf = (tag: string, o: StopOpts): string[] => [o.script, "--generic", "--stop-owner", tag, ...(o.since !== undefined ? ["--since", String(Math.trunc(o.since))] : []), "--json"];

const idList = (v: unknown): string[] | undefined => (Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : undefined);

/** The wrapper's answer: the last non-empty stdout line as JSON {stopped, still, before}; undefined when it is none. */
export function parseStopLine(stdout: string): StopResult | undefined {
  const line = stdout.split("\n").map((l) => l.trim()).filter(Boolean).at(-1);
  if (!line) return undefined;
  try {
    const j = JSON.parse(line) as Record<string, unknown>;
    const stopped = idList(j.stopped);
    const still = idList(j.still);
    const before = j.before === undefined ? [] : idList(j.before);
    return stopped && still && before ? { stopped, still, before } : undefined;
  } catch {
    return undefined;
  }
}

const failed = (error: string): StopResult => ({ stopped: [], still: [], before: [], error });

/** Stops the runs of `tag`; never throws. An exit 1 with a valid JSON line is a result (its `still` list is real); no valid line, a spawn error or the timeout is an `error`. */
export function stopOwnedRuns(tag: string, o: StopOpts): Promise<StopResult> {
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let settled = false;
    const end = (r: StopResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(process.execPath, argvOf(tag, o), { cwd: o.cwd, env: o.env ?? process.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (e) {
      resolve(failed(`could not start the stop call: ${(e as Error).message}`));
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // already gone
      }
      end(failed(`the stop call did not answer in ${(o.timeoutMs ?? STOP_TIMEOUT_MS) / 1000} s`));
    }, o.timeoutMs ?? STOP_TIMEOUT_MS);
    child.stdout?.on("data", (b: Buffer) => (out += b.toString("utf8")));
    child.stderr?.on("data", (b: Buffer) => (err += b.toString("utf8")));
    child.on("error", (e) => end(failed(`could not start the stop call: ${e.message}`)));
    child.on("close", (code) => {
      const r = parseStopLine(out);
      end(r ?? failed(`the stop call exited ${code ?? "by signal"} without an answer${err.trim() ? `: ${err.trim().split("\n")[0].slice(0, 200)}` : ""}`));
    });
  });
}

/** Starts the same stop call detached and returns at once (a quitting session does not wait). Never throws. */
export function stopOwnedRunsDetached(tag: string, o: StopOpts): void {
  try {
    const child = spawn(process.execPath, argvOf(tag, o), { cwd: o.cwd, env: o.env ?? process.env, detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // nothing to stop with: the wrapper's own dead-owner check remains
  }
}

/** The real stopper over the wrapper script. */
export function wrapperStopper(script: string, base: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): TestRunStopper {
  return {
    stop: (tag, o) => stopOwnedRuns(tag, { script, ...base, ...(o.since !== undefined ? { since: o.since } : {}) }),
    stopDetached: (tag) => stopOwnedRunsDetached(tag, { script, ...base }),
  };
}

/** Test harness seed: a stopper at this global key (set by the test preload) replaces the real one, so a test that ends runs or quits a session starts no wrapper. */
export const STOPPER_SEED = Symbol.for("pi-foreman.test-run-stopper");

export function defaultStopper(script: string): TestRunStopper {
  return (globalThis as Record<symbol, unknown>)[STOPPER_SEED] as TestRunStopper | undefined ?? wrapperStopper(script);
}

/** Start time of each run a session launched or resumed (run id to epoch ms), capped; `since` of the stop call after the run's end. */
export class RunStartTimes {
  private readonly at = new Map<string, number>();
  private readonly cap: number;
  constructor(cap = 500) {
    this.cap = cap;
  }
  set(runId: string, ms: number): void {
    this.at.delete(runId);
    this.at.set(runId, ms);
    for (const k of this.at.keys()) {
      if (this.at.size <= this.cap) break;
      this.at.delete(k);
    }
  }
  get(runId: string): number | undefined {
    return this.at.get(runId);
  }
}

/** The 24 h fallback of `since` when no start time is known (after a reload). */
export const SINCE_FALLBACK_MS = 24 * 60 * 60 * 1000;
