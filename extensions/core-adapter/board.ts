// The switch board (step 04 of the ts move): one file that says, per harness script, whether its TypeScript twin runs instead of the Python
// script. Every place that starts a script asks `boardRun` / `boardEntry` first; with no entry the caller's own spawn runs unchanged
// (argv from `pythonArgv`, env, cwd, stdin, timeout, failure handling). The board is empty in this step: each later port step adds one line.
// Temporary migration tooling: removed with the legacy Python path in step 31.
//
// Keys: the script's module name (`foreman_close`, `ledger_guard_write`, `ledger`), or `safe_ops:<op>` for one operation of safe_ops.py.
// A main may return `NOT_PORTED` (identity) before any side effect: the Python script then runs. `PI_FOREMAN_LEGACY_PYTHON=<name,...|all>`
// forces Python for the named modules (`safe_ops` names every `safe_ops:*`) or for all. A main that throws is a failed spawn (`error` set),
// so each site's own failure rule (translate.ts FAIL_POLICY for the guards) applies unchanged.
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { PortIo, PortMain, PortOutput } from "./paritykit.ts";
import { createFileRoot } from "./paritykit.ts";
import { testSeamsOn } from "./parity-ports.ts";
import { pythonArgv } from "./python.ts";
import { defaultSpawner } from "./spawn.ts";
import type { SpawnOptions, SpawnResult, Spawner } from "./spawn.ts";

/** script key -> loader of its TypeScript `main`. Empty: no script is switched. */
export const BOARD: Record<string, () => Promise<PortMain>> = {};

/** Returned (identity) by a main before any side effect: "not ported for this call", the Python script runs. */
export const NOT_PORTED: PortOutput = Object.freeze({ exit: 0, stdout: "", stderr: "" });

/** The exit code `bin/board-run.mjs` ends with when the Python route must run (no entry, forced legacy, or NOT_PORTED); the launchers map it to their Python route. A main must not return it. */
export const BOARD_FALLTHROUGH_EXIT = 97;

/** The key list the launchers read without starting Node: the module part of `Object.keys(BOARD)`, one per line, sorted. */
export const BOARD_KEYS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "board-keys.txt");

type Env = Record<string, string | undefined>;

/** `PI_FOREMAN_LEGACY_PYTHON`: a comma list of keys (trimmed) or `all`; `safe_ops` forces every `safe_ops:<op>`. */
export function legacyForced(key: string, env: Env = process.env): boolean {
  const names = (env.PI_FOREMAN_LEGACY_PYTHON ?? "").split(",").map((n) => n.trim()).filter(Boolean);
  if (names.includes("all") || names.includes(key)) return true;
  const i = key.indexOf(":");
  return i > 0 && names.includes(key.slice(0, i));
}

/** The loader of the key's TypeScript main, or undefined when there is none or Python is forced. */
export function boardEntry(key: string, env: Env = process.env): (() => Promise<PortMain>) | undefined {
  if (!Object.prototype.hasOwnProperty.call(BOARD, key)) return undefined;
  if (legacyForced(key, env)) return undefined;
  return BOARD[key];
}

/** Test seam: adds entries to the board and returns the function that removes them. Only under a test run. */
export function injectBoard(entries: Record<string, () => Promise<PortMain>>, env: Env = process.env): () => void {
  if (!testSeamsOn(env)) throw new Error("injectBoard works only under a test run");
  const had = new Map(Object.keys(entries).map((k) => [k, Object.prototype.hasOwnProperty.call(BOARD, k) ? BOARD[k] : undefined] as const));
  Object.assign(BOARD, entries);
  return () => {
    for (const [k, v] of had) if (v) BOARD[k] = v;
    else delete BOARD[k];
  };
}

/** Test seam for a child process (the launcher runner): `PI_FOREMAN_BOARD_ENTRIES=<file>` names an ES module whose default export is a key -> entry record. */
export async function loadInjectedBoard(env: Env = process.env): Promise<void> {
  const file = env.PI_FOREMAN_BOARD_ENTRIES;
  if (!file || !testSeamsOn(env)) return;
  const mod = (await import(pathToFileURL(path.resolve(file)).href)) as { default?: Record<string, () => Promise<PortMain>> };
  Object.assign(BOARD, mod.default ?? {});
}

/** The `io` of a main run for real: the given spawner, a file root at the filesystem root of the cwd (the port's own care keeps it where it belongs), the real clock and fetch. */
export function boardIo(o: { spawner?: Spawner; stdin?: string | (() => string); env?: Env; cwd?: string } = {}): PortIo {
  const cwd = o.cwd ?? process.cwd();
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(o.env ?? process.env)) if (typeof v === "string") env[k] = v;
  const stdin = o.stdin;
  return {
    spawn: o.spawner ?? defaultSpawner,
    fs: createFileRoot(path.parse(path.resolve(cwd)).root, { cwd }),
    now: () => Date.now(),
    // read when a main first asks: a main that returns NOT_PORTED before touching stdin leaves it for the Python route
    get stdin(): string {
      return typeof stdin === "function" ? stdin() : (stdin ?? "");
    },
    env,
    cwd,
    fetch: globalThis.fetch,
    isProgram: (p) => {
      const file = path.resolve(cwd, p);
      try {
        if (process.platform !== "win32") fs.accessSync(file, fs.constants.X_OK);
        return fs.statSync(file).isFile();
      } catch {
        return false;
      }
    },
  };
}

const failed = (error: Error): SpawnResult => ({ code: null, stdout: "", stderr: "", error, timedOut: false });

/** A main's own output as a spawn result: no exit code is a failed spawn, never a made-up success. */
function asSpawnResult(out: PortOutput): SpawnResult {
  if (!out || typeof out.exit !== "number" || typeof out.stdout !== "string" || typeof out.stderr !== "string") return failed(new Error("board main returned no result"));
  return { code: out.exit, stdout: out.stdout, stderr: out.stderr, timedOut: false };
}

export interface BoardCall {
  spawner: Spawner;
  /** The arguments after the script, as the Python script gets them. */
  args: string[];
  input?: string;
  env?: Env;
  cwd?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

/**
 * Runs the key's TypeScript main when there is an entry (and Python is not forced): the spawn result of the call, a throw, a timeout or an
 * abort as a failed or timed-out spawn. Returns undefined when the caller must run its Python spawn (no entry, forced, or NOT_PORTED).
 */
export async function boardRun(key: string, call: BoardCall, env: Env = process.env): Promise<SpawnResult | undefined> {
  const load = boardEntry(key, env);
  if (!load) return undefined;
  if (call.signal?.aborted) return failed(new Error("aborted")); // already aborted: the main is neither loaded nor run
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let over = false; // the race has ended (timeout or abort): a main not yet started is never started
  // the timeout and the abort bound the load as well as the main, as they bound the Python spawn
  const limit = new Promise<SpawnResult>((resolve) => {
    timer = setTimeout(() => ((over = true), resolve({ code: null, stdout: "", stderr: "", timedOut: true })), call.timeoutMs);
    if (call.signal) {
      onAbort = () => ((over = true), resolve(failed(new Error("aborted"))));
      call.signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  const ran = (async (): Promise<SpawnResult | undefined> => {
    const main = await load();
    if (over || call.signal?.aborted) return failed(new Error("aborted")); // timed out or aborted while the module loaded: the main is not called
    const io = boardIo({ spawner: call.spawner, stdin: call.input ?? "", env: call.env ?? process.env, cwd: call.cwd });
    const out = await main(call.args, io);
    return out === NOT_PORTED ? undefined : asSpawnResult(out);
  })();
  ran.catch(() => undefined); // a load or main that settles after the timeout is not an unhandled rejection
  try {
    return await Promise.race([ran, limit]);
  } catch (err) {
    return failed(err instanceof Error ? err : new Error(String(err)));
  } finally {
    clearTimeout(timer);
    if (onAbort) call.signal?.removeEventListener("abort", onAbort);
  }
}

/** Why a main's result cannot end a launcher run (null: it can): an exit must be an integer 0..255 and not the reserved fall-through 97. */
export function boardExitProblem(key: string, out: unknown): string | null {
  const exit = out && typeof out === "object" ? (out as { exit?: unknown }).exit : undefined;
  if (typeof exit !== "number" || !Number.isInteger(exit)) return `the ${key} main returned no integer exit code; treated as a failed run`;
  if (exit === BOARD_FALLTHROUGH_EXIT) return `the ${key} main returned the reserved exit code ${BOARD_FALLTHROUGH_EXIT}; refused`;
  if (exit < 0 || exit > 255) return `the ${key} main returned the exit code ${exit}, outside 0..255; treated as a failed run`;
  return null;
}

/** The key of a script path: its file name without `.py`. */
export const keyOfScript = (script: string): string => path.basename(script).replace(/\.py$/, "");

export interface ScriptSpawn {
  spawner: Spawner;
  python: string;
  /** The script path (absolute). */
  script: string;
  args: string[];
  /** Agent dir of the calling process for `pythonArgv` (the parity recorder switch). */
  agentDir?: string;
  options: SpawnOptions;
  /** Board key; default: the script's module name. */
  key?: string;
}

/**
 * The one spawn of a harness script: the board's TypeScript main when the key has an entry, else exactly
 * `spawner(python, pythonArgv(script, args, { agentDir }), options)`.
 */
export async function spawnScript(o: ScriptSpawn): Promise<SpawnResult> {
  const viaBoard = await boardRun(o.key ?? keyOfScript(o.script), { spawner: o.spawner, args: o.args, input: o.options.input, env: o.options.env, cwd: o.options.cwd, timeoutMs: o.options.timeoutMs, signal: o.options.signal });
  if (viaBoard) return viaBoard;
  return o.spawner(o.python, pythonArgv(o.script, o.args, { agentDir: o.agentDir }), o.options);
}

/**
 * The launcher side: runs the key's main with the real io, for `bin/board-run.mjs` and `bin/ledger-run.mjs`. undefined: the Python route runs
 * (no entry, forced legacy, or NOT_PORTED). Otherwise `{ out }` holds whatever the main returned (any value, falsy ones too): once a main ran,
 * Python never runs after it. A throw passes through.
 */
export async function runBoardMain(key: string, argv: string[], env: Env = process.env, readStdin: () => string = () => ""): Promise<{ out: unknown } | undefined> {
  await loadInjectedBoard(env);
  const load = boardEntry(key, env);
  if (!load) return undefined;
  const main = await load();
  const out = await main(argv, boardIo({ stdin: readStdin, env }));
  return out === NOT_PORTED ? undefined : { out };
}

/** The module part of the board's keys, sorted and unique: what `board-keys.txt` must hold. */
export function boardKeyModules(board: Record<string, unknown> = BOARD): string[] {
  return [...new Set(Object.keys(board).map((k) => k.split(":")[0]!))].sort();
}

/** The keys the launchers read (empty file: none). */
export function readBoardKeys(file: string = BOARD_KEYS_FILE): string[] {
  try {
    return fs.readFileSync(file, "utf8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/** The Node runner of a key for a detached child (`node board-run.mjs <key> -- <args>`). */
export const BOARD_RUNNER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "board-run.mjs");
