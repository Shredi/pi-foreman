// Which operand of a delete names a link itself. A leaf module (imports nothing), so both the floors and the write targets read it.

/** The operand `w` is judged on the link itself: a plain `rm` / `unlink` / `rmdir` (no `-r`/`-R`/`--recursive`) of a name without a trailing slash. `prog` is the lower-case base name. */
export function linkOperand(prog: string, argv: readonly string[], w: string): boolean {
  if (prog !== "rm" && prog !== "unlink" && prog !== "rmdir") return false;
  const opts: string[] = [];
  for (const a of argv) {
    if (a === "--") break;
    if (a.startsWith("-") && a !== "-") opts.push(a);
  }
  if (opts.some((a) => a === "--recursive" || (!a.startsWith("--") && /[rR]/.test(a)))) return false;
  return !/[\\/]$/.test(w);
}
