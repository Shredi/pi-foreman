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

// A mod pane or an addressless session does not identify a terminal.
export const termId = (v) => typeof v === "string" && v !== "" ? v : null;
export const sameTerminal = (a, b) => termId(a) !== null && a === b;

/** The `run` calls that bring the tab of `terminal` forward: `space.select {id}` when its space is not the shown one, `tab.select {id}` when its tab is not
 *  its space's shown one; `[]` when both are shown or the terminal is in no tab. Selecting changes what is shown only: it closes or hides no float or popup. */
export function raiseCalls(panes, spaces, terminal) {
  const tab = (Array.isArray(panes) ? panes : []).find((p) => sameTerminal(p?.terminal, terminal))?.tab;
  if (typeof tab !== "string") return [];
  for (const s of Array.isArray(spaces) ? spaces : []) {
    const t = (Array.isArray(s?.tabs) ? s.tabs : []).find((x) => x?.id === tab);
    if (!t) continue;
    const out = [];
    if (s.active !== true && typeof s.id === "string") out.push(["space.select", { id: s.id }]);
    if (t.active !== true) out.push(["tab.select", { id: tab }]);
    return out;
  }
  return [];
}

/** True when `terminal` is placed in a tab of THIS computer: a `panes()` entry names it and that entry's tab sits in a `spaces()` entry whose `machine` is null
 *  (`herdr.d.ts`). A popup, float or hidden terminal has no pane, a remote one sits in a space with a machine. herdr-web-browser finds its owner in the tabs
 *  and, when it is in none, splits whatever pane has focus (possibly a remote one), so only a placed local terminal may be an owner. */
export function placedLocal(panes, spaces, terminal) {
  if (!termId(terminal)) return false;
  const tabs = new Set();
  for (const s of Array.isArray(spaces) ? spaces : []) {
    if (!s || (s.machine !== null && s.machine !== undefined && s.machine !== "")) continue;
    for (const t of Array.isArray(s.tabs) ? s.tabs : []) if (typeof t?.id === "string") tabs.add(t.id);
  }
  return (Array.isArray(panes) ? panes : []).some((p) => sameTerminal(p?.terminal, terminal) && tabs.has(p.tab));
}

/** The owner terminal of a browser open in herdr tab `tab`: the stored owner of that tab while its terminal still exists (`live`: a Set of addresses), is
 *  no browser view and is placed, else the focused terminal when it is on that tab, else the clicked session's terminal, else the focused terminal of another
 *  tab (a browser view never). Only a terminal for which `placed(address)` holds (a tab of this computer; default: any) is picked: a clicked popup terminal
 *  or a focused remote one gives none. `{owner, store}`: store is true when a new owner was picked for the tab of the click and is to be kept. */
export function chooseOwner({ stored, live, isBrowser, tab, focusedTab, focusedTerm, clicked, placed = () => true, parentOf = () => null }) {
  const ok = (a) => termId(a) !== null && !isBrowser(a) && placed(a);
  if (termId(stored) && live.has(stored) && ok(stored)) return { owner: stored, store: false };
  const onTab = focusedTab === tab || tab === "" || tab === undefined || tab === null;
  let origin = null; // a clicked popup/float terminal sits in no tab: its parent (opener), up to 4 levels, standing in; a remote one ends the walk with no owner
  let remoteOrigin = false;
  if (termId(clicked) && !ok(clicked)) {
    let a = clicked;
    for (let i = 0; i < 4; i++) {
      a = parentOf(a);
      if (!termId(a)) break;
      if (a.includes("/")) { remoteOrigin = true; break; }
      if (ok(a)) { origin = a; break; }
    }
  }
  if (remoteOrigin) return { owner: null, store: false };
  const pick = [onTab ? focusedTerm : null, clicked, origin].find(ok) ?? origin ?? (ok(focusedTerm) ? focusedTerm : null);
  return { owner: pick, store: Boolean(termId(pick) && (onTab || sameTerminal(pick, clicked) || sameTerminal(pick, origin)) && typeof tab === "string" && tab !== "") };
}

/** True when the herdr tab `tab` is on another computer: its space's `machine` is set (`spaces()`, `herdr.d.ts` SpaceInfo.machine; null is this computer).
 *  Without space info for the tab, the `<machine>/` prefix of the tab or owner id says it. */
export function tabIsRemote(spaces, tab, owner) {
  const space = (Array.isArray(spaces) ? spaces : []).find((s) => Array.isArray(s?.tabs) && s.tabs.some((t) => t?.id === tab));
  if (space) return typeof space.machine === "string" && space.machine !== "";
  return (typeof tab === "string" && tab.includes("/")) || termId(owner)?.includes("/") === true;
}

// ---- the list window ------------------------------------------------------------------------------------------------------

/** The pages of the list window, each with its clicked target and (separately) its tab's browser owner.
 *  `sessions`: [{machine, dir, label, target, tab, owner, remote, pages}]; `unreadOnly` keeps pages not seen at their stamp. */
export function windowPages(sessions, seen, unreadOnly) {
  const out = [];
  for (const s of sessions) {
    const of = seenOfDir(seen, s.machine, s.dir);
    const target = s.target ? { ...s.target, address: termId(s.target.address), parent: termId(s.target.parent) } : null;
    for (const p of s.pages) {
      if (unreadOnly && !pageUnseen(p, of)) continue;
      out.push({ machine: s.machine ?? null, dir: s.dir, session: s.label ?? "", target, tab: s.tab ?? "", owner: termId(s.owner), remote: s.remote === true, id: p.id, kind: p.kind, file: p.file, title: p.title, state: p.state, version: p.version, at: p.at });
    }
  }
  return out;
}

// ---- pane labels and native agent ages -------------------------------------------------------------------------------------

/** Plan renames without changing the saved ownership. `goodRead` can name which pane ids have a fresh radar feed. */
export function paneRenames(panes, names, goodRead, previous) {
  const good = typeof goodRead === "function" ? goodRead : () => goodRead;
  const owners = { ...previous };
  const calls = [];
  const live = new Set(panes.map((p) => p.pane));
  for (const id of Object.keys(owners)) if (!live.has(id) && good(id)) delete owners[id];
  for (const p of panes) {
    const entry = owners[p.pane];
    const actual = p.name ?? "";
    if (entry?.userOwned) continue;
    if (entry?.managed !== undefined && actual !== entry.managed) {
      owners[p.pane] = { userOwned: true };
      continue;
    }
    if (!good(p.pane)) continue;
    const terminal = termId(p.terminal);
    if (!terminal) continue;
    const name = names.get(terminal) || "";
    if (name && actual !== name && (!actual || entry?.managed === actual)) {
      calls.push({ pane: p.pane, name });
      owners[p.pane] = { managed: name };
    } else if (!name && entry?.managed === actual) {
      calls.push({ pane: p.pane, name: "" });
      delete owners[p.pane];
    } else if (actual && !entry) {
      owners[p.pane] = { userOwned: true };
    }
  }
  return { calls, owners };
}

/** Use the native status time when known; otherwise keep the first local observation of this status. */
export function trackAgents(changed, list, now) {
  let next = changed;
  for (const a of list) {
    const address = termId(a.address);
    if (!address) continue;
    const s = a.status === "done" ? "idle" : a.status;
    const prev = next[address];
    const at = Number.isFinite(a.since) ? a.since : prev && prev.s === s ? prev.at : now;
    if (prev && prev.s === s && prev.at === at) continue;
    if (next === changed) next = { ...changed };
    next[address] = { s, at };
  }
  return next;
}

// ---- served pages ----------------------------------------------------------------------------------------------------------

/** The page root id of a served URL `<base>/<id>/<file>` (`<id>` is 26 characters of a-z and 2-7, see pageserver.ts), or null. */
export function servedRoot(url) {
  const m = /^https?:\/\/[^/?#]+(?:\/[^?#]*)?\/([a-z2-7]{26})\/[^/?#]+$/.exec(String(url ?? ""));
  return m ? m[1] : null;
}

/** The key `pi-foreman.pageRoots` holds for a page root id: the SHA-256 of the id in hex (the id is a secret, and shared state is readable by every mod
 *  and kept in a plain file). `createHash` is the host's `crypto.createHash`; null when the host has none (nothing is stored or found then). */
export function rootKey(id, createHash = globalThis.crypto?.createHash?.bind(globalThis.crypto)) {
  if (typeof id !== "string" || !ROOT_ID.test(id) || typeof createHash !== "function") return null;
  try { return createHash("sha256").update(id).digest("hex"); } catch { return null; }
}

const ROOT_ID = /^[a-z2-7]{26}$/;

/** `roots` without the keys that are raw root ids (an older version stored them); the same object when there are none. */
export function dropRawRoots(roots) {
  if (!isObj(roots)) return roots;
  const keep = Object.entries(roots).filter(([k]) => !ROOT_ID.test(k));
  return keep.length === Object.keys(roots).length ? roots : Object.fromEntries(keep);
}

/** `roots` (`{root key: show dir}`, see rootKey) with `id` pointing to `dir`; the same object when it already does. */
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
