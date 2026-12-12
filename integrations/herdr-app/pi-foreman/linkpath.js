// The path of a file link clicked in a terminal of another computer, pure so node tests import it (D15). Herdr gives such a handler no path
// (`link.path` is null), so it comes from `link.raw`: a `file:` URI is decoded, a plain path loses a `:line[:column]` or `#Lline` suffix only when
// Herdr reported that line, and a relative path is joined with the terminal's cwd.
import { parsePagePath } from "./pages.js";

const SUFFIX = /(?::(\d+)(?:-\d+)?(?::(\d+))?|#L(\d+)(?:-L?\d+)?)$/;

/** The path text named by `raw` (decoded `file:` URI or plain path with its coordinate suffix cut), or null. `line`/`column` are what Herdr reported. */
export function rawPath(raw, line, column) {
  if (typeof raw !== "string" || raw === "" || raw.length > 4096) return null;
  if (/^file:/i.test(raw)) {
    const m = /^file:\/\/([^/]*)(\/[^?#]*)/i.exec(raw);
    if (!m || (m[1] !== "" && m[1].toLowerCase() !== "localhost")) return null;
    try { const p = decodeURIComponent(m[2]); return /^\/[A-Za-z]:[\\/]/.test(p) ? p.slice(1) : p; } catch { return null; }
  }
  let p = raw;
  const m = SUFFIX.exec(raw);
  if (m && Number.isInteger(line) && Number(m[1] ?? m[3]) === line && (m[2] === undefined || Number(m[2]) === column)) p = raw.slice(0, m.index);
  return p || null;
}

const absolute = (p) => p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\");

/** The absolute path of a remote file link, or null (no raw text, a relative path without a cwd). `.` segments go; a `..` segment is kept (the shape check refuses it). */
export function remoteFilePath({ raw, line, column, cwd }) {
  const p = rawPath(raw, line, column);
  if (p === null) return null;
  let full = p;
  if (!absolute(p)) {
    if (typeof cwd !== "string" || cwd === "" || !absolute(cwd)) return null;
    full = `${cwd.replace(/[\\/]+$/, "")}${cwd.includes("\\") && !cwd.includes("/") ? "\\" : "/"}${p}`;
  }
  const sep = full.includes("\\") && !full.includes("/") ? "\\" : "/";
  const parts = full.split(/[\\/]/).filter((s, i) => s !== "." || i === 0);
  return parts.join(sep);
}

/** `{showDir, file}` of a remote file link that has the page shape `show/<id>/pages/<page file>`, else null. */
export const remotePage = (click) => parsePagePath(remoteFilePath(click));
