// Live parity of the TypeScript session binder (ledger-bind.ts `main`) with core/scripts/ledger_bind.py: the same stdin JSON, env and file tree through both, compared on
// stdout, stderr, exit code and the files written (the marker bytes included). Also `ledger_cli_targets` (the shlex twin) against Python on a corpus of command lines.
// Flag sets: `-X utf8 -E -s` and `-I`. Paths in payloads are relative to the cwd (each side has its own sandbox root).
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { runChildSync } from "./_childrun.ts";
import { describe, test } from "node:test";
import { ledgerCliTargets, main, toolFailed } from "../ledger-bind.ts";
import { shlexSplit } from "../pyshlex.ts";
import { mulberry32 } from "./_prng.ts";
import { needPython, runLive, type VolatileField } from "./_parity.ts";
import type { RecordRoots } from "../paritykit.ts";

const SCRIPT = path.resolve(import.meta.dirname, "..", "..", "..", "core", "scripts", "ledger_bind.py");
const SCRIPTS_DIR = path.dirname(SCRIPT);
const FLAGS = [["-X", "utf8", "-E", "-s"], ["-I"]];
const VOLATILE: VolatileField[] = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "..", "parity", "ledger_bind", "parity-volatile.json"), "utf8")).map(
  (v: { field: string; pattern: string; reason: string }) => ({ name: v.field, pattern: new RegExp(v.pattern), reason: v.reason }),
);

const LED = ".workflow/LEDGER-a.md";
const SID = "sess-1";
const MARKER = `../tmp/fable-orch-model-${SID}.json`;
const BASE = "- [ ] 1. first\n- [ ] V. verify\n";
const M0 = { [MARKER]: JSON.stringify({ started: 1, other: [1, 2.5, null, true, "é"] }) };
const payload = (o: Record<string, unknown>): string => JSON.stringify({ session_id: SID, tool_name: "Write", tool_input: { file_path: LED }, ...o });
const bash = (command: string, extra: Record<string, unknown> = {}): string => payload({ tool_name: "Bash", tool_input: { command }, cwd: ".", ...extra });

interface Case {
  name: string;
  stdin: string;
  files?: Record<string, string>;
  env?: Record<string, string>;
  setup?: (roots: RecordRoots) => void;
}
const link = (target: string, at: string, type?: "dir" | "file"): ((r: RecordRoots) => void) => (r) => {
  fs.mkdirSync(path.dirname(path.join(r.cwd, at)), { recursive: true });
  fs.symlinkSync(target, path.join(r.cwd, at), type);
};
const PLUGIN = { FABLE_ORCH_SESSION_BINDING: "1" };

const CASES: Case[] = [
  { name: "empty stdin", stdin: "" },
  { name: "malformed", stdin: "{" },
  { name: "json list", stdin: "[]" },
  { name: "plain mode", stdin: payload({}), files: { [LED]: BASE, ...M0 }, env: { FABLE_ORCH_MODE: "PLAIN" } },
  { name: "binds a Write", stdin: payload({}), files: { [LED]: BASE, ...M0 } },
  { name: "binds an Edit", stdin: payload({ tool_name: "Edit" }), files: { [LED]: BASE, ...M0 } },
  { name: "binds a MultiEdit", stdin: payload({ tool_name: "MultiEdit" }), files: { [LED]: BASE, ...M0 } },
  { name: "Read does not bind", stdin: payload({ tool_name: "Read" }), files: { [LED]: BASE, ...M0 } },
  { name: "tool_name number", stdin: payload({ tool_name: 5 }), files: { [LED]: BASE, ...M0 } },
  { name: "no tool_name", stdin: JSON.stringify({ session_id: SID, tool_input: { file_path: LED } }), files: { [LED]: BASE, ...M0 } },
  { name: "failed: success false", stdin: payload({ tool_response: { success: false } }), files: { [LED]: BASE, ...M0 } },
  { name: "failed: success 0", stdin: payload({ tool_response: { success: 0 } }), files: { [LED]: BASE, ...M0 } },
  { name: "failed: is_error", stdin: payload({ tool_response: { is_error: true } }), files: { [LED]: BASE, ...M0 } },
  { name: "failed: error text", stdin: payload({ tool_response: { error: "x" } }), files: { [LED]: BASE, ...M0 } },
  { name: "failed: error empty", stdin: payload({ tool_response: { error: "" } }), files: { [LED]: BASE, ...M0 } },
  { name: "failed: string error", stdin: payload({ tool_response: "  Error: boom" }), files: { [LED]: BASE, ...M0 } },
  { name: "ok: string fine", stdin: payload({ tool_response: "wrote it" }), files: { [LED]: BASE, ...M0 } },
  { name: "ok: response list", stdin: payload({ tool_response: [1] }), files: { [LED]: BASE, ...M0 } },
  { name: "subagent", stdin: payload({ agent_id: "a1" }), files: { [LED]: BASE, ...M0 } },
  { name: "agent_id empty", stdin: payload({ agent_id: "" }), files: { [LED]: BASE, ...M0 } },
  { name: "agent_id zero", stdin: payload({ agent_id: 0 }), files: { [LED]: BASE, ...M0 } },
  { name: "no session", stdin: payload({ session_id: null }), files: { [LED]: BASE, ...M0 } },
  { name: "session empty", stdin: payload({ session_id: "" }), files: { [LED]: BASE, ...M0 } },
  { name: "session odd chars", stdin: payload({ session_id: "a b/c-d_e" }), files: { [LED]: BASE, "../tmp/fable-orch-model-abc-d_e.json": "{}" } },
  { name: "session non-ascii alnum", stdin: payload({ session_id: "é٣x" }), files: { [LED]: BASE, "../tmp/fable-orch-model-é٣x.json": "{}" } },
  { name: "session number", stdin: payload({ session_id: 42 }), files: { [LED]: BASE, "../tmp/fable-orch-model-42.json": "{}" } },
  { name: "session only punctuation", stdin: payload({ session_id: "///" }), files: { [LED]: BASE, "../tmp/fable-orch-model-.json": "{}" } },
  { name: "no marker, manual install", stdin: payload({}), files: { [LED]: BASE } },
  { name: "no marker, plugin root", stdin: payload({}), files: { [LED]: BASE }, env: { CLAUDE_PLUGIN_ROOT: "/p" } },
  { name: "no marker, plugin root blank", stdin: payload({}), files: { [LED]: BASE }, env: { CLAUDE_PLUGIN_ROOT: "  " } },
  { name: "no marker, session binding", stdin: payload({}), files: { [LED]: BASE }, env: PLUGIN },
  { name: "no marker, session binding other value", stdin: payload({}), files: { [LED]: BASE }, env: { FABLE_ORCH_SESSION_BINDING: "0" } },
  { name: "no marker, session binding padded", stdin: payload({}), files: { [LED]: BASE }, env: { FABLE_ORCH_SESSION_BINDING: " 1 " } },
  { name: "recreate: marker is a directory", stdin: payload({}), files: { [LED]: BASE, [`${MARKER}/x`]: "1" }, env: PLUGIN },
  { name: "tool_input missing", stdin: JSON.stringify({ session_id: SID, tool_name: "Write" }), files: { [LED]: BASE, ...M0 } },
  { name: "tool_input list", stdin: payload({ tool_input: [] }), files: { [LED]: BASE, ...M0 } },
  { name: "file_path missing", stdin: payload({ tool_input: {} }), files: { [LED]: BASE, ...M0 } },
  { name: "file_path empty", stdin: payload({ tool_input: { file_path: "" } }), files: { [LED]: BASE, ...M0 } },
  { name: "file_path number", stdin: payload({ tool_input: { file_path: 1 } }), files: { [LED]: BASE, ...M0 } },
  { name: "file never created", stdin: payload({}), files: { ...M0 } },
  { name: "file is a directory", stdin: payload({}), files: { [`${LED}/x`]: "1", ...M0 } },
  { name: "not a ledger name", stdin: payload({ tool_input: { file_path: ".workflow/notes.md" } }), files: { ".workflow/notes.md": BASE, ...M0 } },
  { name: "archive name", stdin: payload({ tool_input: { file_path: ".workflow/LEDGER-a-archive.md" } }), files: { ".workflow/LEDGER-a-archive.md": BASE, ...M0 } },
  { name: "done.md name", stdin: payload({ tool_input: { file_path: ".workflow/LEDGER-a.done.md" } }), files: { ".workflow/LEDGER-a.done.md": BASE, ...M0 } },
  { name: "ledger.md bare", stdin: payload({ tool_input: { file_path: ".workflow/LEDGER.md" } }), files: { ".workflow/LEDGER.md": BASE, ...M0 } },
  { name: "ledger lower case name", stdin: payload({ tool_input: { file_path: ".workflow/ledger_x.md" } }), files: { ".workflow/ledger_x.md": BASE, ...M0 } },
  { name: "ledger name not a segment", stdin: payload({ tool_input: { file_path: ".workflow/LEDGERx.md" } }), files: { ".workflow/LEDGERx.md": BASE, ...M0 } },
  { name: "not in .workflow", stdin: payload({ tool_input: { file_path: "LEDGER-a.md" } }), files: { "LEDGER-a.md": BASE, ...M0 } },
  { name: ".Workflow case-insensitive", stdin: payload({ tool_input: { file_path: ".Workflow/LEDGER-a.md" } }), files: { ".Workflow/LEDGER-a.md": BASE, ...M0 } },
  { name: "nested dir, parent is .workflow", stdin: payload({ tool_input: { file_path: "x/.workflow/LEDGER-a.md" } }), files: { "x/.workflow/LEDGER-a.md": BASE, ...M0 } },
  { name: "dotdot path", stdin: payload({ tool_input: { file_path: "x/../.workflow/LEDGER-a.md" } }), files: { [LED]: BASE, ...M0 } },
  { name: "trailing slash", stdin: payload({ tool_input: { file_path: `${LED}/` } }), files: { [LED]: BASE, ...M0 } },
  { name: "marker keeps other keys and order", stdin: payload({}), files: { [LED]: BASE, [MARKER]: '{"z": 1, "ledger": "old", "a": {"b": [1, 2]}}' } },
  { name: "marker with non-ascii", stdin: payload({ tool_input: { file_path: ".workflow/LEDGER-ä日😀.md" } }), files: { ".workflow/LEDGER-ä日😀.md": BASE, [MARKER]: '{"n": "ü"}' } },
  { name: "marker with big int and float", stdin: payload({}), files: { [LED]: BASE, [MARKER]: '{"n": 123456789012345678901234567890, "f": 1e22, "g": 0.1, "h": -0.0, "i": 1E5, "j": 12345678901234567890.5}' } },
  { name: "marker float forms", stdin: payload({}), files: { [LED]: BASE, [MARKER]: '{"a": 1e16, "b": 1e-5, "c": 123456789.123456789, "d": 1e400, "e": 5e-324, "f": 0.0001, "g": 100.0}' } },
  { name: "marker nan and infinity", stdin: payload({}), files: { [LED]: BASE, [MARKER]: '{"a": NaN, "b": Infinity, "c": -Infinity}' } },
  { name: "marker escapes", stdin: payload({}), files: { [LED]: BASE, [MARKER]: '{"a": "\\u0000\\ud83d\\ude00\\n\\t\\"\\\\/", "b": "\\ud800"}' } },
  { name: "marker invalid json", stdin: payload({}), files: { [LED]: BASE, [MARKER]: "{oops" } },
  { name: "marker a list", stdin: payload({}), files: { [LED]: BASE, [MARKER]: "[1, 2]" } },
  { name: "marker empty", stdin: payload({}), files: { [LED]: BASE, [MARKER]: "" } },
  { name: "marker duplicate keys", stdin: payload({}), files: { [LED]: BASE, [MARKER]: '{"a": 1, "b": 2, "a": 3}' } },
  { name: "marker deep", stdin: payload({}), files: { [LED]: BASE, [MARKER]: `{"d": ${"[".repeat(300)}${"]".repeat(300)}}` } },
  { name: "marker too deep", stdin: payload({}), files: { [LED]: BASE, [MARKER]: `{"d": ${"[".repeat(5000)}${"]".repeat(5000)}}` } },
  { name: "marker huge int", stdin: payload({}), files: { [LED]: BASE, [MARKER]: `{"d": 1${"0".repeat(5000)}}` } },
  { name: "marker with bom", stdin: payload({}), files: { [LED]: BASE, [MARKER]: `﻿{"a": 1}` } },
  { name: "recreate marker", stdin: payload({}), files: { [LED]: BASE }, env: PLUGIN },
  { name: "recreate drops nothing to drop", stdin: payload({ tool_input: { file_path: ".workflow/LEDGER-ä.md" } }), files: { ".workflow/LEDGER-ä.md": BASE }, env: { CLAUDE_PLUGIN_ROOT: "/x" } },
  { name: "dir symlinked .workflow", stdin: payload({ tool_input: { file_path: "wf/LEDGER-a.md" } }), files: { "real/LEDGER-a.md": BASE, ...M0 }, setup: link("real", "wf", "dir") },
  { name: "symlinked ledger to a ledger", stdin: payload({ tool_input: { file_path: ".workflow/LEDGER-l.md" } }), files: { [LED]: BASE, ...M0 }, setup: link("LEDGER-a.md", ".workflow/LEDGER-l.md", "file") },
  { name: "symlinked ledger to other name", stdin: payload({ tool_input: { file_path: ".workflow/LEDGER-l.md" } }), files: { "d/plain.txt": BASE, ...M0 }, setup: link("../d/plain.txt", ".workflow/LEDGER-l.md", "file") },
  { name: "symlink to .workflow dir", stdin: payload({ tool_input: { file_path: "wf/LEDGER-a.md" } }), files: { [LED]: BASE, ...M0 }, setup: link(".workflow", "wf", "dir") },
  { name: "dangling symlink", stdin: payload({}), files: { ...M0 }, setup: link("nowhere", LED, "file") },
  { name: "symlink loop", stdin: payload({}), files: { ...M0 }, setup: (r) => { link("LEDGER-b.md", LED, "file")(r); link("LEDGER-a.md", ".workflow/LEDGER-b.md", "file")(r); } },
  { name: "marker is a symlink", stdin: payload({}), files: { [LED]: BASE, "../tmp/real.json": "{}" }, setup: (r) => fs.symlinkSync(path.join(r.tmp, "real.json"), path.join(r.tmp, `fable-orch-model-${SID}.json`)) },
  { name: "lone high surrogate in file_path (realpath raises: no bind), a U+FFFD-named ledger exists", stdin: payload({ tool_input: { file_path: ".workflow/LEDGER-\ud800.md" } }), files: { ".workflow/LEDGER-\ufffd.md": BASE, ...M0 } },
  { name: "lone low surrogate U+DC00 in file_path", stdin: payload({ tool_input: { file_path: ".workflow/LEDGER-\udc00.md" } }), files: { ".workflow/LEDGER-\ufffd.md": BASE, ...M0 } },
  { name: "U+DC80 in file_path (a surrogateescape byte)", stdin: payload({ tool_input: { file_path: ".workflow/LEDGER-\udc80.md" } }), files: { ".workflow/LEDGER-\ufffd.md": BASE, ...M0 } },
  { name: "surrogate pair in file_path binds", stdin: payload({ tool_input: { file_path: ".workflow/LEDGER-😀.md" } }), files: { ".workflow/LEDGER-😀.md": BASE, ...M0 } },
  { name: "lone surrogate in a ledger -f path", stdin: bash("ledger -f .workflow/LEDGER-\ud800.md mark 1"), files: { ".workflow/LEDGER-\ufffd.md": BASE, ...M0 } },
  { name: "lone surrogate in the Bash cwd", stdin: bash("ledger -f LEDGER-a.md mark 1", { cwd: ".workflow\ud800" }), files: { ".workflow\ufffd/LEDGER-a.md": BASE, ...M0 } },
  { name: "lone surrogate in session_id (dropped from the marker name)", stdin: payload({ session_id: "s\ud800x" }), files: { [LED]: BASE, "../tmp/fable-orch-model-sx.json": "{}" } },
  { name: "nul in path", stdin: payload({ tool_input: { file_path: `${LED}\u0000x` } }), files: { [LED]: BASE, ...M0 } },
  { name: "TMPDIR unusable", stdin: payload({}), files: { [LED]: BASE }, env: { TMPDIR: "/nonexistent-dir-xyz/none" } },
  // Bash: ledger -f PATH <write>
  { name: "bash: ledger -f mark", stdin: bash(`ledger -f ${LED} mark 1`), files: { [LED]: BASE, ...M0 } },
  { name: "bash: --file", stdin: bash(`ledger --file ${LED} add "x"`), files: { [LED]: BASE, ...M0 } },
  { name: "bash: --file=", stdin: bash(`ledger --file=${LED} note x`), files: { [LED]: BASE, ...M0 } },
  { name: "bash: -fPATH", stdin: bash(`ledger -f${LED} defer 1 why`), files: { [LED]: BASE, ...M0 } },
  { name: "bash: flag after command", stdin: bash(`ledger mark 1 -f ${LED}`), files: { [LED]: BASE, ...M0 } },
  { name: "bash: status never binds", stdin: bash(`ledger -f ${LED} status`), files: { [LED]: BASE, ...M0 } },
  { name: "bash: bare call", stdin: bash("ledger mark 1"), files: { [LED]: BASE, ...M0 } },
  { name: "bash: no ledger word", stdin: bash("echo hi"), files: { [LED]: BASE, ...M0 } },
  { name: "bash: command number", stdin: payload({ tool_name: "Bash", tool_input: { command: 5 }, cwd: "." }), files: { [LED]: BASE, ...M0 } },
  { name: "bash: last target wins", stdin: bash(`ledger -f .workflow/LEDGER-b.md mark 1 && ledger -f ${LED} mark 2`), files: { [LED]: BASE, ".workflow/LEDGER-b.md": BASE, ...M0 } },
  { name: "bash: bin/ledger.py", stdin: bash(`python3 core/bin/ledger.py -f ${LED} mark 1`), files: { [LED]: BASE, ...M0 } },
  { name: "bash: quoted path with spaces", stdin: bash(`ledger -f '.workflow/LEDGER-a b.md' mark 1`), files: { ".workflow/LEDGER-a b.md": BASE, ...M0 } },
  { name: "bash: double-quoted escape", stdin: bash(`ledger -f ".workflow/LEDGER-a\\"b.md" mark 1`), files: { '.workflow/LEDGER-a"b.md': BASE, ...M0 } },
  { name: "bash: unbalanced quote", stdin: bash(`ledger -f '${LED} mark 1`), files: { [LED]: BASE, ...M0 } },
  { name: "bash: newline separated", stdin: bash(`cd x\nledger -f ${LED} mark 1\n`), files: { [LED]: BASE, ...M0 } },
  { name: "bash: no cwd", stdin: payload({ tool_name: "Bash", tool_input: { command: `ledger -f ${LED} mark 1` } }), files: { [LED]: BASE, ...M0 } },
  { name: "bash: cwd empty", stdin: bash(`ledger -f ${LED} mark 1`, { cwd: "" }), files: { [LED]: BASE, ...M0 } },
  { name: "bash: cwd number", stdin: bash(`ledger -f ${LED} mark 1`, { cwd: 3 }), files: { [LED]: BASE, ...M0 } },
  { name: "bash: cwd subdir", stdin: bash(`ledger -f LEDGER-a.md mark 1`, { cwd: ".workflow" }), files: { [LED]: BASE, ...M0 } },
  { name: "bash: home path", stdin: bash(`ledger -f ~/.workflow/LEDGER-h.md mark 1`), files: { "../home/.workflow/LEDGER-h.md": BASE, ...M0 } },
  { name: "bash: tilde user", stdin: bash(`ledger -f ~nosuchuserxyz/x mark 1`), files: { ...M0 } },
  { name: "bash: comment", stdin: bash(`ledger -f ${LED} mark 1 # -f other`), files: { [LED]: BASE, ...M0 } },
  { name: "bash: backslash continued", stdin: bash(`ledger \\\n -f ${LED} mark 1`), files: { [LED]: BASE, ...M0 } },
  { name: "bash: failed call", stdin: bash(`ledger -f ${LED} mark 1`, { tool_response: { is_error: true } }), files: { [LED]: BASE, ...M0 } },
  { name: "bash: recreate", stdin: bash(`ledger -f ${LED} mark 1`), files: { [LED]: BASE }, env: PLUGIN },
];

// Windows forbids a double quote in a file name (the fixture cannot create it). A CPython that checks the JSON nesting by stack size (3.14+; Windows CPython 3.13 too) answers a
// too deep document by the stack, not by the count the port models: parity exception 1, skipped by stackBasedJson as in ledger.parity.test.ts.
const WIN_SKIPS: Record<string, string> = {
  "bash: double-quoted escape": "Windows forbids a double quote in a file name: the fixture cannot create it",
};
const STACK_JSON = "CPython checks the JSON nesting by stack size, not by a fixed count: known parity exception 1 (the port models the 3.13 count)";
/** True when the host Python checks the JSON nesting by stack size: 3.14 or newer, or Windows CPython (measured: 3.13.17 on Windows loads a marker 5000 levels deep). */
const stackBasedJson = (py: { executable: string }): boolean => {
  if (process.platform === "win32") return true;
  const r = runChildSync(py.executable, ["-I", "-c", "import sys;print(sys.version_info[:2] >= (3, 14))"], { encoding: "utf8" });
  return r.stdout.trim() === "True";
};
describe("ledger_bind.py parity", () => {
  for (const c of CASES) {
    test(c.name, { skip: process.platform === "win32" ? WIN_SKIPS[c.name] ?? false : false }, async (t) => {
      const py = await needPython(t);
      if (!py) return;
      if (c.name === "marker too deep" && stackBasedJson(py)) return t.skip(process.platform === "win32" ? `${STACK_JSON}; pinned by "marker too deep: parity exception 1 on Windows"` : STACK_JSON);
      const results = await runLive(py, { python: { script: SCRIPT }, main, stdin: c.stdin, files: c.files ?? {}, env: c.env ?? {}, setup: c.setup, flagSets: FLAGS, volatile: VOLATILE, clock: 1_700_000_000_000 });
      for (const r of results) assert.equal(r.comparison.equal, true, `${r.flags.join(" ")}: ${JSON.stringify(r.comparison.diffs)}`);
    });
  }
});

const writtenTexts = (o: { writes: Map<string, Buffer> }): string[] => [...o.writes.values()].map((b) => b.toString("utf8"));

// Parity exception 1 on Windows, pinned: Windows CPython reads the 5000 levels of the marker (the port stops at its modelled 3000), so Python holds a dict whose json.dump
// then fails with RecursionError. Python's main catches it and exits 0 with nothing on stdout (CI run 48622996623: exit 0), so the exit code does not show it: the files do.
// Python leaves only a partial temp file (os.replace never ran, the marker stays as it was); the port starts from an empty marker and binds (the marker's other keys are dropped).
test("marker too deep: parity exception 1 on Windows", { skip: process.platform !== "win32" && "Windows only: the other hosts compare the count in the table above" }, async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const c = CASES.find((x) => x.name === "marker too deep")!;
  const results = await runLive(py, { python: { script: SCRIPT }, main, stdin: c.stdin, files: c.files ?? {}, flagSets: [FLAGS[1]!], volatile: VOLATILE, clock: 1_700_000_000_000 });
  const markerName = `fable-orch-model-${SID}.json`;
  for (const r of results) {
    assert.equal(r.python.exit, 0, "Python: the RecursionError is caught, exit 0 (fails open)");
    assert.equal(r.ts.exit, 0, "port: binds, exit 0");
    assert.equal([...r.python.writes.keys()].some((k) => k.endsWith(markerName)), false, "Python: the marker is not replaced");
    assert.equal(writtenTexts(r.python).some((x) => x.includes(`"ledger"`)), false, "Python: no ledger in what it left behind");
    assert.equal([...r.python.writes.keys()].length > 0, true, "Python: a partial temp file is left");
    assert.equal(
      [...r.ts.writes.entries()].some(([k, b]) => k.endsWith(markerName) && b.toString("utf8").includes(`"ledger"`) && !b.toString("utf8").includes(`"d"`)),
      true,
      "port: the marker is rewritten with the ledger only (the deep key is dropped)",
    );
    assert.equal(r.comparison.equal, false, "the exception is a real difference");
  }
});

const COMMANDS = [
  "ledger -f a.md mark 1",
  "ledger mark 1 -f a.md",
  "ledger --file a.md add x",
  "ledger --file=a.md note x",
  "ledger -fa.md defer 1 w",
  "ledger -f a.md status",
  "ledger status -f a.md",
  "ledger -f a.md",
  "ledger -f",
  "ledger mark -f",
  "ledger -f a.md mark 1 ; ledger -f b.md add y",
  "ledger -f a.md mark 1;ledger -f b.md add y",
  "ledger -f a.md mark 1&&ledger -f b.md add y",
  "ledger -f a.md mark 1||ledger -f b.md add y",
  "ledger -f a.md mark 1|cat",
  "(ledger -f a.md mark 1)",
  "ledger -f a.md mark 1 &",
  "ledger -f a.md mark 1 & ledger -f b.md note z",
  "ledger -f 'a b.md' mark 1",
  'ledger -f "a b.md" mark 1',
  'ledger -f "a\\"b.md" mark 1',
  'ledger -f "a\\\\b.md" mark 1',
  'ledger -f "a\\qb.md" mark 1',
  "ledger -f a\\ b.md mark 1",
  "ledger -f a\\",
  "ledger -f 'unterminated mark",
  'ledger -f "unterminated mark',
  "ledger -f C:\\Users\\x\\LEDGER-a.md mark 1",
  "ledger -f 'C:\\Users\\x\\LEDGER-a.md' mark 1",
  '"C:\\tools\\ledger.py" -f a.md mark 1',
  "bin/ledger -f a.md mark 1",
  "/usr/local/bin/ledger.py -f a.md mark 1",
  "python ledger.py -f a.md mark 1",
  "xledger -f a.md mark 1",
  "ledger.pyc -f a.md mark 1",
  "ledger -f a.md mark 1 # comment ledger -f b.md add",
  "ledger -f a.md#x mark 1",
  "ledger #c\n -f a.md mark 1",
  "echo ledger\nledger -f a.md mark 1",
  "ledger\n-f a.md mark 1",
  "ledger -f a.md mark\t1",
  "ledger  -f  a.md  mark  1",
  "ledger -f '' mark 1",
  "ledger -f \"\" mark 1",
  "ledger --file= mark 1",
  "ledger -f= mark 1",
  "ledger --file=a.md --file=b.md mark 1",
  "ledger -f a.md -f b.md mark 1",
  "ledger -x -f a.md mark 1",
  "ledger -- -f a.md mark 1",
  "ledger mark mark -f a.md",
  "ledger add -f a.md",
  "ledger note -fa.md",
  "ledger -f a.md ADD 1",
  "ledger -f a.md mark 1 2>&1",
  "ledger -f a.md mark 1 >out.txt",
  "ledger -f a.md mark 1 2>/dev/null; ledger -f b.md defer 2 r",
  "ledger -f ~/a.md mark 1",
  "ledger -f $HOME/a.md mark 1",
  "ledger -f ${X}/a.md mark 1",
  "ledger -f `pwd`/a.md mark 1",
  "ledger -f $(pwd)/a.md mark 1",
  "ledger -f a.md mark 1 ;;",
  "ledger -f a.md mark 1 &&& ledger",
  "ledger -f a.md mark 1 ) ( ledger -f b.md note q",
  "ledger -f ä日😀.md mark 1",
  "ledger -f ßé.md mark 1",
  "ledger -f ÿ.md mark 1",
  "ledger -f ×.md mark 1",
  "ledger -f ​.md mark 1",
  "ledger\u00a0-f a.md mark 1",
  "ledger\u2003-f a.md mark 1",
  "ledger -f a.md mark 1\r\nledger -f b.md add 2",
  "ledger\r-f a.md mark 1",
  "ledger -f a.md mark 'x'y\"z\"",
  "ledger -f a.md mark ''",
  "ledger -f a.md mark \"\"''",
  "ledger -f a.md mark \\#x",
  "ledger -f a.md mark 'a'\\''b'",
  "ledger -f a.md mark \"a\\$b\"",
  "ledger -f a.md mark \"a\\`b\"",
  "ledger -f a.md mark \"a\\\nb\"",
  "ledger -f a.md mark a\\\nb",
  "ledger -f a.md mark ;&|()",
  "ledger -f a.md mark a;b&c|d(e)f",
  "ledger -f a.md mark a&&b||c",
  "ledger -f a.md mark ;;;&&|||",
  "ledger -f a.md mark &&&&&",
  "ledger -f a.md mark ||&",
  "ledger -f a.md mark <(x)",
  "ledger -f a.md mark $((1+2))",
  "ledger -f a.md mark a=b",
  "ledger -f=a.md mark 1",
  "LEDGER -f a.md mark 1",
  "ledger -f a.md mark 1 ledger -f b.md add 2",
  "ledger ledger -f a.md mark 1",
  "ledger -f ledger mark 1",
  "ledger mark -f ledger",
  "ledger -f a.md ledger mark 1",
  "ledger -f a.md -- mark 1",
  "ledger -f a.md '' mark 1",
  "ledger '' -f a.md mark 1",
  "ledger -f a.md 'mark' 1",
  "ledger -f a.md \"mark\" 1",
  "ledger -f a.md ma'r'k 1",
  "ledger -f a.md m\\ark 1",
  "ledger --filea.md mark 1",
  "ledger --f a.md mark 1",
  "ledger -file a.md mark 1",
  "ledger -f -f a.md mark 1",
  "ledger -f --file mark 1",
  "ledger mark -f a.md -f",
  "ledger mark 1 --file",
  "ledger -f a.md mark 1 # ' unbalanced in comment",
  "ledger -f a.md mark 1 #",
  "ledger -f a.md mark 1#",
  "#ledger -f a.md mark 1",
  "ledger -f a.md\\ mark 1",
  "\\ledger -f a.md mark 1",
  "led'ger' -f a.md mark 1",
  "l\"edger\" -f a.md mark 1",
  "'ledger' -f a.md mark 1",
  "\"ledger\" -f a.md mark 1",
  "\"bin/ledger\" -f a.md mark 1",
  "'/opt/my tools/ledger' -f a.md mark 1",
  "ledger -f a.md mark 1 `ledger -f b.md add 2`",
  "x=ledger; $x -f a.md mark 1",
  "ledger -f a.md mark 1\\",
  "ledger -f a.md mark \"1\\",
  "ledger -f a.md mark '1\\'",
  "ledger -f 'a.md mark 1",
  "ledger -f a.md mark 1'",
  "ledger -f a.md mark 1\"",
  "ledger\t-f\ta.md\tmark\t1",
  "ledger\u000b-f a.md mark 1",
  "ledger\f-f a.md mark 1",
  "ledger\u001c-f a.md mark 1",
  "ledger\u0085-f a.md mark 1",
  "ledger\u2028-f a.md mark 1",
  "ledger -f a\u0000.md mark 1",
  "ledger -f a.md mark \u00e9\u00e8",
];

describe("ledger_cli_targets / shlex parity", () => {
  const CODE = [
    "import sys, json",
    "sys.path.insert(0, sys.argv[1])",
    "import ledger_bind",
    "cmds = json.load(sys.stdin)",
    "out = []",
    "for c in cmds:",
    "    row = []",
    "    for w in (False, True):",
    "        try:",
    "            row.append(ledger_bind.ledger_cli_targets(c, windows=w))",
    "        except BaseException as e:",
    "            row.append('EXC ' + type(e).__name__)",
    "    out.append(row)",
    "sys.stdout.write(json.dumps(out))",
  ].join("\n");
  test("a corpus of command lines, POSIX and Windows lexers", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const r = runChildSync(py.executable, ["-I", "-c", CODE, SCRIPTS_DIR], { input: JSON.stringify(COMMANDS), encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const expected = JSON.parse(r.stdout) as unknown[][];
    const bad: string[] = [];
    COMMANDS.forEach((c, i) => {
      for (const [k, w] of [[0, false], [1, true]] as const) {
        let got: unknown;
        try {
          got = ledgerCliTargets(c, w);
        } catch (e) {
          got = `EXC ${(e as Error).name}`;
        }
        if (JSON.stringify(got) !== JSON.stringify(expected[i]![k])) bad.push(`${JSON.stringify(c)} windows=${w}: py ${JSON.stringify(expected[i]![k])} ts ${JSON.stringify(got)}`);
      }
    });
    assert.deepEqual(bad, []);
  });
  test("shlex tokens agree with Python's (the raw token list)", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const code = [
      "import sys, json, shlex",
      "out = []",
      "for c in json.load(sys.stdin):",
      "    row = []",
      "    for esc in ('\\\\', ''):",
      "        try:",
      "            lex = shlex.shlex(c.replace('\\n', ' ; '), posix=True, punctuation_chars=';&|()')",
      "            lex.whitespace_split = True",
      "            lex.escape = esc",
      "            row.append(list(lex))",
      "        except ValueError as e:",
      "            row.append('ValueError ' + str(e))",
      "    out.append(row)",
      "sys.stdout.write(json.dumps(out))",
    ].join("\n");
    const r = runChildSync(py.executable, ["-I", "-c", code], { input: JSON.stringify(COMMANDS), encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const expected = JSON.parse(r.stdout) as unknown[][];
    const bad: string[] = [];
    COMMANDS.forEach((c, i) => {
      [["\\", 0], ["", 1]].forEach(([esc, k]) => {
        let got: unknown;
        try {
          got = shlexSplit(c.replace(/\n/g, " ; "), esc as string);
        } catch (e) {
          got = `ValueError ${(e as Error).message}`;
        }
        if (JSON.stringify(got) !== JSON.stringify(expected[i]![k as number])) bad.push(`${JSON.stringify(c)} esc=${JSON.stringify(esc)}: py ${JSON.stringify(expected[i]![k as number])} ts ${JSON.stringify(got)}`);
      });
    });
    assert.deepEqual(bad, []);
  });
});

describe("ledger-bind.ts units", () => {
  test("toolFailed", () => {
    assert.equal(toolFailed(new Map([["success", false]])), true);
    assert.equal(toolFailed(new Map([["success", 0n]])), false);
    assert.equal(toolFailed("  ERROR x"), true);
    assert.equal(toolFailed(null), false);
  });
});

describe("generated command lines (seeded): ledger_cli_targets and the whole binder against Python", () => {
  const WORDS = ["ledger", "ledger.py", "bin/ledger", "-f", "--file", "--file=", "-fx.md", "mark", "note", "add", "defer", "status", "a.md", "'b c.md'", '"d e.md"', "x\\ y.md", "1", ";", "&&", "||", "|", "&", "(", ")", "\n", "#", "'", '"', "\\", "$HOME", "~", "~/z.md", "C:\\p\\q.md", "é.md", "\t", "  "];
  const gen = (seed: number): string => {
    const rnd = mulberry32(seed);
    const n = 2 + Math.floor(rnd() * 12);
    let out = "ledger";
    for (let i = 0; i < n; i++) out += (rnd() < 0.8 ? " " : "") + WORDS[Math.floor(rnd() * WORDS.length)]!;
    return out;
  };
  const SEEDS = 200;
  test(`${SEEDS} seeds x 25 command lines: targets, both lexers`, async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const code = [
      "import sys, json",
      "sys.path.insert(0, sys.argv[1])",
      "import ledger_bind",
      "out = []",
      "for c in json.load(sys.stdin):",
      "    row = []",
      "    for w in (False, True):",
      "        try:",
      "            row.append(ledger_bind.ledger_cli_targets(c, windows=w))",
      "        except BaseException as e:",
      "            row.append('EXC ' + type(e).__name__)",
      "    out.append(row)",
      "sys.stdout.write(json.dumps(out))",
    ].join("\n");
    const cmds: string[] = [];
    for (let seed = 1; seed <= SEEDS; seed++) for (let k = 0; k < 25; k++) cmds.push(gen(seed * 1000 + k));
    const r = runChildSync(py.executable, ["-I", "-c", code, SCRIPTS_DIR], { input: JSON.stringify(cmds), encoding: "utf8", maxBuffer: 1 << 26 });
    assert.equal(r.status, 0, r.stderr);
    const expected = JSON.parse(r.stdout) as unknown[][];
    const bad: string[] = [];
    cmds.forEach((c, i) => {
      for (const [k, w] of [[0, false], [1, true]] as const) {
        const got = ledgerCliTargets(c, w);
        if (JSON.stringify(got) !== JSON.stringify(expected[i]![k])) bad.push(`${JSON.stringify(c)} windows=${w}: py ${JSON.stringify(expected[i]![k])} ts ${JSON.stringify(got)}`);
      }
    });
    assert.deepEqual(bad.slice(0, 5), []);
    console.log(`bind generated command lines: ${cmds.length} x 2 lexers compared`);
  });
  for (let seed = 1; seed <= 30; seed++) {
    test(`whole binder, seed ${seed}`, async (t) => {
      const py = await needPython(t);
      if (!py) return;
      const rnd = mulberry32(seed + 77);
      const names = [".workflow/LEDGER-a.md", ".workflow/LEDGER-b.md", "x/.workflow/LEDGER-c.md"];
      const target = names[Math.floor(rnd() * names.length)]!;
      const cmd = `ledger ${rnd() < 0.5 ? "-f" : "--file"} ${rnd() < 0.3 ? `'${target}'` : target} ${["mark 1", "note 1 x", "add y", "status", "defer 1 w"][Math.floor(rnd() * 5)]}`;
      const stdin = rnd() < 0.5 ? bash(cmd) : payload({ tool_name: ["Write", "Edit", "Read"][Math.floor(rnd() * 3)]!, tool_input: { file_path: target }, ...(rnd() < 0.2 ? { agent_id: "z" } : {}) });
      const files: Record<string, string> = { ...Object.fromEntries(names.filter(() => rnd() < 0.7).map((n) => [n, BASE])), ...(rnd() < 0.7 ? M0 : {}) };
      const results = await runLive(py, { python: { script: SCRIPT }, main, stdin, files, env: rnd() < 0.3 ? PLUGIN : {}, flagSets: [FLAGS[0]!], volatile: VOLATILE, clock: 1_700_000_000_000 });
      for (const r of results) assert.equal(r.comparison.equal, true, `${stdin}: ${JSON.stringify(r.comparison.diffs)}`);
    });
  }
});
