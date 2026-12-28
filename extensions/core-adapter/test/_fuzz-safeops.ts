// The parity fuzz targets of the safe_ops.py port (step 09): each input text is turned into the arguments of one function, the same way on both sides. Python runs the
// unchanged module; the file or git answer a function reads is replaced on both sides, so no target writes a file or starts git.
import * as path from "node:path";
import type { D, V } from "../configvalue.ts";
import type { PortIo } from "../paritykit.ts";
import { JSONDecodeError, pyJsonDumps, pyJsonParse } from "../pyjson.ts";
import { PyUncaught } from "../pytext.ts";
import { cleanPath, cleanPathText, disposable, disposableArchiveReport, offendingIgnored } from "../safeops-archive.ts";
import { ActionError, DEFAULT_DISPOSABLE, isInside, Precondition, redact, withGitContext } from "../safeops-core.ts";
import { configValue, gitfileTarget, readText } from "../safeops-nested.ts";
import { argN, BRANCH_RE, cap, parseCounts, parseStatus, RANGE_RE, readArgs } from "../safeops-read.ts";
import type { FuzzTarget } from "./parity-fuzz-targets.ts";

const REPO = path.resolve(import.meta.dirname, "..", "..", "..");
const SAFE_OPS = "scripts/safe_ops.py";

/** The syntax the fuzz alphabet does not have, per target. */
const WORDS: Record<string, string[]> = {
  redact: ["ghp_", "xoxe.", "xoxe-", "xoxb-", "sk-ant-", "AIza", "npm_", "AKIA", "A".repeat(16), "Z9".repeat(8), "b_-1".repeat(4), "://", "https://", "user:pw", "@", "@", "/", " ", "_", "-", ".", "+", "a", "7"],
  ref: ["a", "Z", "0", "..", "...", ".", "/", "-", "~", "^", "@", "_", "main", "feat/x", "HEAD", "\n", "{", ":"],
  path: ["/", "/", "/", ".", "..", "a", "A", "b", "ü", "Ü", " ", "\\", "\udcff"],
  disposable: ["/", "/", "/", "/", "a", "a", "A", "b", "*", "?", "[a-c]", "[!a]", "]", "dist", ".coverage", ".x", "\x1f", "\x1f", "node_modules", "İ", "\n", "\udcff"],
  clean: ["\u061c", "\u200e", "\u202a", "\u202e", "\u2066", "\u2069", "\u200d", "\udcff", "\x9f", "\xa0", "a", "0123456789".repeat(4), "\ufeff"],
  text: ["gitdir:", "gitdir: ", "\ngitdir:", "\n", "\r\n", "\r", " ", "\t", "../", "a/b", ".git", "\x1c", "\u2003", "/", "\ufeff", "x"],
  config: ["\n", "\n", "[core]", "[ CORE ]", "[core \"x\"]", "[core\t]", "[other]", "worktree = ", "worktree=", "WorkTree =", "\nworktree = a", " ; c", "#", " # d", "\"", "\"", "a", " ", "\t", "\x1c", "\u2003", "]", "=", "İ"],
  counts: ["0", "1", "12", "+3", "-4", "1_0", "\t", "\t", "\n", " ", "\x1c", "٣", "_", "a", "\u2003"],
  status: ["\0", "\0", "\0", "# branch.oid ", "(initial)", "# branch.head ", "(detached)", "# branch.upstream ", "# branch.ab +1 -2", "# branch.ab +", " -", "٤", "1 ", "2 ", "u ", "? ", "! ", "M. ", ".M ", "..", "N... ",
    "1 M. N... 100644 100644 100644 0a 0b ", "1 .M N... 1 2 3 4 5 a b", "2 R. N... 1 2 3 4 5 R100 new\0old", "u UU N... 1 2 3 4 5 6 7 both", "? new", "\udcff", "1  N... 1 2 3 4 5 f", "1 M N... 1 2 3 4 5 f", " "],
};

const hash = (s: string): number => Array.from(s).reduce((h, c) => (h * 31 + c.codePointAt(0)!) >>> 0, 7);

/** The input itself (one in four), or its first 24 characters turned into words; one form in two keeps some of the characters between the words. */
function mix(s: string, words: readonly string[]): string {
  const h = hash(s);
  if (h % 4 === 0) return s;
  return Array.from(s).slice(0, 24).map((c, i) => {
    const k = (c.codePointAt(0)! * 7 + i * 13 + (h >>> 3)) % (h % 4 === 1 ? words.length * 2 : words.length);
    return words[k] ?? c;
  }).join("");
}

const ARGS = ["null", "{}", "[]", "0", '""', '"x"', '{"n": 1}', '{"path": null, "rev": "x"}', '{"": 1}', '{"n": 1, "N": 2}'];
const NUMBERS = ["1", "200", "0", "201", "-1", "-0", "1.0", "2e1", "true", "false", "null", '"5"', "12345678901234567890123", "[]"];
const CLEAN_TEXT = ["\x00", "\x1f", "\x20", "\x7e", "\x7f", "\x9f", "\xa0", "\u061c", "\u200d", "\u200e", "\u200f", "\u2027", "\u2028", "\u2029", "\u202a", "\u202e", "\u202f", "\u2065", "\u2066", "\u2069", "\u206a", "\ud800", "\udcff", "\udfff", "\ue000", "😀", "\n", "/"];
const SETTING_KEYS = ["source", "extensions", "skills", "prompts", "themes"];
const SETTING_VALUES = ["null", "false", "-0", "0.0", "1e309", "NaN", "01", "123456789012345678901234567890", '".."', "[0]", "{}"];
const SETTING_PATH = ".pi/settings.json";
const SETTINGS_CAP = 64 * 1024;
/** What follows a pattern in the path made from it. */
const ENDS = ["", "/", "a", "/a"];
const ENV_NAMES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "LC_ALL", "GIT_CONFIG_NOSYSTEM", "GIT_LITERAL_PATHSPECS", "GIT_TERMINAL_PROMPT", "git_dir", "Lc_All", "GIT_COMMON_DIR", "GIT_CONFIG_COUNT", "HOME", "A"];

/** A refusal as `[class, name, detail]`, and the class and text of an error Python does not catch. */
function answer(fn: () => V): string {
  try {
    return pyJsonDumps(fn());
  } catch (e) {
    if (e instanceof Precondition || e instanceof ActionError) return pyJsonDumps([e.constructor.name, e.name, e.detail]);
    if (e instanceof JSONDecodeError) return "not json";
    if (e instanceof PyUncaught) return pyJsonDumps([e.type]);
    throw e;
  }
}

const PY = String.raw`import json
import os
import sys
import io
from unittest.mock import patch
sys.path.insert(0, ${JSON.stringify(path.join(REPO, "scripts"))})
import safe_ops as ops

WORDS = json.loads(${JSON.stringify(JSON.stringify(WORDS))})
ARGS = json.loads(${JSON.stringify(JSON.stringify(ARGS))})
NUMBERS = json.loads(${JSON.stringify(JSON.stringify(NUMBERS))})
ENDS = json.loads(${JSON.stringify(JSON.stringify(ENDS))})
ENV_NAMES = json.loads(${JSON.stringify(JSON.stringify(ENV_NAMES))})
CLEAN_TEXT = json.loads(${JSON.stringify(JSON.stringify(CLEAN_TEXT))})
SETTING_KEYS = ${JSON.stringify(SETTING_KEYS)}
SETTING_VALUES = ${JSON.stringify(SETTING_VALUES)}
SETTING_PATH = ${JSON.stringify(SETTING_PATH)}
SETTINGS_CAP = ${SETTINGS_CAP}

def hash_text(s):
    h = 7
    for c in s:
        h = (h * 31 + ord(c)) & 0xFFFFFFFF
    return h

def mix(s, words):
    h = hash_text(s)
    if h % 4 == 0:
        return s
    n = len(words) * 2 if h % 4 == 1 else len(words)
    out = []
    for i, c in enumerate(s[:24]):
        k = (ord(c) * 7 + i * 13 + (h >> 3)) % n
        out.append(words[k] if k < len(words) else c)
    return ''.join(out)

def answer(fn):
    try:
        return json.dumps(fn())
    except (ops.Precondition, ops.ActionError) as e:
        return json.dumps([type(e).__name__, e.name, e.detail])
    except json.JSONDecodeError:
        return 'not json'
    except Exception as e:
        return json.dumps([type(e).__name__])

def redact(s):
    return answer(lambda: ops.redact(mix(s, WORDS['redact'])))

def range_re(s):
    return ops.RANGE_RE.match(mix(s, WORDS['ref'])) is not None

def branch_re(s):
    return ops.BRANCH_RE.match(mix(s, WORDS['ref'])) is not None

def read_args(s):
    h = hash_text(s)
    forms = ['{"args": ' + s + '}', '{"args": {' + json.dumps(s) + ': 1}}', '{"args": {"n": ' + json.dumps(s) + '}}', '{"args": ' + ARGS[(h >> 4) % len(ARGS)] + '}', '{}']
    return answer(lambda: ops.read_args(json.loads(forms[h % 5]), ('n', 'rev', 'path')))

def arg_n(s):
    h = hash_text(s)
    forms = ['{"n": ' + s + '}', '{"n": ' + NUMBERS[(h >> 4) % len(NUMBERS)] + '}', '{"n": %d}' % ((h >> 4) % 240 - 20), '{' + json.dumps(s) + ': 3}']
    return answer(lambda: ops.arg_n(json.loads(forms[h % 4])))

def raw_file(s, words):
    data = bytearray(mix(s, words).encode('utf-8', 'surrogateescape'))
    h = hash_text(s)
    if h % 3 == 0 and data:
        data[(h >> 5) % len(data)] = 0x80 + (h >> 9) % 128
    return bytes(data)

def reading(s, words, fn):
    def fake(p, mode='r', encoding=None, errors=None):
        return io.TextIOWrapper(io.BytesIO(raw_file(s, words)), encoding=encoding, errors=errors)
    with patch.object(ops, 'open', fake, create=True):
        return answer(fn)

def read_text(s):
    return reading(s, WORDS['text'], lambda: ops._read('f'))

def gitfile_target(s):
    return reading(s, WORDS['text'], lambda: ops.gitfile_target('/w/x/.git'))

def config_value(s):
    return reading(s, WORDS['config'], lambda: ops.config_value('config', 'core', 'worktree'))

def with_git(s, words, code, fn):
    with patch.object(ops, 'git_read', lambda args, root: (code, mix(s, words), 'no')), patch.object(ops, 'workspace_root', lambda cwd: 'root'):
        return answer(fn)

def counts(s):
    return with_git(s, WORDS['counts'], 0 if hash_text(s) % 16 else 1, lambda: ops._counts('root', 'a', 'b'))

def op_status(s):
    return with_git(s, WORDS['status'], 0, lambda: ops.op_status({}))

def git_env(s):
    h = hash_text(s)
    value = s.replace('\0', '')
    given = {name: value + str(i) for i, name in enumerate(ENV_NAMES) if (h >> i) & 1}
    before = dict(os.environ)
    os.environ.clear()
    try:
        os.environ.update(given)
        return answer(lambda: sorted(ops._git_env().items()))
    finally:
        os.environ.clear()
        os.environ.update(before)

def disposable(s):
    first, *patterns = mix(s, WORDS['disposable']).split('\x1f')
    h = hash_text(s)
    if patterns and h % 3:
        first = patterns[0].strip('/') + ENDS[(h >> 7) % len(ENDS)]
        patterns[0] += '/' if h & 1 else ''
    return ops.disposable(first, patterns + (ops.DEFAULT_DISPOSABLE if h % 5 == 0 else []))

def clean_path(s):
    p = mix(s, WORDS['clean'])
    h = hash_text(s)
    return answer(lambda: ops.clean_path((p + 'a' * 121)[:119 + (h >> 4) % 3] if h % 3 == 0 else p))

def clean_arg(s, words):
    # Mirror the JS string model: a pair of adjacent surrogate halves is one character.
    p = mix(s, words).encode('utf-16-le', 'surrogatepass').decode('utf-16-le', 'surrogatepass')
    h = hash_text(s)
    return (p + 'a' * 121)[:119 + (h >> 4) % 3] if h % 3 == 0 else p

def clean_path_text(s):
    p = clean_arg(s, CLEAN_TEXT)
    return [ops.clean_path_text(p), ops.clean_path(p)]

def disposable_archive_report(s):
    return ops.disposable_archive_report([clean_arg(s + '/' + str(i), CLEAN_TEXT) for i in range(hash_text(s) % 10)])

def settings_bytes(s):
    h = hash_text(s)
    mode = h % 24
    noise = SETTING_VALUES[(h >> 5) % len(SETTING_VALUES)]
    source = json.dumps(s[:32])
    keys = [0, 1, 2, 3, 4]
    for i in range(4, 0, -1):
        at = (h >> (i * 3)) % (i + 1)
        keys[i], keys[at] = keys[at], keys[i]
    fields = [json.dumps(SETTING_KEYS[i]) + ':' + (source if i == 0 else '[]') for i in keys]
    if mode == 2:
        fields.pop(h % 5)
    if mode == 3:
        fields.append(fields[0])
    if mode == 4:
        fields.append('"extra":' + noise)
    if mode == 5:
        i = (h >> 8) % 5
        fields[i] = fields[i].split(':', 1)[0] + ':' + noise
    override = '{' + ','.join(fields) + '}'
    packages = ['".."'] if (h >> 7) % 3 == 0 and not 2 <= mode <= 5 else ['".."', override]
    if mode == 6:
        packages = [noise, override][:1 + (h >> 9) % 2]
    if mode == 7:
        depth = [1, 12, 1000, 1100][(h >> 8) % 4]
        packages = ['[' * depth + noise + ']' * depth]
    if mode == 8:
        packages = [[], ['".."', override, 'null']][(h >> 8) % 2]
    val = '[' + ','.join(packages) + ']'
    if mode == 9:
        val = noise
    key = '"pa\\u0063kages"' if (h >> 12) & 1 else '"packages"'
    text = '{' + key + ':' + val + (',"packages":' + val if mode == 10 else ',"extra":' + noise if mode == 11 else '') + '}'
    ws = [' ', '\t', '\r\n', ''][((h >> 14) % 4)]
    data = (ws + text + ws).encode('utf-8')
    if mode in (0, 1):
        size = SETTINGS_CAP + ((h >> 11) % 3) - 1
        data += b' ' * (size - len(data))
    if mode == 12:
        data = b'\xef\xbb\xbf' + data
    if mode == 13:
        data = data[:-1] + b'\xff'
    if mode == 14:
        data += b'\xc2\xa0'
    return data, min(len(data), SETTINGS_CAP) if mode == 1 else len(data)

def generated_pi_settings(s):
    data, size = settings_bytes(s)
    st = type('Stat', (), {'st_mode': 0o100644, 'st_size': size})()
    with patch.object(ops, 'is_link', return_value=False), patch.object(os, 'lstat', return_value=st), patch.object(ops, 'open', lambda *_: io.BytesIO(data), create=True):
        return ops._generated_pi_settings('root', SETTING_PATH)

def is_inside(s):
    p = mix(s, WORDS['path'])
    h = hash_text(s)
    cut = (h >> 5) % (len(p) + 1)
    root, q = [(p[:cut], p[cut:]), (p[:cut], p), (p, p[:cut]), (p, p + '/.')][(h >> 3) % 4]
    return ops.is_inside(root, q, h % 2 == 1)
`;

/** The bytes of the file a function reads: the text, one byte in three files made one that does not fit. */
function rawFile(s: string, words: readonly string[]): Buffer {
  const parts = Array.from(mix(s, words), (c) => (/^[\udc80-\udcff]$/.test(c) ? Buffer.from([c.charCodeAt(0) - 0xdc00]) : Buffer.from(c, "utf8")));
  const data = Buffer.concat(parts);
  const h = hash(s);
  if (h % 3 === 0 && data.length > 0) data[(h >>> 5) % data.length] = 0x80 + ((h >>> 9) % 128);
  return data;
}
const reading = (s: string, words: readonly string[]) => ({ cwd: process.cwd(), fs: { readFile: () => rawFile(s, words) } as unknown as PortIo["fs"] });

/** `_git_env` through its smallest caller: the environment of the git process a preview context starts (the spawn is asked for before the first wait). */
function envOfGit(s: string): V {
  const h = hash(s);
  const value = s.replaceAll("\0", "");
  const given = Object.fromEntries(ENV_NAMES.flatMap((name, i) => ((h >>> i) & 1 ? [[name, `${value}${i}`]] : [])));
  let got: Record<string, string> = {};
  const io = {
    env: { ...given, PATH: path.resolve("/bin") }, cwd: process.cwd(), now: () => 0, fs: { isExecutable: () => true } as unknown as PortIo["fs"],
    spawn: (_c: string, _a: readonly string[], o: { env: Record<string, string> }) => ((got = o.env), new Promise(() => {})),
  } as unknown as PortIo;
  void withGitContext(io, { preview: true }, (ctx) => ctx.git(["x"], ".")).catch(() => {});
  delete got.PATH;
  // Windows: os.environ holds each name in capitals once
  const names = new Map(Object.entries(got).map(([k, v]) => [process.platform === "win32" ? k.toUpperCase() : k, v]));
  return [...names].sort(([a], [b]) => (a < b ? -1 : 1));
}

const text = (v: unknown): V => v as V;
const obj = (json: string): D => pyJsonParse(json) as D;

function disposableOf(s: string): boolean {
  const [first, ...patterns] = mix(s, WORDS.disposable!).split("\x1f");
  const h = hash(s);
  let p = first!;
  if (patterns.length > 0 && h % 3) {
    p = patterns[0]!.replace(/^\/+|\/+$/g, "") + ENDS[(h >>> 7) % ENDS.length]!;
    if (h & 1) patterns[0] += "/";
  }
  return disposable(p, [...patterns, ...(h % 5 === 0 ? DEFAULT_DISPOSABLE : [])]);
}

/** One path in three gets a length next to the limit of 120. */
function cleanArg(s: string, words: readonly string[]): string {
  const p = mix(s, words);
  const h = hash(s);
  return h % 3 === 0 ? Array.from(p + "a".repeat(121)).slice(0, 119 + ((h >>> 4) % 3)).join("") : p;
}

/** Mostly a known settings shape or a one-edit neighbour; modes 0 and 1 probe both sides of the stat/read boundary. */
function settingsBytes(s: string): { data: Buffer; size: number } {
  const h = hash(s);
  const mode = h % 24;
  const noise = SETTING_VALUES[(h >>> 5) % SETTING_VALUES.length]!;
  const source = pyJsonDumps(Array.from(s).slice(0, 32).join(""));
  const keys = [0, 1, 2, 3, 4];
  for (let i = 4; i > 0; i--) {
    const at = (h >>> (i * 3)) % (i + 1);
    [keys[i], keys[at]] = [keys[at]!, keys[i]!];
  }
  const fields = keys.map((i) => `${pyJsonDumps(SETTING_KEYS[i]!)}:${i === 0 ? source : "[]"}`);
  if (mode === 2) fields.splice(h % 5, 1);
  if (mode === 3) fields.push(fields[0]!);
  if (mode === 4) fields.push(`"extra":${noise}`);
  if (mode === 5) {
    const i = (h >>> 8) % 5;
    fields[i] = `${fields[i]!.split(":", 1)[0]!}:${noise}`;
  }
  const override = `{${fields.join(",")}}`;
  let packages = (h >>> 7) % 3 === 0 && !(mode >= 2 && mode <= 5) ? ['".."'] : ['".."', override];
  if (mode === 6) packages = [noise, override].slice(0, 1 + ((h >>> 9) % 2));
  if (mode === 7) {
    const depth = [1, 12, 1000, 1100][(h >>> 8) % 4]!;
    packages = ["[".repeat(depth) + noise + "]".repeat(depth)];
  }
  if (mode === 8) packages = [[], ['".."', override, "null"]][(h >>> 8) % 2]!;
  const val = mode === 9 ? noise : `[${packages.join(",")}]`;
  const key = (h >>> 12) & 1 ? '"pa\\u0063kages"' : '"packages"';
  const text = `{${key}:${val}${mode === 10 ? `,"packages":${val}` : mode === 11 ? `,"extra":${noise}` : ""}}`;
  const ws = [" ", "\t", "\r\n", ""][(h >>> 14) % 4]!;
  let data = Buffer.from(ws + text + ws);
  if (mode === 0 || mode === 1) {
    const size = SETTINGS_CAP + ((h >>> 11) % 3) - 1;
    data = Buffer.concat([data, Buffer.alloc(size - data.length, 32)]);
  }
  if (mode === 12) data = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), data]);
  if (mode === 13) data[data.length - 1] = 0xff;
  if (mode === 14) data = Buffer.concat([data, Buffer.from("\u00a0")]);
  return { data, size: mode === 1 ? Math.min(data.length, SETTINGS_CAP) : data.length };
}

async function settingsOf(s: string): Promise<boolean> {
  const { data, size } = settingsBytes(s);
  const io = { cwd: process.cwd(), env: {}, now: () => 0, spawn: () => { throw new Error("settings fuzz must not start Git"); }, fs: {
    lstat: () => ({ kind: "file", size, mode: 0o100644, mtimeNs: 0n, dev: 0 }),
    readPrefix: (_p: string, n: number) => data.subarray(0, n),
  } as unknown as PortIo["fs"] };
  return (await offendingIgnored(io, "root", SETTING_PATH, [], [])).length === 0;
}

function insideOf(s: string): boolean {
  const p = Array.from(mix(s, WORDS.path!));
  const h = hash(s);
  const cut = (h >>> 5) % (p.length + 1);
  const [all, head, tail] = [p.join(""), p.slice(0, cut).join(""), p.slice(cut).join("")];
  const [root, q] = ([[head, tail], [head, all], [all, head], [all, `${all}/.`]] as const)[(h >>> 3) % 4]!;
  return isInside({ cwd: process.cwd() }, root, q, h % 2 === 1);
}

function readArgsOf(s: string): string {
  const h = hash(s);
  const forms = [`{"args": ${s}}`, `{"args": {${pyJsonDumps(s)}: 1}}`, `{"args": {"n": ${pyJsonDumps(s)}}}`, `{"args": ${ARGS[(h >>> 4) % ARGS.length]}}`, "{}"];
  return answer(() => readArgs(obj(forms[h % 5]!), ["n", "rev", "path"]));
}

function argNOf(s: string): string {
  const h = hash(s);
  const forms = [`{"n": ${s}}`, `{"n": ${NUMBERS[(h >>> 4) % NUMBERS.length]}}`, `{"n": ${((h >>> 4) % 240) - 20}}`, `{${pyJsonDumps(s)}: 3}`];
  return answer(() => argN(obj(forms[h % 4]!)));
}

const target = (name: string, ts: FuzzTarget["ts"], more: Partial<FuzzTarget> = {}): FuzzTarget => ({ name: `safe_ops_${name}`, file: SAFE_OPS, func: name, py: PY, ts, ...more });

export const SAFE_OPS_TARGETS: FuzzTarget[] = [
  target("redact", (s) => answer(() => redact(mix(s, WORDS.redact!)))),
  target("range_re", (s) => RANGE_RE.test(mix(s, WORDS.ref!))),
  target("branch_re", (s) => BRANCH_RE.test(mix(s, WORDS.ref!))),
  target("read_args", readArgsOf, { classes: ["json", "json", "quotes", "wide", "control", "crlf", "empty"] }),
  target("arg_n", argNOf, { classes: ["json", "json", "quotes", "wide", "control", "crlf", "empty"] }),
  target("read_text", (s) => answer(() => text(readText(reading(s, WORDS.text!), "f")))),
  target("counts", (s) => answer(() => parseCounts(hash(s) % 16 ? 0 : 1, mix(s, WORDS.counts!)))),
  target("op_status", (s) => answer(() => cap(parseStatus(mix(s, WORDS.status!)), "files"))),
  target("git_env", (s) => answer(() => envOfGit(s))),
  target("disposable", disposableOf),
  target("clean_path", (s) => answer(() => cleanPath(cleanArg(s, WORDS.clean!)))),
  target("clean_path_text", (s) => {
    const p = cleanArg(s, CLEAN_TEXT);
    return [cleanPathText(p), cleanPath(p)];
  }),
  target("generated_pi_settings", settingsOf),
  target("disposable_archive_report", (s) => disposableArchiveReport(Array.from({ length: hash(s) % 10 }, (_, i) => cleanArg(`${s}/${i}`, CLEAN_TEXT)))),
  target("config_value", (s) => answer(() => configValue(reading(s, WORDS.config!), "config", "core", "worktree"))),
  target("gitfile_target", (s) => answer(() => gitfileTarget(reading(s, WORDS.text!), "/w/x/.git"))),
  target("is_inside", insideOf, { classes: ["spacePaths", "backslash", "drive", "unc", "wide", "casefold", "combining", "control", "empty"], touchesPaths: true }),
];
