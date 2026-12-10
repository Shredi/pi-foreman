// `main(argv, io)` of the TypeScript twin of core/scripts/ledger_bind.py (step 05 of the ts move): the PostToolUse hook that binds a session to the live ledger it
// writes (a successful Write, Edit or MultiEdit of `.workflow/LEDGER-*.md`, or a Bash `ledger mark|note|add|defer -f PATH`), by putting the path into the session
// marker (`$TMPDIR/fable-orch-model-<sid>.json`, key "ledger"), recreating a swept marker for a plugin session. Same stdin JSON, marker bytes (`json.dump`) and
// atomic replace (temp file, then rename) as the Python; no stdout, exit 0. The live-name rule is ledgerrules.ts's. The port touches the outside only through `io`.
// Temporary migration code (removed with the Python script).
import type { PortIo, PortMain, PortOutput } from "./paritykit.ts";
import { isLiveLedgerName, sessionMarkerPath } from "./ledgerrules.ts";
import { catching, isFileOf, isPyException, MarkerOutsideRoot, memoTempdir, realpathOf } from "./hookio.ts";
import { isJsonFailure, isDict, pyJsonDumpStream, pyJsonModelLimit, pyStr, pyTruthy, type PyDict, type PyVal } from "./pyjson.ts";
import { pyPathFor, type PyPath } from "./pypath.ts";
import { PyUncaught, decodeUtf8Strict, pyCRecursionLimit, pyLstrip, pyStrip } from "./pytext.ts";
import { shlexSplit } from "./pyshlex.ts";
import type { GuardCtx, GuardOpts } from "./ledger-guard-write.ts";

export const BIND_TOOLS: readonly string[] = ["Write", "Edit", "MultiEdit"];
/** Subcommands of the ledger CLI that change the file. */
const LEDGER_WRITE_CMDS: readonly string[] = ["mark", "note", "add", "defer"];
const SHELL_SEPARATORS = new Set([";", "&&", "||", "|", "&", "(", ")", "\n"]);

/**
 * `ledger_cli_targets`: the ledger paths named by `ledger <write-subcommand> -f PATH` calls in a Bash command line (`--file PATH`, `--file=PATH`, `-fPATH`, the flag before
 * or after the subcommand, `bin/ledger` or `ledger.py`). Bare calls name no file, `ledger status` never counts, unbalanced quotes yield nothing. `windows` (default: the
 * platform is win32) turns off backslash escaping.
 */
export function ledgerCliTargets(command: unknown, windows: boolean = process.platform === "win32", platform: string = process.platform): string[] {
  if (typeof command !== "string" || !command.includes("ledger")) return [];
  const px = pyPathFor(platform); // os.path of the host, whatever `windows` says
  let tokens: string[];
  try {
    tokens = shlexSplit(command.replace(/\n/g, " ; "), windows ? "" : "\\");
  } catch (e) {
    if (isPyException(e)) return [];
    throw e;
  }
  const targets: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    const name = px.basename(tokens[i]!);
    if (name !== "ledger" && name !== "ledger.py") {
      i++;
      continue;
    }
    let path: string | null = null;
    let cmd: string | null = null;
    let j = i + 1;
    while (j < tokens.length && !SHELL_SEPARATORS.has(tokens[j]!)) {
      const tok = tokens[j]!;
      if ((tok === "-f" || tok === "--file") && j + 1 < tokens.length) {
        path = tokens[j + 1]!;
        j += 2;
        continue;
      }
      if (tok.startsWith("--file=")) path = tok.slice("--file=".length);
      else if (tok.startsWith("-f") && tok.length > 2 && !tok.startsWith("--")) path = tok.slice(2);
      else if (cmd === null && !tok.startsWith("-")) cmd = tok;
      j++;
    }
    if (cmd !== null && LEDGER_WRITE_CMDS.includes(cmd) && path) targets.push(path);
    i = j;
  }
  return targets;
}

/** `_tool_failed`: the PostToolUse payload reports a failed call (`success: false`, `is_error`, an `error` field, a bare error string). */
export function toolFailed(response: unknown): boolean {
  if (isDict(response)) return response.get("success") === false || pyTruthy(response.get("is_error")) || pyTruthy(response.get("error"));
  if (typeof response === "string") return pyLstrip(response).toLowerCase().startsWith("error");
  return false;
}

/** `_plugin_install`: CLAUDE_PLUGIN_ROOT is set, or FABLE_ORCH_SESSION_BINDING is "1". */
const pluginInstall = (env: Record<string, string>): boolean => Boolean(pyStrip(env.CLAUDE_PLUGIN_ROOT ?? "")) || pyStrip(env.FABLE_ORCH_SESSION_BINDING ?? "") === "1";

/** The program, synchronously (the fuzz target and the live tests call it; `main` wraps it). */
export function runBind(stdin: string, ctx: GuardCtx, opts: GuardOpts = {}): PortOutput {
  const platform = opts.platform ?? process.platform;
  const none: PortOutput = { exit: 0, stdout: "", stderr: "" };
  let data: unknown;
  try {
    data = pyJsonModelLimit(stdin, pyCRecursionLimit(platform, opts.arch ?? process.arch));
  } catch (e) {
    if (isJsonFailure(e)) return none; // malformed input -> never block
    throw e;
  }
  if (!isDict(data)) return none;
  if (pyStrip(ctx.env.FABLE_ORCH_MODE ?? "").toLowerCase() === "plain") return none;
  catching(() => bind(data, ctx, platform, pyPathFor(platform), opts), undefined);
  return none;
}

function bind(data: PyDict, ctx: GuardCtx, platform: string, px: PyPath, opts: GuardOpts): void {
  const toolName = data.get("tool_name");
  if (typeof toolName !== "string" || (!BIND_TOOLS.includes(toolName) && toolName !== "Bash")) return;
  if (toolFailed(data.get("tool_response"))) return;
  if (pyTruthy(data.get("agent_id"))) return; // a subagent shares the chair's session_id: it never binds
  const sessionId = data.get("session_id");
  let cache: string | null;
  try {
    cache = pyTruthy(sessionId) ? sessionMarkerPath(pyStr(sessionId ?? null), memoTempdir(ctx.fs, ctx.env, ctx.cwd, platform)) : null;
  } catch (e) {
    if (e instanceof MarkerOutsideRoot) return; // stricter than Python: the marker is out of the root io can read, nothing binds
    throw e;
  }
  if (!cache) return;
  let recreate = false;
  if (!isFileOf(ctx.fs, cache, platform)) {
    if (!pluginInstall(ctx.env)) return; // manual install: nothing to bind onto
    recreate = true;
  }

  const toolInput = data.get("tool_input");
  if (!isDict(toolInput)) return;
  let filePath: unknown;
  if (toolName === "Bash") {
    // `ledger -f PATH <write>`: the last explicitly named ledger wins; a relative PATH is relative to the command's cwd
    const targets = ledgerCliTargets(toolInput.get("command"), platform === "win32", platform);
    if (targets.length === 0) return;
    let p = px.expanduser(targets[targets.length - 1]!, ctx.env);
    if (!px.isabs(p)) {
      const cwd = data.get("cwd");
      if (typeof cwd !== "string" || !cwd) return;
      p = px.join(cwd, p);
    }
    filePath = p;
  } else {
    filePath = toolInput.get("file_path");
  }
  if (typeof filePath !== "string" || !filePath) return;

  const real = realpathOf(ctx.fs, filePath, platform);
  if (real === null) return; // stricter than Python: the path leads out of the root io can read (a link to another drive), nothing binds
  if (!isFileOf(ctx.fs, real, platform)) return; // Write payload for a path that was never actually created
  if (!isLiveLedgerName(px.basename(real))) return;
  // the raw path's parent or the realpath's parent is named .workflow (a symlinked .workflow/ resolves to its target's name)
  const rawParent = px.basename(px.dirname(filePath)).toLowerCase();
  const realParent = px.basename(px.dirname(real)).toLowerCase();
  if (rawParent !== ".workflow" && realParent !== ".workflow") return;

  let marker = catching<PyVal>(() => pyJsonModelLimit(decodeUtf8Strict(ctx.fs.readFile(cache)), pyCRecursionLimit(platform, opts.arch ?? process.arch)), new Map<string, PyVal>());
  if (!isDict(marker)) marker = new Map<string, PyVal>();
  if (recreate) marker = new Map<string, PyVal>([["started", Number((ctx.now() / 1000).toFixed(3))]]);
  (marker as PyDict).set("ledger", real);

  // atomic replace: temp file, then rename (os.replace); the pid of the name is the process's (io has none), the name is volatile
  const tmp = `${cache}.${process.pid}.tmp.json`;
  const dumped = pyJsonDumpStream(marker);
  ctx.fs.writeFile(tmp, dumped.text);
  if (!dumped.ok) throw new PyUncaught("RecursionError", "maximum recursion depth exceeded"); // the partial temp file stays, like Python's
  ctx.fs.rename(tmp, cache);
}

export const main: PortMain = async (_argv: string[], io: PortIo): Promise<PortOutput> => runBind(io.stdin, { fs: io.fs, env: io.env, cwd: io.cwd, now: () => io.now() });
