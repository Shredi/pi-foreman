// Structural scan of the child-process calls in the shipped sources (D315): a Windows console window must not pop up in the foreground,
// so every spawn/exec/fork call of child_process passes `windowsHide: true`. The sources are parsed with the TypeScript compiler API
// (a devDependency); the scan reads call expressions, not command lines. Test files are not scanned.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const root = path.join(import.meta.dirname, "..", "..", "..");
const ROOTS = ["extensions", "bin", "scripts", "setup", "setup.mjs"];
const CP_MODULES = new Set(["child_process", "node:child_process"]);
const CP_FUNCS = new Set(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]);

// Sites whose options cannot be read statically (the options object is built elsewhere). Each entry names the file, the line of the call
// and the reason; the test fails when an entry matches no unresolved site (a stale entry). Empty: every site passes its options directly.
const ALLOW: { file: string; line: number; callee: string; reason: string }[] = [];

type Verdict = { status: "ok" | "missing" | "unresolved"; reason: string };
export interface Site extends Verdict {
  file: string;
  line: number;
  callee: string;
}

const MISSING = (reason: string): Verdict => ({ status: "missing", reason });
const UNRESOLVED = (reason: string): Verdict => ({ status: "unresolved", reason });
const OK: Verdict = { status: "ok", reason: "" };

function unwrap(e: ts.Expression): ts.Expression {
  let cur = e;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isTypeAssertionExpression(cur) ||
    ts.isSatisfiesExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

// `import("node:child_process")`, `await import(...)` or `require("child_process")`.
function isCpLoad(e: ts.Expression | undefined): boolean {
  if (!e) return false;
  let cur = unwrap(e);
  if (ts.isAwaitExpression(cur)) cur = unwrap(cur.expression);
  if (!ts.isCallExpression(cur)) return false;
  const arg = cur.arguments[0];
  const loader = cur.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(cur.expression) && cur.expression.text === "require");
  return loader && arg !== undefined && ts.isStringLiteralLike(arg) && CP_MODULES.has(arg.text);
}

function propName(name: ts.PropertyName | ts.ModuleExportName | undefined): string | undefined {
  if (!name) return undefined;
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : undefined;
}

/** Scans one source file; returns one entry per child_process call (ok, missing, or unresolved options). */
export function scanSource(file: string, text: string): Site[] {
  const kind = file.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const named = new Map<string, string>(); // local name -> child_process function
  const namespaces = new Set<string>(); // local names bound to the child_process module
  const inits = new Map<string, ts.Expression[]>(); // variable name -> initializers in this file

  const collect = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && CP_MODULES.has(node.moduleSpecifier.text)) {
      const clause = node.importClause;
      if (clause?.name) namespaces.add(clause.name.text);
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const fn = propName(el.propertyName ?? el.name);
          if (fn && CP_FUNCS.has(fn)) named.set(el.name.text, fn);
        }
      }
    }
    if (ts.isVariableDeclaration(node)) {
      if (ts.isIdentifier(node.name) && node.initializer) inits.set(node.name.text, [...(inits.get(node.name.text) ?? []), node.initializer]);
      if (isCpLoad(node.initializer)) {
        if (ts.isIdentifier(node.name)) namespaces.add(node.name.text);
        if (ts.isObjectBindingPattern(node.name)) {
          for (const el of node.name.elements) {
            const fn = el.propertyName ? propName(el.propertyName) : ts.isIdentifier(el.name) ? el.name.text : undefined;
            if (fn && CP_FUNCS.has(fn) && ts.isIdentifier(el.name)) named.set(el.name.text, fn);
          }
        }
      }
    }
    ts.forEachChild(node, collect);
  };
  collect(sf);

  const calleeFunc = (callee: ts.Expression): string | undefined => {
    const c = unwrap(callee);
    if (ts.isIdentifier(c)) return named.get(c.text);
    if (ts.isPropertyAccessExpression(c) && CP_FUNCS.has(c.name.text)) {
      const obj = unwrap(c.expression);
      if ((ts.isIdentifier(obj) && namespaces.has(obj.text)) || isCpLoad(obj)) return c.name.text;
    }
    return undefined;
  };

  // The options object of every child_process function is the last non-callback argument, at index 1 or later (index 0 is the command or file).
  const checkOptions = (raw: ts.Expression, depth: number): Verdict => {
    const e = unwrap(raw);
    if (depth > 4) return UNRESOLVED("options reference chain too deep");
    if (ts.isArrayLiteralExpression(e) || ts.isStringLiteralLike(e) || ts.isTemplateExpression(e) || ts.isNumericLiteral(e)) {
      return MISSING("no options argument");
    }
    if (ts.isObjectLiteralExpression(e)) {
      let spreadUnresolved = false;
      for (const p of e.properties) {
        if (ts.isSpreadAssignment(p)) {
          const r = checkOptions(p.expression, depth + 1);
          if (r.status === "ok") return OK;
          if (r.status === "unresolved") spreadUnresolved = true;
          continue;
        }
        if (propName(p.name) !== "windowsHide") continue;
        if (ts.isPropertyAssignment(p) && p.initializer.kind === ts.SyntaxKind.TrueKeyword) return OK;
        if (ts.isPropertyAssignment(p) && p.initializer.kind === ts.SyntaxKind.FalseKeyword) return MISSING("windowsHide is false");
        return UNRESOLVED("windowsHide is not a literal");
      }
      if (spreadUnresolved) return UNRESOLVED("options spread from a value not declared in this file");
      return MISSING("options object without windowsHide");
    }
    if (ts.isIdentifier(e)) {
      const candidates = inits.get(e.text) ?? [];
      if (candidates.length === 0) return UNRESOLVED(`options variable ${e.text} is not declared in this file`);
      const results = candidates.map((c) => checkOptions(c, depth + 1));
      if (results.some((r) => r.status === "ok")) return OK;
      if (results.every((r) => r.status === "missing")) return results[0];
      return UNRESOLVED(`options variable ${e.text} is not a literal with windowsHide`);
    }
    return UNRESOLVED("options value is not statically readable");
  };

  const sites: Site[] = [];
  const visitCalls = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = calleeFunc(node.expression);
      if (callee) {
        const args = node.arguments;
        let i = args.length - 1;
        while (i >= 0 && (ts.isArrowFunction(args[i]) || ts.isFunctionExpression(args[i]))) i--;
        const verdict = i < 1 ? MISSING("no options argument") : checkOptions(args[i], 0);
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        sites.push({ file, line, callee, ...verdict });
      }
    }
    ts.forEachChild(node, visitCalls);
  };
  visitCalls(sf);
  return sites;
}

function isSource(rel: string): boolean {
  return /\.(ts|mjs|cjs|js)$/.test(rel) && !/\.test\.(ts|mjs|cjs|js)$/.test(rel);
}

function listSources(): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) return;
    if (fs.statSync(abs).isFile()) {
      if (isSource(rel)) out.push(rel);
      return;
    }
    for (const entry of fs.readdirSync(abs)) {
      if (entry === "node_modules" || entry === "test" || entry === "tests" || entry.startsWith(".")) continue;
      walk(path.posix.join(rel, entry));
    }
  };
  for (const r of ROOTS) walk(r);
  return out.sort();
}

function scanTree(): Site[] {
  return listSources().flatMap((rel) => scanSource(rel, fs.readFileSync(path.join(root, rel), "utf8")));
}

test("every child_process call in the shipped sources passes windowsHide: true (D315)", () => {
  const sites = scanTree();
  const problems: string[] = [];
  for (const s of sites) {
    if (s.status === "ok") continue;
    const allowed = ALLOW.some((a) => a.file === s.file && a.line === s.line && a.callee === s.callee);
    if (!allowed) problems.push(`${s.file}:${s.line} ${s.callee}: ${s.reason}`);
  }
  assert.deepEqual(problems, [], "add windowsHide: true to the options of these calls, or list them in ALLOW with a reason");
  const unresolved = new Set(sites.filter((s) => s.status === "unresolved").map((s) => `${s.file}:${s.line}:${s.callee}`));
  for (const a of ALLOW) {
    assert.ok(unresolved.has(`${a.file}:${a.line}:${a.callee}`), `stale ALLOW entry ${a.file}:${a.line} ${a.callee}: no unresolved call there`);
  }
});

test("the scan finds child_process calls in the sources it covers", () => {
  const sites = scanTree();
  assert.ok(sites.length > 50, `only ${sites.length} child_process calls found; the scan may have lost its bindings`);
  assert.ok(sites.some((s) => s.status === "ok"), "no call passes windowsHide: the scan is not reading the options");
});

test("scanSource: a call with no options, or options without windowsHide, is missing", () => {
  const src = [
    'import { spawnSync, execFile } from "node:child_process";',
    'spawnSync("git", ["status"]);',
    'execFile("git", ["status"], { cwd: "/" }, () => {});',
    'spawnSync("git", ["status"], { stdio: "inherit", detached: true });',
  ].join("\n");
  assert.deepEqual(scanSource("a.ts", src).map((s) => [s.line, s.status]), [[2, "missing"], [3, "missing"], [4, "missing"]]);
});

test("scanSource: literal windowsHide true passes, directly, through a spread, or through a variable", () => {
  const src = [
    'import * as cp from "node:child_process";',
    'const base = { windowsHide: true };',
    'const opts = { cwd: "/", ...base };',
    'cp.spawn("a", [], { windowsHide: true, detached: true, stdio: "inherit" });',
    'cp.spawn("b", [], opts);',
    'cp.execFileSync("c", [], { ...base, encoding: "utf8" });',
    'cp.exec("d", { windowsHide: false });',
  ].join("\n");
  assert.deepEqual(scanSource("b.mjs", src).map((s) => [s.line, s.status]), [[4, "ok"], [5, "ok"], [6, "ok"], [7, "missing"]]);
});

test("scanSource: an options object built elsewhere is unresolved, and a regex exec is not a site", () => {
  const src = [
    'import { spawnSync } from "node:child_process";',
    'function run(cmd, opts) { return spawnSync(cmd, [], opts); }',
    'const re = /x/; re.exec("x");',
    'const other = { exec(s) { return s; } }; other.exec("y");',
  ].join("\n");
  const sites = scanSource("c.ts", src);
  assert.deepEqual(sites.map((s) => [s.line, s.callee, s.status]), [[2, "spawnSync", "unresolved"]]);
});

test("scanSource: require() destructuring and a dynamic import are read as child_process bindings", () => {
  const src = [
    'const { spawn: start } = require("node:child_process");',
    'start("x", []);',
    'const m = await import("child_process");',
    'm.execSync("y");',
  ].join("\n");
  assert.deepEqual(scanSource("d.cjs", src).map((s) => [s.line, s.callee, s.status]), [[2, "spawn", "missing"], [4, "execSync", "missing"]]);
});
