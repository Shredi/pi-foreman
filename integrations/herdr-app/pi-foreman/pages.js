// The page index of a session (<show dir>/pages/pages.json) as the sidebar reads it, pure so node tests import it and main.js, link.js and the
// list window draw with it. Moved from the pi-foreman-plan mod, which keeps no model of its own (docs/herdr.md, "Pages in the sidebar").

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** The only page file names a path is built from (`fileOfId` in extensions/core-adapter/pages.ts makes them). */
export const PAGE_FILE = /^(?:plan|result|note-\d{1,6})\.html$/;
export const MAX_PAGES = 40;
export const MAX_EVENTS = 50;
/** The largest page text read to open a copy (the host reads at most 1 MiB), in UTF-16 characters. */
export const MAX_PAGE_CHARS = 1024 * 1024;

const clean = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, max) : "");
const kindOfFile = (file) => (file.startsWith("plan") ? "plan" : file.startsWith("result") ? "result" : "note");

/** pages.json text to `{pages, events}`, or null when it is not an index. A page entry is kept only when its `file` matches
 *  PAGE_FILE (any other entry is dropped before a path can be built); id and kind come from the file name, never from the entry.
 *  Pages come newest first (`at`, then version); a page `{id, kind, file, title, state, version, at}` has `at` in ms or null;
 *  an event `{at, kind, text}` keeps the file order (oldest first). */
export function parsePages(text) {
  let d;
  try { d = JSON.parse(text); } catch { return null; }
  if (!isObj(d) || d.v !== 1 || !Array.isArray(d.pages)) return null;
  const when = (v) => { const t = typeof v === "string" ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : null; };
  const seen = new Set();
  const pages = [];
  for (const p of d.pages.slice(0, 200)) {
    if (!isObj(p) || typeof p.file !== "string" || !PAGE_FILE.test(p.file)) continue;
    const id = p.file.slice(0, -".html".length);
    if (seen.has(id)) continue;
    seen.add(id);
    pages.push({ id, kind: kindOfFile(p.file), file: p.file, title: clean(p.title, 120), state: clean(p.state, 40), version: Number.isInteger(p.version) && p.version >= 0 ? p.version : 0, at: when(p.at) });
  }
  pages.sort((a, b) => (b.at ?? 0) - (a.at ?? 0) || b.version - a.version);
  const events = [];
  for (const e of Array.isArray(d.events) ? d.events.slice(-MAX_EVENTS) : []) {
    if (!isObj(e) || typeof e.text !== "string") continue;
    events.push({ at: when(e.at), kind: clean(e.kind, 40), text: clean(e.text, 200) });
  }
  return { pages: pages.slice(0, MAX_PAGES), events };
}

/** The chip of a page: "plan v3 · waits for you" (a result has no version). */
export function chipText(p) {
  return `${p.kind}${p.kind === "result" ? "" : ` v${p.version}`}${p.state ? ` · ${p.state}` : ""}`;
}

/** What identifies the shown state of a page for the unseen dot: at, version and state. */
export const pageStamp = (p) => `${p.at ?? ""}|${p.version}|${p.state}`;

/** True when a page is not seen at its current stamp: `seenOf(id)` is the stamp last opened, undefined when never. */
export const pageUnseen = (p, seenOf) => p.state !== "settled" && seenOf(p.id) !== pageStamp(p);

/** The page file path of a session folder: `<show dir>/pages/<file>`, with the separator the dir uses; null for a name that is not a page file. */
export function pagePath(showDir, file) {
  if (typeof showDir !== "string" || !showDir || typeof file !== "string" || !PAGE_FILE.test(file)) return null;
  const sep = showDir.includes("\\") && !showDir.includes("/") ? "\\" : "/";
  return `${showDir.replace(/[\\/]+$/, "")}${sep}pages${sep}${file}`;
}

/** The session id of a show id folder (`ID_RE` of extensions/core-adapter/show.ts). */
const SHOW_ID = /^[A-Za-z0-9._-]{1,128}$/;

/** A path with the shape `…/show/<id>/pages/<page file>` (either separator): `{showDir, file}` (the folder above `pages/`, and the page file), or null.
 *  The shape of `pageFileOf` in extensions/core-adapter/pages-cli.ts, without the file checks only the machine of the file can make. */
export function parsePagePath(path) {
  if (typeof path !== "string" || path.length > 4096 || /[\u0000-\u001f]/.test(path)) return null;
  const parts = path.split(/[\\/]/);
  const n = parts.length;
  if (n < 5 || parts[n - 4] !== "show" || !SHOW_ID.test(parts[n - 3]) || parts[n - 3] === "." || parts[n - 3] === ".." || parts[n - 2] !== "pages" || !PAGE_FILE.test(parts[n - 1])) return null;
  const sep = path.includes("\\") && !path.includes("/") ? "\\" : "/";
  return { showDir: parts.slice(0, n - 2).join(sep), file: parts[n - 1] };
}
