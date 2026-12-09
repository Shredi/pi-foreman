// `main(argv, io)` of the TypeScript twin of core/scripts/ledger.py (step 02 of the ts move): tick, defer, add and annotate Requirements Ledger items in place.
// Same argv (argparse behaviour incl. abbreviations, `--` and the usage/error texts), stdout, stderr, exit code (0 ok, 1 refusal or OSError, 2 usage) and file
// effects as the Python. The port touches the outside only through `io`. Temporary migration code (removed with ledger.py).
import type { PortIo, PortMain, PortOutput } from "./paritykit.ts";
import { ArgExit, Parser, SUPPRESS, terminalColumns, type Namespace } from "./ledgerargs.ts";
import { cmdAdd, cmdDefer, cmdMark, cmdNote, cmdStatus, Ledger, LedgerError, resolve, type LedgerCtx, type LedgerOpts } from "./ledgercore.ts";
import { PyOSError, PyUncaught, PyUnicodeDecodeError, pyRepr } from "./pytext.ts";

const DESCRIPTION = "ledger — tick, defer, add and annotate Requirements Ledger items in place.";
const ITEM_ID = /^(?:\p{Nd}+|[vV])$/u;

function buildParser(columns: number): Parser {
  const p = new Parser("ledger", DESCRIPTION, columns);
  p.addOption(["-f", "--file"], { kind: "store", dest: "file", nargs: null, default: null, help: "ledger path" });
  const sub = p.addSubparsers("cmd");
  sub.required = true;
  const add = (name: string, help: string): Parser => {
    const s = p.addParser(sub, name, help);
    s.addOption(["-f", "--file"], { kind: "store", dest: "file", nargs: null, default: SUPPRESS, help: "ledger path" });
    return s;
  };
  add("status", "list open items");
  let s = add("mark", "tick an open item [ ] -> [x]");
  s.addPositional("n", null);
  s.addPositional("note", "?");
  s.addOption(["--verifier"], { kind: "storeTrue", dest: "verifier", nargs: 0, default: false, help: "required to tick V." });
  s = add("defer", "defer an open item with a reason");
  s.addPositional("n", null);
  s.addPositional("reason", null);
  s = add("add", "append a new open item before V.");
  s.addPositional("text", null);
  s = add("note", "append a note, state unchanged");
  s.addPositional("n", null);
  s.addPositional("text", null);
  return p;
}

const str = (ns: Namespace, k: string): string | null => {
  const v = ns.get(k);
  return typeof v === "string" ? v : null;
};

/** Python's stdout/stderr (UTF-8 with errors="replace": a lone surrogate prints as "?"); on Windows text mode turns "\n" into "\r\n". */
function wire(s: string, platform: string): string {
  const fixed = s.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "?");
  return platform === "win32" ? fixed.replace(/\n/g, "\r\n") : fixed;
}

/** The program, synchronously (the fuzz target and the live tests call it; `main` wraps it). */
export function runLedger(argv: string[], ctx: LedgerCtx, opts: LedgerOpts = {}): PortOutput {
  let out = "";
  let err = "";
  let exit = 0;
  const platform = opts.platform ?? process.platform;
  try {
    const parser = buildParser(terminalColumns(ctx.env));
    const ns = parser.parseArgs(argv);
    const n = str(ns, "n");
    if (n !== null && !ITEM_ID.test(n)) {
      err += `ledger: item must be a number or V, got ${pyRepr(n)}\n`;
      exit = 2;
    } else {
      for (const name of ["note", "reason", "text"]) {
        const val = str(ns, name);
        if (val !== null && (val.includes("\n") || val.includes("\r"))) {
          err += `ledger: ${name} must not contain \\n or \\r (no multi-line text arguments)\n`;
          exit = 2;
          break;
        }
      }
      if (exit === 0) {
        try {
          const led = new Ledger(resolve(str(ns, "file"), ctx, opts), ctx, opts);
          const args = { n, note: str(ns, "note"), reason: str(ns, "reason"), text: str(ns, "text"), verifier: ns.get("verifier") === true };
          let msg: string | null;
          switch (ns.get("cmd")) {
            case "status":
              msg = cmdStatus(led, (s) => void (out += `${s}\n`));
              break;
            case "mark":
              msg = cmdMark(led, args);
              break;
            case "defer":
              msg = cmdDefer(led, args);
              break;
            case "add":
              msg = cmdAdd(led, args);
              break;
            default:
              msg = cmdNote(led, args);
          }
          if (msg) {
            led.save();
            out += `${msg}\n`;
          }
        } catch (e) {
          if (e instanceof LedgerError || e instanceof PyOSError || e instanceof PyUnicodeDecodeError) {
            err += `ledger: ${e.message}\n`;
            exit = 1;
          } else if (e instanceof PyUncaught) {
            throw e;
          } else if (e instanceof Error && e.message.startsWith("file access outside the sandbox: ")) {
            // the file root refused a path outside its sandbox: the OSError branch of the Python (nothing was touched). Recognised by the message prefix of
            // paritykit's sandbox error; a typed error class there is the kit-fix candidate (paritykit.ts is outside this port's scope)
            err += `ledger: ${e.message}\n`;
            exit = 1;
          } else throw e; // any other JS error is a bug of the port: rethrown (PortMain rejects), never turned into a refusal
        }
      }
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
  return { exit, stdout: wire(out, platform), stderr: wire(err, platform) };
}

/**
 * The twin of `RESOLVE_SNIPPET` (ledgerlockfs.ts): the ledger file ledger.py would write for these arguments, parsed and resolved read-only; null when the parse or the
 * resolve fails or stops (help included). The snippet prints the path, or nothing and exit 0.
 */
export function resolveTarget(argv: string[], ctx: LedgerCtx): string | null {
  try {
    const ns = buildParser(terminalColumns(ctx.env)).parseArgs(argv);
    return resolve(str(ns, "file"), ctx);
  } catch {
    return null;
  }
}

/** The subcommand argv selects (`status`, `mark`, ...), by the port's own parser; "other" when argparse would stop or refuse. For the shadow registry's `opOf`. */
export function ledgerCommand(argv: string[]): string {
  try {
    const c = buildParser(80).parseArgs(argv).get("cmd");
    return typeof c === "string" ? c : "other";
  } catch {
    return "other";
  }
}

export const main: PortMain = async (argv: string[], io: PortIo): Promise<PortOutput> => runLedger(argv, { fs: io.fs, env: io.env, cwd: io.cwd });
