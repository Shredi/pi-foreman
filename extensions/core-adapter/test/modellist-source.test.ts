import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const exempt = new Set(["modellist.ts"]);
const field = (node: ts.Node): string | undefined => ts.isIdentifier(node) || ts.isStringLiteralLike(node) ? node.text : undefined;
const property = (node: ts.Node): string | undefined => ts.isPropertyAccessExpression(node) ? node.name.text
  : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : undefined;
const binding = (node: ts.BindingElement): string | undefined => ts.isObjectBindingPattern(node.parent) ? field(node.propertyName ?? node.name) : undefined;

function strongReads(name: string, text: string): string[] {
  if (exempt.has(name) || !text.includes("strong")) return [];
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const options = { noResolve: true, noLib: true, types: [] };
  const program = ts.createProgram([name], options, { ...ts.createCompilerHost(options), getSourceFile: (file) => file === name ? source : undefined });
  const offenders: string[] = [];
  function strongObject(node: ts.Node | undefined, seen = new Set<ts.Node>()): boolean {
    if (!node || seen.has(node)) return false;
    seen.add(node);
    if (property(node) === "strong") return true;
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) {
      return strongObject(node.expression, seen);
    }
    if (ts.isBinaryExpression(node)) return strongObject(node.left, seen) || strongObject(node.right, seen);
    if (ts.isConditionalExpression(node)) return strongObject(node.whenTrue, seen) || strongObject(node.whenFalse, seen);
    if (ts.isIdentifier(node)) {
      const decl = program.getTypeChecker().getSymbolAtLocation(node)?.valueDeclaration;
      if (decl && ts.isVariableDeclaration(decl)) return strongObject(decl.initializer, seen);
      if (decl && ts.isBindingElement(decl)) return binding(decl) === "strong";
    }
    return false;
  }
  function visit(node: ts.Node): void {
    const direct = (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && property(node) === "model" && strongObject(node.expression);
    const parent = ts.isBindingElement(node) ? node.parent.parent : undefined;
    const destructured = ts.isBindingElement(node) && binding(node) === "model" && parent !== undefined
      && (ts.isBindingElement(parent) ? binding(parent) === "strong" : ts.isVariableDeclaration(parent) && strongObject(parent.initializer));
    const path = ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) ? /(?:^|\.)strong\.model(?:\.|$)/.test(node.text) : false;
    if (direct || destructured || path) offenders.push(`${name}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return offenders;
}

const adapter = new URL("../", import.meta.url);
const check = (offenders: string[]): void => assert.deepEqual(offenders, [], "read resolved role models through modellist.ts");

test("only modellist can read legacy resolved strong model fields", () => {
  check(readdirSync(adapter).filter((name) => name.endsWith(".ts")).flatMap((name) =>
    strongReads(name, readFileSync(new URL(name, adapter), "utf8"))));
});

test("planted strong model property and path reads both fail the source check", () => {
  const file = "modelcheck.ts";
  const text = "export function mappedModels(e) { return e.model; }\nfunction familyWarnings(roles) {}\n";
  check(strongReads(file, text));
  assert.deepEqual(strongReads(file, text.replace("return e.model", "return e.strong.model")), [`${file}:1`]);
  for (const read of [
    "return roles.explorer?.strong?.model;",
    'return roles.explorer["strong"]["model"];',
    "const rung = roles.explorer.strong; return rung.model;",
    "const rung = roles.explorer.strong ?? other; return rung.model;",
    "const rung = roles.explorer && roles.explorer.strong; return rung.model;",
    "return (roles.explorer.strong satisfies Rung).model;",
    "const { strong: { model } } = roles.explorer; return model;",
    'return get(roles, "explorer.strong.model");',
    'return get(roles, `${role}.strong.model`);',
  ]) {
    const mutation = text.replace("familyWarnings(roles) {}", `familyWarnings(roles) { ${read} }`);
    const offenders = strongReads(file, mutation);
    assert.deepEqual(offenders, [`${file}:2`]);
    assert.throws(() => check(offenders), /read resolved role models through modellist/);
  }
});

test("strong keywords, rung names and strongAbove are not model reads", () => {
  check(strongReads("ladder.ts", `
    type Rung = "default" | "strong";
    const rung: Rung = "strong";
    const { strong } = localRungNames;
    const strongName = localRungNames["strong"];
    return input.model === "strong" && (role.strongAbove ?? get(settings, "ladder.strongAbove"));
  `));
});
