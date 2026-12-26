export const CLOSE_TEXT = "foreman:close";

/** `foreman:close` / `foreman:close <path>` (the whole text, trimmed); null = not a close request. */
export function parseCloseText(text: unknown): { path?: string } | null {
  if (typeof text !== "string") return null;
  const t = text.trim();
  if (t === CLOSE_TEXT) return {};
  const m = /^foreman:close (\S[^\r\n]*)$/.exec(t);
  return m ? { path: m[1].trim() } : null;
}
