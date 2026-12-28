// Live parity of the TypeScript write guard (ledger-guard-write.ts `main`) with core/scripts/ledger_guard_write.py: the same stdin JSON, env and file tree through both,
// compared on stdout, stderr, exit code and the files written (the live runner of _parity.ts). Flag sets: `-X utf8 -E -s` (the harness run) and `-I`.
// File paths in the payloads are relative to the cwd (the sandbox of each side has its own absolute root; stdout is root-mapped by the runner).
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { runChildSync } from "./_childrun.ts";
import { describe, test } from "node:test";
import { mulberry32 } from "./_prng.ts";
import { main, overLimit } from "../ledger-guard-write.ts";
import { createFileRoot, type RecordRoots } from "../paritykit.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

import { needPython, runLive, type VolatileField } from "./_parity.ts";
import { ITEM_LINE_MAX } from "../ledgerrules.ts";
const SCRIPT = path.resolve(import.meta.dirname, "..", "..", "..", "core", "scripts", "ledger_guard_write.py");
const FLAGS = [["-X", "utf8", "-E", "-s"], ["-I"]];
const VOLATILE: VolatileField[] = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "..", "parity", "ledger_guard_write", "parity-volatile.json"), "utf8")).map(
  (v: { field: string; pattern: string; reason: string }) => ({ name: v.field, pattern: new RegExp(v.pattern), reason: v.reason }),
);

const LED = ".workflow/LEDGER-a.md";
const SID = "sess-1";
const MARKER = `../tmp/fable-orch-model-${SID}.json`;
const BASE = "- [ ] 1. first\n- [ ] V. verify\n";
const LONG = "x".repeat(ITEM_LINE_MAX + 50);
const payload = (o: Record<string, unknown>): string => JSON.stringify({ session_id: SID, tool_name: "Write", ...o });
const write = (file_path: unknown, content?: unknown, extra: Record<string, unknown> = {}): string =>
  payload({ tool_input: content === undefined ? { file_path } : { file_path, content }, ...extra });
const marker = (ledger: unknown): Record<string, string> => ({ [MARKER]: JSON.stringify({ started: 1, ledger }) });

interface Case {
  name: string;
  stdin: string;
  files?: Record<string, string>;
  env?: Record<string, string>;
  setup?: (roots: RecordRoots) => void;
}

const link = (target: string, at: string, type?: "dir" | "file"): ((r: RecordRoots) => void) => (r) => {
  fs.mkdirSync(path.dirname(path.join(r.cwd, at)), { recursive: true });
  fs.symlinkSync(path.isAbsolute(target) ? target : target, path.join(r.cwd, at), type);
};

const CASES: Case[] = [
  { name: "empty stdin", stdin: "" },
  { name: "malformed json", stdin: "{not json" },
  { name: "json list", stdin: "[1,2]" },
  { name: "json string", stdin: '"x"' },
  { name: "deep nesting", stdin: "[".repeat(5000) + "]".repeat(5000) },
  { name: "plain mode", stdin: write(LED, LONG), files: { [LED]: BASE }, env: { FABLE_ORCH_MODE: " Plain " } },
  { name: "mode other", stdin: write(LED, LONG), files: { [LED]: BASE }, env: { FABLE_ORCH_MODE: "full" } },
  { name: "guard off", stdin: write(LED, LONG), files: { [LED]: BASE }, env: { LEDGER_WRITE_GUARD: " 0 " } },
  { name: "guard value 1", stdin: write(LED, LONG), files: { [LED]: BASE }, env: { LEDGER_WRITE_GUARD: "1" } },
  { name: "no tool_input", stdin: payload({}) },
  { name: "tool_input list", stdin: payload({ tool_input: [] }) },
  { name: "no file_path", stdin: payload({ tool_input: { content: "x" } }) },
  { name: "file_path empty", stdin: write("", "x") },
  { name: "file_path number", stdin: write(5, "x") },
  { name: "content number", stdin: write(LED, 5), files: { [LED]: BASE, ...marker("other.md") } },
  { name: "non-ledger name", stdin: write(".workflow/notes.md", LONG), files: { ".workflow/notes.md": BASE } },
  { name: "ledger outside .workflow", stdin: write("LEDGER-a.md", LONG), files: { "LEDGER-a.md": BASE } },
  { name: ".workflow upper case", stdin: write(".WORKFLOW/LEDGER-a.md", LONG), files: { ".WORKFLOW/LEDGER-a.md": BASE } },
  { name: "ledger name other cases", stdin: write(".workflow/ledger-a.md", LONG), files: { ".workflow/ledger-a.md": BASE } },
  { name: "ledger name not a segment", stdin: write(".workflow/LEDGERx.md", BASE), files: { ".workflow/LEDGERx.md": BASE, ...marker("x") } },
  { name: "archive name dash", stdin: write(".workflow/LEDGER-a-archive.md", BASE), files: { ".workflow/LEDGER-a-archive.md": BASE, ...marker("x") } },
  { name: "archive name underscore", stdin: write(".workflow/LEDGER_a_archive.md", BASE), files: { ".workflow/LEDGER_a_archive.md": BASE, ...marker("x") } },
  { name: "done.md name excluded", stdin: write(".workflow/LEDGER-a.done.md", LONG), files: { ".workflow/LEDGER-a.done.md": BASE, ...marker("x") } },
  { name: "done.md closed-id collision on new ledger", stdin: write(LED, "- [ ] 01. dup\n- [ ] 3. new\n- [ ] V. v\n"), files: { ".workflow/LEDGER-a.done.md": "- [x] 1. old\n- [x] 2. two\n- [x] V. done\n" } },
  { name: "done.md closed-id collision on bound ledger", stdin: write(LED, "- [ ] 2. dup\n- [ ] 4. ok\n"), files: { [LED]: BASE, ...marker(LED), ".workflow/LEDGER-a.done.md": "- [x] 2. old\n" } },
  { name: "done.md closed-id non-colliding passes", stdin: write(LED, "- [ ] 3. new\n- [ ] V. verify\n"), files: { ".workflow/LEDGER-a.done.md": "- [x] 1. old\n- [~] deferred: why — 2. two\n" } },
  { name: "done.md fenced ids ignored on both sides", stdin: write(LED, "```\n- [ ] 1. fenced\n```\n- [ ] 2. ok\n"), files: { ".workflow/LEDGER-a.done.md": "- [x] 1. old\n```\n- [x] 2. fenced\n```\n" } },
  { name: "done.md symlink ignored", stdin: write(LED, "- [ ] 1. ok\n"), files: { ".workflow/real.done.md": "- [x] 1. old\n" }, setup: link("real.done.md", ".workflow/LEDGER-a.done.md", "file") },
  { name: "done.md outside symlink ignored", stdin: write(LED, "- [ ] 1. ok\n"), setup: link("/nonexistent/outside.done.md", ".workflow/LEDGER-a.done.md", "file") },
  { name: "dotted topic", stdin: write(".workflow/LEDGER-a.b.md", LONG), files: { ".workflow/LEDGER-a.b.md": BASE } },
  { name: "new file ok", stdin: write(LED, BASE) },
  { name: "new file over limit", stdin: write(LED, `- [ ] 1. ${LONG}\n`) },
  { name: "new file over limit non-ascii", stdin: write(LED, `- [ ] 1. ${"é".repeat(ITEM_LINE_MAX)}\n`) },
  { name: "new file exactly at limit", stdin: write(LED, `- [ ] 1. ${"y".repeat(ITEM_LINE_MAX - 9)}\n`) },
  { name: "new file one over limit", stdin: write(LED, `- [ ] 1. ${"y".repeat(ITEM_LINE_MAX - 8)}\n`) },
  { name: "limit: fenced long item", stdin: write(LED, `\`\`\`\n- [ ] 1. ${LONG}\n\`\`\`\n`) },
  { name: "limit: fence indented", stdin: write(LED, `   \`\`\`\n- [ ] 1. ${LONG}\n`) },
  { name: "limit: non-item long line", stdin: write(LED, `${LONG}\n`) },
  { name: "limit: V item", stdin: write(LED, `- [ ] V. ${LONG}\n`) },
  { name: "limit: dup id, second longer", stdin: write(LED, `- [ ] 1. a\n- [ ] 1. ${LONG}\n`) },
  { name: "limit: crlf and lone cr", stdin: write(LED, `- [ ] 1. a\r\n- [ ] 2. ${LONG}\r- [ ] 3. b`) },
  { name: "limit: form feed and nel", stdin: write(LED, `- [ ] 1. a\f- [ ] 2. ${LONG}\u0085`) },
  { name: "limit: unicode separator splits", stdin: write(LED, `- [ ] 1. a - [ ] 2. ${LONG}`) },
  { name: "limit: arabic digit id", stdin: write(LED, `- [ ] ٣. ${LONG}\n`) },
  { name: "existing long item kept", stdin: write(LED, `- [ ] 1. ${LONG}\n`), files: { [LED]: `- [ ] 1. ${LONG}\n` } },
  { name: "existing long item grown", stdin: write(LED, `- [ ] 1. ${LONG}zz\n`), files: { [LED]: `- [ ] 1. ${LONG}\n` } },
  { name: "existing long item shortened", stdin: write(LED, `- [ ] 1. ${LONG.slice(1)}\n`), files: { [LED]: `- [ ] 1. ${LONG}\n` } },
  { name: "existing long item in fence only", stdin: write(LED, `- [ ] 1. ${LONG}\n`), files: { [LED]: `\`\`\`\n- [ ] 1. ${LONG}\n\`\`\`\n` } },
  { name: "existing with crlf", stdin: write(LED, `- [ ] 1. ${LONG}\n`), files: { [LED]: `- [ ] 1. ${LONG}\r\n` } },
  { name: "existing id __proto__ like", stdin: write(LED, `- [ ] constructor. ${LONG}\n`), files: { [LED]: BASE } },
  // the existing-ledger gate
  { name: "existing, no session", stdin: payload({ session_id: undefined, tool_input: { file_path: LED, content: BASE } }), files: { [LED]: BASE } },
  { name: "existing, session empty", stdin: payload({ session_id: "", tool_input: { file_path: LED, content: BASE } }), files: { [LED]: BASE } },
  { name: "existing, no marker", stdin: write(LED, BASE), files: { [LED]: BASE } },
  { name: "existing, marker other ledger", stdin: write(LED, BASE), files: { [LED]: BASE, ".workflow/LEDGER-b.md": BASE, ...marker(".workflow/LEDGER-b.md") } },
  { name: "existing, marker same ledger", stdin: write(LED, BASE), files: { [LED]: BASE, ...marker(LED) } },
  { name: "existing, marker same via dotdot", stdin: write(LED, BASE), files: { [LED]: BASE, ...marker(".workflow/../.workflow/LEDGER-a.md") } },
  { name: "existing, marker no ledger key", stdin: write(LED, BASE), files: { [LED]: BASE, [MARKER]: '{"started": 1}' } },
  { name: "existing, marker ledger empty", stdin: write(LED, BASE), files: { [LED]: BASE, ...marker("") } },
  { name: "existing, marker ledger number", stdin: write(LED, BASE), files: { [LED]: BASE, ...marker(7) } },
  { name: "existing, marker not json", stdin: write(LED, BASE), files: { [LED]: BASE, [MARKER]: "nope" } },
  { name: "existing, marker list", stdin: write(LED, BASE), files: { [LED]: BASE, [MARKER]: "[1]" } },
  { name: "existing, marker empty file", stdin: write(LED, BASE), files: { [LED]: BASE, [MARKER]: "" } },
  { name: "existing, marker with bom", stdin: write(LED, BASE), files: { [LED]: BASE, [MARKER]: `﻿{"ledger": "${LED}"}` } },
  { name: "existing, marker big int", stdin: write(LED, BASE), files: { [LED]: BASE, [MARKER]: `{"ledger": "${LED}", "n": 1${"0".repeat(5000)}}` } },
  { name: "existing, marker nan", stdin: write(LED, BASE), files: { [LED]: BASE, [MARKER]: `{"ledger": "${LED}", "n": NaN}` } },
  { name: "existing, marker duplicate key", stdin: write(LED, BASE), files: { [LED]: BASE, [MARKER]: `{"ledger": "x", "ledger": "${LED}"}` } },
  { name: "existing, marker is a directory", stdin: write(LED, BASE), files: { [LED]: BASE, [`${MARKER}/x`]: "1" } },
  { name: "existing, session id odd chars", stdin: payload({ session_id: "a/b c", tool_input: { file_path: LED, content: BASE } }), files: { [LED]: BASE } },
  { name: "existing, session id number", stdin: payload({ session_id: 12, tool_input: { file_path: LED, content: BASE } }), files: { [LED]: BASE } },
  { name: "existing, session id float", stdin: payload({ session_id: 1.5, tool_input: { file_path: LED, content: BASE } }), files: { [LED]: BASE } },
  { name: "existing, session id list", stdin: payload({ session_id: [1], tool_input: { file_path: LED, content: BASE } }), files: { [LED]: BASE } },
  { name: "existing, session id true", stdin: payload({ session_id: true, tool_input: { file_path: LED, content: BASE } }), files: { [LED]: BASE } },
  { name: "existing, session id false", stdin: payload({ session_id: false, tool_input: { file_path: LED, content: BASE } }), files: { [LED]: BASE } },
  { name: "existing, session id long (metrics clip)", stdin: payload({ session_id: "s".repeat(30), tool_input: { file_path: LED, content: BASE } }), files: { [LED]: BASE, ["../tmp/fable-orch-model-" + "s".repeat(30) + ".json"]: "{}" } },
  { name: "existing, no content (Edit-like)", stdin: write(LED), files: { [LED]: BASE, ...marker(".workflow/LEDGER-b.md") } },
  { name: "existing, non-ascii path in verdict", stdin: write(".workflow/LEDGER-ä日.md", BASE), files: { ".workflow/LEDGER-ä日.md": BASE, ...marker("x") } },
  { name: "existing, quote in path", stdin: write('.workflow/LEDGER-a"b.md', BASE), files: { '.workflow/LEDGER-a"b.md': BASE, ...marker("x") } },
  { name: "existing, emoji path", stdin: write(".workflow/LEDGER-😀.md", BASE), files: { ".workflow/LEDGER-😀.md": BASE, ...marker("x") } },
  // metrics
  { name: "metrics off", stdin: write(LED, BASE), files: { [LED]: BASE, ...marker("x") }, env: { FABLE_ORCH_METRICS: " 0 " } },
  { name: "metrics dir", stdin: write(LED, BASE), files: { [LED]: BASE, ...marker("x") }, env: { FABLE_ORCH_METRICS_DIR: "mdir" } },
  { name: "metrics dir with harness", stdin: write(LED, BASE), files: { [LED]: BASE, ...marker("x") }, env: { FABLE_ORCH_METRICS_DIR: " mdir ", FABLE_ORCH_HARNESS: " pi " } },
  { name: "metrics dir appends", stdin: write(LED, BASE), files: { [LED]: BASE, ...marker("x"), "mdir/metrics.jsonl": "old\n" }, env: { FABLE_ORCH_METRICS_DIR: "mdir" } },
  { name: "metrics dir is a file", stdin: write(LED, BASE), files: { [LED]: BASE, ...marker("x"), mdir: "f" }, env: { FABLE_ORCH_METRICS_DIR: "mdir" } },
  { name: "metrics item limit", stdin: write(LED, `- [ ] 1. ${LONG}\n`), env: { FABLE_ORCH_METRICS_DIR: "mdir" } },
  { name: "metrics default home", stdin: write(LED, BASE), files: { [LED]: BASE, ...marker("x") } },
  { name: "metrics bound null", stdin: write(LED, BASE), files: { [LED]: BASE, [MARKER]: "{}" } },
  { name: "metrics bound name", stdin: write(LED, BASE), files: { [LED]: BASE, ...marker(".workflow/LEDGER-zz.md") } },
  { name: "metrics file is a dir", stdin: write(LED, BASE), files: { [LED]: BASE, ...marker("x"), "mdir/metrics.jsonl/x": "1" }, env: { FABLE_ORCH_METRICS_DIR: "mdir" } },
  // symlinks and directories (io.fs.realpath / io.fs.isFile)
  { name: "directory named like a ledger", stdin: write(LED, BASE), files: { [`${LED}/x`]: "1", ...marker("x") } },
  { name: "ledger is a symlink to a ledger", stdin: write(".workflow/LEDGER-l.md", BASE), files: { [LED]: BASE, ...marker("x") }, setup: link("LEDGER-a.md", ".workflow/LEDGER-l.md", "file") },
  { name: "symlink: link to non-ledger name resolves away", stdin: write(".workflow/LEDGER-l.md", BASE), files: { "data/plain.txt": BASE, ...marker("x") }, setup: link("../data/plain.txt", ".workflow/LEDGER-l.md", "file") },
  { name: "symlink: .workflow is a link", stdin: write("wf/LEDGER-a.md", BASE), files: { "real/LEDGER-a.md": BASE, ...marker("x") }, setup: link("real", "wf", "dir") },
  { name: "symlink: .workflow link to .workflow dir", stdin: write("wf/LEDGER-a.md", BASE), files: { ".workflow/LEDGER-a.md": BASE, ...marker("x") }, setup: link(".workflow", "wf", "dir") },
  { name: "symlink: link .workflow to other-named dir", stdin: write(".workflow/LEDGER-a.md", BASE), files: { "real/LEDGER-a.md": BASE, ...marker("x") }, setup: link("real", ".workflow", "dir") },
  { name: "symlink: marker ledger via link equals real", stdin: write(".workflow/LEDGER-a.md", BASE), files: { "real/LEDGER-a.md": BASE, ...marker("wf/LEDGER-a.md") }, setup: (r) => { link("real", ".workflow", "dir")(r); link("real", "wf", "dir")(r); } },
  { name: "symlink: dangling ledger", stdin: write(LED, BASE), files: { ...marker("x") }, setup: link("nowhere", LED, "file") },
  { name: "symlink: loop", stdin: write(LED, BASE), files: { ...marker("x") }, setup: (r) => { link("LEDGER-b.md", LED, "file")(r); link("LEDGER-a.md", ".workflow/LEDGER-b.md", "file")(r); } },
  { name: "symlink: marker is a link to the marker", stdin: write(LED, BASE), files: { [LED]: BASE, "../tmp/real.json": JSON.stringify({ ledger: LED }) }, setup: (r) => fs.symlinkSync(path.join(r.tmp, "real.json"), path.join(r.tmp, `fable-orch-model-${SID}.json`)) },
  { name: "dotdot in path", stdin: write("x/../.workflow/LEDGER-a.md", BASE), files: { [LED]: BASE, ...marker("x") } },
  { name: "absolute-style trailing slash", stdin: write(`${LED}/`, BASE), files: { [LED]: BASE, ...marker("x") } },
  { name: "marker ledger holds a NUL (_paths_equal raises, answers false)", stdin: write(LED, BASE), files: { [LED]: BASE, ...marker("x\u0000y") } },
  { name: "lone high surrogate in file_path (realpath raises: fail open)", stdin: write(".workflow/LEDGER-\ud800.md", `- [ ] 1. ${LONG}\n`) },
  { name: "lone high surrogate in file_path, a U+FFFD-named ledger exists", stdin: write(".workflow/LEDGER-\ud800.md", `- [ ] 1. ${LONG}\n`), files: { ".workflow/LEDGER-\ufffd.md": BASE, ...marker("x") } },
  { name: "lone low surrogate U+DC00 in file_path", stdin: write(".workflow/LEDGER-\udc00.md", `- [ ] 1. ${LONG}\n`), files: { ".workflow/LEDGER-\ufffd.md": BASE, ...marker("x") } },
  { name: "U+DC80 in file_path (a surrogateescape byte: realpath does not raise)", stdin: write(".workflow/LEDGER-\udc80.md", `- [ ] 1. ${LONG}\n`) },
  // (a raw-byte name with no limit hit is a "stricter than Python" case: the port denies; pinned in ledger-guard-stricter.test.ts)
  { name: "surrogate pair in file_path is fine", stdin: write(".workflow/LEDGER-😀.md", `- [ ] 1. ${LONG}\n`), files: { ".workflow/LEDGER-😀.md": BASE, ...marker("x") } },
  { name: "nul in path", stdin: write(`${LED}\u0000x`, BASE), files: { [LED]: BASE, ...marker("x") } },
  { name: "TMPDIR unusable", stdin: write(LED, BASE), files: { [LED]: BASE }, env: { TMPDIR: "/nonexistent-dir-xyz/none" } },
];

// Windows forbids a double quote in a file name: the fixture (and Python) cannot create the file
const NO_QUOTE_ON_WINDOWS = "Windows forbids a double quote in a file name: the fixture cannot create it";
describe("ledger_guard_write.py parity", () => {
  for (const c of CASES) {
    test(c.name, { skip: process.platform === "win32" && c.name === "existing, quote in path" ? NO_QUOTE_ON_WINDOWS : false }, async (t) => {
      const py = await needPython(t);
      if (!py) return;
      const results = await runLive(py, { python: { script: SCRIPT }, main, stdin: c.stdin, files: c.files ?? {}, env: c.env ?? {}, setup: c.setup, flagSets: FLAGS, volatile: VOLATILE, clock: 1_700_000_000_000 });
      for (const r of results) assert.equal(r.comparison.equal, true, `${r.flags.join(" ")}: ${JSON.stringify(r.comparison.diffs)}`);
    });
  }
});

describe("ledger-guard-write.ts units", () => {
  test("overLimit: only the first offending line", () => {
    assert.deepEqual(overLimit("", `- [ ] 1. ${LONG}\n- [ ] 2. ${LONG}\n`), ["1", 9 + LONG.length]);
    assert.equal(overLimit(`- [ ] 1. ${LONG}\n`, `- [ ] 1. ${LONG}\n`), null);
  });

  test("done.md excluded and closed-id collision denied with next free id", async (t) => {
    const root = fs.realpathSync.native(mkTestTmp("lgw-done-"));
    t.after(() => rmTestTmp(root));
    const cwd = path.join(root, "repo");
    const tmp = path.join(root, "tmp");
    fs.mkdirSync(path.join(cwd, ".workflow"), { recursive: true });
    fs.mkdirSync(tmp, { recursive: true });
    fs.writeFileSync(path.join(cwd, ".workflow", "LEDGER-a.done.md"), "- [x] 1. one\n- [x] 2. two\n- [x] V. done\n");
    fs.writeFileSync(path.join(tmp, `fable-orch-model-${SID}.json`), JSON.stringify({ started: 1, ledger: "other.md" }));
    const io = (stdin: string) => ({
      fs: createFileRoot(root, { cwd }),
      env: { TMPDIR: tmp, FABLE_ORCH_METRICS: "0" },
      cwd,
      stdin,
      now: () => 1_700_000_000_000,
      fetch,
      spawn: () => { throw new Error("unexpected spawn"); },
    });

    const allowDone = await main([], io(write(".workflow/LEDGER-a.done.md", BASE)));
    assert.equal(allowDone.stdout, "");

    const denyCollide = await main([], io(write(LED, "- [ ] 01. dup\n- [ ] 3. three\n- [ ] V. v\n")));
    const parsed = JSON.parse(denyCollide.stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };
    assert.equal(parsed.hookSpecificOutput.permissionDecision, "deny");
    assert.match(parsed.hookSpecificOutput.permissionDecisionReason, /item id\(s\) 1, V already exist in LEDGER-a\.done\.md \(next free id: 4\)/);
  });
});

// A ledger path that leaves the io root (a link out of it): the port fails closed where Python follows the link; see ledger-hooks-edge.test.ts ("Stricter than Python").

describe("generated texts (seeded): over_limit and the whole guard against Python", () => {
  const PARTS = ["- [ ] 1. a", "- [x] 2. b", "- [ ] V. v", "  - [ ] 3. nested", "```", "   ```", "- [ ] deferred: r — 4. d", "plain line", "", "- [ ] ٣. arabic", "- [~] 1. dup"];
  const longLine = (rnd: () => number): string => `${["- [ ] 1. ", "- [ ] 2. ", "- [ ] V. ", "- [ ] ٣. ", "- [ ] 1. é"][Math.floor(rnd() * 5)]!}${"w".repeat(ITEM_LINE_MAX - 12 + Math.floor(rnd() * 30))}`;
  const EOLS = ["\n", "\r\n", "\r", "\f", "\u0085", "\u2028", "\u001e"];
  const genText = (rnd: () => number): string => {
    const n = Math.floor(rnd() * 8);
    let out = "";
    for (let i = 0; i < n; i++) out += (rnd() < 0.3 ? longLine(rnd) : PARTS[Math.floor(rnd() * PARTS.length)]!) + EOLS[Math.floor(rnd() * (rnd() < 0.8 ? 1 : EOLS.length))]!;
    return out;
  };
  const SEEDS = 200;
  test(`${SEEDS} seeds x 25 pairs: over_limit`, async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const code = ["import sys, json", "sys.path.insert(0, sys.argv[1])", "import ledger_guard_write as g", "sys.stdout.write(json.dumps([g.over_limit(a, b) for a, b in json.load(sys.stdin)]))"].join("\n");
    const pairs: [string, string][] = [];
    for (let seed = 1; seed <= SEEDS; seed++) {
      const rnd = mulberry32(seed);
      for (let k = 0; k < 25; k++) {
        const a = genText(rnd);
        pairs.push([a, rnd() < 0.5 ? a + genText(rnd) : genText(rnd)]);
      }
    }
    const r = runChildSync(py.executable, ["-I", "-c", code, path.dirname(SCRIPT)], { input: JSON.stringify(pairs), encoding: "utf8", maxBuffer: 1 << 26 });
    assert.equal(r.status, 0, r.stderr);
    const expected = JSON.parse(r.stdout) as unknown[];
    const bad: string[] = [];
    pairs.forEach(([a, b], i) => {
      if (JSON.stringify(overLimit(a, b)) !== JSON.stringify(expected[i])) bad.push(`${JSON.stringify([a, b])}: py ${JSON.stringify(expected[i])} ts ${JSON.stringify(overLimit(a, b))}`);
    });
    assert.deepEqual(bad.slice(0, 3), []);
    console.log(`guard generated pairs: ${pairs.length} over_limit calls compared`);
  });
  for (let seed = 1; seed <= 30; seed++) {
    test(`whole guard, seed ${seed}`, async (t) => {
      const py = await needPython(t);
      if (!py) return;
      const rnd = mulberry32(seed + 5);
      const old = genText(rnd);
      const content = rnd() < 0.5 ? old + genText(rnd) : genText(rnd);
      const files: Record<string, string> = { ...(rnd() < 0.8 ? { [LED]: old } : {}), ...(rnd() < 0.6 ? marker(rnd() < 0.5 ? LED : "other.md") : {}) };
      const results = await runLive(py, { python: { script: SCRIPT }, main, stdin: write(LED, content), files, flagSets: [FLAGS[0]!], volatile: VOLATILE, clock: 1_700_000_000_000 });
      for (const r of results) assert.equal(r.comparison.equal, true, `${JSON.stringify({ old, content })}: ${JSON.stringify(r.comparison.diffs)}`);
    });
  }
});
