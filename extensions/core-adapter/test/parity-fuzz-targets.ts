// Registry of the parity fuzz targets (scripts/parity_fuzz.mjs): a ported string function and the Python function it must agree with.
// A port step adds its functions here, next to the module's parity test. A target the Python module cannot give as a one-string function
// (a regex, a list function, a stdin/stdout `main`) goes through tests/test_ts_fuzz_bridge_guards.py, which wraps it.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { splitEol } from "../ledgercore.ts";
import { ledgerCliTargets, toolFailed } from "../ledger-bind.ts";
import { createFileRoot } from "../paritykit.ts";
import { classify, parsePressureArgs, readState } from "../foreman-pressure.ts";
import { ArgExit } from "../ledgerargs.ts";
import { readStore } from "../foreman-trust.ts";
import { parseUpdateArgs, vkey } from "../foreman-update-check.ts";
import { runSpawnGuard } from "../ledger-guard-spawn.ts";
import { runStopGuard } from "../ledger-guard-stop.ts";
import { fenceMask, isLiveLedgerName, itemLengths, openItemFindAll, outsideFences } from "../ledgerrules.ts";
import { dict, JSONDecodeError, pyJsonDumps, pyJsonParse, pyValueRepr, type PyDict, type PyValue } from "../pyjson.ts";
import { PyUncaught, pyLen, pySplitlines } from "../pytext.ts";
import { ntAbspath, ntpath, norm, posixpath, type PyPath } from "../pynorm.ts";
import { pyShlexSplit } from "../pyshlex.ts";
import { pyOutput } from "../hookio.ts";

const BRIDGE = "tests/test_ts_fuzz_bridge_guards.py";

const PREFIXES = ["- [ ] 1. ", "* [ ] x", "```", "  - [ ]", "- [x] 2. ", "\t* [ ] ", "- [~] 3. deferred: ", "- [ ]"];

/** The fuzz alphabet has no ledger syntax: each input becomes ledger-like lines (a bullet or fence prefix at the start and after some characters), as the Python bridge `_ledgerize` does. */
export function ledgerize(text: string): string {
  const out = [PREFIXES[text.length === 0 ? 0 : Array.from(text).length % PREFIXES.length]!];
  Array.from(text).forEach((ch, i) => {
    out.push(ch);
    const cp = ch.codePointAt(0)!;
    if ((cp + i) % 5 === 0) out.push(`\n${PREFIXES[(cp * 31 + i) % PREFIXES.length]!}`);
  });
  return out.join("");
}

const STARTED_PADS = ["", "\x1c", "\x1f", " ", "\u00a0", "\x1e", "\x1d", "\u2003"];

/** The marker `started` of the whole-guard runs, as the Python bridge `_started` builds it: the far-future time as text, padded by whitespace-like characters picked from the input. */
export function startedOf(text: string): string {
  const n = Array.from(text).length;
  return `${STARTED_PADS[n % STARTED_PADS.length]!}4102444800${STARTED_PADS[(n * 7 + 3) % STARTED_PADS.length]!}`;
}

/** The whole guard on a fresh sandbox, as the Python bridge `_whole` builds it: a ledger holding `text`, bound by a marker whose `started` lies far ahead. */
function whole(run: typeof runSpawnGuard, payload: string, text: string): { rc: number; out: string; err: string } {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pf-fuzz-guard-")));
  try {
    const [cwd, tmp, home] = ["cwd", "tmp", "home"].map((d) => path.join(base, d)) as [string, string, string];
    for (const d of [cwd, tmp, home, path.join(cwd, ".workflow")]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(cwd, ".git"), "");
    const ledger = path.join(cwd, ".workflow", "LEDGER-x.md");
    fs.writeFileSync(ledger, ledgerize(text), "utf8");
    const old = Date.now() / 1000 - 86400; // untouched since before the session: a closed ledger is stale
    fs.utimesSync(ledger, old, old);
    fs.writeFileSync(path.join(tmp, "fable-orch-model-s1.json"), JSON.stringify({ ledger: ".workflow/LEDGER-x.md", started: startedOf(text) }));
    const env = { TMPDIR: tmp, HOME: home, FABLE_ORCH_METRICS: "0", FABLE_ORCH_SWARM_CLEANUP: "0", FABLE_ORCH_TEAMMATE_STOP: "1" };
    const r = run({ fs: createFileRoot(base, { cwd }), env, cwd, now: () => Date.now() }, payload);
    return { rc: r.exit, out: r.stdout.split(base).join("<d>"), err: r.stderr.split(base).join("<d>") };
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}
const SPAWN_PAYLOAD = JSON.stringify({ tool_name: "Agent", tool_input: { prompt: "x".repeat(2000) }, session_id: "s1" });
const STOP_PAYLOAD = JSON.stringify({ session_id: "s1" });

export interface FuzzTarget {
  /** Name for --target. */
  name: string;
  /** The Python module, relative to the repository root (also the module `scripts/parity_cov.mjs` credits the inputs to). */
  file: string;
  /** A function of one string argument that returns a JSON-able value or raises. */
  func: string;
  /** The ported function: returns the same value (possibly via a promise), or throws an error whose class name is the Python exception's name. */
  ts: (input: string) => unknown;
  /** Alphabet classes to draw from (default: all). */
  classes?: readonly import("./_fuzz-gen.ts").FuzzClass[];
  /** The function works on path text; for port steps that pick classes, not read by the runner. */
  touchesPaths?: boolean;
  /** Input constraint, applied to both generated and shrunk inputs. */
  accept?: (text: string) => boolean;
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

import { deriveKey, deepMerge, projectApply, sanitizeKey, validateSchema, type ConfigCtx, type Issue, type V } from "../configcore.ts";
import { CONFIG_PY, HELPERS_PY, SMALL_SCHEMAS } from "./_fuzz-py.ts";
import { SAFE_OPS_TARGETS } from "./_fuzz-safeops.ts";

const HELPERS = "stdlib (json, shlex, os.path)";
const JSON_CLASSES = ["json", "quotes", "tab", "crlf", "wide", "control", "backslash", "digits", "nesting", "empty", "loneCr"] as const;
const PATH_CLASSES = ["control", "control", "backslash", "drive", "unc", "spacePaths", "wide", "casefold", "empty"] as const;
// Use a fixed local Windows cwd on every platform: only a double-separator root in the generated path is out of scope.
function localDeriveInput(text: string): boolean {
  const [drive, root] = ntpath.splitroot(ntAbspath(text, "C:\\work", { win32: true, env: {} }));
  return !(drive + root).startsWith("\\\\");
}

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

const UPDATE_CHECK = "scripts/foreman_update_check.py";

function updateVkey(s: string): { key: string[] } | { type: string; message: string } {
  try { return { key: vkey(s).map(String) }; }
  catch (e) {
    if (!(e instanceof PyUncaught)) throw e;
    return { type: e.type, message: e.message };
  }
}

function updateArgparse(s: string): unknown {
  const h = pHash(s);
  const lock = `${s}/a\ud800b\udcff.json`;
  const argv = h % 8 === 7 ? ["--lock", lock, "--json"]
    : [s.split("\x1f"), [`--lo=${s}`, "--js"], [`--json=${s}`], ["--lock", s]][h & 3]!;
  try {
    const ns = parseUpdateArgs(argv);
    const printed = h % 8 === 7 ? pyOutput({ exit: 0, stdout: lock, stderr: lock }, "linux") : undefined;
    return { op: ns.get("json") ? "json" : "text", lock: ns.get("lock"), exit: 0, stdout: "", stderr: "", ...(printed && { printed }) };
  } catch (e) {
    if (!(e instanceof ArgExit)) throw e;
    return { op: "text", lock: null, exit: e.code, stdout: e.stdout, stderr: e.stderr };
  }
}

// CPython 3.14/3.15 changed the negative-number matcher to a prefix match, so e.g. '-0}\\x85' counts as a value.
// This port targets 3.13: keep all fuzz inputs and pin only that matcher in the newer Python oracle.
const ARGPARSE_313 = String.raw`
original_optional = argparse.ArgumentParser._parse_optional
negative_number_313 = re.compile(r'^-\d+$|^-\d*\.\d+$')

def optional_313(self, arg):
    if self._negative_number_matcher.pattern != r'-\.?\d':
        return original_optional(self, arg)
    with patch.object(self, '_negative_number_matcher', negative_number_313):
        return original_optional(self, arg)
`;

const UPDATE_CHECK_PY = String.raw`import argparse
import contextlib
import io
import re
import sys
from unittest.mock import patch
${ARGPARSE_313}
sys.path.insert(0, ${JSON.stringify(path.join(REPO, "scripts"))})
import foreman_update_check as update

def vkey_text(s):
    try:
        return {'key': [str(n) for n in update.vkey(s)]}
    except ValueError as exc:
        return {'type': type(exc).__name__, 'message': str(exc)}

def argparse_text(s):
    h = 0
    for c in s:
        h = (h * 31 + ord(c)) & 0xFFFFFFFF
    args = ['--lock', s + '/a\ud800b\udcff.json', '--json'] if h % 8 == 7 else [s.split('\x1f'), ['--lo=' + s, '--js'], ['--json=' + s], ['--lock', s]][h & 3]
    parse = argparse.ArgumentParser.parse_args
    class Parsed(Exception):
        pass
    def parsed(self, argv):
        raise Parsed(parse(self, argv))
    op, lock, rc = 'text', None, 0
    with patch.object(argparse.ArgumentParser, '_parse_optional', optional_313), patch.object(argparse.ArgumentParser, 'parse_args', parsed), patch.object(sys, 'argv', ['foreman_update_check.py']), patch.dict('os.environ', {'COLUMNS': '80'}), contextlib.redirect_stderr(io.StringIO()) as err, contextlib.redirect_stdout(io.StringIO()) as out:
        try:
            update.main(args)
        except Parsed as exc:
            op = 'json' if exc.args[0].json else 'text'
            lock = exc.args[0].lock
        except SystemExit as exc:
            rc = exc.code
        result = {'op': op, 'lock': lock, 'exit': rc, 'stdout': out.getvalue(), 'stderr': err.getvalue()}
        if h % 8 == 7 and rc == 0:
            stderr = lock.encode('utf-8', 'backslashreplace').decode('utf-8')
            try:
                lock.encode('utf-8')
            except UnicodeEncodeError as exc:
                result['printed'] = {'exit': 1, 'stdout': '', 'stderr': stderr + 'UnicodeEncodeError: ' + str(exc) + '\n'}
        return result
`;

const PRESSURE = "scripts/foreman_pressure.py";
const P_NOW = new Date("2026-01-01T12:00:00Z");
const P_VALUES = '{"loadPerCore":[null,1.5,1.6,2.24,2.25,2.99,3,true],"load1PerCore":[null,0.5,1.5,2.0,2.25,2.99,3.0,5.0],"freeMemMB":[null,511,512,767,768,1024,false,9007199254740993],"freeDiskGB":[null,2.49,2.5,3.74,3.75,4.0,5.0,true],"swapUsedMB":[null,0,1024,1638,1639,2047,2048,32768],"totalMemMB":[null,0,1024,2048,4096,4096,8192,32768]}';
const P_LIMITS = '{"maxLoadPerCore":1.5,"minFreeMemMB":1024,"minFreeDiskGB":5}';
const P_AGES = ["2026-01-01T11:58:29Z", "2026-01-01T11:58:30Z", "2026-1-1T11:58:31Z", "2026-02-31T12:00:00Z"];
const P_SECS = [30n, 0n, -1n, -28799999971200n, -28799999971201n, 28799999999999n, 28800000000000n, 10n ** 30n];
const pHash = (s: string) => Array.from(s).reduce((h, c) => (h * 31 + c.codePointAt(0)!) >>> 0, 0);
const pTokens = ["load", "mem", "disk", "swap"];
const P_PREV_LEVEL = 1 << 18;
const P_PREV_SEVERE = 1 << 19;

function pressureClassify(s: string): string {
  const h = pHash(s);
  const values = pyJsonParse(P_VALUES) as Map<string, PyValue[]>;
  const host = dict([...values].map(([key, choices], i) => [key, choices[(h >>> (i * 3)) & 7]!]));
  host.set("note", s);
  host.set("escaped", "a\ud800b\udcff");
  const prev = dict([["level", h & P_PREV_LEVEL ? "critical" : "high"], ["severe", pTokens.filter((_, i) => h & (P_PREV_SEVERE << i))]]);
  // Output is JSON text on both sides, preserving exact ints and their difference from floats.
  return pyJsonDumps(classify(host, pyJsonParse(P_LIMITS) as PyDict, P_NOW, prev));
}

function pressureRead(s: string): string {
  const h = pHash(s);
  const text = h & 1 ? s : pyJsonDumps(dict([["at", P_AGES[(h >>> 1) & 3]!], ["level", "critical"], ["host", s], ["escaped", "a\ud800b\udcff"], ["counter", 9007199254740993n]]));
  const io = { now: () => +P_NOW, fs: { readFile: () => Buffer.from(text, "utf8") } };
  return asText(() => pyJsonDumps(readState("state", P_SECS[(h >>> 3) & 7]!, io)));
}

function pressureArgv(s: string): string[] {
  const h = pHash(s);
  if (h % 8 === 7) return ["sample", `--state=${s}/state\udcff`, `--fixture=${s}/fixture\ud800\ud800`, `--workspace=${s}/work\udc81`, "--limits={}"];
  switch (h & 3) {
    case 0: return s.split("\x1f");
    case 1: return ["read", "--state=x", `--sample-seconds=${s}`];
    case 2: return ["sample", `--sta=${s}`, "--lim={}"];
    default: return ["read", `--${s}`, "x"];
  }
}

function pressureArgparse(s: string): unknown {
  try {
    const ns = parsePressureArgs(pressureArgv(s), 80);
    return { ok: true, cmd: ns.get("cmd"), state: ns.get("state"), sample_seconds: String(ns.get("sample_seconds")), limits: ns.get("limits") ?? null,
      workspace: ns.get("workspace") ?? null, fixture: ns.get("fixture") ?? null };
  } catch (e) {
    if (!(e instanceof ArgExit)) throw e;
    // Older 3.13 patches do not quote choices or suggest a close match. Compare everything outside that version-specific phrase verbatim.
    const stderr = e.stderr.replace(/^foreman_pressure: error: argument cmd: invalid choice: .*$/gm,
      (line) => line.replace(/, maybe you meant (?:'[^\n']*'|"[^\n"]*")\?/, "").replace(/\(choose from .*\)/, "(choose)"));
    return { ok: false, exit: e.code, stdout: e.stdout, stderr };
  }
}

const PRESSURE_PY = String.raw`import argparse
import contextlib
import io
import json
import re
import sys
from datetime import datetime
from unittest.mock import patch
${ARGPARSE_313}
sys.path.insert(0, ${JSON.stringify(path.join(REPO, "scripts"))})
import foreman_pressure as pressure

NOW = datetime.fromisoformat('2026-01-01T12:00:00+00:00')

def hash_text(s):
    h = 0
    for c in s:
        h = (h * 31 + ord(c)) & 0xFFFFFFFF
    return h

def classify_text(s):
    h = hash_text(s)
    values = json.loads(${JSON.stringify(P_VALUES)})
    host = {key: choices[(h >> (i * 3)) & 7] for i, (key, choices) in enumerate(values.items())}
    host['note'] = s
    host['escaped'] = 'a\ud800b\udcff'
    limits = json.loads(${JSON.stringify(P_LIMITS)})
    prev = {'level': 'critical' if h & ${P_PREV_LEVEL} else 'high',
            'severe': [token for i, token in enumerate(${JSON.stringify(pTokens)}) if h & (${P_PREV_SEVERE} << i)]}
    return json.dumps(pressure.classify(host, limits, NOW, prev))

def read_state_text(s):
    h = hash_text(s)
    ages = ${JSON.stringify(P_AGES)}
    intervals = [${P_SECS.join(", ")}]
    text = (s.encode('utf-16-le', 'surrogatepass').decode('utf-16-le', 'replace') if h & 1 else
            json.dumps({'at': ages[(h >> 1) & 3], 'level': 'critical', 'host': s, 'escaped': 'a\ud800b\udcff', 'counter': 9007199254740993}))
    with patch('builtins.open', return_value=io.StringIO(text, newline=None)):
        try:
            return json.dumps(pressure.read_state('state', intervals[(h >> 3) & 7], NOW))
        except OverflowError as e:
            return 'exc:OverflowError:' + str(e)

def argparse_text(s):
    h = hash_text(s)
    args = (['sample', '--state=' + s + '/state\udcff', '--fixture=' + s + '/fixture\ud800\ud800', '--workspace=' + s + '/work\udc81', '--limits={}'] if h % 8 == 7 else
            [s.split('\x1f'), ['read', '--state=x', '--sample-seconds=' + s],
             ['sample', '--sta=' + s, '--lim={}'], ['read', '--' + s, 'x']][h & 3])
    parse = argparse.ArgumentParser.parse_args
    class Parsed(Exception):
        pass
    def parsed(self, argv):
        raise Parsed(parse(self, argv))
    with patch.object(argparse.ArgumentParser, '_parse_optional', optional_313), patch.object(argparse.ArgumentParser, 'parse_args', parsed), patch.dict('os.environ', {'COLUMNS': '80'}), contextlib.redirect_stderr(io.StringIO()) as err, contextlib.redirect_stdout(io.StringIO()) as out:
        try:
            pressure.main(args)
        except Parsed as e:
            ns = e.args[0]
            return {'ok': True, 'cmd': ns.cmd, 'state': ns.state, 'sample_seconds': str(ns.sample_seconds), 'limits': getattr(ns, 'limits', None),
                    'workspace': getattr(ns, 'workspace', None), 'fixture': getattr(ns, 'fixture', None)}
        except SystemExit as e:
            def invalid_choice(match):
                line = re.sub(r''', maybe you meant (?:'[^\n']*'|"[^\n"]*")\?''', '', match[0])
                return re.sub(r'\(choose from .*\)', '(choose)', line)
            stderr = re.sub(r'^foreman_pressure: error: argument cmd: invalid choice: .*$', invalid_choice, err.getvalue(), flags=re.M)
            return {'ok': False, 'exit': e.code, 'stdout': out.getvalue(), 'stderr': stderr}
`;

// step 09, foreman_trust._read: the input as the bytes of a store in six forms, picked by its hash: the text, the text after a byte order mark, UTF-16 bytes
// (mostly not UTF-8), the text as a value, and the text as a key beside a value that counts or does not.
const T_VALUES = ["true", "false", "null", "0", "1", "0.0", "1.0", "1e0", "-0.0", "2", "[]", '"true"', "NaN", "1e400", "10000000000000000000000", "{}"];
function trustRead(s: string): string {
  const h = pHash(s);
  const value = T_VALUES[(h >>> 4) & 15]!;
  const forms = [s, `\ufeff${s}`, Buffer.from(s, "utf16le"), `{"k": ${s}}`, `{"z": true, ${pyJsonDumps(s)}: ${value}, "a": 1.0}`, `{${pyJsonDumps(s)}: ${value}}`];
  const raw = Buffer.from(forms[h % 6]! as string, "utf8");
  const io = { fs: { readFile: () => raw } as unknown as ReturnType<typeof createFileRoot> };
  return asText(() => pyJsonDumps(readStore(io, "trust.json")));
}
const TRUST_PY = String.raw`import json
import os
import sys
import tempfile
sys.path.insert(0, ${JSON.stringify(path.join(REPO, "scripts"))})
import foreman_trust as trust

VALUES = json.loads(${JSON.stringify(JSON.stringify(T_VALUES))})

def read_text(s):
    h = 0
    for c in s:
        h = (h * 31 + ord(c)) & 0xFFFFFFFF
    utf16 = s.encode('utf-16-le', 'surrogatepass')
    text = utf16.decode('utf-16-le', 'replace')
    value = VALUES[(h >> 4) & 15]
    forms = [text, '\ufeff' + text, utf16, '{"k": ' + text + '}', '{"z": true, ' + json.dumps(s) + ': ' + value + ', "a": 1.0}', '{' + json.dumps(s) + ': ' + value + '}']
    raw = forms[h % 6]
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, 'trust.json')
        with open(p, 'wb') as f:
            f.write(raw if isinstance(raw, bytes) else raw.encode('utf-8'))
        return json.dumps(trust._read(p))
`;

export const TARGETS: FuzzTarget[] = [
  { name: "ledger_guard_stop._outside_fences", file: "core/scripts/ledger_guard_stop.py", func: "_outside_fences", ts: outsideFences },
  { name: "ledger_guard_write._is_live_ledger_name", file: "core/scripts/ledger_guard_write.py", func: "_is_live_ledger_name", ts: isLiveLedgerName },
  { name: "ledger_guard_write._item_lengths", file: "core/scripts/ledger_guard_write.py", func: "_item_lengths", ts: itemLengths },
  { name: "ledger_bind._is_live_ledger_name", file: "core/scripts/ledger_bind.py", func: "_is_live_ledger_name", ts: isLiveLedgerName },
  { name: "ledger_bind.ledger_cli_targets", file: "core/scripts/ledger_bind.py", func: "ledger_cli_targets", ts: (input) => ledgerCliTargets(input) },
  { name: "ledger_bind._tool_failed", file: "core/scripts/ledger_bind.py", func: "_tool_failed", ts: toolFailed },
  { name: "ledger_guard_stop.OPEN_ITEM_RE", file: BRIDGE, func: "stop_open_item_re", ts: (text) => openItemFindAll(ledgerize(text)) },
  { name: "ledger_guard_spawn.OPEN_ITEM_RE", file: BRIDGE, func: "spawn_open_item_re", ts: (text) => openItemFindAll(ledgerize(text)) },
  { name: "ledger_guard_stop._fence_mask", file: BRIDGE, func: "stop_fence_mask", ts: (text) => fenceMask(pySplitlines(ledgerize(text))) },
  { name: "ledger_guard_spawn.main", file: BRIDGE, func: "whole_spawn", ts: (text) => whole(runSpawnGuard, SPAWN_PAYLOAD, text) },
  { name: "ledger_guard_stop.main", file: BRIDGE, func: "whole_stop", ts: (text) => whole(runStopGuard, STOP_PAYLOAD, text) },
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
  { name: "derive_key", file: "scripts/foreman_config.py", func: "derive_key_text", py: CONFIG_PY, ts: (s) => asText(() => `ok:${deriveKey(realCtx(), s)}`), classes: PATH_CLASSES, touchesPaths: true, accept: localDeriveInput },
  { name: "validate_schema", file: "scripts/foreman_config.py", func: "validate_schema_text", py: CONFIG_PY, ts: validateSchemaText, classes: SCHEMA_CLASSES },
  { name: "layer_merge", file: "scripts/foreman_config.py", func: "layer_merge_text", py: CONFIG_PY, ts: layerMergeText, classes: SCHEMA_CLASSES },
  { name: "foreman_pressure_classify", file: PRESSURE, func: "classify_text", py: PRESSURE_PY, ts: pressureClassify },
  { name: "foreman_pressure_read_state", file: PRESSURE, func: "read_state_text", py: PRESSURE_PY, ts: pressureRead },
  { name: "foreman_pressure_argparse", file: PRESSURE, func: "argparse_text", py: PRESSURE_PY, ts: pressureArgparse },
  { name: "foreman_update_check_vkey", file: UPDATE_CHECK, func: "vkey_text", py: UPDATE_CHECK_PY, ts: updateVkey },
  { name: "foreman_update_check_argparse", file: UPDATE_CHECK, func: "argparse_text", py: UPDATE_CHECK_PY, ts: updateArgparse },
  { name: "foreman_trust_read", file: "scripts/foreman_trust.py", func: "read_text", py: TRUST_PY, ts: trustRead, classes: JSON_CLASSES },
  ...SAFE_OPS_TARGETS,
];
