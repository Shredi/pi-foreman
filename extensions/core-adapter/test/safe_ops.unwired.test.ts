// The safe_ops port stays unwired while the recursive delete has an accepted gap (second opinion c1f10c72, finding 1, owner accepted 2026-12-27): `rmtree` of
// fsroot-ops.ts can delete a tree outside its file root when a subfolder is missing for a moment and its parent is swapped for a link. The owner accepted it only
// while no production caller can reach it unnoticed. This test reads the syntax trees of the shipped sources (comments and text do not count) and the board.
// board.test.ts only pins an empty board; it names neither the gap nor `rmtree` and the importers of the port.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { BOARD, BOARD_KEYS_FILE, readBoardKeys } from "../board.ts";

const ROOT = path.join(import.meta.dirname, "..", "..", "..");
const A = "extensions/core-adapter";
const WHY = "the recursive delete (`rmtree`, fsroot-ops.ts) has an accepted gap (second opinion c1f10c72, finding 1): a separate round must settle the delete "
  + "before a production caller reaches it, the safe_ops port is wired or safe_ops goes on the board";

/** The files that may name `rmtree`, with the exact count of names: more is a new use, fewer an entry to update. */
const RMTREE: Record<string, { count: number; reason: string }> = {
  [`${A}/fsroot-ops.ts`]: { count: 2, reason: "defines it (interface and method)" },
  [`${A}/fsroot-compat.ts`]: { count: 3, reason: "hands it on" },
  [`${A}/safeops-worktree.ts`]: { count: 2, reason: "the one caller (import and call), loaded only by safe-ops.ts" },
};
/** The modules of the port that lead to `rmtree`, with the one production module each may be loaded by. */
const LOADERS: Record<string, string> = {
  [`${A}/safe-ops.ts`]: `${A}/parity-ports.ts`, // the replay and shadow registry: it runs the port in a sandbox
  [`${A}/safeops-worktree.ts`]: `${A}/safe-ops.ts`,
};

/** The module a relative specifier names, as a repository path; `.js` and no extension count as `.ts`. */
function target(file: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const rel = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
  return rel.replace(/\.(?:js|mjs)$/, ".ts").replace(/^(.*\/[^./]+)$/, "$1.ts");
}

function scan(sources: Iterable<[string, string]>): string[] {
  const problems: string[] = [];
  const names = new Map<string, number>();
  for (const [file, text] of sources) {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, /\.[cm]?ts$/.test(file) ? ts.ScriptKind.TS : ts.ScriptKind.JS);
    const at = (node: ts.Node): string => `${file}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`;
    const loads = (node: ts.Node, spec: ts.Expression | undefined): void => {
      if (!spec || !ts.isStringLiteralLike(spec)) return;
      const to = target(file, spec.text);
      if (to && to in LOADERS && LOADERS[to] !== file) problems.push(`${at(node)}: loads ${to}, which leads to rmtree; ${WHY}`);
    };
    const visit = (node: ts.Node): void => {
      const named = ts.isIdentifier(node) ? node.text
        : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : "";
      if (named === "rmtree") {
        names.set(file, (names.get(file) ?? 0) + 1);
        if (!(file in RMTREE)) problems.push(`${at(node)}: names rmtree; ${WHY}`);
      }
      // `import type` and `export type` are erased: they load nothing
      if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) loads(node, node.moduleSpecifier);
      if (ts.isExportDeclaration(node) && !node.isTypeOnly) loads(node, node.moduleSpecifier);
      if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) loads(node, node.moduleReference.expression);
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
        loads(node, node.arguments[0]);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  for (const [file, { count, reason }] of Object.entries(RMTREE)) {
    const found = names.get(file);
    if (found !== undefined && found !== count) problems.push(`${file}: names rmtree ${found} times, ${count} allowed (${reason}); ${WHY}`);
  }
  return problems;
}

function boardProblems(keys: readonly string[], keyFile: readonly string[]): string[] {
  const on = (k: string): boolean => k === "safe_ops" || k.startsWith("safe_ops:");
  return [...keys.filter(on).map((k) => `board entry ${k}`), ...keyFile.filter(on).map((k) => `board-keys.txt line ${k}`)].map((p) => `${p}; ${WHY}`);
}

test("no production module reaches rmtree or loads the safe_ops port, and safe_ops is not on the board", () => {
  const files = execFileSync("git", ["ls-files", "-z", "--", "extensions", "scripts", "bin", "setup", "integrations", "setup.mjs"], { cwd: ROOT, encoding: "utf8", windowsHide: true })
    .split("\0").filter((f) => /\.[cm]?[jt]s$/.test(f) && !/\.test\.[cm]?[jt]s$/.test(f) && !f.split("/").some((part) => part === "test" || part === "tests"));
  assert.ok(files.includes(`${A}/safeops-worktree.ts`) && files.includes(`${A}/parity-ports.ts`), "the scan sees the adapter");
  const sources = files.map((f) => [f, fs.readFileSync(path.join(ROOT, f), "utf8")] as [string, string]);
  assert.deepEqual(scan(sources), []);
  for (const file of Object.keys(RMTREE)) assert.ok(sources.some(([f]) => f === file), `${file} is gone: update RMTREE`);
  assert.deepEqual(boardProblems(Object.keys(BOARD), readBoardKeys(BOARD_KEYS_FILE)), []);
});

test("scan: another module that imports or calls rmtree, also as a member, is caught; comments and text are not", () => {
  const f = `${A}/newsite.ts`;
  assert.deepEqual(scan([[f, [
    'import { rmtree } from "./fsroot-compat.ts";', // 1
    "await io.fs.rmtree(dir);", // 2
    'await io.fs["rmtree"](dir);', // 3
    "const { rmtree: gone } = io.fs;", // 4
    "// io.fs.rmtree(dir) in a comment",
    'const note = { op: "rmtree", text: "rmtree(dir)" };',
  ].join("\n")]]).map((p) => p.split(";")[0]), [`${f}:1: names rmtree`, `${f}:2: names rmtree`, `${f}:3: names rmtree`, `${f}:4: names rmtree`]);
});

test("scan: one more rmtree in an allowed file is caught", () => {
  const f = `${A}/fsroot-compat.ts`;
  const src = "export async function rmtree(fs, p) { return fs.rmtree ? fs.rmtree(p) : 0; }\nexport const all = (fs, p) => rmtree(fs, p);";
  assert.deepEqual(scan([[f, src]]).map((p) => p.split(";")[0]), [`${f}: names rmtree 4 times, 3 allowed (hands it on)`]);
});

test("scan: another module that loads safe-ops.ts or safeops-worktree.ts, statically or with import(), is caught", () => {
  const f = "integrations/x/site.mjs";
  const g = `${A}/sub/site.ts`;
  const lines = (file: string, ...src: string[]): string[] => scan([[file, src.join("\n")]]).map((p) => p.split(",")[0]!);
  assert.deepEqual(lines(f,
    'import { main } from "../../extensions/core-adapter/safe-ops.ts";',
    'const m = await import("../../extensions/core-adapter/safeops-worktree.js");',
    'export * from "../../extensions/core-adapter/safe-ops";',
    'const r = require(`../../extensions/core-adapter/safe-ops.ts`);',
    '// import("../../extensions/core-adapter/safe-ops.ts")',
    'const text = "../../extensions/core-adapter/safe-ops.ts";',
  ), [
    `${f}:1: loads ${A}/safe-ops.ts`, `${f}:2: loads ${A}/safeops-worktree.ts`, `${f}:3: loads ${A}/safe-ops.ts`, `${f}:4: loads ${A}/safe-ops.ts`,
  ]);
  assert.deepEqual(lines(g, 'import type { X } from "../safe-ops.ts";', 'import { type Y, z } from "../safe-ops.ts";'), [`${g}:2: loads ${A}/safe-ops.ts`]);
  assert.deepEqual(lines(`${A}/parity-ports.ts`, 'const load = async () => (await import("./safe-ops.ts")).main;'), []);
  assert.deepEqual(lines(`${A}/safe-ops.ts`, 'import { opWorktreeRemove } from "./safeops-worktree.ts";'), []);
  assert.deepEqual(lines(`${A}/index.ts`, 'import { opWorktreeRemove } from "./safeops-worktree.ts";'), [`${A}/index.ts:1: loads ${A}/safeops-worktree.ts`]);
});

test("boardProblems: safe_ops or a safe_ops:<op> key on the board or in board-keys.txt is caught", () => {
  assert.deepEqual(boardProblems(["ledger", "safe_ops:worktree_remove"], ["ledger", "safe_ops"]).map((p) => p.split(";")[0]), [
    "board entry safe_ops:worktree_remove", "board-keys.txt line safe_ops",
  ]);
  assert.deepEqual(boardProblems(["safe_ops"], []).map((p) => p.split(";")[0]), ["board entry safe_ops"]);
  assert.match(boardProblems(["safe_ops:move"], [])[0]!, /accepted gap \(second opinion c1f10c72, finding 1\): a separate round must settle the delete/);
  assert.deepEqual(boardProblems(["ledger", "safe_opsx"], ["foreman_close"]), []);
});
