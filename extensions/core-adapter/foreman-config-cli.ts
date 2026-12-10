// `main(argv, io)` of the TypeScript twin of scripts/foreman_config.py, read-only part (step 08 of the ts move): `merged`, `validate`, `resolve`, `display-name`
// with the common options `--agent-dir --project-dir --trusted-project --session-json --l3 --json`. Same argv (argparse behaviour incl. abbreviations, `--` and the
// usage/error texts), stdout, stderr and exit code (0 ok, 1 `validate` with errors or an uncaught Python exception, 2 usage or an unreadable L1, 3 `resolve`
// without a model) as the Python. The port touches the outside only through `io` (file root, env, cwd).
//
// UNPORTED OPS: `generate-subagents` and `apply-preset` (the writing parts, step 10) parse like the Python (so usage errors are the Python's), and then `main`
// returns `NOT_PORTED` (board.ts, the identity object: exit 0, no output, no effect): the switch board runs the Python script for the call. Any other
// subcommand cannot reach the end of the parser.
// Temporary migration code (removed with foreman_config.py).
import { NOT_PORTED } from "./board.ts";
import type { PortIo, PortMain, PortOutput } from "./paritykit.ts";
import { ArgExit, Parser, terminalColumns, type Namespace } from "./ledgerargs.ts";
import { PyUncaught } from "./pytext.ts";
import { pyJsonDumps, pyStr, type PyValue } from "./pyjson.ts";
import { ConfigError, utf8Strict, type ConfigCtx } from "./configcore.ts";
import { displayName, loadConfig, resolveAll, resolveRole, type ConfigResult } from "./configload.ts";
import { get, orDict, pyJoin, type D, type V } from "./configvalue.ts";
import { fileURLToPath } from "node:url";
import * as path from "node:path";


/** The package root (`ROOT` of the script) of a run: this file lies in `<root>/extensions/core-adapter/`. */
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export interface ConfigOpts {
  /** `sys.platform`; default `process.platform`. */
  platform?: string;
  /** `ROOT` of the script (default: the package root of this file). Read through `io.fs`, so it must lie in the file root. */
  root?: string;
}

export function buildParser(columns: number): Parser {
  const common = new Parser("common", undefined, columns, false);
  common.addOption(["--agent-dir"], { kind: "store", dest: "agent_dir", nargs: null, default: null });
  common.addOption(["--project-dir"], { kind: "store", dest: "project_dir", nargs: null, default: null });
  common.addOption(["--trusted-project"], { kind: "storeTrue", dest: "trusted_project", nargs: 0, default: false });
  common.addOption(["--session-json"], { kind: "store", dest: "session_json", nargs: null, default: null });
  common.addOption(["--l3"], { kind: "append", dest: "l3", nargs: null, default: [] });
  common.addOption(["--json"], { kind: "storeTrue", dest: "json", nargs: 0, default: false });
  const p = new Parser("foreman_config", undefined, columns);
  const sub = p.addSubparsers("cmd");
  sub.required = true;
  for (const name of ["merged", "validate"]) {
    const s = p.addParser(sub, name, undefined, [common]);
    s.addOption(["--user-file"], { kind: "store", dest: "user_file", nargs: null, default: null, help: "read this file as the user layer (L2) instead of <agent dir>/foreman.json" });
    s.addOption(["--provider"], { kind: "store", dest: "provider", nargs: null, default: null });
  }
  let s = p.addParser(sub, "resolve", undefined, [common]);
  s.addOption(["--role"], { kind: "store", dest: "role", nargs: null, default: null, required: true });
  s.addOption(["--provider"], { kind: "store", dest: "provider", nargs: null, default: null, required: true });
  p.addParser(sub, "generate-subagents", undefined, [common]);
  s = p.addParser(sub, "display-name", undefined, [common]);
  s.addOption(["--role"], { kind: "store", dest: "role", nargs: null, default: null, required: true });
  s = p.addParser(sub, "apply-preset", undefined, []);
  s.addPositional("name", null);
  s.addOption(["--foreman"], { kind: "store", dest: "foreman", nargs: null, default: null, metavar: "MODEL_ID" });
  s.addOption(["--dry-run"], { kind: "storeTrue", dest: "dry_run", nargs: 0, default: false });
  s.addOption(["--agent-dir"], { kind: "store", dest: "agent_dir", nargs: null, default: null });
  return p;
}

const str = (ns: Namespace, k: string): string | null => {
  const v = ns.get(k);
  return typeof v === "string" ? v : null;
};

/** Python's stdout/stderr text on a UTF-8 stream; on Windows text mode turns "\n" into "\r\n". */
function wire(s: string, platform: string): string {
  return platform === "win32" ? s.replace(/\n/g, "\r\n") : s;
}

/** The result of one run: the output, or `null` when the call is not ported (the Python script must run). */
export function runConfig(argv: string[], ctx: ConfigCtx): PortOutput | null {
  let out = "";
  let err = "";
  let exit = 0;
  try {
    const ns = buildParser(terminalColumns(ctx.env)).parseArgs(argv);
    const cmd = ns.get("cmd");
    if (cmd === "apply-preset" || cmd === "generate-subagents") return null;
    const emit = (obj: V, human: string): void => {
      const text = ns.get("json") === true ? `${pyJsonDumps(obj as PyValue, { indent: 2 })}\n` : `${human}\n`;
      utf8Strict(text); // print() to a UTF-8 stdout: a lone surrogate is a UnicodeEncodeError, nothing is written
      out += text;
    };
    let res: ConfigResult;
    try {
      res = loadConfig(ctx, {
        agentDir: str(ns, "agent_dir"),
        projectDir: str(ns, "project_dir"),
        trustedProject: ns.get("trusted_project") === true,
        sessionJson: str(ns, "session_json"),
        l3Paths: (ns.get("l3") as string[]) ?? [],
        userFile: str(ns, "user_file"),
      });
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e;
      err += `${e.message}\n`;
      return { exit: 2, stdout: wire(out, ctx.platform), stderr: wire(err, ctx.platform) };
    }
    const cfg = res.config;
    if (cmd === "merged" || cmd === "validate") {
      const result: D = new Map<string, V>([
        ["config", res.config],
        ["warnings", res.warnings],
        ["errors", res.errors],
        ["safetyFallback", res.safetyFallback],
        ["layers", res.layers],
        ["basePermissions", res.basePermissions],
      ]);
      const provider = str(ns, "provider");
      if (provider) result.set("roles", resolveAll(cfg, provider));
      let human = `layers: ${res.layers.join(", ")}\nwarnings: ${res.warnings.length}\nerrors: ${res.errors.length}`;
      const rs = orDict(get(cfg, "resources"));
      human += `\neffective resources: ${["maxLoadPerCore", "minFreeMemMB", "minFreeDiskGB", "sampleSeconds"].map((k) => `${k}=${pyStr(get(rs, k))}`).join(" ")}`;
      human += res.warnings.map((w) => `\n  warning: ${w}`).join("");
      human += res.errors.map((e) => `\n  error: ${e}`).join("");
      emit(result, human);
      exit = cmd === "validate" && res.errors.length > 0 ? 1 : 0;
    } else if (cmd === "resolve") {
      let r: D;
      try {
        r = resolveRole(cfg, str(ns, "role")!, str(ns, "provider")!);
      } catch (e) {
        if (!(e instanceof ConfigError)) throw e;
        err += `${e.message}\n`;
        return { exit: 3, stdout: wire(out, ctx.platform), stderr: wire(err, ctx.platform) };
      }
      emit(r, `${pyStr(r.get("model")!)} thinking=${pyStr(r.get("thinking")!)} codemode=${pyStr(r.get("codemode")!)} tools=${pyJoin(",", r.get("tools") as V[])}`);
    } else {
      // display-name
      const role = str(ns, "role")!;
      emit(new Map<string, V>([["role", role], ["displayName", displayName(cfg, role)]]), displayName(cfg, role));
    }
  } catch (e) {
    if (e instanceof ArgExit) {
      out += e.stdout;
      err += e.stderr;
      exit = e.code;
    } else if (e instanceof PyUncaught) {
      // An uncaught Python exception: exit 1 and the traceback; the parity contract keeps the exit code and the exception line only.
      err += `${e.type}: ${e.message}\n`;
      exit = 1;
    } else throw e;
  }
  return { exit, stdout: wire(out, ctx.platform), stderr: wire(err, ctx.platform) };
}

/** The port: `NOT_PORTED` for `generate-subagents` and `apply-preset` (after the parse), the Python's output for the rest. */
export const main: PortMain = async (argv: string[], io: PortIo): Promise<PortOutput> => runConfigWith(argv, io, {});

/**
 * The package root as `io.fs` can read it. The live runner roots `io.fs` at the file-system root, so it is `PACKAGE_ROOT`. The shadow worker and the replay root it
 * at the sandbox, where a recorded read outside the five roots lies under `<sandbox>/other/<the path without the drive colon>` (paritykit `buildSandbox`):
 * the recording's package root is the one of this checkout, so the files Python read land there. (A package inside the recorded repo top maps below that root
 * instead; `main` does not know the record's roots and then reads as an unreadable L1, like a missing file.)
 */
function rootIn(fsRoot: string): string {
  const win = /^[A-Za-z]:|\\/.test(PACKAGE_ROOT);
  const m = win ? path.win32 : path.posix;
  const fold = (x: string): string => (win ? x.toLowerCase() : x);
  const base = m.resolve(fsRoot);
  const rel = m.relative(fold(base), fold(PACKAGE_ROOT));
  if (rel === "" || (!rel.startsWith("..") && !m.isAbsolute(rel))) return PACKAGE_ROOT;
  return m.join(base, "other", ...PACKAGE_ROOT.replace(/\\/g, "/").replace(/^([A-Za-z]):/, "$1").split("/").filter(Boolean));
}

/** `main` with the platform and the package root of a run chosen by the caller (tests; the shadow worker uses `main`). */
export async function runConfigWith(argv: string[], io: PortIo, opts: ConfigOpts): Promise<PortOutput> {
  const r = runConfig(argv, { fs: io.fs, env: io.env, cwd: io.cwd, platform: opts.platform ?? process.platform, root: opts.root ?? rootIn(io.fs.root) });
  return r ?? NOT_PORTED;
}

/** The subcommand argv selects, by the port's own parser; "other" for the unported ops and when argparse would stop or refuse. For the shadow registry's `opOf`. */
export function configCommand(argv: string[]): string {
  try {
    const c = buildParser(80).parseArgs(argv).get("cmd");
    return typeof c === "string" && ["merged", "validate", "resolve", "display-name"].includes(c) ? c : "other";
  } catch {
    return "other";
  }
}
