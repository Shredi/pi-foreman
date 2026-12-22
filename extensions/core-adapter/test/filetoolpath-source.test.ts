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

test("adapter file-tool input paths are read only by filetoolpath.ts", () => {
  const offenders: string[] = [];
  for (const name of ["index.ts", "editmode.ts", "triage.ts", "judgesiblings.ts"]) {
    const source = ts.createSourceFile(name, readFileSync(new URL(`../${name}`, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
    function toolArgs(expr: ts.Expression): boolean {
      const node = unwrap(expr);
      if (argumentNames.has(property(node) ?? field(node) ?? "")) return true;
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
      if (direct || binding) offenders.push(`${name}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
      ts.forEachChild(node, check);
    }
    check(source);
  }
  assert.deepEqual(offenders, [], "use the Pi file-tool path accessor");
});
