// The gpui-free logic of the page buttons, pure so node tests import it: main.js (sidebar and list window) and link.js draw and decide with it.
import { pageUnseen } from "./pages.js";
import { fmtSince } from "./model.js";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export const kindLabel = (kind) => (kind === "plan" ? "Plan" : kind === "note" ? "Note" : "Result");

/** The unread pages of one session: `seenOf(id)` is the stamp last seen (see pageStamp). The dot, the "N new" pill and the list window all count with this. */
export const unreadPages = (pages, seenOf) => pages.filter((p) => pageUnseen(p, seenOf));

/** The info text of line 2 for the newest page `p` (null: no page): `{head, fresh, tail, text}`. Unread: "Plan · title · new"; seen: "Plan · title · 3d"
 *  (no age when the page has no time). No page: `{head: "no pages yet", fresh: false, tail: "", text: "no pages yet"}`. */
export function pageInfo(p, seenOf, now) {
  if (!p) return { head: "no pages yet", fresh: false, tail: "", text: "no pages yet" };
  const head = `${kindLabel(p.kind)} · ${p.title || p.id}`;
  const fresh = pageUnseen(p, seenOf);
  const tail = fresh ? "new" : p.at ? fmtSince(now - p.at) : "";
  return { head, fresh, tail, text: tail ? `${head} · ${tail}` : head };
}

/** What the left of line 2 shows, first match: the first PR row (`prRows` > 0), else the status or waits text, else the newest page, else "no pages yet". */
export function line2Kind({ prRows = 0, statusText = "", hasPage = false }) {
  if (prRows > 0) return "pr";
  if (statusText) return "status";
  return hasPage ? "page" : "none";
}

/** The group of a card: `{plan, note, notes, planUnseen, list}` from the session's pages (newest first). `plan`/`note` are the page to open (null: the
 *  button is greyed with its "No plan/note/pages yet" tooltip), `notes` the count of notes, `list` whether the list button works. */
export function groupOf(pages, seenOf) {
  const plan = pages.find((p) => p.kind === "plan") ?? null;
  const notes = pages.filter((p) => p.kind === "note");
  return { plan, note: notes[0] ?? null, notes: notes.length, planUnseen: plan ? pageUnseen(plan, seenOf) : false, list: pages.length > 0 };
}

// ---- seen state ------------------------------------------------------------------------------------------------------

/** The key of one page in the shared `pi-foreman.seen` object: `<machine or local>:<show dir>|<page id>` (a local and a remote show dir can share a path). */
export const seenKey = (machine, dir, id) => `${machine || "local"}:${dir}|${id}`;

/** `seenOf(id)` of one session's pages in a `pi-foreman.seen` object. */
export const seenOfDir = (seen, machine, dir) => (id) => (isObj(seen) ? seen[seenKey(machine, dir, id)] : undefined);

/** `seen` with one page marked as seen at its stamp (a new object; the shared value is replaced, not edited). */
export const markSeen = (seen, machine, dir, id, stamp) => ({ ...(isObj(seen) ? seen : {}), [seenKey(machine, dir, id)]: stamp });

/** `seen` without the entries of sessions the radar no longer lists. `listed`: Map machine key (`local` or the machine name) -> Set of its listed show dirs;
 *  `good`: the machine keys whose radar read in this Herdr run succeeded. An entry of a machine without a good read stays (a failed read lists nothing, which
 *  says nothing about the sessions), and nothing is pruned before the first good read. Answers the same object when nothing goes, so the caller writes only on a change. */
export function pruneSeen(seen, listed, good) {
  if (!isObj(seen)) return seen;
  const out = {};
  let dropped = false;
  for (const [k, v] of Object.entries(seen)) {
    const bar = k.lastIndexOf("|");
    let keep = true;
    if (bar > 0) {
      for (const m of good) {
        if (!k.startsWith(`${m}:`)) continue;
        keep = (listed.get(m) ?? new Set()).has(k.slice(m.length + 1, bar));
        break;
      }
    }
    if (keep) out[k] = v; else dropped = true;
  }
  return dropped ? out : seen;
}

// ---- the owner of a browser view -----------------------------------------------------------------------------------------

/** The owner terminal of a browser open in herdr tab `tab`: the stored owner of that tab while its terminal still exists (`live`: a Set of addresses) and is
 *  no browser view, else the focused terminal when it is on that tab, else the clicked session's terminal (a browser view never). `{owner, store}`: store is true
 *  when a new owner was picked and is to be kept for the tab. */
export function chooseOwner({ stored, live, isBrowser, tab, focusedTab, focusedTerm, clicked }) {
  if (typeof stored === "string" && live.has(stored) && !isBrowser(stored)) return { owner: stored, store: false };
  const onTab = focusedTab === tab || tab === "" || tab === undefined || tab === null;
  const pick = [onTab ? focusedTerm : null, clicked].find((a) => typeof a === "string" && a !== "" && !isBrowser(a)) ?? null;
  return { owner: pick, store: pick !== null && typeof tab === "string" && tab !== "" };
}

/** True when the herdr tab `tab` is on another computer: its space's `machine` is set (`spaces()`, `herdr.d.ts` SpaceInfo.machine; null is this computer).
 *  Without space info for the tab, the `<machine>/` prefix of the tab or owner id says it. */
export function tabIsRemote(spaces, tab, owner) {
  const space = (Array.isArray(spaces) ? spaces : []).find((s) => Array.isArray(s?.tabs) && s.tabs.some((t) => t?.id === tab));
  if (space) return typeof space.machine === "string" && space.machine !== "";
  return [tab, owner].some((a) => typeof a === "string" && a.includes("/"));
}

// ---- the list window ------------------------------------------------------------------------------------------------------

/** The pages of the list window, one entry per page, each with the tab and owner of its own session (the "N new" list spans several tabs; the window never
 *  asks for the focused terminal). `sessions`: [{machine, dir, label, tab, owner, remote, pages}]; `unreadOnly` keeps the pages not seen at their stamp. */
export function windowPages(sessions, seen, unreadOnly) {
  const out = [];
  for (const s of sessions) {
    const of = seenOfDir(seen, s.machine, s.dir);
    for (const p of s.pages) {
      if (unreadOnly && !pageUnseen(p, of)) continue;
      out.push({ machine: s.machine ?? null, dir: s.dir, session: s.label ?? "", tab: s.tab ?? "", owner: s.owner ?? null, remote: s.remote === true, id: p.id, kind: p.kind, file: p.file, title: p.title, state: p.state, version: p.version, at: p.at });
    }
  }
  return out;
}

// ---- served pages ----------------------------------------------------------------------------------------------------------

/** The page root id of a served URL `<base>/<id>/<file>` (`<id>` is 26 characters of a-z and 2-7, see pageserver.ts), or null. */
export function servedRoot(url) {
  const m = /^https?:\/\/[^/?#]+(?:\/[^?#]*)?\/([a-z2-7]{26})\/[^/?#]+$/.exec(String(url ?? ""));
  return m ? m[1] : null;
}

/** `roots` (`{root id: show dir}`) with `id` pointing to `dir`; the same object when it already does. */
export function withRoot(roots, id, dir) {
  const cur = isObj(roots) ? roots : {};
  return cur[id] === dir ? roots : { ...cur, [id]: dir };
}

/** `roots` without the page roots of show dirs this computer's radar no longer lists (`dirs`: a Set); the same object when nothing goes. */
export function pruneRoots(roots, dirs) {
  if (!isObj(roots)) return roots;
  const keep = Object.entries(roots).filter(([, d]) => dirs.has(d));
  return keep.length === Object.keys(roots).length ? roots : Object.fromEntries(keep);
}
