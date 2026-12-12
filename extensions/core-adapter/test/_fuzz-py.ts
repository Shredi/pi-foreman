// The Python side of the parity fuzz targets that have no module of their own to call (step 08): helpers over `json`, `shlex` and `os.path`, and the
// foreman_config functions that take more than a string (decoded from the input text the same way on both sides). A target names its source with `py`
// (the runner writes it to a temp file and calls `func` in it). Replaces tests/test_parity_fuzz_helpers.py.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const REPO = path.resolve(import.meta.dirname, "..", "..", "..");
export const FC_PATH = path.join(REPO, "scripts", "foreman_config.py");

const BASE_PY = `import json
import ntpath
import posixpath
import shlex

# The fuzz alphabet has no "/", ".", ".." or "|" token: these control characters stand for them (the TypeScript targets apply the same map).
PATHY = {"\\x01": "/", "\\x07": "/..", "\\x08": "/.", "\\x1b": "//", "\\x1f": "|"}


def pathy(s):
    return "".join(PATHY.get(c, c) for c in s)


def json_loads_text(s):
    try:
        return "ok:" + repr(json.loads(s))
    except json.JSONDecodeError as e:
        return "err:" + str(e)


def json_loads_quoted(s):
    return json_loads_text('"' + s + '"')


def json_dumps_loaded(s):
    """The input's whitespace runs become commas and the whole is read as a JSON list; then dumps in both layouts."""
    body = s.strip(" \\t\\r\\n")
    for ws in (" ", "\\t", "\\r", "\\n"):
        body = body.replace(ws, " ")
    body = ",".join(part for part in body.split(" ") if part != "")
    try:
        v = json.loads("[" + body + "]")
    except json.JSONDecodeError as e:
        return "err:" + str(e)
    return json.dumps(v) + "\\n" + json.dumps(v, indent=2)


def json_dumps_str(s):
    return json.dumps(s) + "\\n" + json.dumps({s: [s, 1, 1.0]}, indent=2)


def format_g_text(s):
    """\`x|P\`: x a JSON number text, P the precision (default 6)."""
    x, _, p = s.partition("|")
    return "%.*g" % (int(p or "6"), json.loads(x))


def shlex_split_text(s):
    try:
        return shlex.split(s)
    except ValueError as e:
        return "err:" + str(e)


def _ops(mod, s):
    s = pathy(s)
    a, _, b = s.partition("|")
    return [mod.isabs(s), mod.normpath(s), list(mod.splitroot(s)), mod.normcase(s), mod.join(a, b), mod.abspath(s)]


def path_ops_posix(s):
    return _ops(posixpath, s)


def path_ops_nt(s):
    return _ops(ntpath, s)


def nt_norm(s):
    """\`safe_ops.norm\` as it would run on win32: ntpath flavour, lower-cased."""
    return ntpath.normcase(ntpath.abspath(s)).lower()


`;

const FC_PY = `
import importlib.util, os, sys
sys.path.insert(0, os.path.dirname(FC_PATH))
_spec = importlib.util.spec_from_file_location("foreman_config", FC_PATH)
fc = importlib.util.module_from_spec(_spec)
sys.modules["foreman_config"] = fc
_spec.loader.exec_module(fc)
DEFAULTS = json.load(open(os.path.join(os.path.dirname(os.path.dirname(FC_PATH)), "config", "foreman.defaults.json"), encoding="utf-8"))
SCHEMA = json.load(open(os.path.join(os.path.dirname(os.path.dirname(FC_PATH)), "config", "foreman.schema.json"), encoding="utf-8"))
SMALL = SMALL_JSON


def _val(s):
    try:
        return json.loads(s)
    except ValueError:
        return s


def _exc(e):
    return "exc:" + type(e).__name__ + ":" + str(e)


def sanitize_key_text(s):
    try:
        return "ok:" + fc.sanitize_key(s)
    except Exception as e:
        return _exc(e)


def derive_key_text(s):
    try:
        return "ok:" + fc.derive_key(s)
    except Exception as e:
        return _exc(e)


WRAP = [None, "ceremony", "wait", "providers", "tools", "safety", "roles", "sessions", "displayNames", "resources"]


def validate_schema_text(s):
    n = len(s)
    schemas = [SCHEMA] + SMALL
    sc = schemas[n % len(schemas)]
    v = _val(s)
    if sc is SCHEMA:
        w = WRAP[(n // len(schemas)) % len(WRAP)]
        v = v if w is None else {w: v}
    issues = []
    try:
        fc.validate_schema(v, sc, "", issues)
        return "ok:" + json.dumps(issues)
    except Exception as e:
        return _exc(e)


def layer_merge_text(s):
    a, sep, b = s.partition("\\x1f")
    base, proj = (_val(a), _val(b)) if sep else (json.loads(json.dumps(DEFAULTS)), _val(s))
    try:
        warnings = []
        merged = fc.project_apply(base, proj, warnings, "project", os.getcwd())
        deep = fc.deep_merge(base, proj)
        return "ok:" + json.dumps([merged, warnings, deep])
    except Exception as e:
        return _exc(e)
`;

/** Schemas small enough to hit every branch of validate_schema (one each); the real schema is drawn too. */
export const SMALL_SCHEMAS: unknown[] = [
  { type: "string", pattern: "^[a-z]+$" },
  { type: ["integer", "null"], minimum: 0, maximum: 10 },
  { type: "number", exclusiveMinimum: 0 },
  { enum: [1, "a", null, true, 1.5] },
  { type: "object", required: ["a"], properties: { a: { type: "integer" }, b: { type: "array", items: { type: "string" } } }, additionalProperties: false },
  { type: "object", additionalProperties: { type: "boolean" } },
  { type: "array", items: { type: "object", properties: { x: { enum: ["p", "q"] } } } },
  { type: "boolean" },
  { type: "string", pattern: "(?!\\.\\.?$)\\S+$" },
  { type: ["array", "object"] },
];

export const HELPERS_PY = BASE_PY;
export const CONFIG_PY = `FC_PATH = ${JSON.stringify(FC_PATH)}\n${BASE_PY}${FC_PY}`.replace("SMALL_JSON", `json.loads(${JSON.stringify(JSON.stringify(SMALL_SCHEMAS))})`);

let dir: string | undefined;
/** Writes a Python source to a temp file once per name and returns the path (the fuzz bridge and the unit tests load helpers by file). */
export function pySourceFile(name: string, source: string): string {
  if (dir === undefined) {
    const made = fs.mkdtempSync(path.join(os.tmpdir(), "pf-fuzzpy-"));
    dir = made;
    process.on("exit", () => fs.rmSync(made, { recursive: true, force: true }));
  }
  const file = path.join(dir, `${name}.py`);
  fs.writeFileSync(file, source);
  return file;
}
