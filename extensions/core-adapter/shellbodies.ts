import type { ParsedScript, SyntaxNode, Word } from "unbash";

/** Definitions that run unconditionally in the script's own shell, in statement order. */
export function unconditionalDefinitions(script: ParsedScript): Set<SyntaxNode> | undefined {
  let definitions: Set<SyntaxNode> | undefined;
  for (const st of script.commands) {
    if (st.background) continue;
    const n = st.command.type === "AndOr" ? st.command.commands[0] : st.command;
    // A redirect on the body would run at every call. Pipelines (including negation) are not definitions in this shell.
    if (n?.type !== "Function" || n.body.type === "Redirected") continue;
    const name = n.name;
    if (name.text !== name.value || /[\\/]/.test(name.text) || name.text.startsWith("~") || name.parts?.some((p) => p.type !== "Literal")) continue;
    (definitions ??= new Set()).add(n);
  }
  return definitions;
}

/**
 * Whether the part of `w` after its last literal `/` (the whole word when it has none) is plain text: no expansion, quoted expansion, substitution, glob or brace in it. Read from the
 * parser's word parts. `$V/bin/pip` and `~/bin/tool` are plain, `$E`, `"$E"`, `${E}h`, `$V/bin/s$X` and `{rm,-rf}`, `$'sh'` and `$"sh"` (parts `wordOf` does not decode) are not.
 */
export function lastComponentLiteral(w: Word): boolean {
  let lit = true;
  const go = (parts: readonly any[]): void => {
    for (const p of parts) {
      if (p.type === "DoubleQuoted") go(p.parts);
      else if (p.type === "Literal" || p.type === "SingleQuoted") {
        if (String(p.value).includes("/")) lit = true;
      } else lit = false;
    }
  };
  if (w.parts) go(w.parts);
  return lit;
}

const BODY_NODES = new Set(["Function", "Select", "Coproc", "ArithmeticFor"]);

/** `text` without its closing `done` or `}` and the blanks and `;` around it (what `/[\s;]*(?:\bdone|\})\s*$/` cut, in one pass: that expression backtracks quadratically on a long run of blanks and `;`). */
function stripLoopEnd(text: string): string {
  let end = text.length;
  while (end > 0 && /\s/.test(text[end - 1]!)) end--;
  if (text[end - 1] === "}") end--;
  else if (text.slice(Math.max(0, end - 4), end) === "done" && (end < 5 || !/\w/.test(text[end - 5]!))) end -= 4;
  else return text;
  while (end > 0 && (text[end - 1] === ";" || /\s/.test(text[end - 1]!))) end--;
  return text.slice(0, end);
}
export function ownBody(n: SyntaxNode, cmd: string): string | null {
  const b = BODY_NODES.has(n.type) ? (n as { body?: { pos: number; end: number; type: string } }).body : undefined;
  // a select or arithmetic for body ends before its heredocs: the slice runs to the end of the node, less the closing `done` or `}`
  if (b && typeof b === "object" && b.type !== "Word") return n.type === "Select" || n.type === "ArithmeticFor" ? stripLoopEnd(cmd.slice(b.pos, n.end)) : cmd.slice(b.pos, b.end);
  return null;
}
