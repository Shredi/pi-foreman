// Live parity of the TypeScript ledger (ledger-cli.ts `main`) with core/scripts/ledger.py: the same argv, env and file tree through both, compared on stdout, stderr,
// exit code and the resulting files (the live runner of _parity.ts). Entry flag sets: `-X utf8 -E -s` (bin/ledger-run.mjs) and `-I` (the adapter's isolated
// run); the resolve path of RESOLVE_SNIPPET (`-I -c`) has its own cases. Skips cleanly without Python (needPython; fails under CI).
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { runChildSync } from "./_childrun.ts";
import { describe, test } from "node:test";
import { main, resolveTarget } from "../ledger-cli.ts";
import { decodeUtf8Strict, pyCRecursionLimit, pyIntParse, pyJsonLoads, PyUncaught } from "../pytext.ts";
import { createFileRoot, liveArgv, needPython, runLive, type PortIo, type PortMain } from "./_parity.ts";
import { genRegexLine, genRun } from "./_ledger-gen.ts";
import { ID_RE, ITEM_RE, abspath, checkLen, LedgerError, probeDir } from "../ledgercore.ts";
import { runLedger } from "../ledger-cli.ts";
import { PORTS, opOfRecord } from "../parity-ports.ts";
import { closestMatch } from "../pydifflib.ts";
import { tempdirCandidates } from "../ledgerrules.ts";
import { emptyRecord } from "../paritykit.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const SCRIPT = path.resolve(import.meta.dirname, "..", "..", "..", "core", "scripts", "ledger.py");
const SCRIPTS_DIR = path.dirname(SCRIPT);
const MAIN_FLAGS = [["-X", "utf8", "-E", "-s"], ["-I"]];

const BASIC = [
  "# Ledger: demo",
  "",
  "- [ ] 1. first",
  "- [x] 2. second — done",
  "- [~] 3. deferred: why — third",
  "- [ ] 4. fourth",
  "```",
  "- [ ] 9. fenced open",
  "```",
  "- [ ] V. verify",
  "",
].join("\n");
const CRLF = BASIC.replace(/\n/g, "\r\n");
const NO_EOL = "- [ ] 1. a\n- [ ] 2. b";
const NO_V = "- [ ] 1. a\n- [x] 2. b\n";
const NESTED = "  - [ ] 1. indented\n  * [ ] 2. star\n\t- [ ] 3. tab\n- [ ] V. v\n";
const DUP = "- [ ] 1. a\n- [ ] 1. again\n- [ ] 2. b\n";
const WEIRD = "- [ ] 007. zero padded\n- [ ] ٣. arabic digit\n- [X] 5. big X\n- [?] 6. other box\n- [ ] deferred: r — 8. odd open deferred\n- [ ] V. v\n";
const LONG_OK = `- [ ] 1. ${"a".repeat(1000 - 9)}\n- [ ] V. v\n`;
const LONG_ITEM = `- [ ] 1. ${"w".repeat(1100)}\n- [ ] V. v\n`;
const NONASCII = "- [ ] 1. größe — ünï 日本語 😀\n- [ ] V. v\n";
const MARK_V = "- [ ] 1. a\n- [ ] V. verify\n";
const ENV_BOUND = { CLAUDE_CODE_SESSION_ID: "sess-1" };
const MARKER = "../tmp/fable-orch-model-sess-1.json";

interface Case {
  name: string;
  argv: string[];
  files?: Record<string, string>;
  env?: Record<string, string>;
  flags?: string[][];
}

/** Text with Windows line ends (Python's text mode) turned into "\n", for comparing the output of a Python helper run with the port's. */
const nl = (text: string): string => text.replace(/\r\n/g, "\n");
/** Text with every spelling of `dir` (plain, and with doubled backslashes as repr prints a Windows path) replaced by <dir>. */
const normDir = (text: string, dir: string): string => text.split(dir.replace(/\\/g, "\\\\")).join("<dir>").split(dir).join("<dir>");
const WIN = process.platform === "win32" ? "POSIX-only case (a Windows path or CPython behaviour differs)" : false;

const STACK_JSON = "CPython 3.14+ checks the JSON nesting by stack size, not by a fixed count: known parity exception (the port models the 3.13 count)";
/** True when the host Python is 3.14 or newer (stack-based recursion check in the json scanner). */
const stackBasedJson = (py: { executable: string }): boolean => {
  const r = runChildSync(py.executable, ["-I", "-c", "import sys;print(sys.version_info[:2] >= (3, 14))"], { encoding: "utf8" });
  return r.stdout.trim() === "True";
};

const L = (text: string, name = "LEDGER-x.md"): Record<string, string> => ({ [name]: text });
const f = ["-f", "LEDGER-x.md"];

const CASES: Case[] = [
  // status
  { name: "status", argv: [...f, "status"], files: L(BASIC) },
  { name: "status after the subcommand -f", argv: ["status", ...f], files: L(BASIC) },
  { name: "status of a CRLF ledger", argv: [...f, "status"], files: L(CRLF) },
  { name: "status, no items", argv: [...f, "status"], files: L("# nothing\n") },
  { name: "status, indented and star bullets", argv: [...f, "status"], files: L(NESTED) },
  { name: "status, odd ids", argv: [...f, "status"], files: L(WEIRD) },
  { name: "status of an empty file", argv: [...f, "status"], files: L("") },
  { name: "status with non-ASCII text", argv: [...f, "status"], files: L(NONASCII) },
  { name: "status with an unclosed fence", argv: [...f, "status"], files: L("- [ ] 1. a\n```\n- [ ] 2. b\n") },
  { name: "status, fence with leading unicode space", argv: [...f, "status"], files: L("\u3000```\n- [ ] 1. a\n```\n- [ ] 2. b\n") },
  { name: "status with form feed and NEL breaks", argv: [...f, "status"], files: L("- [ ] 1. a\f- [ ] 2. b\u0085- [ ] 3. c\u2028- [ ] 4. d\n") },
  // mark
  { name: "mark", argv: [...f, "mark", "1"], files: L(BASIC) },
  { name: "mark with a note", argv: [...f, "mark", "1", "all good"], files: L(BASIC) },
  { name: "mark with an empty note", argv: [...f, "mark", "1", ""], files: L(BASIC) },
  { name: "mark CRLF", argv: [...f, "mark", "4", "n"], files: L(CRLF) },
  { name: "mark last line without newline", argv: [...f, "mark", "2"], files: L(NO_EOL) },
  { name: "mark an already done item", argv: [...f, "mark", "2"], files: L(BASIC) },
  { name: "mark a deferred item", argv: [...f, "mark", "3"], files: L(BASIC) },
  { name: "mark a missing item", argv: [...f, "mark", "7"], files: L(BASIC) },
  { name: "mark a fenced item", argv: [...f, "mark", "9"], files: L(BASIC) },
  { name: "mark an ambiguous item", argv: [...f, "mark", "1"], files: L(DUP) },
  { name: "mark V without --verifier", argv: [...f, "mark", "V"], files: L(MARK_V) },
  { name: "mark v lowercase with --verifier", argv: [...f, "mark", "v", "--verifier"], files: L(MARK_V) },
  { name: "mark V with --verifier abbreviation", argv: [...f, "mark", "V", "--ver"], files: L(MARK_V) },
  { name: "mark 1 --verifier after", argv: [...f, "mark", "1", "--verifier"], files: L(MARK_V) },
  { name: "mark --verifier before the id", argv: [...f, "mark", "--verifier", "1"], files: L(MARK_V) },
  { name: "mark zero padded id finds nothing", argv: [...f, "mark", "007"], files: L(WEIRD) },
  { name: "mark with the id 7", argv: [...f, "mark", "7"], files: L(WEIRD) },
  { name: "mark an Arabic-digit argument", argv: [...f, "mark", "٣"], files: L(WEIRD) },
  { name: "mark a box other than space", argv: [...f, "mark", "6"], files: L(WEIRD) },
  { name: "mark an uppercase X item", argv: [...f, "mark", "5"], files: L(WEIRD) },
  { name: "mark non-ASCII note", argv: [...f, "mark", "1", "größe — ok 😀"], files: L(NONASCII) },
  { name: "mark note exactly at the limit", argv: [...f, "mark", "1", "n".repeat(1000 - 9 - 3 - 15)], files: L("- [ ] 1. " + "a".repeat(15) + "\n- [ ] V. v\n") },
  { name: "mark note one over the limit", argv: [...f, "mark", "1", "n".repeat(1000 - 9 - 3 - 15 + 1)], files: L("- [ ] 1. " + "a".repeat(15) + "\n- [ ] V. v\n") },
  { name: "mark of a deferred-open line (id after the reason)", argv: [...f, "mark", "8"], files: L(WEIRD) },
  // defer
  { name: "defer", argv: [...f, "defer", "1", "later"], files: L(BASIC) },
  { name: "defer CRLF", argv: [...f, "defer", "4", "later — x"], files: L(CRLF) },
  { name: "defer a done item", argv: [...f, "defer", "2", "x"], files: L(BASIC) },
  { name: "defer without reason", argv: [...f, "defer", "1"], files: L(BASIC) },
  { name: "defer V", argv: [...f, "defer", "V", "later"], files: L(MARK_V) },
  { name: "defer an open item with a deferred prefix", argv: [...f, "defer", "8", "x"], files: L(WEIRD) },
  { name: "defer over the limit", argv: [...f, "defer", "1", "r".repeat(1001)], files: L(BASIC) },
  { name: "defer in an indented item", argv: [...f, "defer", "2", "r"], files: L(NESTED) },
  // add
  { name: "add", argv: [...f, "add", "new thing"], files: L(BASIC) },
  { name: "add CRLF", argv: [...f, "add", "new thing"], files: L(CRLF) },
  { name: "add without V", argv: [...f, "add", "new thing"], files: L(NO_V) },
  { name: "add without trailing newline", argv: [...f, "add", "new thing"], files: L(NO_EOL) },
  { name: "add to a file without items", argv: [...f, "add", "first"], files: L("# t\n") },
  { name: "add to an empty file", argv: [...f, "add", "first"], files: L("") },
  { name: "add copies the indent", argv: [...f, "add", "more"], files: L(NESTED) },
  { name: "add after odd ids", argv: [...f, "add", "more"], files: L(WEIRD) },
  { name: "add at the limit", argv: [...f, "add", "a".repeat(1000 - 9)], files: L(MARK_V) },
  { name: "add over the limit", argv: [...f, "add", "a".repeat(1000 - 9 + 1)], files: L(MARK_V) },
  { name: "add non-ASCII", argv: [...f, "add", "日本語 😀"], files: L(NONASCII) },
  { name: "add text with a leading dash", argv: [...f, "add", "--", "-dash text"], files: L(BASIC) },
  { name: "add text with dash and space", argv: [...f, "add", "-dash text"], files: L(BASIC) },
  { name: "add fenced-only items", argv: [...f, "add", "x"], files: L("```\n- [ ] 4. z\n```\n") },
  // note
  { name: "note", argv: [...f, "note", "1", "remark"], files: L(BASIC) },
  { name: "note on a done item", argv: [...f, "note", "2", "remark"], files: L(BASIC) },
  { name: "note on V", argv: [...f, "note", "V", "remark"], files: L(MARK_V) },
  { name: "note CRLF", argv: [...f, "note", "1", "remark"], files: L(CRLF) },
  { name: "note over the limit", argv: [...f, "note", "1", "n".repeat(1000)], files: L("- [ ] 1. short\n- [ ] V. verify\n") },
  { name: "note on an item already over the limit", argv: [...f, "note", "1", "x"], files: L(LONG_ITEM) },
  { name: "note exactly 1000 characters total", argv: [...f, "note", "1", "x"], files: L(LONG_OK.replace("a".repeat(991), "a".repeat(991 - 4))) },
  { name: "note with a newline", argv: [...f, "note", "1", "a\nb"], files: L(BASIC) },
  { name: "note with a carriage return", argv: [...f, "note", "1", "a\rb"], files: L(BASIC) },
  { name: "note with an em dash and astral text", argv: [...f, "note", "1", "x — y 😀 z"], files: L(BASIC) },
  { name: "note an item id with a non-number", argv: [...f, "note", "x1", "t"], files: L(BASIC) },
  { name: "note id with a trailing newline", argv: [...f, "note", "1\n", "t"], files: L(BASIC) },
  { name: "note item id negative", argv: [...f, "note", "-1", "t"], files: L(BASIC) },
  { name: "note item id empty", argv: [...f, "note", "", "t"], files: L(BASIC) },
  { name: "note id with quote in the error", argv: [...f, "note", "it's", "t"], files: L(BASIC) },
  { name: "note id with both quotes", argv: [...f, "note", "it's \"x\"", "t"], files: L(BASIC) },
  { name: "note id with a control character", argv: [...f, "note", "a\u0007b\u00e9\u200b", "t"], files: L(BASIC) },
  { name: "note id huge number", argv: [...f, "note", "9".repeat(30), "t"], files: L(BASIC) },
  // argparse behaviour
  { name: "no arguments", argv: [], files: {} },
  { name: "mark without id", argv: [...f, "mark"], files: L(BASIC) },
  { name: "defer without args", argv: [...f, "defer"], files: L(BASIC) },
  { name: "add without text", argv: [...f, "add"], files: L(BASIC) },
  { name: "extra positional", argv: [...f, "mark", "1", "n", "extra"], files: L(BASIC) },
  { name: "extra positionals on status", argv: [...f, "status", "a", "b"], files: L(BASIC) },
  { name: "unknown option before the command", argv: ["--zz", ...f, "status"], files: L(BASIC) },
  { name: "unknown option after the command", argv: [...f, "status", "--zz"], files: L(BASIC) },
  { name: "unknown options in both places", argv: ["--yy", ...f, "status", "--zz", "q"], files: L(BASIC) },
  { name: "-f without value", argv: ["-f"], files: {} },
  { name: "--file without value", argv: ["--file"], files: {} },
  { name: "subcommand -f without value", argv: ["status", "-f"], files: L(BASIC) },
  { name: "--file=PATH", argv: ["--file=LEDGER-x.md", "status"], files: L(BASIC) },
  { name: "--fi=PATH abbreviation", argv: ["--fi=LEDGER-x.md", "status"], files: L(BASIC) },
  { name: "--f PATH abbreviation", argv: ["--f", "LEDGER-x.md", "status"], files: L(BASIC) },
  { name: "-fPATH attached", argv: ["-fLEDGER-x.md", "status"], files: L(BASIC) },
  { name: "-f=PATH", argv: ["-f=LEDGER-x.md", "status"], files: L(BASIC) },
  { name: "subcommand -fPATH", argv: ["status", "-fLEDGER-x.md"], files: L(BASIC) },
  { name: "subcommand --file=PATH", argv: ["note", "1", "t", "--file=LEDGER-x.md"], files: L(BASIC) },
  { name: "-f given twice, last wins", argv: ["-f", "nothere.md", "-f", "LEDGER-x.md", "status"], files: L(BASIC) },
  { name: "main -f and subcommand -f, sub wins", argv: ["-f", "nothere.md", "status", "-f", "LEDGER-x.md"], files: L(BASIC) },
  { name: "main -f wins when sub has none", argv: ["-f", "LEDGER-x.md", "status"], files: L(BASIC) },
  { name: "-h", argv: ["-h"], files: {} },
  { name: "--help", argv: ["--help"], files: {} },
  { name: "--he abbreviation", argv: ["--he"], files: {} },
  { name: "-hx glued", argv: ["-hx"], files: {} },
  { name: "-hf glued short options", argv: ["-hfx"], files: {} },
  { name: "-fh glued is a path", argv: ["-fh", "status"], files: {} },
  { name: "-h=1 explicit argument", argv: ["-h=1"], files: {} },
  { name: "--help=1", argv: ["--help=1"], files: {} },
  { name: "mark -h", argv: ["mark", "-h"], files: {} },
  { name: "status --help", argv: ["status", "--help"], files: {} },
  { name: "defer -h", argv: ["defer", "-h"], files: {} },
  { name: "add -h", argv: ["add", "-h"], files: {} },
  { name: "note -h", argv: ["note", "-h"], files: {} },
  { name: "help after an error argument", argv: ["mark", "--verifier=x", "-h"], files: {} },
  { name: "help wins over a missing positional", argv: ["note", "-h", "1"], files: {} },
  { name: "help at COLUMNS 40", argv: ["-h"], files: {}, env: { COLUMNS: "40" } },
  { name: "mark help at COLUMNS 40", argv: ["mark", "-h"], files: {}, env: { COLUMNS: "40" } },
  { name: "help at COLUMNS 60", argv: ["-h"], files: {}, env: { COLUMNS: "60" } },
  { name: "help at COLUMNS 100", argv: ["-h"], files: {}, env: { COLUMNS: "100" } },
  { name: "help at COLUMNS 20", argv: ["-h"], files: {}, env: { COLUMNS: "20" } },
  { name: "help at COLUMNS 13", argv: ["-h"], files: {}, env: { COLUMNS: "13" } },
  { name: "note help at COLUMNS 30", argv: ["note", "-h"], files: {}, env: { COLUMNS: "30" } },
  { name: "error usage at COLUMNS 30", argv: ["mark"], files: {}, env: { COLUMNS: "30" } },
  { name: "error usage at COLUMNS 45", argv: [], files: {}, env: { COLUMNS: "45" } },
  { name: "COLUMNS not a number", argv: ["-h"], files: {}, env: { COLUMNS: "wide" } },
  { name: "--verifier=x", argv: ["mark", "1", "--verifier=x"], files: L(MARK_V) },
  { name: "--ver=x", argv: ["mark", "1", "--ver=x"], files: L(MARK_V) },
  { name: "--verifier glued short", argv: ["mark", "1", "-v"], files: L(MARK_V) },
  { name: "--v ambiguous with nothing", argv: ["mark", "1", "--v"], files: L(MARK_V) },
  { name: "mark abbreviation of --file and --help clash", argv: ["mark", "1", "--"], files: L(MARK_V) },
  { name: "double dash before id", argv: [...f, "mark", "--", "1"], files: L(MARK_V) },
  { name: "double dash before command", argv: [...f, "--", "status"], files: L(BASIC) },
  { name: "double dash twice", argv: [...f, "note", "--", "1", "--", "x"], files: L(BASIC) },
  { name: "double dash then option-like text", argv: [...f, "note", "1", "--", "--file"], files: L(BASIC) },
  { name: "negative number as a note", argv: [...f, "note", "1", "-5"], files: L(BASIC) },
  { name: "negative decimal as a note", argv: [...f, "note", "1", "-.5"], files: L(BASIC) },
  { name: "dash alone as a note", argv: [...f, "note", "1", "-"], files: L(BASIC) },
  { name: "option-like text with a space", argv: [...f, "note", "1", "-a b"], files: L(BASIC) },
  { name: "option-like text without a space", argv: [...f, "note", "1", "-ab"], files: L(BASIC) },
  { name: "empty argument as -f", argv: ["-f", "", "status"], files: {} },
  { name: "mark options between positionals", argv: [...f, "mark", "1", "--verifier", "n"], files: L(MARK_V) },
  { name: "status -f abbreviation -fi", argv: ["status", "-fi", "x"], files: L(BASIC) },
  // resolution
  { name: "no ledger and no session", argv: ["status"], files: {} },
  { name: "-f to a missing file", argv: ["-f", "nope.md", "status"], files: {} },
  { name: "-f to a directory", argv: ["-f", "dir", "status"], files: { "dir/x.md": "x" } },
  { name: "LEDGER env", argv: ["status"], files: L(BASIC), env: { LEDGER: "LEDGER-x.md" } },
  { name: "-f wins over LEDGER env", argv: [...f, "status"], files: L(BASIC), env: { LEDGER: "nothere.md" } },
  { name: "LEDGER env to a missing file", argv: ["status"], files: {}, env: { LEDGER: "nothere.md" } },
  { name: "empty LEDGER env falls through", argv: ["status"], files: {}, env: { LEDGER: "" } },
  { name: "session marker binds a ledger", argv: ["status"], files: { ...L(BASIC), [MARKER]: '{"ledger": "LEDGER-x.md"}' }, env: ENV_BOUND },
  { name: "session marker with a non-live name", argv: ["status"], files: { ...L(BASIC, "notes.md"), [MARKER]: '{"ledger": "notes.md"}' }, env: ENV_BOUND },
  { name: "session marker with an archive name", argv: ["status"], files: { ...L(BASIC, "LEDGER-x-archive.md"), [MARKER]: '{"ledger": "LEDGER-x-archive.md"}' }, env: ENV_BOUND },
  { name: "session marker with a missing file", argv: ["status"], files: { [MARKER]: '{"ledger": "LEDGER-gone.md"}' }, env: ENV_BOUND },
  { name: "session marker, invalid JSON", argv: ["status"], files: { [MARKER]: "{nope" }, env: ENV_BOUND },
  { name: "session marker, JSON list", argv: ["status"], files: { [MARKER]: "[1]" }, env: ENV_BOUND },
  { name: "session marker, ledger not a string", argv: ["status"], files: { [MARKER]: '{"ledger": 3}' }, env: ENV_BOUND },
  { name: "session marker, empty ledger", argv: ["status"], files: { [MARKER]: '{"ledger": ""}' }, env: ENV_BOUND },
  { name: "session marker, no key", argv: ["status"], files: { [MARKER]: "{}" }, env: ENV_BOUND },
  { name: "session id with odd characters", argv: ["status"], files: { ...L(BASIC), "../tmp/fable-orch-model-abc-d_e.json": '{"ledger": "LEDGER-x.md"}' }, env: { CLAUDE_CODE_SESSION_ID: "a/b\\c-d_e!" } },
  { name: "session id with unicode letters", argv: ["status"], files: { ...L(BASIC), "../tmp/fable-orch-model-größe1.json": '{"ledger": "LEDGER-x.md"}' }, env: { CLAUDE_CODE_SESSION_ID: "größe1" } },
  { name: "session without a marker", argv: ["status"], files: L(BASIC), env: ENV_BOUND },
  { name: "ledger name case-insensitive live", argv: ["status"], files: { ...L(BASIC, "Ledger_topic.MD"), [MARKER]: '{"ledger": "Ledger_topic.MD"}' }, env: ENV_BOUND },
  { name: "ledger name without a separator is not live", argv: ["status"], files: { ...L(BASIC, "LEDGERX.md"), [MARKER]: '{"ledger": "LEDGERX.md"}' }, env: ENV_BOUND },
  { name: "ledger in a subdirectory by -f", argv: ["-f", ".workflow/LEDGER-t.md", "add", "x"], files: { ".workflow/LEDGER-t.md": BASIC } },
  { name: "marker with a relative path in a subdirectory", argv: ["mark", "1"], files: { ".workflow/LEDGER-t.md": BASIC, [MARKER]: '{"ledger": ".workflow/LEDGER-t.md"}' }, env: ENV_BOUND },
  { name: "TMPDIR unset falls back to /tmp candidates", argv: ["status"], files: L(BASIC), env: { CLAUDE_CODE_SESSION_ID: "x1", TMPDIR: "" } },
  // file content
  { name: "invalid UTF-8 cannot be written here; BOM ledger", argv: [...f, "status"], files: L("\ufeff- [ ] 1. a\n") },
  { name: "BOM before an item hides it", argv: [...f, "note", "1", "t"], files: L("\ufeff- [ ] 1. a\n- [ ] V. v\n") },
  { name: "mixed line endings keep each eol", argv: [...f, "add", "n"], files: L("- [ ] 1. a\r\n- [ ] V. v\n") },
  { name: "mixed line endings, add at eof", argv: [...f, "add", "n"], files: L("- [ ] 1. a\r\n- [x] 2. b\n") },
  { name: "lone CR line endings", argv: [...f, "mark", "1"], files: L("- [ ] 1. a\r- [ ] 2. b\r") },
  { name: "add with a lone CR file eol", argv: [...f, "add", "n"], files: L("- [ ] 1. a\r- [ ] 2. b\r") },
  { name: "trailing whitespace on the item line", argv: [...f, "mark", "1", "n"], files: L("- [ ] 1. a   \n- [ ] V. v\n") },
  { name: "item line with only an id", argv: [...f, "mark", "1"], files: L("- [ ] 1.\n- [ ] V.\n") },
  { name: "item id followed by no space", argv: [...f, "mark", "1"], files: L("- [ ] 1.x\n- [ ] V. v\n") },
  { name: "box with several spaces", argv: [...f, "mark", "1"], files: L("-  [ ] 1. a\n- [ ]   2. b\n- [ ] V. v\n") },
  { name: "unicode space before the bullet", argv: [...f, "status"], files: L("\u3000- [ ] 1. a\n\u00a0* [ ] 2. b\n\u0085- [ ] 3. c\n") },
  { name: "feff before the bullet", argv: [...f, "status"], files: L("\ufeff- [ ] 1. a\n \ufeff- [ ] 2. b\n") },
  { name: "x1c separator inside an item line", argv: [...f, "status"], files: L("- [ ] 1. a\x1cb\n- [ ] 2. c\x1f\n") },
  { name: "open item whose text holds [ ]", argv: [...f, "mark", "1"], files: L("- [ ] 1. a [ ] b\n") },
  { name: "deferred line with an em dash in the reason", argv: [...f, "note", "3", "x"], files: L("- [~] 3. deferred: a — b — c\n") },
  { name: "deferred line, lazy reason match", argv: [...f, "mark", "3"], files: L("- [ ] deferred: a — 3. t — 4. u\n") },
  { name: "large ids", argv: [...f, "add", "x"], files: L(`- [ ] ${"9".repeat(40)}. big\n`) },
  { name: "id over the int digit limit in the file", argv: [...f, "add", "x"], files: L(`- [ ] ${"9".repeat(5000)}. big\n`) },
  { name: "id over the int digit limit as argument", argv: [...f, "note", "9".repeat(5000), "x"], files: L(BASIC) },
  { name: "100 items", argv: [...f, "add", "x"], files: L(Array.from({ length: 100 }, (_, i) => `- [ ] ${i + 1}. item ${i + 1}`).join("\n") + "\n- [ ] V. v\n") },
];

describe("ledger.py parity", () => {
  for (const c of CASES) {
    test(c.name, async (t) => {
      const py = await needPython(t);
      if (!py) return;
      const results = await runLive(py, { python: { script: SCRIPT }, main, argv: c.argv, files: c.files ?? {}, env: c.env ?? {}, flagSets: c.flags ?? MAIN_FLAGS });
      for (const r of results) assert.equal(r.comparison.equal, true, `${r.flags.join(" ")}: ${JSON.stringify(r.comparison.diffs)}`);
    });
  }
});

describe("RESOLVE_SNIPPET parity (-I -c)", () => {
  const SNIPPET = [
    "import sys, io, contextlib",
    "sys.path.insert(0, sys.argv[1])",
    "import ledger",
    "try:",
    "    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):",
    "        p = ledger.resolve(ledger.build_parser().parse_args(sys.argv[2:]).file)",
    "except BaseException:",
    "    sys.exit(0)",
    "print(p)",
  ].join("\n");
  const resolveMain: PortMain = async (argv, io: PortIo) => {
    const p = resolveTarget(argv.slice(1), { fs: io.fs, env: io.env, cwd: io.cwd });
    return { exit: 0, stdout: p === null ? "" : `${p}${process.platform === "win32" ? "\r\n" : "\n"}`, stderr: "" }; // Python text mode: CRLF on Windows
  };
  const RESOLVE_CASES: Case[] = [
    { name: "-f path", argv: ["-f", "LEDGER-x.md", "status"], files: L(BASIC) },
    { name: "subcommand -f path", argv: ["mark", "1", "-f", "LEDGER-x.md"], files: L(BASIC) },
    { name: "-f missing", argv: ["-f", "nope.md", "status"], files: {} },
    { name: "LEDGER env", argv: ["status"], files: L(BASIC), env: { LEDGER: "LEDGER-x.md" } },
    { name: "session marker", argv: ["status"], files: { ...L(BASIC), [MARKER]: '{"ledger": "LEDGER-x.md"}' }, env: ENV_BOUND },
    { name: "nothing resolves", argv: ["status"], files: {} },
    { name: "parse error prints nothing", argv: ["--zz", "status"], files: L(BASIC), env: { LEDGER: "LEDGER-x.md" } },
    { name: "help prints nothing", argv: ["-h"], files: L(BASIC), env: { LEDGER: "LEDGER-x.md" } },
    { name: "no command prints nothing", argv: ["-f", "LEDGER-x.md"], files: L(BASIC) },
    { name: "abbreviated option", argv: ["--fi", "LEDGER-x.md", "status"], files: L(BASIC) },
  ];
  for (const c of RESOLVE_CASES) {
    test(c.name, async (t) => {
      const py = await needPython(t);
      if (!py) return;
      const results = await runLive(py, { python: { code: SNIPPET }, main: resolveMain, argv: [SCRIPTS_DIR, ...c.argv], files: c.files ?? {}, env: c.env ?? {}, flagSets: [["-I"]] });
      for (const r of results) assert.equal(r.comparison.equal, true, JSON.stringify(r.comparison.diffs));
    });
  }
});

describe("decoder error texts", () => {
  const SAMPLES = ["ff", "c3", "c328", "e282", "e28228", "ed a0 80", "f0 9f 98", "f0 9f 9828", "c0 80", "e0 80 80", "f4 90 80 80", "41 42 e2 82", "80", "f5 80 80 80", "e2 28 a1", "f0 28 8c bc", "f0 90 28 bc", "ed 41", "e2 82 28"].map((s) => s.replace(/ /g, ""));
  for (const hex of SAMPLES) {
    test(`bytes ${hex}`, async (tt) => {
      const py = await needPython(tt);
      if (!py) return;
      const code = "import sys\ntry:\n    bytes.fromhex(sys.argv[1]).decode('utf-8')\n    sys.stdout.write('ok')\nexcept UnicodeDecodeError as e:\n    sys.stdout.write(str(e))";
      const r = runChildSync(py.executable, ["-I", "-c", code, hex], { encoding: "utf8" });
      let ours = "ok";
      try {
        decodeUtf8Strict(Buffer.from(hex, "hex"));
      } catch (e) {
        ours = (e as Error).message;
      }
      assert.equal(ours, r.stdout);
    });
  }
});

describe("known parity exception: file mode of a read-only ledger", () => {
  // ledger.py copies the original's mode to the new file (chmod); FileRoot has no chmod, so the TS save copies the original first (mode comes along) and writes into
  // the copy. That fails for a ledger its owner cannot write (0444, not root); the temp file is then written plainly and keeps the default mode. Pinned here.
  const skip = process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0) ? "no read-only mode here (Windows or root)" : false;
  test("0444 ledger: Python keeps 0444, the TS twin gives the default mode (content equal)", { skip }, async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const mk = (): { dir: string; file: string } => {
      const dir = fs.realpathSync.native(mkTestTmp("ledger-mode-"));
      const file = path.join(dir, "LEDGER-x.md");
      fs.writeFileSync(file, "- [ ] 1. a\n- [ ] V. v\n");
      fs.chmodSync(file, 0o444);
      return { dir, file };
    };
    const a = mk();
    const b = mk();
    try {
      const r = runChildSync(py.executable, ["-X", "utf8", "-E", "-s", SCRIPT, "-f", a.file, "note", "1", "x"], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      const io: PortIo = {
        spawn: async () => {
          throw new Error("no spawn");
        },
        fs: createFileRoot(b.dir),
        now: () => 0,
        stdin: "",
        env: {},
        cwd: b.dir,
        fetch: async () => {
          throw new Error("no fetch");
        },
      };
      const out = await main(["-f", b.file, "note", "1", "x"], io);
      assert.equal(out.exit, 0, out.stderr);
      assert.equal(fs.readFileSync(a.file, "utf8"), fs.readFileSync(b.file, "utf8"));
      assert.equal(fs.statSync(a.file).mode & 0o777, 0o444, "Python keeps the mode");
      assert.notEqual(fs.statSync(b.file).mode & 0o777, 0o444, "TS twin: the documented gap");
      assert.deepEqual(fs.readdirSync(b.dir), ["LEDGER-x.md"], "no temp file left behind");
    } finally {
      rmTestTmp(a.dir);
      rmTestTmp(b.dir);
    }
  });

  test("a normal 0640 ledger keeps its mode in the TS twin", { skip: process.platform === "win32" ? "no modes" : false }, async () => {
    const dir = fs.realpathSync.native(mkTestTmp("ledger-mode-"));
    try {
      const file = path.join(dir, "LEDGER-x.md");
      fs.writeFileSync(file, "- [ ] 1. a\n");
      fs.chmodSync(file, 0o640);
      const io: PortIo = { spawn: async () => ({ code: 0, stdout: "", stderr: "" }) as never, fs: createFileRoot(dir), now: () => 0, stdin: "", env: {}, cwd: dir, fetch: async () => new Response() };
      const out = await main(["-f", file, "mark", "1"], io);
      assert.equal(out.exit, 0, out.stderr);
      assert.equal(fs.statSync(file).mode & 0o777, 0o640);
    } finally {
      rmTestTmp(dir);
    }
  });
});

const SEEDS = 200;

describe("generated runs (seeded): whole subcommands, Python vs TS", () => {
  for (let seed = 1; seed <= SEEDS; seed++) {
    test(`seed ${seed}`, async (t) => {
      const py = await needPython(t);
      if (!py) return;
      const g = genRun(seed);
      const results = await runLive(py, { python: { script: SCRIPT }, main, argv: g.argv, files: { "LEDGER-x.md": g.ledger }, flagSets: [MAIN_FLAGS[0]!] });
      for (const r of results) assert.equal(r.comparison.equal, true, `${JSON.stringify({ argv: g.argv, ledger: g.ledger })}: ${JSON.stringify(r.comparison.diffs)}`);
    });
  }
});

describe("generated lines (seeded): ITEM_RE, ID_RE and the item-limit check against Python", () => {
  const BATCH = [
    "import sys, json",
    "sys.path.insert(0, sys.argv[1])",
    "import ledger",
    "out = []",
    "for line in json.load(sys.stdin):",
    "    m = ledger.ITEM_RE.match(line)",
    "    d = ledger.ID_RE.match(line)",
    "    try:",
    "        ledger._check_len(line, '7')",
    "        c = None",
    "    except ledger.LedgerError as e:",
    "        c = str(e)",
    "    out.append({'item': m and m.groupdict(), 'id': d and d.groupdict(), 'len': c})",
    "sys.stdout.buffer.write(json.dumps(out).encode())",
  ].join("\n");
  test(`${SEEDS} seeds x 100 lines`, async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const lines: string[] = [];
    for (let seed = 1; seed <= SEEDS; seed++) for (let i = 0; i < 100; i++) lines.push(genRegexLine(seed, i));
    const r = runChildSync(py.executable, ["-X", "utf8", "-I", "-c", BATCH, SCRIPTS_DIR], { input: JSON.stringify(lines), encoding: "utf8", maxBuffer: 1 << 28 });
    assert.equal(r.status, 0, r.stderr);
    const want = JSON.parse(r.stdout) as { item: unknown; id: unknown; len: string | null }[];
    assert.equal(want.length, lines.length);
    const groups = (m: RegExpExecArray | null): unknown => (m ? { ...m.groups } : null);
    lines.forEach((line, i) => {
      const w = want[i]!;
      assert.deepEqual(groups(ITEM_RE.exec(line)), w.item, `ITEM_RE ${JSON.stringify(line)}`);
      assert.deepEqual(groups(ID_RE.exec(line)), w.id, `ID_RE ${JSON.stringify(line)}`);
      let got: string | null = null;
      try {
        checkLen(line, "7");
      } catch (e) {
        if (!(e instanceof LedgerError)) throw e;
        got = e.message;
      }
      assert.equal(got, w.len, `check_len ${JSON.stringify(line)}`);
    });
    assert.ok(want.some((w) => w.item) && want.some((w) => w.id) && want.some((w) => w.len), "the generator reaches match and refusal");
  });
});

describe("ledger files that are no valid text (bytes written to both trees): the OSError / UnicodeDecodeError branch of main", () => {
  const BYTES: [string, Buffer][] = [
    ["a lone 0xff", Buffer.from([0xff])],
    ["a good item then a bad byte", Buffer.concat([Buffer.from("- [ ] 1. a\n"), Buffer.from([0xe2, 0x82]), Buffer.from("\n- [ ] V. v\n")])],
    ["a truncated 4-byte sequence at the end", Buffer.concat([Buffer.from("- [ ] 1. a\n"), Buffer.from([0xf0, 0x9f, 0x98])])],
    ["an overlong encoding", Buffer.from([0xc0, 0x80])],
    ["an encoded surrogate", Buffer.from([0xed, 0xa0, 0x80])],
    ["a BOM then a bad byte", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from([0x80])])],
    ["a long file with the bad byte late", Buffer.concat([Buffer.from("- [ ] 1. a\n".repeat(2000)), Buffer.from([0xff])])],
  ];
  for (const [name, bytes] of BYTES) {
    for (const cmd of [["status"], ["note", "1", "x"]]) {
      test(`${name}: ${cmd[0]}`, async (t) => {
        const py = await needPython(t);
        if (!py) return;
        const mk = (): string => {
          const d = fs.realpathSync.native(mkTestTmp("ledger-bytes-"));
          fs.writeFileSync(path.join(d, "LEDGER-x.md"), bytes);
          return d;
        };
        const a = mk();
        const b = mk();
        try {
          const r = runChildSync(py.executable, liveArgv(MAIN_FLAGS[0]!, { python: { script: SCRIPT }, main }, ["-f", "LEDGER-x.md", ...cmd]), { cwd: a, encoding: "utf8" });
          const io: PortIo = { spawn: async () => { throw new Error("no spawn"); }, fs: createFileRoot(b, { cwd: b }), now: () => 0, stdin: "", env: {}, cwd: b, fetch: async () => { throw new Error("no fetch"); } };
          const out = await main(["-f", "LEDGER-x.md", ...cmd], io);
          assert.deepEqual({ exit: out.exit, stdout: out.stdout, stderr: out.stderr }, { exit: r.status, stdout: r.stdout, stderr: r.stderr });
          assert.deepEqual(fs.readFileSync(path.join(b, "LEDGER-x.md")), bytes, "the file is untouched");
          assert.deepEqual(fs.readdirSync(b), ["LEDGER-x.md"]);
          assert.equal(out.exit, 1);
        } finally {
          rmTestTmp(a);
          rmTestTmp(b);
        }
      });
    }
  }

  const unreadable = process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0) ? "no unreadable file here (Windows or root)" : false;
  test("a ledger the owner cannot read (mode 000): the same OSError line", { skip: unreadable }, async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const mk = (): string => {
      const d = fs.realpathSync.native(mkTestTmp("ledger-bytes-"));
      const f = path.join(d, "LEDGER-x.md");
      fs.writeFileSync(f, SHORT_LEDGER);
      fs.chmodSync(f, 0o000);
      return d;
    };
    const a = mk();
    const b = mk();
    try {
      const r = runChildSync(py.executable, liveArgv(MAIN_FLAGS[0]!, { python: { script: SCRIPT }, main }, ["-f", "LEDGER-x.md", "status"]), { cwd: a, encoding: "utf8" });
      const io: PortIo = { spawn: async () => { throw new Error("no spawn"); }, fs: createFileRoot(b, { cwd: b }), now: () => 0, stdin: "", env: {}, cwd: b, fetch: async () => { throw new Error("no fetch"); } };
      const out = await main(["-f", "LEDGER-x.md", "status"], io);
      assert.deepEqual({ exit: out.exit, stdout: out.stdout, stderr: out.stderr }, { exit: r.status, stdout: r.stdout, stderr: r.stderr });
      assert.equal(out.exit, 1);
    } finally {
      for (const d of [a, b]) {
        fs.chmodSync(path.join(d, "LEDGER-x.md"), 0o600);
        rmTestTmp(d);
      }
    }
  });
});
const SHORT_LEDGER = "- [ ] 1. a\n- [ ] V. v\n";

describe("save failure path (ledger.py lines 134-139: os.replace fails): Python with a failing os.replace vs the TS twin with a failing rename", () => {
  const SNIP = [
    "import os, sys, errno, json",
    "sys.path.insert(0, sys.argv[1])",
    "import ledger",
    "def bad(a, b):",
    "    raise OSError(errno.EACCES, 'Access is denied', a, 5, b) if os.name == 'nt' else OSError(errno.EPERM, os.strerror(errno.EPERM), a, None, b)",
    "os.replace = bad",
    "rc = ledger.main(['-f', 'LEDGER-x.md', 'note', '1', 'x'])",
    "sys.stdout.write('LEFT ' + json.dumps(sorted(os.listdir('.'))) + ' rc=' + str(rc) + chr(10))",
  ].join("\n");
  test("same exit, same OSError line (temp path aside), temp file removed, ledger unchanged", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const mk = (): string => {
      const d = fs.realpathSync.native(mkTestTmp("ledger-fail-"));
      fs.writeFileSync(path.join(d, "LEDGER-x.md"), SHORT_LEDGER);
      return d;
    };
    const a = mk();
    const b = mk();
    try {
      const r = runChildSync(py.executable, ["-X", "utf8", "-I", "-c", SNIP, SCRIPTS_DIR], { cwd: a, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      const norm = (text: string, dir: string): string => normDir(nl(text), dir).replace(/\.ledger-[a-z0-9_]{8}\.tmp/g, "<tmp>");
      const real = createFileRoot(b, { cwd: b });
      const root = { ...real, rename: () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); } };
      const io: PortIo = { spawn: async () => { throw new Error("no spawn"); }, fs: root, now: () => 0, stdin: "", env: {}, cwd: b, fetch: async () => { throw new Error("no fetch"); } };
      const out = await main(["-f", "LEDGER-x.md", "note", "1", "x"], io);
      assert.equal(out.exit, 1);
      assert.equal(norm(out.stderr, b), norm(r.stderr, a));
      assert.match(r.stdout, /LEFT \["LEDGER-x.md"\] rc=1/);
      assert.deepEqual(fs.readdirSync(b), ["LEDGER-x.md"]);
      assert.equal(fs.readFileSync(path.join(b, "LEDGER-x.md"), "utf8"), SHORT_LEDGER);
    } finally {
      rmTestTmp(a);
      rmTestTmp(b);
    }
  });
});

// ---- revision round: the five differences the pre-PR review found, and the advice items ----

/** Python and the TS twin on two equal trees (`setup(dir)`), with `argv(dir)` and `env(dir)`; stderr/stdout of both with the dir and the random temp name normalised. */
async function sideBySide(
  t: Parameters<typeof needPython>[0],
  o: { setup: (dir: string) => void; argv: (dir: string) => string[]; env?: (dir: string) => Record<string, string>; cleanup?: (dir: string) => void },
): Promise<{ py: { exit: number | null; stdout: string; stderr: string }; ts: { exit: number; stdout: string; stderr: string } } | null> {
  const py = await needPython(t);
  if (!py) return null;
  const mk = (): string => {
    const d = fs.realpathSync.native(mkTestTmp("ledger-rev-"));
    o.setup(d);
    return d;
  };
  const a = mk();
  const b = mk();
  const norm = (text: string, dir: string): string => normDir(nl(text), dir).replace(/\.ledger-[a-z0-9_]{8}\.tmp/g, "<tmp>");
  try {
    const r = runChildSync(py.executable, liveArgv(MAIN_FLAGS[0]!, { python: { script: SCRIPT }, main }, o.argv(a)), { cwd: a, encoding: "utf8", env: o.env?.(a) ?? {} });
    const io: PortIo = { spawn: async () => { throw new Error("no spawn"); }, fs: createFileRoot(b, { cwd: b }), now: () => 0, stdin: "", env: o.env?.(b) ?? {}, cwd: b, fetch: async () => { throw new Error("no fetch"); } };
    const out = await main(o.argv(b), io);
    return { py: { exit: r.status, stdout: norm(r.stdout, a), stderr: norm(r.stderr, a) }, ts: { exit: out.exit, stdout: norm(out.stdout, b), stderr: norm(out.stderr, b) } };
  } finally {
    for (const d of [a, b]) {
      o.cleanup?.(d);
      rmTestTmp(d);
    }
  }
}

const rootOrWin = process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0) ? "no unwritable directory here (Windows or root)" : false;

describe("revision 1: a ledger in a directory the owner cannot write", () => {
  test("stderr names only the temp file, as mkstemp's error does", { skip: rootOrWin }, async (t) => {
    const r = await sideBySide(t, {
      setup: (d) => {
        fs.writeFileSync(path.join(d, "LEDGER-x.md"), SHORT_LEDGER);
        fs.chmodSync(d, 0o555);
      },
      argv: () => ["-f", "LEDGER-x.md", "note", "1", "x"],
      cleanup: (d) => fs.chmodSync(d, 0o755),
    });
    if (!r) return;
    assert.equal(r.py.exit, 1);
    assert.match(r.py.stderr, /^ledger: \[Errno 13\] Permission denied: '<dir>\/<tmp>'\n$/);
    assert.deepEqual(r.ts, r.py);
  });
});

describe("revision 2: COLUMNS is read like Python's int()", () => {
  const VALUES = ["3_0", "٣٠", "30\n", "\u00a030", " 3_0 ", "+30", "-30", "3__0", "_30", "30_", "٣_٠", "1٣", "\u2003٣٠\u2003", "0", "0_0", "+ 30", "3 0", "030", "1_000", "9".repeat(4301), "٠٠٣٠"];
  VALUES.forEach((v, i) => {
    test(`COLUMNS=${JSON.stringify(v.length > 20 ? v.slice(0, 8) + "..." : v)} (#${i})`, async (t) => {
      const py = await needPython(t);
      if (!py) return;
      for (const r of await runLive(py, { python: { script: SCRIPT }, main, argv: ["-h"], env: { COLUMNS: v }, flagSets: [MAIN_FLAGS[0]!] })) assert.equal(r.comparison.equal, true, JSON.stringify(r.comparison.diffs));
    });
  });
});

describe("revision 3: the session marker is read like json.load", () => {
  const MK = "../tmp/fable-orch-model-sess-1.json";
  const BIG = "9".repeat(4301);
  const DOCS: [string, string][] = [
    ["NaN value", '{"ledger": "LEDGER-x.md", "x": NaN}'],
    ["Infinity value", '{"x": Infinity, "ledger": "LEDGER-x.md"}'],
    ["-Infinity value", '{"ledger": "LEDGER-x.md", "x": [-Infinity]}'],
    ["NaN top level", "NaN"],
    ["-NaN is no number", '{"ledger": "LEDGER-x.md", "x": -NaN}'],
    ["--Infinity is no number", '{"ledger": "LEDGER-x.md", "x": --Infinity}'],
    ["NaN.5 is no number", '{"ledger": "LEDGER-x.md", "x": NaN.5}'],
    ["NaN as a key", '{NaN: 1, "ledger": "LEDGER-x.md"}'],
    ["Infinityx", '{"ledger": "LEDGER-x.md", "x": Infinityx}'],
    ["NaN inside a string stays text", '{"ledger": "LEDGER-x.md", "x": "NaN Infinity"}'],
    ["duplicate keys, last wins", '{"ledger": "nope.md", "ledger": "LEDGER-x.md"}'],
    ["duplicate keys, last is bad", '{"ledger": "LEDGER-x.md", "ledger": 3}'],
    ["1e400", '{"ledger": "LEDGER-x.md", "x": 1e400}'],
    ["a 4301-digit integer (ValueError in Python)", `{"ledger": "LEDGER-x.md", "x": ${BIG}}`],
    ["a 4301-digit float is fine", `{"ledger": "LEDGER-x.md", "x": ${BIG}.0}`],
    ["a 4300-digit integer is fine", `{"ledger": "LEDGER-x.md", "x": ${"9".repeat(4300)}}`],
    ["a 4301-digit negative integer", `{"ledger": "LEDGER-x.md", "x": -${BIG}}`],
    ["leading zero", '{"ledger": "LEDGER-x.md", "x": 01}'],
    ["trailing comma", '{"ledger": "LEDGER-x.md",}'],
    ["single quotes", "{'ledger': 'LEDGER-x.md'}"],
    ["deep nesting", `{"ledger": "LEDGER-x.md", "x": ${"[".repeat(100000)}${"]".repeat(100000)}}`],
    ["lone surrogate escape", '{"ledger": "LEDGER-x.md", "x": "\\ud800"}'],
  ];
  for (const [name, doc] of DOCS) {
    test(name, { skip: name === "deep nesting" && WIN }, async (t) => {
      const py = await needPython(t);
      if (!py) return;
      if (name === "deep nesting" && stackBasedJson(py)) return t.skip(STACK_JSON);
      for (const r of await runLive(py, { python: { script: SCRIPT }, main, argv: ["status"], files: { ...L(BASIC), [MK]: doc }, env: ENV_BOUND, flagSets: [MAIN_FLAGS[0]!] })) assert.equal(r.comparison.equal, true, JSON.stringify(r.comparison.diffs).slice(0, 600));
    });
  }
});

describe("revision 4: add after an id whose successor has more than 4300 digits", () => {
  test("Python's ValueError from str(new_n): exit 1 and the last line", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const ledger = `- [ ] ${"9".repeat(4300)}. big\n- [ ] V. v\n`;
    // the kit compares a Python crash on exit code and the last traceback line (Comparison.crash): the TS twin prints that line only
    for (const r of await runLive(py, { python: { script: SCRIPT }, main, argv: ["-f", "LEDGER-x.md", "add", "x"], files: L(ledger), flagSets: MAIN_FLAGS })) {
      assert.equal(r.comparison.equal, true, JSON.stringify(r.comparison.diffs));
      assert.equal(r.comparison.crash, true);
      assert.match(r.python.stderr, /ValueError: Exceeds the limit \(4300 digits\) for integer string conversion; use sys\.set_int_max_str_digits\(\) to increase the limit\r?\n$/);
    }
  });
});

describe("revision 5: a leading // is kept by abspath, three or more slashes collapse", () => {
  // the marker holds `<lead>` + the absolute dir (which starts with one slash): 1 slash stays 1, 2 are kept, 3 collapse to 1
  for (const [name, lead] of [["one slash", ""], ["two slashes", "/"], ["three slashes", "//"]] as const) {
    test(name, { skip: WIN }, async (t) => {
      const r = await sideBySide(t, {
        setup: (d) => {
          fs.writeFileSync(path.join(d, "LEDGER-x.md"), SHORT_LEDGER);
          fs.writeFileSync(path.join(d, "fable-orch-model-s1.json"), JSON.stringify({ ledger: `${lead}${d}/LEDGER-x.md` }));
        },
        argv: () => ["status"],
        env: (d) => ({ CLAUDE_CODE_SESSION_ID: "s1", TMPDIR: d }),
      });
      if (!r) return;
      // the marker text names the dir of its own side, so compare after the dir is normalised
      assert.equal(r.py.exit, 0, r.py.stderr);
      assert.match(r.py.stdout, name === "two slashes" ? /^\/<dir>\/LEDGER-x\.md: / : /^<dir>\/LEDGER-x\.md: /);
      assert.deepEqual(r.ts, r.py);
    });
  }
});

describe("revision 6: the op of a record whose argv starts with -f", () => {
  const rec = (argv: string[]) => ({ ...emptyRecord(), module: "ledger", argv });
  for (const [argv, op] of [
    [["status"], "status"],
    [["-f", "P", "note", "1", "x"], "note"],
    [["--file", "P", "mark", "1"], "mark"],
    [["--file=P", "add", "t"], "add"],
    [["-fP", "defer", "1", "r"], "defer"],
    [["--fi", "P", "status"], "status"],
    [["status", "-f", "P"], "status"],
    [["-f", "mark", "status"], "status"],
    [["-f", "P"], "other"],
    [["zap"], "other"],
    [["-h"], "other"],
    [[], "other"],
  ] as [string[], string][]) {
    test(`${JSON.stringify(argv)} -> ${op}`, () => assert.equal(opOfRecord("ledger", rec(argv)), op));
  }
  test("the entry covers the five commands", () => assert.deepEqual(PORTS.ledger!.ops, ["status", "mark", "defer", "add", "note"]));
});

describe("revision 7: win32 temp dir candidates follow tempfile._candidate_tempdir_list", () => {
  const C = "C:\\work";
  test("TMPDIR, TEMP, TMP, USERPROFILE temp, SYSTEMROOT temp, the literal fallbacks, the cwd", () => {
    assert.deepEqual(tempdirCandidates({ TMPDIR: "D:\\a", TEMP: "rel", USERPROFILE: "C:\\Users\\u", SYSTEMROOT: "C:\\Windows" }, C, "win32"), [
      "D:\\a", "C:\\work\\rel", "C:\\Users\\u\\AppData\\Local\\Temp", "C:\\Windows\\Temp", "c:\\temp", "c:\\tmp", "C:\\temp", "C:\\tmp", C,
    ]);
  });
  test("expanduser: without USERPROFILE, HOMEDRIVE + HOMEPATH; HOME is ignored", () => {
    const c = tempdirCandidates({ HOME: "C:\\ignored", HOMEDRIVE: "H:", HOMEPATH: "\\home\\u" }, C, "win32");
    assert.equal(c[0], "H:\\home\\u\\AppData\\Local\\Temp");
    assert.equal(tempdirCandidates({ HOME: "C:\\ignored" }, C, "win32")[0], "C:\\work\\~\\AppData\\Local\\Temp");
    assert.equal(tempdirCandidates({ HOMEPATH: "\\h" }, C, "win32")[0], "C:\\h\\AppData\\Local\\Temp");
  });
  test("expandvars: an unset SYSTEMROOT leaves the text, which abspath puts under the cwd", () => {
    assert.equal(tempdirCandidates({ USERPROFILE: "C:\\u" }, C, "win32")[1], "C:\\work\\%SYSTEMROOT%\\Temp");
  });
  test("the posix list is unchanged", () => {
    assert.deepEqual(tempdirCandidates({}, "/w", "linux"), ["/tmp", "/var/tmp", "/usr/tmp", "/w"]);
  });
  test("probeDir never overwrites an existing file: a taken name is skipped (O_EXCL)", () => {
    const d = fs.realpathSync.native(mkTestTmp("ledger-probe-"));
    try {
      fs.writeFileSync(path.join(d, "tmptaken"), "keep me");
      const names = ["taken", "free"];
      assert.equal(probeDir(createFileRoot(d, { cwd: d }), d, () => names.shift()!), true);
      assert.equal(fs.readFileSync(path.join(d, "tmptaken"), "utf8"), "keep me");
      assert.deepEqual(fs.readdirSync(d), ["tmptaken"]);
      // every one of the 100 names taken: the directory is no candidate
      assert.equal(probeDir(createFileRoot(d, { cwd: d }), d, () => "taken"), false);
      assert.equal(fs.readFileSync(path.join(d, "tmptaken"), "utf8"), "keep me");
    } finally {
      rmTestTmp(d);
    }
  });
});

describe("revision 8: only the errors Python catches become `ledger: msg`", () => {
  test("a JS error of the port itself is not masked: it is rethrown", () => {
    const d = fs.realpathSync.native(mkTestTmp("ledger-rev8-"));
    try {
      fs.writeFileSync(path.join(d, "LEDGER-x.md"), SHORT_LEDGER);
      const real = createFileRoot(d, { cwd: d });
      const root = { ...real, readFile: (): Buffer => { throw new TypeError("port bug"); } };
      assert.throws(() => runLedger(["-f", "LEDGER-x.md", "status"], { fs: root, env: {}, cwd: d }), /port bug/);
    } finally {
      rmTestTmp(d);
    }
  });
  test("an errno error becomes the OSError line (exit 1)", () => {
    const d = fs.realpathSync.native(mkTestTmp("ledger-rev8-"));
    try {
      fs.writeFileSync(path.join(d, "LEDGER-x.md"), SHORT_LEDGER);
      const real = createFileRoot(d, { cwd: d });
      const root = { ...real, readFile: (): Buffer => { throw Object.assign(new Error("x"), { code: "EACCES" }); } };
      const r = runLedger(["-f", "LEDGER-x.md", "status"], { fs: root, env: {}, cwd: d });
      assert.equal(r.exit, 1);
      assert.match(r.stderr, /^ledger: \[(?:Errno 13\] Permission denied|WinError 5\] Access is denied): 'LEDGER-x\.md'\r?\n$/);
    } finally {
      rmTestTmp(d);
    }
  });
});

// ---- revision round 2 ----

const pyOut = (py: { executable: string }, code: string, input?: string): string => {
  const r = runChildSync(py.executable, ["-X", "utf8", "-I", "-c", code], { encoding: "utf8", input, maxBuffer: 1 << 28 });
  assert.equal(r.status, 0, r.stderr);
  return nl(r.stdout);
};

describe("revision 2.1: int() strips its own whitespace set", () => {
  test("every code point at either end: TS pyIntParse accepts exactly what Python int() accepts", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const out = pyOut(
      py,
      [
        "import sys",
        "acc=[]",
        "for cp in range(0x110000):",
        "    if 0xD800<=cp<=0xDFFF: continue",
        "    c=chr(cp)",
        "    a=b=True",
        "    try: int(c+'1')",
        "    except ValueError: a=False",
        "    try: int('1'+c)",
        "    except ValueError: b=False",
        "    acc.append(format(cp,'x')+(':1' if a else ':0')+(':1' if b else ':0'))",
        "sys.stdout.write(chr(10).join(acc))",
      ].join("\n"),
    );
    let n = 0;
    for (const row of out.split("\n")) {
      const [hex, a, b] = row.split(":");
      const c = String.fromCodePoint(Number.parseInt(hex!, 16));
      if (/\p{Nd}/u.test(c)) continue; // digits: Node's Unicode tables are newer than this Python's (e.g. U+10D40), pinned by "known parity exception: Unicode 16 digits"
      assert.equal(pyIntParse(`${c}1`) !== null, a === "1", `leading U+${hex}`);
      assert.equal(pyIntParse(`1${c}`) !== null, b === "1", `trailing U+${hex}`);
      n++;
    }
    assert.ok(n > 1_100_000);
    assert.equal(pyIntParse("\x1c30"), null);
    assert.equal(pyIntParse("\x8530\u3000"), 30n);
  });
  for (const [name, v] of [["x1c", "30\x1c"], ["x1f", "\x1f30"], ["x85", "\x8530"], ["u3000", "　30　"], ["x0b", "\x0b30\x0b"]] as const) {
    test(`COLUMNS with ${name} at the ends: same help text`, async (t) => {
      const py = await needPython(t);
      if (!py) return;
      for (const r of await runLive(py, { python: { script: SCRIPT }, main, argv: ["-h"], env: { COLUMNS: v }, flagSets: [MAIN_FLAGS[0]!] })) assert.equal(r.comparison.equal, true, JSON.stringify(r.comparison.diffs));
    });
  }
});

describe("revision 2.2: abspath joins like posixpath.join, then normpath", () => {
  test("a table of (cwd, path) pairs equals os.path's answer", { skip: WIN }, async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const cwds = ["/", "//", "///", "/a", "/a/", "//a", "/a/b"];
    const ps = ["p", "p/q", "./p", "../p", "../../p", "/p", "//p", "///p", "////p", "", ".", "..", "a//b", "/a/../p", "//a/../p"];
    const pairs: [string, string][] = cwds.flatMap((c) => ps.map((p): [string, string] => [c, p]));
    const out = pyOut(py, "import sys,json,posixpath\nfor c,p in json.load(sys.stdin): print(posixpath.normpath(posixpath.join(c,p)))", JSON.stringify(pairs)).split("\n");
    pairs.forEach(([c, p], i) => assert.equal(abspath(c, p), out[i], JSON.stringify([c, p])));
  });
  test("live: a relative marker path from cwd / prints /private/..., not //private/...", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    if (process.platform === "win32") return;
    const d = fs.realpathSync.native(mkTestTmp("ledger-cwdroot-"));
    try {
      fs.writeFileSync(path.join(d, "LEDGER-x.md"), SHORT_LEDGER);
      fs.writeFileSync(path.join(d, "fable-orch-model-s1.json"), JSON.stringify({ ledger: `${d.slice(1)}/LEDGER-x.md` }));
      const env = { CLAUDE_CODE_SESSION_ID: "s1", TMPDIR: d };
      const r = runChildSync(py.executable, liveArgv(MAIN_FLAGS[0]!, { python: { script: SCRIPT }, main }, ["status"]), { cwd: "/", encoding: "utf8", env });
      const io: PortIo = { spawn: async () => { throw new Error("no spawn"); }, fs: createFileRoot(d, { cwd: "/" }), now: () => 0, stdin: "", env, cwd: "/", fetch: async () => { throw new Error("no fetch"); } };
      const out = await main(["status"], io);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /^\/[^/]/);
      assert.deepEqual({ exit: out.exit, stdout: out.stdout, stderr: out.stderr }, { exit: r.status, stdout: r.stdout, stderr: r.stderr });
    } finally {
      rmTestTmp(d);
    }
  });
});

describe("revision 2.3/2.4: json.load order of failures and the per-platform recursion limit", () => {
  const MK2 = "../tmp/fable-orch-model-sess-1.json";
  const LIM = pyCRecursionLimit(process.platform, process.arch);
  const nest = (containers: number, tail = ""): string => `{"ledger":"LEDGER-x.md","x":${"[".repeat(containers - 1)}${tail}${"]".repeat(containers - 1)}}`;
  const cases: [string, string][] = [
    ["limit-2 containers deep: fine", nest(LIM - 2)],
    ["limit-1 containers deep: RecursionError", nest(LIM - 1)],
    ["limit containers deep: RecursionError", nest(LIM)],
    ["past the limit, then a syntax error: RecursionError", `${nest(LIM + 5)}}`],
    ["past the limit, open and cut off: RecursionError", `{"ledger":"LEDGER-x.md","x":${"[".repeat(LIM)}`],
    ["past the limit, then a 4301-digit integer: RecursionError", `{"ledger":"LEDGER-x.md","x":${"[".repeat(LIM)}${"9".repeat(4301)}${"]".repeat(LIM)}}`],
    ["a syntax error before the deep part: ValueError, no ledger", `{"ledger":"LEDGER-x.md",, "x":${"[".repeat(LIM)}`],
    ["a 4301-digit integer before the deep part: ValueError, no ledger", `{"x":${"9".repeat(4301)},"ledger":"LEDGER-x.md","y":${"[".repeat(LIM)}`],
    ["deep objects, past the limit", `{"ledger":"LEDGER-x.md","x":${'{"a":'.repeat(LIM)}1${"}".repeat(LIM)}}`],
  ];
  for (const [name, doc] of cases) {
    const crash = name.includes("RecursionError") || name.includes("deep objects");
    // Windows CPython (and 3.14+) answer a too deep document by the stack size ("Stack overflow (used N kB)"), not by this count: known parity exception, unit-tested above
    test(name, { skip: crash && WIN }, async (t) => {
      const py = await needPython(t);
      if (!py) return;
      if (crash && stackBasedJson(py)) return t.skip(STACK_JSON);
      for (const r of await runLive(py, { python: { script: SCRIPT }, main, argv: ["status"], files: { ...L(BASIC), [MK2]: doc }, env: ENV_BOUND, flagSets: [MAIN_FLAGS[0]!] })) assert.equal(r.comparison.equal, true, JSON.stringify(r.comparison.diffs).slice(0, 500));
    });
  }
  test("the limit by platform: 10000 posix, 3000 Windows, 1000 Windows ARM64, 3000 Android, 800 s390x", () => {
    assert.equal(pyCRecursionLimit("linux", "x64"), 10000);
    assert.equal(pyCRecursionLimit("darwin", "arm64"), 10000);
    assert.equal(pyCRecursionLimit("win32", "x64"), 3000);
    assert.equal(pyCRecursionLimit("win32", "arm64"), 1000);
    assert.equal(pyCRecursionLimit("android", "arm64"), 3000);
    assert.equal(pyCRecursionLimit("linux", "s390x"), 800);
  });
  for (const [plat, arch, lim] of [["linux", "x64", 10000], ["win32", "x64", 3000], ["win32", "arm64", 1000]] as const) {
    test(`pyJsonLoads at ${plat}/${arch}: ${lim - 2} containers pass, ${lim - 1} raise RecursionError`, () => {
      const L2 = pyCRecursionLimit(plat, arch);
      assert.equal(L2, lim);
      const deep = (k: number): string => "[".repeat(k) + "]".repeat(k);
      assert.ok(Array.isArray(pyJsonLoads(deep(lim - 2), L2)));
      assert.throws(() => pyJsonLoads(deep(lim - 1), L2), (e: unknown) => e instanceof PyUncaught && e.type === "RecursionError");
      assert.throws(() => pyJsonLoads("[".repeat(lim - 1) + "x", L2), (e: unknown) => e instanceof PyUncaught);
      assert.throws(() => pyJsonLoads("[x" + "[".repeat(lim), L2), (e: unknown) => e instanceof SyntaxError);
    });
  }
  test("an end-to-end limit change: the platform option of runLedger picks the limit (win32 marker of 3000 containers: crash; same marker on linux: no crash)", () => {
    const d = fs.realpathSync.native(mkTestTmp("ledger-lim-"));
    try {
      fs.writeFileSync(path.join(d, "LEDGER-x.md"), SHORT_LEDGER);
      fs.writeFileSync(path.join(d, "fable-orch-model-s1.json"), nest(3000));
      const ctx = { fs: createFileRoot(d, { cwd: d }), env: { CLAUDE_CODE_SESSION_ID: "s1", TMPDIR: d }, cwd: d };
      const win = runLedger(["status"], ctx, { platform: "win32", arch: "x64" });
      assert.equal(win.exit, 1);
      assert.match(win.stderr, /RecursionError: maximum recursion depth exceeded while decoding a JSON array/);
      const arm = runLedger(["status"], ctx, { platform: "win32", arch: "arm64" });
      assert.match(arm.stderr, /RecursionError/);
      const lin = runLedger(["status"], ctx, { platform: "linux", arch: "x64" });
      assert.equal(lin.exit, 0, lin.stderr);
    } finally {
      rmTestTmp(d);
    }
  });
  test("seeded token soup: the parser agrees with json.loads on accept, SyntaxError and RecursionError, and on the ledger key", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const toks = ['{', '}', '[', ']', ',', ':', '"ledger"', '"a"', '"x\\u00e9\\n"', '"\\q"', '"\u0001"', "NaN", "Infinity", "-Infinity", "-NaN", "true", "nul", "null", "0", "-0", "01", "1.5", "1.", "1e5", "1E+2", "9".repeat(4301), " ", "\n", "\t", "\f", " ", "﻿", "\"LEDGER-x.md\"", "[]", "{}", "{\"ledger\":\"LEDGER-x.md\"}"];
    let seed = 12345;
    const rnd = (n: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return seed % n;
    };
    const docs: string[] = [];
    for (let k = 0; k < 4000; k++) {
      let doc = "";
      const len = 1 + rnd(14);
      for (let j = 0; j < len; j++) doc += toks[rnd(toks.length)]!;
      docs.push(doc);
    }
    for (let k = 0; k < 400; k++) docs.push(`{"ledger":"LEDGER-x.md","k":${JSON.stringify(toks[rnd(toks.length)])},"d":[${rnd(2) ? "1" : "{}"},${"[".repeat(rnd(5))}${"]".repeat(rnd(5))}]}`);
    const out = pyOut(
      py,
      [
        "import sys,json",
        "for d in json.load(sys.stdin):",
        "    try: v=json.loads(d)",
        "    except RecursionError: print('R'); continue",
        "    except ValueError: print('E'); continue",
        "    l=v.get('ledger') if isinstance(v,dict) else None",
        "    print('O:'+(l if isinstance(l,str) else '-'))",
      ].join("\n"),
      JSON.stringify(docs),
    ).split("\n");
    docs.forEach((d, i) => {
      let got: string;
      try {
        const v = pyJsonLoads(d) as Record<string, unknown> | null;
        const l = v !== null && typeof v === "object" && !Array.isArray(v) ? v.ledger : null;
        got = `O:${typeof l === "string" ? l : "-"}`;
      } catch (e) {
        got = e instanceof PyUncaught ? "R" : "E";
      }
      assert.equal(got, out[i], JSON.stringify(d).slice(0, 200));
    });
  });
});

describe("revision 2.5: a write that fails after the temp file exists names no file (Python's ENOSPC from f.write)", () => {
  const SNIP = [
    "import os, sys, errno, json",
    "sys.path.insert(0, sys.argv[1])",
    "import ledger",
    "class W:",
    "    def __enter__(self): return self",
    "    def __exit__(self, *a): return False",
    "    def write(self, s): raise OSError(errno.ENOSPC, os.strerror(errno.ENOSPC))",
    "os.fdopen = lambda fd, *a, **k: (os.close(fd), W())[1]",
    "rc = ledger.main(['-f', 'LEDGER-x.md', 'note', '1', 'x'])",
    "sys.stdout.write('LEFT ' + json.dumps(sorted(os.listdir('.'))) + ' rc=' + str(rc) + chr(10))",
  ].join("\n");
  test("same exit and stderr as Python; temp file removed; ledger unchanged", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const mk = (): string => {
      const d = fs.realpathSync.native(mkTestTmp("ledger-enospc-"));
      fs.writeFileSync(path.join(d, "LEDGER-x.md"), SHORT_LEDGER);
      return d;
    };
    const a = mk();
    const b = mk();
    try {
      const r = runChildSync(py.executable, ["-X", "utf8", "-I", "-c", SNIP, SCRIPTS_DIR], { cwd: a, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(nl(r.stderr), "ledger: [Errno 28] No space left on device\n");
      const real = createFileRoot(b, { cwd: b });
      const full = (p: string): never => {
        real.writeFile(p, ""); // the file exists, then the write fails
        throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      };
      const root = { ...real, copyFile: (_from: string, to: string): never => full(to), writeFile: (p: string, d: string | Uint8Array): void => (d === "" ? real.writeFile(p, d) : full(p)) };
      const io: PortIo = { spawn: async () => { throw new Error("no spawn"); }, fs: root, now: () => 0, stdin: "", env: {}, cwd: b, fetch: async () => { throw new Error("no fetch"); } };
      const out = await main(["-f", "LEDGER-x.md", "note", "1", "x"], io);
      assert.equal(out.exit, 1);
      assert.equal(nl(out.stderr), nl(r.stderr));
      assert.match(r.stdout, /LEFT \["LEDGER-x.md"\] rc=1/);
      assert.deepEqual(fs.readdirSync(b), ["LEDGER-x.md"]);
      assert.equal(fs.readFileSync(path.join(b, "LEDGER-x.md"), "utf8"), SHORT_LEDGER);
    } finally {
      rmTestTmp(a);
      rmTestTmp(b);
    }
  });
});

describe("revision 2.6: the registry import stays lazy", () => {
  test("parity-ports.ts has no static import of ledger-cli.ts; opOf still answers", () => {
    const src = fs.readFileSync(path.resolve(import.meta.dirname, "..", "parity-ports.ts"), "utf8");
    assert.equal(/^import[^\n]*ledger-cli/m.test(src), false);
    assert.equal(opOfRecord("ledger", { ...emptyRecord(), module: "ledger", argv: ["-f", "P", "note", "1", "x"] }), "note");
  });
});

describe("known parity exception: Unicode 16 digits", () => {
  // Node's \p{Nd} is Unicode 17; CPython 3.13 ships Unicode 15.1 (3.14 agrees with the port). Accepted by ruling; not hidden by a volatile rule.
  // Since step 06 pyIntParse (COLUMNS) and pyFloat use CPython's own table (DECIMAL_DIGIT_RUNS) and refuse U+10D41; the item-id patterns of the ledger port still use \p{Nd}.
  const GURUNG = "\u{10D41}"; // GURUNG KHEMA digit one, new in Unicode 16
  test("the port reads U+10D41 as a digit (mark id, COLUMNS); Python 15.x refuses", async (t) => {
    const d = fs.realpathSync.native(mkTestTmp("ledger-u16-"));
    try {
      fs.writeFileSync(path.join(d, "LEDGER-x.md"), SHORT_LEDGER);
      const ctx = { fs: createFileRoot(d, { cwd: d }), env: {}, cwd: d };
      const ok = runLedger(["-f", "LEDGER-x.md", "note", GURUNG, "n"], ctx);
      assert.equal(ok.exit, 0, ok.stderr);
      assert.match(ok.stdout, /^noted 1: /);
      assert.equal(pyIntParse(`${GURUNG}0`), null); // the parser is exact since step 06 (the sweep is in py-digits-sweep.test.ts)
      const help = runLedger(["-h"], { ...ctx, env: { COLUMNS: "\u{10D43}\u{10D40}" } }); // Unicode 16 digits: not a number, as in Python
      const plain = runLedger(["-h"], { ...ctx, env: {} });
      assert.equal(help.stdout, plain.stdout);
      const py = await needPython(t);
      if (!py) return;
      const [ver, dec] = pyOut(py, `import unicodedata;print(unicodedata.unidata_version);print(chr(0x10D41).isdecimal())`).trim().split("\n");
      if (ver !== "15.1.0") {
        t.skip(`the interpreter's unicodedata.unidata_version is ${ver}, the digit table is Unicode 15.1.0 (CPython 3.13)`);
        return;
      }
      assert.equal(dec, "False");
      const r = runChildSync(py.executable, ["-X", "utf8", "-I", SCRIPT, "-f", "LEDGER-x.md", "note", GURUNG, "n"], { cwd: d, encoding: "utf8" });
      assert.equal(r.status, 2); // Python 15.1: not a number for argparse's item check
      assert.match(r.stderr, /item must be a number or V/);
    } finally {
      rmTestTmp(d);
    }
  });
});

describe("save: a failed create deletes nothing", () => {
  test("no remove call when creating the temp file failed; one after a failed write", () => {
    const d = fs.realpathSync.native(mkTestTmp("ledger-nodel-"));
    try {
      fs.writeFileSync(path.join(d, "LEDGER-x.md"), SHORT_LEDGER);
      const real = createFileRoot(d, { cwd: d });
      const removed: string[] = [];
      const base = { ...real, remove: (p: string, o?: { recursive?: boolean }): void => { removed.push(p); real.remove(p, o); } };
      const denied = (): never => { throw Object.assign(new Error("x"), { code: "EACCES" }); };
      const r1 = runLedger(["-f", "LEDGER-x.md", "note", "1", "x"], { fs: { ...base, copyFile: denied, writeFile: denied }, env: {}, cwd: d });
      assert.equal(r1.exit, 1);
      assert.match(r1.stderr, /(?:Permission denied|Access is denied): '.*\.ledger-[a-z0-9_]{8}\.tmp'/);
      assert.deepEqual(removed, []);
      const r2 = runLedger(["-f", "LEDGER-x.md", "note", "1", "x"], { fs: { ...base, rename: denied }, env: {}, cwd: d });
      assert.equal(r2.exit, 1);
      assert.equal(removed.length, 1);
    } finally {
      rmTestTmp(d);
    }
  });
});

describe("known parity exception: argparse invalid-choice quoting", () => {
  // The text of an invalid subcommand changed inside CPython: 3.13.5-3.13.12 and 3.14 print `(choose from status, mark, ...)` or the quoted list; newer 3.13.x and
  // 3.15 (the CI interpreter) quote every choice and add `, maybe you meant 'x'?` when a close match exists (argparse change backported into 3.13.x). The port prints the newest
  // form. With an older host Python the stderr text alone may differ; the exit code (2) and everything else must stay equal.
  const OLD_PLAIN = "(choose from status, mark, defer, add, note)";
  const NEW_QUOTED = "(choose from 'status', 'mark', 'defer', 'add', 'note')";
  const HINT = /, maybe you meant (?:'[^\n']*'|"[^\n"]*")\?/;
  /** The port's text reduced to the form the host prints: a host that prints the hint gets the port's text unchanged (exact compare); only a host without the hint loses it, and only a plain-list host loses the quotes. */
  const asHost = (ts: string, host: string): string => {
    if (HINT.test(host)) return ts;
    const noHint = ts.replace(HINT, "");
    return host.includes(OLD_PLAIN) ? noHint.replace(NEW_QUOTED, OLD_PLAIN) : noHint;
  };
  const WORDS = ["zap", "sta", "", "ünï😀", "stats", "ma", "mar", "marks", "defe", "nott", "ad", "adds", "x", "STATUS", "it's", 'a"b', "statuss mark", "n", "no", "st"];
  for (const w of WORDS) {
    test(`subcommand ${JSON.stringify(w)}`, async (t) => {
      const py = await needPython(t);
      if (!py) return;
      for (const r of await runLive(py, { python: { script: SCRIPT }, main, argv: [w], files: L(BASIC), flagSets: MAIN_FLAGS })) {
        assert.equal(r.python.exit, 2);
        assert.equal(r.ts.exit, 2);
        if (r.comparison.equal) continue;
        // the Python on this host prints an older form: only stderr may differ, and only in the invalid-choice line
        assert.deepEqual(r.comparison.diffs.map((d) => d.kind), ["stderr"], JSON.stringify(r.comparison.diffs));
        assert.match(r.python.stderr, /invalid choice: .* \(choose from (status, mark, defer, add, note|'status', 'mark', 'defer', 'add', 'note')\)/);
        assert.equal(asHost(r.ts.stderr, r.python.stderr), r.python.stderr);
        assert.match(r.ts.stderr, /\(choose from 'status', 'mark', 'defer', 'add', 'note'\)/);
      }
    });
  }
  test("the port's own text, whatever the host Python prints: quoted choices, the hint only with a close match", async () => {
    const d = fs.realpathSync.native(mkTestTmp("ledger-choice-"));
    try {
      const ctx = { fs: createFileRoot(d, { cwd: d }), env: {}, cwd: d };
      const head = "usage: ledger [-h] [-f FILE] {status,mark,defer,add,note} ...\nledger: error: argument cmd: invalid choice: ";
      const list = "(choose from 'status', 'mark', 'defer', 'add', 'note')\n";
      const want: [string, string][] = [
        ["sta", `'sta', maybe you meant 'status'? ${list}`],
        ["ma", `'ma', maybe you meant 'mark'? ${list}`],
        ["zap", `'zap' ${list}`],
        ["", `'' ${list}`],
        ["it's", `"it's" ${list}`],
      ];
      for (const [w, tail] of want) {
        const r = runLedger([w], ctx);
        assert.equal(r.exit, 2);
        assert.equal(r.stderr.replace(/\r\n/g, "\n"), head + tail, JSON.stringify(w));
      }
    } finally {
      rmTestTmp(d);
    }
  });
  test("the suggestion matches difflib.get_close_matches on 3000 seeded words", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const choices = ["status", "mark", "defer", "add", "note"];
    let seed = 99;
    const rnd = (n: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return seed % n;
    };
    const alpha = "statusmarkdefernoteadd xyé😀";
    const words: string[] = [];
    for (let k = 0; k < 3000; k++) {
      let w = "";
      const len = rnd(12);
      for (let j = 0; j < len; j++) w += Array.from(alpha)[rnd(Array.from(alpha).length)]!;
      words.push(rnd(3) === 0 ? choices[rnd(5)]!.slice(0, 1 + rnd(5)) + w.slice(0, 2) : w);
    }
    words.push("a".repeat(250), "status".repeat(40), "m".repeat(199) + "ark");
    const out = JSON.parse(
      pyOut(py, "import difflib,sys,json\nch=['status','mark','defer','add','note']\nprint(json.dumps([(difflib.get_close_matches(w,ch,1) or [None])[0] for w in json.load(sys.stdin)]))", JSON.stringify(words)),
    ) as (string | null)[];
    words.forEach((w, i) => assert.equal(closestMatch(w, choices), out[i], JSON.stringify(w)));
  });
});

describe("ledger-slim Phase 1B: .done.md split, lazy sweep, cross-file lookup, and safety", () => {
  const writeOf = (obs: { writes: Map<string, Buffer> }, name: string): string | undefined => {
    for (const [k, v] of obs.writes) if (path.basename(k) === name) return v.toString("utf8");
    return undefined;
  };
  const RUN = async (
    t: Parameters<typeof needPython>[0],
    argv: string[],
    files: Record<string, string>,
  ) => {
    const py = await needPython(t);
    if (!py) return null;
    const results = await runLive(py, { python: { script: SCRIPT }, main, argv, files, flagSets: [MAIN_FLAGS[0]!] });
    for (const r of results) assert.equal(r.comparison.equal, true, `${argv.join(" ")}: ${JSON.stringify(r.comparison.diffs)}`);
    return results[0]!;
  };

  test("mark moves item to .done.md (no # Done header) and inserts static Done|Log header under Tier:", async (t) => {
    const ledger = "# Ledger: demo\nTier: standard\n\n- [ ] 1. first\n- [ ] 2. second\n- [ ] V. verify\n";
    const r = await RUN(t, [...f, "mark", "1", "ok"], L(ledger));
    if (!r) return;
    assert.equal(r.ts.exit, 0);
    assert.equal(
      writeOf(r.ts, "LEDGER-x.md"),
      "# Ledger: demo\nTier: standard\nDone: LEDGER-x.done.md | Log: LEDGER-x.log\n\n- [ ] 2. second\n- [ ] V. verify\n",
    );
    assert.equal(writeOf(r.ts, "LEDGER-x.done.md"), "- [x] 1. first — ok\n");
  });

  test("defer moves item to .done.md and inserts static Done|Log header under # Title", async (t) => {
    const ledger = "# Ledger: demo\n\n- [ ] 1. first\n- [ ] V. verify\n";
    const r = await RUN(t, [...f, "defer", "1", "later"], L(ledger));
    if (!r) return;
    assert.equal(r.ts.exit, 0);
    assert.equal(
      writeOf(r.ts, "LEDGER-x.md"),
      "# Ledger: demo\nDone: LEDGER-x.done.md | Log: LEDGER-x.log\n\n- [ ] V. verify\n",
    );
    assert.equal(writeOf(r.ts, "LEDGER-x.done.md"), "- [~] deferred: later — 1. first\n");
  });

  test("trailing > hint lines move with closed item; blank-separated or fenced > lines stay", async (t) => {
    const ledger = [
      "# Ledger: demo",
      "- [ ] 1. first",
      "  > hint a",
      "\t> hint b",
      "",
      "  > orphan quote",
      "- [x] 2. done",
      "  > keep with 2",
      "```",
      "  > fenced quote",
      "```",
      "- [ ] V. verify",
      "",
    ].join("\n");
    const r = await RUN(t, [...f, "mark", "1"], L(ledger));
    if (!r) return;
    assert.equal(r.ts.exit, 0);
    assert.equal(
      writeOf(r.ts, "LEDGER-x.md"),
      [
        "# Ledger: demo",
        "Done: LEDGER-x.done.md | Log: LEDGER-x.log",
        "",
        "  > orphan quote",
        "```",
        "  > fenced quote",
        "```",
        "- [ ] V. verify",
        "",
      ].join("\n"),
    );
    assert.equal(
      writeOf(r.ts, "LEDGER-x.done.md"),
      "- [x] 1. first\n  > hint a\n\t> hint b\n- [x] 2. done\n  > keep with 2\n",
    );
  });

  test("lazy sweep on add/note sweeps [x]/[X]/[~] and leaves [?] in place; header ref inserted once at index 0", async (t) => {
    const ledger = "- [X] 1. upper\n- [~] deferred: r — 2. def\n- [?] 3. unknown\n- [ ] 4. open\n";
    const r = await RUN(t, [...f, "add", "new item"], L(ledger));
    if (!r) return;
    assert.equal(r.ts.exit, 0);
    assert.equal(
      writeOf(r.ts, "LEDGER-x.md"),
      "Done: LEDGER-x.done.md | Log: LEDGER-x.log\n- [?] 3. unknown\n- [ ] 4. open\n- [ ] 5. new item\n",
    );
    assert.equal(
      writeOf(r.ts, "LEDGER-x.done.md"),
      "- [X] 1. upper\n- [~] deferred: r — 2. def\n",
    );
  });

  test("status is read-only and never creates .done.md", async (t) => {
    const r = await RUN(t, [...f, "status"], L(BASIC));
    if (!r) return;
    assert.equal(r.ts.exit, 0);
    assert.equal(writeOf(r.ts, "LEDGER-x.done.md"), undefined);
    assert.equal(writeOf(r.ts, "LEDGER-x.md"), undefined);
  });

  test("add and note on open-only ledger create no .done.md", async (t) => {
    const r1 = await RUN(t, [...f, "add", "second"], L(SHORT_LEDGER));
    if (!r1) return;
    assert.equal(writeOf(r1.ts, "LEDGER-x.done.md"), undefined);
    const r2 = await RUN(t, [...f, "note", "1", "n"], L(SHORT_LEDGER));
    if (!r2) return;
    assert.equal(writeOf(r2.ts, "LEDGER-x.done.md"), undefined);
  });

  test("add numbers max+1 across both live and .done.md even when live has 0 items", async (t) => {
    const files = {
      "LEDGER-x.md": "# Ledger\nDone: LEDGER-x.done.md | Log: LEDGER-x.log\n",
      "LEDGER-x.done.md": "- [x] 1. one\n- [~] deferred: r — 4. four\n- [x] V. verify\n",
    };
    const r = await RUN(t, [...f, "add", "five"], files);
    if (!r) return;
    assert.equal(r.ts.exit, 0);
    assert.equal(
      writeOf(r.ts, "LEDGER-x.md"),
      "# Ledger\nDone: LEDGER-x.done.md | Log: LEDGER-x.log\n- [ ] 5. five\n",
    );
  });

  test("note on item in .done.md updates .done.md and leaves live .md untouched (content and mtime)", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const files = {
      "LEDGER-x.md": "# Ledger\nDone: LEDGER-x.done.md | Log: LEDGER-x.log\n- [ ] 2. open\n- [x] 3. un-swept\n",
      "LEDGER-x.done.md": "- [x] 1. first\n",
    };
    const r = await RUN(t, [...f, "note", "1", "post note"], files);
    if (!r) return;
    assert.equal(r.ts.exit, 0);
    assert.equal(writeOf(r.ts, "LEDGER-x.md"), undefined);
    assert.equal(writeOf(r.ts, "LEDGER-x.done.md"), "- [x] 1. first — post note\n");

    // Also verify live mtime is literally unchanged in both Python and TS
    const d = fs.realpathSync.native(mkTestTmp("ledger-mtime-"));
    try {
      const livePath = path.join(d, "LEDGER-x.md");
      const donePath = path.join(d, "LEDGER-x.done.md");
      fs.writeFileSync(livePath, files["LEDGER-x.md"]);
      fs.writeFileSync(donePath, files["LEDGER-x.done.md"]);
      const oldTime = new Date(1_700_000_000_000);
      fs.utimesSync(livePath, oldTime, oldTime);
      const beforeMtime = fs.statSync(livePath).mtimeMs;
      const out = runLedger(["-f", "LEDGER-x.md", "note", "1", "post note"], { fs: createFileRoot(d, { cwd: d }), env: {}, cwd: d });
      assert.equal(out.exit, 0, out.stderr);
      assert.equal(fs.statSync(livePath).mtimeMs, beforeMtime);
      const pyRes = runChildSync(py.executable, ["-X", "utf8", "-E", "-s", SCRIPT, "-f", "LEDGER-x.md", "note", "1", "another"], { cwd: d, encoding: "utf8" });
      assert.equal(pyRes.status, 0, pyRes.stderr);
      assert.equal(fs.statSync(livePath).mtimeMs, beforeMtime);
    } finally {
      rmTestTmp(d);
    }
  });

  test("mark and defer on already-closed items in .done.md refuse with exact message", async (t) => {
    const files = {
      "LEDGER-x.md": "# Ledger\nDone: LEDGER-x.done.md | Log: LEDGER-x.log\n- [ ] V. verify\n",
      "LEDGER-x.done.md": "- [x] 1. done\n- [~] deferred: r — 2. def\n- [x] V. v\n",
    };
    const r1 = await RUN(t, [...f, "mark", "1"], files);
    if (!r1) return;
    assert.equal(r1.ts.exit, 1);
    assert.equal(nl(r1.ts.stderr), "ledger: item 1 is not open (already done); cannot mark it\n");

    const r2 = await RUN(t, [...f, "defer", "2", "why"], files);
    if (!r2) return;
    assert.equal(r2.ts.exit, 1);
    assert.equal(nl(r2.ts.stderr), "ledger: item 2 is not open (deferred); cannot defer it\n");
  });

  test("idempotent rerun / interrupted save: matching closed item in live and .done.md deduplicates", async (t) => {
    const files = {
      "LEDGER-x.md": "- [x] 1. first — extra\n  > new hint\n- [ ] 2. second\n",
      "LEDGER-x.done.md": "- [x] 1. first\n  > old hint\n",
    };
    const r = await RUN(t, [...f, "note", "1", "more"], files);
    if (!r) return;
    assert.equal(r.ts.exit, 0);
    assert.equal(
      writeOf(r.ts, "LEDGER-x.md"),
      "Done: LEDGER-x.done.md | Log: LEDGER-x.log\n- [ ] 2. second\n",
    );
    assert.equal(
      writeOf(r.ts, "LEDGER-x.done.md"),
      "- [x] 1. first — extra — more\n  > new hint\n",
    );
  });

  test("colliding ID with different text: mark/defer close live (prefer_live), note prefers open live, ambiguous if both closed", async (t) => {
    const filesOpen = {
      "LEDGER-x.md": "- [ ] 1. brand new task\n- [ ] V. verify\n",
      "LEDGER-x.done.md": "- [x] 1. older task\n",
    };
    const rNote = await RUN(t, [...f, "note", "1", "wip"], filesOpen);
    if (!rNote) return;
    assert.equal(rNote.ts.exit, 0);
    assert.equal(writeOf(rNote.ts, "LEDGER-x.md"), "- [ ] 1. brand new task — wip\n- [ ] V. verify\n");

    const rMark = await RUN(t, [...f, "mark", "1"], filesOpen);
    if (!rMark) return;
    assert.equal(rMark.ts.exit, 0);
    assert.equal(writeOf(rMark.ts, "LEDGER-x.done.md"), "- [x] 1. older task\n- [x] 1. brand new task\n");

    const filesBothClosed = {
      "LEDGER-x.md": "- [x] 1. brand new task\n",
      "LEDGER-x.done.md": "- [x] 1. older task\n",
    };
    const rAmb = await RUN(t, [...f, "note", "1", "n"], filesBothClosed);
    if (!rAmb) return;
    assert.equal(rAmb.ts.exit, 1);
    assert.match(nl(rAmb.ts.stderr), /^ledger: item 1 is ambiguous/);
  });

  test("duplicate within .done.md alone refuses as ambiguous", async (t) => {
    const files = {
      "LEDGER-x.md": "- [ ] 2. open\n",
      "LEDGER-x.done.md": "- [x] 1. a\n- [x] 1. b\n",
    };
    const r = await RUN(t, [...f, "note", "1", "x"], files);
    if (!r) return;
    assert.equal(r.ts.exit, 1);
    assert.equal(nl(r.ts.stderr), "ledger: item 1 is ambiguous in LEDGER-x.done.md (lines 1, 2)\n");
  });

  test("symlink or directory .done.md is refused", { skip: WIN }, async (t) => {
    const rLink = await sideBySide(t, {
      setup: (d) => {
        fs.writeFileSync(path.join(d, "LEDGER-x.md"), SHORT_LEDGER);
        fs.writeFileSync(path.join(d, "other.md"), "- [x] 2. x\n");
        fs.symlinkSync("other.md", path.join(d, "LEDGER-x.done.md"));
      },
      argv: () => ["-f", "LEDGER-x.md", "status"],
    });
    if (!rLink) return;
    assert.equal(rLink.py.exit, 1);
    assert.match(rLink.py.stderr, /^ledger: done file is not a regular file: LEDGER-x\.done\.md\n$/);
    assert.deepEqual(rLink.ts, rLink.py);

    const rDir = await sideBySide(t, {
      setup: (d) => {
        fs.writeFileSync(path.join(d, "LEDGER-x.md"), SHORT_LEDGER);
        fs.mkdirSync(path.join(d, "LEDGER-x.done.md"));
      },
      argv: () => ["-f", "LEDGER-x.md", "status"],
    });
    if (!rDir) return;
    assert.equal(rDir.py.exit, 1);
    assert.deepEqual(rDir.ts, rDir.py);
  });

  test("CRLF preserved in live and .done.md, and appending when .done.md lacks final EOL", async (t) => {
    const r1 = await RUN(t, [...f, "mark", "1"], L("# L\r\n\r\n- [ ] 1. a\r\n- [ ] V. v\r\n"));
    if (!r1) return;
    assert.equal(writeOf(r1.ts, "LEDGER-x.md"), "# L\r\nDone: LEDGER-x.done.md | Log: LEDGER-x.log\r\n\r\n- [ ] V. v\r\n");
    assert.equal(writeOf(r1.ts, "LEDGER-x.done.md"), "- [x] 1. a\r\n");

    const r2 = await RUN(t, [...f, "mark", "2"], {
      "LEDGER-x.md": "- [ ] 2. b\r\n",
      "LEDGER-x.done.md": "- [x] 1. a\r\n- [x] 0. zero",
    });
    if (!r2) return;
    assert.equal(writeOf(r2.ts, "LEDGER-x.done.md"), "- [x] 1. a\r\n- [x] 0. zero\r\n- [x] 2. b\r\n");
  });
});

