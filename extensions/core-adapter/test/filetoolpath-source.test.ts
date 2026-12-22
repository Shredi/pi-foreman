import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

// Check raw tool argument objects, not arbitrary fields named `path` (plans, ledgers,
// attachments, and non-file extension tool parameters also have paths).
const argumentNames = new Set(["input", "arguments", "inp", "args", "rin"]);
const field = (node: ts.Node | undefined): string | undefined => node && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) ? node.text : undefined;
function property(node: ts.Node): string | undefined {
  return ts.isPropertyAccessExpression(node) ? node.name.text : ts.isElementAccessExpression(node) ? field(node.argumentExpression) : undefined;
}
function unwrap(node: ts.Expression): ts.Expression {
  return ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) ? unwrap(node.expression) : node;
}

function rawPathReads(name: string, text: string): string[] {
  const offenders: string[] = [];
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  // Resolve local declarations so a shadowed alias does not taint unrelated `.path` fields.
  const options = { noResolve: true, noLib: true, types: [] };
  const checker = ts.createProgram([name], options, {
    ...ts.createCompilerHost(options),
    getSourceFile: (file) => file === name ? source : undefined,
  }).getTypeChecker();
  function toolArgs(expr: ts.Expression): boolean {
    const node = unwrap(expr);
    if (argumentNames.has(property(node) ?? field(node) ?? "")) return true;
    if (ts.isIdentifier(node)) {
      const decl = checker.getSymbolAtLocation(node)?.valueDeclaration;
      if (decl && ts.isVariableDeclaration(decl) && decl.initializer) {
        const init = unwrap(decl.initializer);
        return (ts.isPropertyAccessExpression(init) || ts.isElementAccessExpression(init))
          && property(init) === "input" && field(unwrap(init.expression)) === "event";
      }
    }
    if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || node.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
      return toolArgs(node.left) || toolArgs(node.right);
    }
    if (ts.isConditionalExpression(node)) return toolArgs(node.whenTrue) || toolArgs(node.whenFalse);
    return false;
  }
  function check(node: ts.Node): void {
    const direct = (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && property(node) === "path" && toolArgs(node.expression);
    const binding = ts.isVariableDeclaration(node) && !!node.initializer && toolArgs(node.initializer) && ts.isObjectBindingPattern(node.name)
      && node.name.elements.some((e) => field(e.propertyName ?? e.name) === "path");
    const rawHelper = ts.isCallExpression(node) && (property(unwrap(node.expression)) ?? field(unwrap(node.expression))) === "changedFileOf";
    if (direct || binding || rawHelper) offenders.push(`${name}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
    ts.forEachChild(node, check);
  }
  check(source);
  return offenders;
}

test("adapter file-tool input paths are read only by filetoolpath.ts", () => {
  const offenders = ["index.ts", "editmode.ts", "triage.ts", "judgesiblings.ts"].flatMap((name) =>
    rawPathReads(name, readFileSync(new URL(`../${name}`, import.meta.url), "utf8")));
  assert.deepEqual(offenders, [], "use the Pi file-tool path accessor");
});

const mutations = {
  "direct event.input.path": "const writtenFile = (event.input as Record<string, unknown>).path;",
  "alias params.path": "const params = event.input as Record<string, unknown>; const writtenFile = params.path;",
  "changedFileOf call": "const writtenFile = changedFileOf(event.toolName, event.input);",
  "destructured path from an alias": "const params = event.input; const { path: writtenFile } = params;",
};
for (const [label, replacement] of Object.entries(mutations)) {
  test(`rejects raw file-tool path mutation: ${label}`, () => {
    const original = "const writtenFile = target && (event.toolName === \"write\" || event.toolName === \"edit\") ? target.file : null;";
    const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    const start = source.indexOf(original);
    assert.notEqual(start, -1, "mutation target exists");
    const line = source.slice(0, start).split("\n").length;
    assert.deepEqual(rawPathReads("index.ts", source.replace(original, replacement)), [`index.ts:${line}`]);
  });
}

test("ignores unrelated path fields, including a shadowed alias", () => {
  assert.deepEqual(rawPathReads("index.ts", `
    function onTool(event) {
      const params = event.input;
      function display(params) { return params.path; }
      return display({ path: params.label });
    }
    const plan = { path: "plan.md" };
    const path = plan.path;
  `), []);
});
