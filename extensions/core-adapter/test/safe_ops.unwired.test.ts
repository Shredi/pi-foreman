// A tripwire, not a proof. The gap of the recursive delete that kept the safe_ops port unwired (second opinion c1f10c72, finding 1: `rmtree` of fsroot-ops.ts could
// delete a tree outside its file root when a subfolder is missing for a moment and its parent is swapped for a link) is closed; the swap right between a check and
// its system call stays (head comment of fsroot-ops.ts). Wiring the port is a decision of its own, so it stays unwired until a round makes it.
// This test reads the syntax trees of the shipped sources (comments and text do not count) and the board. It fails when shipped code gets a plain, literal way to
// the port or to `rmtree`: a static import, import(), require() or createRequire(...)("<path>") of a module that leads there; the registry parity-ports.ts
// (PORTS.safe_ops.load, portOf("safe_ops")) loaded by another module or by more than `import { names }`; a `load` of a port outside parityreplay.ts, the route
// that runs a port, in the replay sandbox; the name `rmtree`, also as "rmtree" in an import or a destructuring; safe_ops on the board.
// Its limit: computed paths and computed names (import(dir + file), fs[op]) and a registry value handed on under another name are not caught, and files git does
// not track are not scanned. The real protection is that worktree_remove is not wired and Python is not retired for it before a
// separate round decides on the delete. board.test.ts only pins an empty board; it names neither the gap nor `rmtree` and the importers of the port.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { BOARD, BOARD_KEYS_FILE, readBoardKeys } from "../board.ts";

const ROOT = path.join(import.meta.dirname, "..", "..", "..");
const A = "extensions/core-adapter";
const WHY = "the reported gap of the recursive delete is closed, wiring it is a decision of its own. `rmtree` (fsroot-ops.ts) had an accepted gap (second opinion c1f10c72, finding 1): "
  + "a separate round must settle the delete before a production caller reaches it, the safe_ops port is wired or safe_ops goes on the board";

/** The files that may name `rmtree`, with the exact count of names: more is a new use, fewer an entry to update. */
const RMTREE: Record<string, { count: number; reason: string }> = {
  [`${A}/fsroot-ops.ts`]: { count: 2, reason: "defines it (interface and method)" },
  [`${A}/fsroot-compat.ts`]: { count: 3, reason: "hands it on" },
  [`${A}/safeops-worktree.ts`]: { count: 2, reason: "the one caller (import and call), loaded only by safe-ops.ts" },
};
/** The modules of the port that lead to `rmtree`, with the one production module each may be loaded by. */
const LOADERS: Record<string, string> = {
  [`${A}/safe-ops.ts`]: `${A}/parity-ports.ts`, // the registry: it only holds the loader (PORTS.safe_ops.load); REGISTRY and PORT_RUNNER say who may reach it
  [`${A}/safeops-worktree.ts`]: `${A}/safe-ops.ts`,
};
const REGISTRY_FILE = `${A}/parity-ports.ts`;
/** The shipped modules that may load the registry, each only by `import { names }`; a list pins the names. */
const REGISTRY: Record<string, readonly string[] | null> = {
  [`${A}/board.ts`]: ["testSeamsOn"], // the test-seam switch only: the board must not get a port's loader
  [`${A}/parity-cli.ts`]: null,
  [`${A}/parityexport.ts`]: null,
  [`${A}/parityreport.ts`]: null,
  [`${A}/parityreplay.ts`]: null,
};
/** The one module of the registry and its users that may call `load` of a port: `replayPortOnRecord` runs the port in the replay sandbox. */
const PORT_RUNNER = `${A}/parityreplay.ts`;

const literal = (node: ts.Node | undefined): string => (node && ts.isStringLiteralLike(node) ? node.text : "");
/** The name a callee or member ends in: `f`, `x.f`, `x["f"]`. */
const nameOf = (node: ts.Node): string => ts.isIdentifier(node) ? node.text
  : ts.isPropertyAccessExpression(node) ? node.name.text : ts.isElementAccessExpression(node) ? literal(node.argumentExpression) : "";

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
    // first pass: the names that require (`const req = createRequire(import.meta.url)`) and the names imported from the registry
    const requires = new Set(["require"]);
    const registryNames = new Set<string>();
    const collect = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isCallExpression(node.initializer)
        && nameOf(node.initializer.expression) === "createRequire") requires.add(node.name.text);
      if (ts.isImportDeclaration(node) && target(file, literal(node.moduleSpecifier)) === REGISTRY_FILE && node.importClause?.namedBindings
        && ts.isNamedImports(node.importClause.namedBindings)) for (const el of node.importClause.namedBindings.elements) registryNames.add(el.name.text);
      ts.forEachChild(node, collect);
    };
    collect(sf);
    const runsPorts = (file === REGISTRY_FILE || file in REGISTRY) && file !== PORT_RUNNER;
    const loads = (node: ts.Node, spec: ts.Expression | undefined): void => {
      const to = target(file, literal(spec));
      if (to && to in LOADERS && LOADERS[to] !== file) problems.push(`${at(node)}: loads ${to}, which leads to rmtree; ${WHY}`);
      if (to !== REGISTRY_FILE) return;
      const clause = ts.isImportDeclaration(node) ? node.importClause : undefined;
      const names = clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)
        ? clause.namedBindings.elements.filter((el) => !el.isTypeOnly).map((el) => (el.propertyName ?? el.name).text) : undefined;
      const allowed = REGISTRY[file];
      const extra = names?.filter((n) => allowed && !allowed.includes(n)) ?? [];
      if (!(file in REGISTRY)) problems.push(`${at(node)}: loads ${REGISTRY_FILE}, whose PORTS.safe_ops.load runs the port; ${WHY}`);
      else if (!names) problems.push(`${at(node)}: loads ${REGISTRY_FILE} other than by import { names }; ${WHY}`);
      else if (extra.length) problems.push(`${at(node)}: imports ${extra.join(" ")} from ${REGISTRY_FILE}, only ${allowed!.join(" ")} allowed; ${WHY}`);
    };
    const visit = (node: ts.Node): void => {
      // also "rmtree" as a name: import { "rmtree" as del }, const { "rmtree": del } = fs (a plain value such as { op: "rmtree" } is no name)
      const named = ts.isIdentifier(node) || ts.isElementAccessExpression(node) ? nameOf(node)
        : ts.isStringLiteral(node) && (ts.isImportSpecifier(node.parent) || ts.isExportSpecifier(node.parent)
          || (ts.isBindingElement(node.parent) && node.parent.propertyName === node)) ? node.text : "";
      if (named === "rmtree") {
        names.set(file, (names.get(file) ?? 0) + 1);
        if (!(file in RMTREE)) problems.push(`${at(node)}: names rmtree; ${WHY}`);
      }
      // `import type` and `export type` are erased: they load nothing
      if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) loads(node, node.moduleSpecifier);
      if (ts.isExportDeclaration(node) && !node.isTypeOnly) loads(node, node.moduleSpecifier);
      if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) loads(node, node.moduleReference.expression);
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && requires.has(callee.text))
          || (ts.isCallExpression(callee) && nameOf(callee.expression) === "createRequire")) loads(node, node.arguments[0]);
        if (runsPorts && (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) && nameOf(callee) === "load") {
          problems.push(`${at(node)}: calls load of a port outside ${PORT_RUNNER}; ${WHY}`);
        }
      }
      if (ts.isExportSpecifier(node) && !node.parent.parent.moduleSpecifier && registryNames.has((node.propertyName ?? node.name).text)) {
        problems.push(`${at(node)}: hands ${(node.propertyName ?? node.name).text} of ${REGISTRY_FILE} on; ${WHY}`);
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
  // package.json has no "files" list: Pi installs the package as a git clone, so every tracked file ships. Scanned: the folders with code that runs
  // (bench/review-samples are review inputs, tests are left out).
  const shipped = ["extensions", "scripts", "bin", "setup", "integrations", "setup.mjs", "skills", "examples", "bench/review_facts.mjs"];
  const files = execFileSync("git", ["ls-files", "-z", "--", ...shipped], { cwd: ROOT, encoding: "utf8", windowsHide: true })
    .split("\0").filter((f) => /\.[cm]?[jt]s$/.test(f) && !/\.test\.[cm]?[jt]s$/.test(f) && !f.split("/").some((part) => part === "test" || part === "tests"));
  assert.ok(files.includes(`${A}/safeops-worktree.ts`) && files.includes(`${A}/parity-ports.ts`), "the scan sees the adapter");
  assert.ok(files.includes("skills/updating-packages/scripts/run-update.mjs"), "the scan sees the skill scripts");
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

test("scan: \"rmtree\" as a name in an import or a destructuring is caught; a plain value is not", () => {
  const f = `${A}/newsite.ts`;
  assert.deepEqual(scan([[f, [
    'import { "rmtree" as del } from "./fsroot-compat.ts";',
    'const { "rmtree": gone } = io.fs;',
    'const note = { op: "rmtree" };',
  ].join("\n")]]).map((p) => p.split(";")[0]), [`${f}:1: names rmtree`, `${f}:2: names rmtree`]);
});

test("scan: createRequire(...)(<path>), also kept under another name, is caught; resolve is not", () => {
  const f = "skills/x/scripts/site.mjs";
  assert.deepEqual(scan([[f, [
    'const m = createRequire(import.meta.url)("../../../extensions/core-adapter/safe-ops.ts");',
    "const load = createRequire(import.meta.url);",
    'load("../../../extensions/core-adapter/safeops-worktree.ts");',
    'load.resolve("../../../extensions/core-adapter/safe-ops.ts");',
  ].join("\n")]]).map((p) => p.split(",")[0]), [`${f}:1: loads ${A}/safe-ops.ts`, `${f}:3: loads ${A}/safeops-worktree.ts`]);
});

test("scan: the registry parity-ports.ts: another importer, more than import { names }, a name handed on, more than testSeamsOn in board.ts and load outside parityreplay.ts are caught", () => {
  const lines = (file: string, ...src: string[]): string[] => scan([[file, src.join("\n")]]).map((p) => p.split(";")[0]!);
  const r = `${A}/parityreport.ts`;
  assert.deepEqual(lines(`${A}/safeops.ts`, 'import { portOf } from "./parity-ports.ts";'), [`${A}/safeops.ts:1: loads ${REGISTRY_FILE}, whose PORTS.safe_ops.load runs the port`]);
  assert.deepEqual(lines(r,
    'import * as ports from "./parity-ports.ts";',
    'export { portHash } from "./parity-ports.ts";',
    'import { portOf } from "./parity-ports.ts";',
    "export { portOf };",
    'await portOf("safe_ops")!.load();',
  ), [
    `${r}:1: loads ${REGISTRY_FILE} other than by import { names }`, `${r}:2: loads ${REGISTRY_FILE} other than by import { names }`,
    `${r}:4: hands portOf of ${REGISTRY_FILE} on`, `${r}:5: calls load of a port outside ${PORT_RUNNER}`,
  ]);
  assert.deepEqual(lines(`${A}/board.ts`, 'import { testSeamsOn, portOf } from "./parity-ports.ts";'), [
    `${A}/board.ts:1: imports portOf from ${REGISTRY_FILE}, only testSeamsOn allowed`,
  ]);
  assert.deepEqual(lines(REGISTRY_FILE, 'await PORTS.safe_ops["load"]();'), [`${REGISTRY_FILE}:1: calls load of a port outside ${PORT_RUNNER}`]);
  assert.deepEqual(lines(`${A}/board.ts`, 'import { testSeamsOn } from "./parity-ports.ts";'), []);
  assert.deepEqual(lines(PORT_RUNNER, 'import { portOf, type ModuleData } from "./parity-ports.ts";', "const main = await portOf(m)!.load();"), []);
});

test("boardProblems: safe_ops or a safe_ops:<op> key on the board or in board-keys.txt is caught", () => {
  assert.deepEqual(boardProblems(["ledger", "safe_ops:worktree_remove"], ["ledger", "safe_ops"]).map((p) => p.split(";")[0]), [
    "board entry safe_ops:worktree_remove", "board-keys.txt line safe_ops",
  ]);
  assert.deepEqual(boardProblems(["safe_ops"], []).map((p) => p.split(";")[0]), ["board entry safe_ops"]);
  assert.match(boardProblems(["safe_ops:move"], [])[0]!, /accepted gap \(second opinion c1f10c72, finding 1\): a separate round must settle the delete/);
  assert.deepEqual(boardProblems(["ledger", "safe_opsx"], ["foreman_close"]), []);
});
