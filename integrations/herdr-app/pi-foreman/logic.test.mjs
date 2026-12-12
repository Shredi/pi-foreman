import test from "node:test";
import assert from "node:assert/strict";
import { pageStamp, pagePath, parsePagePath } from "./pages.js";
import {
  kindLabel, unreadPages, pageInfo, line2Kind, groupOf, seenKey, seenOfDir, markSeen, pruneSeen, chooseOwner, placedLocal, tabIsRemote, windowPages, servedRoot, withRoot,
} from "./logic.js";

const page = (id, o = {}) => ({ id, kind: id.startsWith("plan") ? "plan" : id.startsWith("note") ? "note" : "result", file: `${id}.html`, title: id, state: "draft", version: 1, at: 1000, ...o });

test("line 2 shows the first PR row, else the status or waits text, else the newest page, else nothing", () => {
  assert.equal(line2Kind({ prRows: 2, statusText: "waiting", hasPage: true }), "pr");
  assert.equal(line2Kind({ prRows: 0, statusText: "waiting", hasPage: true }), "status");
  assert.equal(line2Kind({ prRows: 0, statusText: "", hasPage: true }), "page");
  assert.equal(line2Kind({ prRows: 0, statusText: "", hasPage: false }), "none");
  assert.equal(line2Kind({}), "none");
});

test("page info: unread says new, seen says the age, no page says no pages yet", () => {
  const p = page("plan", { title: "My plan", at: 0 });
  const unseen = () => undefined;
  assert.deepEqual(pageInfo(p, unseen, 5 * 60000), { head: "Plan · My plan", fresh: true, tail: "new", text: "Plan · My plan · new" });
  const seen = () => pageStamp(p);
  assert.deepEqual(pageInfo({ ...p, at: 1 }, () => pageStamp({ ...p, at: 1 }), 3 * 86400000 + 1), { head: "Plan · My plan", fresh: false, tail: "3d", text: "Plan · My plan · 3d" });
  assert.equal(pageInfo({ ...p, at: null }, () => pageStamp({ ...p, at: null }), 9).text, "Plan · My plan", "no time: no age");
  assert.equal(pageInfo(page("note-2", { title: "" }), unseen, 0).head, "Note · note-2", "an untitled page shows its id");
  assert.equal(pageInfo(page("result"), seen, 0).head.split(" · ")[0], "Result");
  assert.deepEqual(pageInfo(null, unseen, 0), { head: "no pages yet", fresh: false, tail: "", text: "no pages yet" });
  assert.equal(kindLabel("note"), "Note");
});

test("unread counts: a page is unread until it is seen at its current stamp; a new version is unread again", () => {
  const pages = [page("plan", { version: 2 }), page("note-1"), page("result")];
  const seen = { [seenKey(null, "/s/a", "plan")]: pageStamp(pages[0]), [seenKey(null, "/s/a", "note-1")]: pageStamp({ ...pages[1], version: 0 }) };
  const of = seenOfDir(seen, null, "/s/a");
  assert.deepEqual(unreadPages(pages, of).map((p) => p.id), ["note-1", "result"]);
  assert.deepEqual(unreadPages(pages, seenOfDir({}, null, "/s/a")).map((p) => p.id), ["plan", "note-1", "result"]);
  assert.deepEqual(unreadPages(pages, seenOfDir(null, null, "/s/a")).length, 3, "no seen object: all unread");
});

test("the group: the plan, the newest note and the note count; empty buttons stay null", () => {
  const pages = [page("note-2", { at: 3000 }), page("plan", { at: 2000 }), page("note-1", { at: 1000 })];
  const g = groupOf(pages, () => undefined);
  assert.deepEqual([g.plan.id, g.note.id, g.notes, g.planUnseen, g.list], ["plan", "note-2", 2, true, true]);
  const none = groupOf([], () => undefined);
  assert.deepEqual([none.plan, none.note, none.notes, none.planUnseen, none.list], [null, null, 0, false, false]);
  const seenPlan = groupOf(pages, (id) => (id === "plan" ? pageStamp(pages[1]) : undefined));
  assert.equal(seenPlan.planUnseen, false);
});

test("the seen key carries the machine, so a local and a remote show dir of one path never share a mark", () => {
  assert.notEqual(seenKey(null, "/s/a", "plan"), seenKey("box", "/s/a", "plan"));
  assert.equal(seenKey(null, "/s/a", "plan"), "local:/s/a|plan");
  assert.equal(seenKey("box", "/s/a", "plan"), "box:/s/a|plan");
  const s = markSeen({ x: "1" }, "box", "/s/a", "plan", "st");
  assert.deepEqual(s, { x: "1", "box:/s/a|plan": "st" });
  assert.deepEqual(markSeen(undefined, null, "/d", "p", "st"), { "local:/d|p": "st" });
});

test("pruning removes the entries of vanished sessions, per machine and only after a good read of that machine", () => {
  const seen = { "local:/s/a|plan": "1", "local:/s/gone|plan": "2", "box:/s/b|plan": "3", "box:/s/gone|plan": "4" };
  const listed = new Map([["local", new Set(["/s/a"])], ["box", new Set(["/s/b"])]]);
  assert.deepEqual(pruneSeen(seen, listed, new Set(["local", "box"])), { "local:/s/a|plan": "1", "box:/s/b|plan": "3" });
  assert.deepEqual(pruneSeen(seen, listed, new Set(["local"])), { "local:/s/a|plan": "1", "box:/s/b|plan": "3", "box:/s/gone|plan": "4" }, "box has no good read: its entries stay");
  assert.equal(pruneSeen(seen, listed, new Set()), seen, "no good read at all: nothing goes, same object");
  assert.equal(pruneSeen({ "local:/s/a|plan": "1" }, listed, new Set(["local"])).constructor, Object);
  const clean = { "local:/s/a|plan": "1" };
  assert.equal(pruneSeen(clean, listed, new Set(["local"])), clean, "nothing to drop: the same object, so no write");
  assert.equal(pruneSeen(null, listed, new Set(["local"])), null);
  assert.deepEqual(pruneSeen({ "local:/s/gone|plan": "2" }, new Map(), new Set(["local"])), {}, "a good read that lists nothing prunes the machine");
});

const live = new Set(["t1", "t2", "bv"]);
const isBrowser = (a) => a === "bv";

test("owner: the stored owner of the tab wins while its terminal is live and is no browser view", () => {
  assert.deepEqual(chooseOwner({ stored: "t2", live, isBrowser, tab: "tab1", focusedTab: "tab1", focusedTerm: "t1", clicked: "t1" }), { owner: "t2", store: false });
});

test("owner: a stored owner whose terminal is gone, or a browser view, is replaced by the focused terminal of that tab", () => {
  assert.deepEqual(chooseOwner({ stored: "gone", live, isBrowser, tab: "tab1", focusedTab: "tab1", focusedTerm: "t1", clicked: "t2" }), { owner: "t1", store: true });
  assert.deepEqual(chooseOwner({ stored: "bv", live, isBrowser, tab: "tab1", focusedTab: "tab1", focusedTerm: "t1", clicked: "t2" }), { owner: "t1", store: true });
});

test("owner: another tab has focus, so the clicked session's terminal is the owner; a browser view is never one", () => {
  assert.deepEqual(chooseOwner({ stored: undefined, live, isBrowser, tab: "tab1", focusedTab: "tab9", focusedTerm: "t1", clicked: "t2" }), { owner: "t2", store: true });
  assert.deepEqual(chooseOwner({ stored: undefined, live, isBrowser, tab: "tab1", focusedTab: "tab1", focusedTerm: "bv", clicked: "t2" }), { owner: "t2", store: true });
  assert.deepEqual(chooseOwner({ stored: undefined, live, isBrowser, tab: "tab1", focusedTab: "tab1", focusedTerm: "bv", clicked: "bv" }), { owner: null, store: false });
  assert.deepEqual(chooseOwner({ stored: undefined, live, isBrowser, tab: "", focusedTab: "tab1", focusedTerm: null, clicked: null }), { owner: null, store: false });
  assert.deepEqual(chooseOwner({ stored: undefined, live, isBrowser, tab: "", focusedTab: "tab1", focusedTerm: null, clicked: "t2" }), { owner: "t2", store: false }, "no tab: nothing to key the stored owner by");
});

test("a tab is remote when its space has a machine; without space info the machine prefix of the id says so", () => {
  const spaces = [{ id: "s1", machine: null, tabs: [{ id: "tab1" }] }, { id: "s2", machine: "box", tabs: [{ id: "tab2" }] }];
  assert.equal(tabIsRemote(spaces, "tab1", "t1"), false);
  assert.equal(tabIsRemote(spaces, "tab2", "t2"), true);
  assert.equal(tabIsRemote(spaces, "tab1", "box/t2"), false, "space info wins over the owner's prefix");
  assert.equal(tabIsRemote([], "box/tab3", "t1"), true);
  assert.equal(tabIsRemote([], "tab3", "box/t9"), true);
  assert.equal(tabIsRemote([], "tab3", "t9"), false);
  assert.equal(tabIsRemote(undefined, "tab3", "t9"), false);
});

test("list window props: every page carries the tab and owner of its own session", () => {
  const sessions = [
    { machine: null, dir: "/s/a", label: "A", tab: "tab1", owner: "t1", remote: false, pages: [page("plan"), page("note-1")] },
    { machine: "box", dir: "/s/b", label: "B", tab: "tab2", owner: "box/t7", remote: true, pages: [page("result")] },
  ];
  const all = windowPages(sessions, {}, false);
  assert.deepEqual(all.map((p) => [p.session, p.id, p.tab, p.owner, p.remote, p.machine]), [
    ["A", "plan", "tab1", "t1", false, null], ["A", "note-1", "tab1", "t1", false, null], ["B", "result", "tab2", "box/t7", true, "box"],
  ]);
  const seen = markSeen(markSeen({}, null, "/s/a", "plan", pageStamp(page("plan"))), "box", "/s/b", "result", pageStamp(page("result")));
  assert.deepEqual(windowPages(sessions, seen, true).map((p) => p.id), ["note-1"], "unread only");
});

test("served URLs name their page root; a path prefix and a host are allowed", () => {
  const id = "a2c4e6g7iajbkclddemfngpqrs";
  assert.equal(id.length, 26);
  assert.equal(servedRoot(`http://127.0.0.1:8123/${id}/plan.html`), id);
  assert.equal(servedRoot(`https://pages.example.org/foreman/${id}/note-1.html`), id);
  assert.equal(servedRoot(`http://[::1]:80/${id}/plan.html`), id);
  assert.equal(servedRoot(`http://127.0.0.1:8123/${id.slice(1)}/plan.html`), null, "25 characters");
  assert.equal(servedRoot(`http://127.0.0.1:8123/${id.toUpperCase()}/plan.html`), null);
  assert.equal(servedRoot("file:///x/show/a/pages/plan.html"), null);
  assert.equal(servedRoot(undefined), null);
});

test("pageRoots: a root id is set once and the object stays the same when it already points there", () => {
  const a = withRoot(undefined, "r1", "/s/a");
  assert.deepEqual(a, { r1: "/s/a" });
  assert.equal(withRoot(a, "r1", "/s/a"), a);
  assert.deepEqual(withRoot(a, "r1", "/s/b"), { r1: "/s/b" }, "a rotated root: the id now names another dir");
});

test("page paths: the page file of a show folder, and the shape check of a path a link names", () => {
  assert.equal(pagePath("/s/a/", "plan.html"), "/s/a/pages/plan.html");
  assert.equal(pagePath("C:\\s\\a", "note-3.html"), "C:\\s\\a\\pages\\note-3.html");
  assert.equal(pagePath("/s/a", "../x.html"), null);
  assert.deepEqual(parsePagePath("/w/.pi/scratch/show/abc-1/pages/plan.html"), { showDir: "/w/.pi/scratch/show/abc-1", file: "plan.html" });
  assert.deepEqual(parsePagePath("C:\\w\\show\\abc\\pages\\result.html"), { showDir: "C:\\w\\show\\abc", file: "result.html" });
  for (const bad of ["/w/show/abc/pages/other.html", "/w/show/abc/page/plan.html", "/w/shows/abc/pages/plan.html", "/w/show/../pages/plan.html", "/w/show/./pages/plan.html", "show/abc/pages/plan.html", "/show/a b/pages/plan.html", "/w/show/abc/pages/plan.html\n", "", null]) {
    assert.equal(parsePagePath(bad), null, JSON.stringify(bad));
  }
});

test("page roots of vanished local sessions are pruned; the same object when nothing goes", async () => {
  const { pruneRoots } = await import("./logic.js");
  const roots = { r1: "/s/a", r2: "/s/gone" };
  assert.deepEqual(pruneRoots(roots, new Set(["/s/a"])), { r1: "/s/a" });
  const same = { r1: "/s/a" };
  assert.equal(pruneRoots(same, new Set(["/s/a", "/s/b"])), same);
  assert.equal(pruneRoots(undefined, new Set()), undefined);
});

const PANES = [{ terminal: "t1", tab: "tab1" }, { terminal: "r1", tab: "tab2" }, { terminal: "t3", tab: "tab9" }];
const SPACES = [{ machine: null, tabs: [{ id: "tab1" }] }, { machine: "mgmt01", tabs: [{ id: "tab2" }] }];

test("placedLocal: a terminal in a local tab only; a popup, a remote tab or a tab of no known space is not placed", () => {
  assert.equal(placedLocal(PANES, SPACES, "t1"), true);
  assert.equal(placedLocal(PANES, SPACES, "t1k2"), false, "popup: no pane");
  assert.equal(placedLocal(PANES, SPACES, "r1"), false, "remote space");
  assert.equal(placedLocal(PANES, SPACES, "t3"), false, "unknown tab");
  assert.equal(placedLocal(undefined, undefined, "t1"), false);
});

test("owner: a clicked popup terminal is no owner; the focused placed local terminal stands in, a remote focus gives none", () => {
  const live2 = new Set(["t1", "t1k2", "r1"]);
  const placed = (a) => placedLocal(PANES, SPACES, a);
  const base = { stored: undefined, live: live2, isBrowser, tab: "tabX", focusedTab: "tab1", clicked: "t1k2", placed };
  assert.deepEqual(chooseOwner({ ...base, focusedTerm: "t1" }), { owner: "t1", store: false });
  assert.deepEqual(chooseOwner({ ...base, focusedTerm: "r1", focusedTab: "tab2" }), { owner: null, store: false });
  assert.deepEqual(chooseOwner({ ...base, clicked: "t1", focusedTerm: "r1", focusedTab: "tab2" }), { owner: "t1", store: true });
  assert.deepEqual(chooseOwner({ ...base, stored: "r1", clicked: "t1", focusedTerm: null }), { owner: "t1", store: true }, "a stored owner that is not placed is dropped");
});

test("owner: a clicked popup terminal stands in by its parent, up to 4 levels, the first placed local one; a remote parent gives none", () => {
  const live2 = new Set(["t1", "t1k2", "t1k3", "r1"]);
  const placed = (a) => placedLocal(PANES, SPACES, a);
  const par = { t1k2: "t1", t1k3: "t1k2" };
  const base = { stored: undefined, live: live2, isBrowser, tab: "", focusedTab: "tab9", focusedTerm: "r1", clicked: "t1k2", placed, parentOf: (a) => par[a] ?? null };
  assert.deepEqual(chooseOwner(base), { owner: "t1", store: false }, "placed parent beats a remote focus");
  assert.deepEqual(chooseOwner({ ...base, clicked: "t1k3" }), { owner: "t1", store: false }, "grandparent");
  assert.deepEqual(chooseOwner({ ...base, parentOf: () => null }), { owner: null, store: false }, "no parent: the existing fallback (remote focus)");
  assert.deepEqual(chooseOwner({ ...base, parentOf: () => null, focusedTerm: "t1", focusedTab: "tab1" }), { owner: "t1", store: false }, "no parent: focused terminal");
  assert.deepEqual(chooseOwner({ ...base, parentOf: () => "box/t7", focusedTerm: "t1", focusedTab: "tab1" }), { owner: null, store: false }, "remote parent: none");
});
