// Registry of the parity fuzz targets (scripts/parity_fuzz.mjs): a ported string function and the Python function it must agree with.
// A port step adds its function here, next to the module's parity test.

import { splitEol } from "../ledgercore.ts";
import { isLiveLedgerName, itemLengths, outsideFences } from "../ledgerrules.ts";
import { JSONDecodeError, pyJsonDumps, pyJsonParse, pyValueRepr } from "../pyjson.ts";
import { ntpath, norm, posixpath, type PyPath } from "../pynorm.ts";
import { pyShlexSplit } from "../pyshlex.ts";

export interface FuzzTarget {
  /** Name for --target. */
  name: string;
  /** The Python module, relative to the repository root (also the module `scripts/parity_cov.mjs` credits the inputs to). */
  file: string;
  /** A function of one string argument that returns a JSON-able value or raises. */
  func: string;
  /** The ported function: returns the same value, or throws an error whose class name is the Python exception's name. */
  ts: (input: string) => unknown;
  /** Alphabet classes to draw from (default: all). */
  classes?: readonly import("./_fuzz-gen.ts").FuzzClass[];
  /** The function works on path text; for port steps that pick classes, not read by the runner. */
  touchesPaths?: boolean;
}

const PATHY: Record<string, string> = { "\x01": "/", "\x07": "/..", "\x08": "/.", "\x1b": "//", "\x1f": "|" };
const pathy = (s: string): string => Array.from(s, (c) => PATHY[c] ?? c).join("");

/** The answer of tests/test_parity_fuzz_helpers.py `_ops` for one flavour. */
function pathOps(mod: PyPath, input: string): unknown {
  const s = pathy(input);
  const bar = s.indexOf("|");
  const [a, b] = bar < 0 ? [s, ""] : [s.slice(0, bar), s.slice(bar + 1)];
  return [mod.isabs(s), mod.normpath(s), mod.splitroot(s), mod.normcase(s), mod.join(a, b), mod.abspath(s, process.cwd())];
}

const jsonLoadsText = (s: string): string => {
  try {
    return `ok:${pyValueRepr(pyJsonParse(s))}`;
  } catch (e) {
    if (e instanceof JSONDecodeError) return `err:${e.message}`;
    throw e;
  }
};

const jsonDumpsLoaded = (s: string): string => {
  const body = s.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "").replace(/[ \t\r\n]/g, " ").split(" ").filter((p) => p !== "").join(",");
  let v;
  try {
    v = pyJsonParse(`[${body}]`);
  } catch (e) {
    if (e instanceof JSONDecodeError) return `err:${e.message}`;
    throw e;
  }
  return `${pyJsonDumps(v)}\n${pyJsonDumps(v, { indent: 2 })}`;
};

const shlexText = (s: string): unknown => {
  try {
    return pyShlexSplit(s);
  } catch (e) {
    if (e instanceof Error && e.constructor.name === "ValueError") return `err:${e.message}`;
    throw e;
  }
};

const HELPERS = "tests/test_parity_fuzz_helpers.py";
const JSON_CLASSES = ["json", "quotes", "tab", "crlf", "wide", "control", "backslash", "digits", "nesting", "empty", "loneCr"] as const;
const PATH_CLASSES = ["control", "control", "backslash", "drive", "unc", "spacePaths", "wide", "casefold", "empty"] as const;

export const TARGETS: FuzzTarget[] = [
  { name: "ledger_guard_stop._outside_fences", file: "core/scripts/ledger_guard_stop.py", func: "_outside_fences", ts: outsideFences },
  { name: "ledger_guard_write._is_live_ledger_name", file: "core/scripts/ledger_guard_write.py", func: "_is_live_ledger_name", ts: isLiveLedgerName },
  { name: "ledger_guard_write._item_lengths", file: "core/scripts/ledger_guard_write.py", func: "_item_lengths", ts: itemLengths },
  { name: "ledger.split_eol", file: "core/scripts/ledger.py", func: "split_eol", ts: splitEol },
  // step 08 helpers (the Python side of the next four and the path ops is tests/test_parity_fuzz_helpers.py)
  { name: "norm", file: "scripts/safe_ops.py", func: "norm", ts: (s) => norm(s, { cwd: process.cwd(), platform: process.platform }), classes: PATH_CLASSES, touchesPaths: true },
  { name: "norm_nt", file: HELPERS, func: "nt_norm", ts: (s) => norm(s, { cwd: process.cwd(), platform: "win32" }), classes: PATH_CLASSES, touchesPaths: true },
  { name: "path_ops_posix", file: HELPERS, func: "path_ops_posix", ts: (s) => pathOps(posixpath, s), classes: PATH_CLASSES, touchesPaths: true },
  { name: "path_ops_nt", file: HELPERS, func: "path_ops_nt", ts: (s) => pathOps(ntpath, s), classes: PATH_CLASSES, touchesPaths: true },
  { name: "json_loads", file: HELPERS, func: "json_loads_text", ts: jsonLoadsText, classes: JSON_CLASSES },
  { name: "json_loads_quoted", file: HELPERS, func: "json_loads_quoted", ts: (s) => jsonLoadsText(`"${s}"`), classes: JSON_CLASSES },
  { name: "json_dumps", file: HELPERS, func: "json_dumps_loaded", ts: jsonDumpsLoaded, classes: ["json", "tab", "crlf"] },
  { name: "json_dumps_str", file: HELPERS, func: "json_dumps_str", ts: (s) => `${pyJsonDumps(s)}\n${pyJsonDumps(new Map([[s, [s, 1n, 1]]]), { indent: 2 })}` },
  { name: "shlex_split", file: HELPERS, func: "shlex_split_text", ts: shlexText, classes: ["quotes", "backslash", "tab", "crlf", "spacePaths", "wide", "control", "empty", "casefold", "shellOps"] },
];
