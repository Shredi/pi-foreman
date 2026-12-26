/** Control, line-separator and bidi characters out of a path from Python, cut to 120 characters. */
export function cleanArchivePath(s: string): string {
  const t = s.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, "?");
  return t.length > 120 ? `${t.slice(0, 117)}...` : t;
}

/** A short report of what could be left out; not a removal decision. */
export function disposableArchiveSummary(value: unknown, removing: boolean): string {
  if (!value || typeof value !== "object") return "";
  const { leftOutDisposable, leftOutDisposableMore } = value as { leftOutDisposable?: unknown; leftOutDisposableMore?: unknown };
  const paths = Array.isArray(leftOutDisposable) ? leftOutDisposable.filter((p): p is string => typeof p === "string") : [];
  if (!paths.length) return "";
  const more = typeof leftOutDisposableMore === "number" && Number.isSafeInteger(leftOutDisposableMore) && leftOutDisposableMore > 0 ? leftOutDisposableMore : 0;
  return `${paths.length + more} disposable paths not archived; ${removing ? "go with" : "stay in"} the worktree: ${paths.slice(0, 3).map(cleanArchivePath).join(", ")}`;
}
