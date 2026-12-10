// Registry of the parity fuzz targets (scripts/parity_fuzz.mjs): a ported string function and the Python function it must agree with.
// A port step adds its function here, next to the module's parity test.

import { splitEol } from "../ledgercore.ts";
import { isLiveLedgerName, itemLengths, outsideFences } from "../ledgerrules.ts";
import { JSONDecodeError, pyJsonDumps, pyJsonParse, pyValueRepr } from "../pyjson.ts";
import { PyUncaught, pyLen } from "../pytext.ts";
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
  /** Python source defining `func` (the runner writes it to a temp file); when set, `file` is only a label. */
  py?: string;
}

const PATHY: Record<string, string> = { "\x01": "/", "\x07": "/..", "\x08": "/.", "\x1b": "//", "\x1f": "|" };
const pathy = (s: string): string => Array.from(s, (c) => PATHY[c] ?? c).join("");

/** The answer of the `_ops` helper of _fuzz-py.ts for one flavour. */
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

import * as fs from "node:fs";
import * as path from "node:path";
import { deriveKey, deepMerge, projectApply, sanitizeKey, validateSchema, type ConfigCtx, type Issue, type V } from "../configcore.ts";
import { createFileRoot } from "../paritykit.ts";
import { CONFIG_PY, HELPERS_PY, SMALL_SCHEMAS } from "./_fuzz-py.ts";

const HELPERS = "stdlib (json, shlex, os.path)";
const JSON_CLASSES = ["json", "quotes", "tab", "crlf", "wide", "control", "backslash", "digits", "nesting", "empty", "loneCr"] as const;
const PATH_CLASSES = ["control", "control", "backslash", "drive", "unc", "spacePaths", "wide", "casefold", "empty"] as const;

const SCHEMA_CLASSES = ["json", "quotes", "tab", "wide", "empty", "digits", "nesting", "control"] as const;
const REPO = path.resolve(import.meta.dirname, "..", "..", "..");
const realCtx = (): ConfigCtx => ({ fs: createFileRoot("/", { cwd: process.cwd() }), env: {}, cwd: process.cwd(), platform: process.platform, root: REPO });
const L1 = (): V => pyJsonParse(fs.readFileSync(path.join(REPO, "config", "foreman.defaults.json"), "utf8")) as V;
const SCHEMA_V = (): V => pyJsonParse(fs.readFileSync(path.join(REPO, "config", "foreman.schema.json"), "utf8")) as V;
const SMALL_V = (): V[] => SMALL_SCHEMAS.map((x) => pyJsonParse(JSON.stringify(x)) as V);
const WRAP = [null, "ceremony", "wait", "providers", "tools", "safety", "roles", "sessions", "displayNames", "resources"];

/** An answer text: `exc:<Type>:<message>` for an error the Python script would not catch (the type is the Python exception name). */
function asText(f: () => string): string {
  try {
    return f();
  } catch (e) {
    const t = e instanceof PyUncaught ? e.type : e instanceof Error && e.constructor.name === "ValueError" ? "ValueError" : null;
    if (t === null) throw e;
    return `exc:${t}:${(e as Error).message}`;
  }
}
const valOf = (s: string): V => {
  try {
    return pyJsonParse(s) as V;
  } catch (e) {
    if (e instanceof JSONDecodeError) return s;
    throw e;
  }
};

function validateSchemaText(s: string): string {
  const schemas: V[] = [SCHEMA_V(), ...SMALL_V()];
  const n = Array.from(s).length === s.length ? s.length : pyLen(s);
  const sc = schemas[n % schemas.length]!;
  let v = valOf(s);
  if (n % schemas.length === 0) {
    const w = WRAP[Math.floor(n / schemas.length) % WRAP.length];
    if (w !== null) v = new Map([[w!, v]]);
  }
  return asText(() => {
    const issues: Issue[] = [];
    validateSchema(v, sc, "", issues);
    return `ok:${pyJsonDumps(issues as never)}`;
  });
}

function layerMergeText(s: string): string {
  const i = s.indexOf("\x1f");
  const base = i >= 0 ? valOf(s.slice(0, i)) : L1();
  const proj = valOf(i >= 0 ? s.slice(i + 1) : s);
  return asText(() => {
    const warnings: string[] = [];
    const merged = projectApply(realCtx(), base as never, proj as never, warnings, "project", process.cwd());
    const deep = deepMerge(base, proj);
    return `ok:${pyJsonDumps([merged, warnings, deep] as never)}`;
  });
}

export const TARGETS: FuzzTarget[] = [
  { name: "ledger_guard_stop._outside_fences", file: "core/scripts/ledger_guard_stop.py", func: "_outside_fences", ts: outsideFences },
  { name: "ledger_guard_write._is_live_ledger_name", file: "core/scripts/ledger_guard_write.py", func: "_is_live_ledger_name", ts: isLiveLedgerName },
  { name: "ledger_guard_write._item_lengths", file: "core/scripts/ledger_guard_write.py", func: "_item_lengths", ts: itemLengths },
  { name: "ledger.split_eol", file: "core/scripts/ledger.py", func: "split_eol", ts: splitEol },
  // step 08 helpers (the Python side of the helper targets is _fuzz-py.ts)
  { name: "norm", file: "scripts/safe_ops.py", func: "norm", ts: (s) => norm(s, { cwd: process.cwd(), platform: process.platform }), classes: PATH_CLASSES, touchesPaths: true },
  { name: "norm_nt", file: HELPERS, py: HELPERS_PY, func: "nt_norm", ts: (s) => norm(s, { cwd: process.cwd(), platform: "win32" }), classes: PATH_CLASSES, touchesPaths: true },
  { name: "path_ops_posix", file: HELPERS, py: HELPERS_PY, func: "path_ops_posix", ts: (s) => pathOps(posixpath, s), classes: PATH_CLASSES, touchesPaths: true },
  { name: "path_ops_nt", file: HELPERS, py: HELPERS_PY, func: "path_ops_nt", ts: (s) => pathOps(ntpath, s), classes: PATH_CLASSES, touchesPaths: true },
  { name: "json_loads", file: HELPERS, py: HELPERS_PY, func: "json_loads_text", ts: jsonLoadsText, classes: JSON_CLASSES },
  { name: "json_loads_quoted", file: HELPERS, py: HELPERS_PY, func: "json_loads_quoted", ts: (s) => jsonLoadsText(`"${s}"`), classes: JSON_CLASSES },
  { name: "json_dumps", file: HELPERS, py: HELPERS_PY, func: "json_dumps_loaded", ts: jsonDumpsLoaded, classes: ["json", "tab", "crlf"] },
  { name: "json_dumps_str", file: HELPERS, py: HELPERS_PY, func: "json_dumps_str", ts: (s) => `${pyJsonDumps(s)}\n${pyJsonDumps(new Map([[s, [s, 1n, 1]]]), { indent: 2 })}` },
  { name: "shlex_split", file: HELPERS, py: HELPERS_PY, func: "shlex_split_text", ts: shlexText, classes: ["quotes", "backslash", "tab", "crlf", "spacePaths", "wide", "control", "empty", "casefold", "shellOps"] },
  // step 08, foreman_config.py (the Python side of the last three is CONFIG_PY of _fuzz-py.ts)
  { name: "sanitize_key", file: "scripts/foreman_config.py", func: "sanitize_key_text", py: CONFIG_PY, ts: (s) => asText(() => `ok:${sanitizeKey(s)}`), classes: PATH_CLASSES },
  { name: "derive_key", file: "scripts/foreman_config.py", func: "derive_key_text", py: CONFIG_PY, ts: (s) => asText(() => `ok:${deriveKey(realCtx(), s)}`), classes: PATH_CLASSES, touchesPaths: true },
  { name: "validate_schema", file: "scripts/foreman_config.py", func: "validate_schema_text", py: CONFIG_PY, ts: validateSchemaText, classes: SCHEMA_CLASSES },
  { name: "layer_merge", file: "scripts/foreman_config.py", func: "layer_merge_text", py: CONFIG_PY, ts: layerMergeText, classes: SCHEMA_CLASSES },
];
