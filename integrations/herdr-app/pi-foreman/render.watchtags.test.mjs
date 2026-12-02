import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { world } = stubs;

const cx = () => { const c = { n: 0, notify() { c.n++; }, spawn: (f) => f(c), timer: { every() {} }, sleep: () => new Promise(() => {}), stop_propagation() {} }; return c; };
const walk = (el, out = []) => { if (el && typeof el === "object") { out.push(el); el.kids?.forEach((k) => walk(k, out)); if (el.contentEl) walk(el.contentEl, out); if (el.kind === "HoverCard") walk(el.props.trigger, out); } return out; };
const texts = (el) => walk(el).flatMap((e) => (e.kids ?? []).filter((k) => typeof k === "string"));
const byId = (root, id) => walk(root).find((e) => e.props?.id === id);
const NOW = Date.now();
const BLUE = "#ansi4", AMBER = "#ansi3";
const pr = (n, over = {}) => ({ number: n, repo: "example-org/widgets", group: "example-org/widgets", title: `Change ${n}`, checks: ["ok"], jobs: [], href: `https://example.test/p/${n}`, ...over });
const SOURCES = [{ machine: null, source: "ci", ok: true }, { machine: null, source: "issues-a", ok: true, kind: "issues" }, { machine: null, source: "issues-b", ok: true, kind: "issues" }, { machine: null, source: "issues-c", ok: false, kind: "issues", error: "exit 1" }];
const DOC = {
  v: 1, cleared: [],
  prs: [pr(1, { checks: ["fail"] }), pr(2), pr(3, { bot: true, author: "renovate", group: "acme/service", repo: "acme/service" })],
  watch: [
    { key: "w:ci:j", source: "ci", machine: null, id: "j", title: "nightly / test", state: "fail", repo: "example-org/widgets", time: NOW / 1000 - 600, url: "https://example.org/run/1" },
    { key: "w:ci:w", source: "ci", machine: null, id: "w", title: "warn job", state: "warn" },
    { key: "w:issues-a:1", source: "issues-a", machine: null, id: "1", title: "#1 Crash on start", state: "info", time: NOW / 1000 - 60, note: "opened", url: "https://example.org/i/1" },
    { key: "w:issues-a:2", source: "issues-a", machine: null, id: "2", title: "#2 Old report", state: "fail", time: NOW / 1000 - 90000 },
  ],
  sources: SOURCES,
};
const BASE = { "src:issues-a": { t: NOW / 1000 - 3600, red: false, last: 1 }, "src:issues-b": { t: NOW / 1000 - 3600, red: false, last: 1 } };
const boot = (shared = {}, doc = DOC) => {
  world.props = { view: "watch", overlay: "ov9" };
  world.shared = { "pi-foreman.watch": doc, "pi-foreman.watch-clock": { at: NOW, machines: { local: { listedAt: NOW, stale: false } } }, ...shared };
  world.closed = [];
  const m = Object.create(Mod.prototype);
  m.init({}, cx());
  return m;
};
const seenWith = (entries) => ({ "pi-foreman.watch-seen": { v: 1, entries } });
test.afterEach(() => { world.props = undefined; });

test("a tagged job row draws two lines (tag word and reason on the second); an untagged row stays one line", () => {
  const m = boot(seenWith({ ...BASE, "w:ci:w": { t: null, red: false, last: 1 } }));
  const root = m.render({});
  const tagged = byId(root, "wi:w:ci:j");
  assert.equal(tagged.kind, "v_flex");
  const [dot, first, second] = tagged.kids;
  assert.deepEqual(texts(second), ["new", " · ", "job failed"]);
  assert.equal(second.props.text_color, BLUE);
  assert.equal(dot.props.bg, BLUE);
  assert.ok(texts(first).includes("nightly / test"));
  const plain = byId(root, "wi:w:ci:w");
  assert.equal(plain.kind, "h_flex", "the warn job is not new");
  assert.ok(!walk(plain).some((e) => e.props?.size === 6), "no dot");
});

test("changed is amber, with its reason; the row dot takes the tag colour", () => {
  const m = boot(seenWith({ ...BASE, "w:ci:j": { t: null, red: false, last: 1 } }));
  const row = byId(m.render({}), "wi:w:ci:j");
  assert.deepEqual(texts(row.kids[2]), ["changed", " · ", "job failed"]);
  assert.equal(row.kids[2].props.text_color, AMBER);
  assert.equal(row.kids[0].props.bg, AMBER);
});

test("the dot is absolute and out of the flow: the first line starts at the same left inset tagged or not (job rows, PR rows, a conflict PR)", () => {
  const doc = { ...DOC, prs: [pr(1, { checks: ["fail"] }), pr(2, { mergeable: "CONFLICTING", mergeState: "dirty" }), pr(4), pr(3, { bot: true, author: "renovate", group: "acme/service", repo: "acme/service" })] };
  const all = boot(seenWith({ ...BASE, "w:ci:w": { t: null, red: false, last: 1 } }), doc);
  const none = boot(seenWith({ ...BASE, "w:ci:j": { t: null, red: true, last: 1 }, "w:ci:w": { t: null, red: false, last: 1 }, "pr:example-org/widgets#1": { t: null, red: true, last: 1 }, "pr:example-org/widgets#2": { t: null, red: true, last: 1 }, "pr:acme/service#3": { t: null, red: false, last: 1 }, "w:issues-a:1": { t: NOW / 1000 - 60, red: false, last: 1 } }), doc);
  const ra = all.render({}), rn = none.render({});
  assert.ok(all.marks.size >= 4 && none.marks.size === 0, `${[...all.marks.keys()]} / ${[...none.marks.keys()]}`);
  const dotOf = (row) => row.kids.find((k) => k.props?.size === 6);
  // job row: first line = the h_flex child; untagged row = the h_flex itself
  const jobTagged = byId(ra, "wi:w:ci:j"), jobPlain = byId(rn, "wi:w:ci:j");
  assert.equal(dotOf(jobTagged).props.absolute, true);
  assert.equal(jobTagged.kids[1].props.pl, jobPlain.props.pl, "job rows");
  assert.equal(jobTagged.kids[2].props.pl, jobPlain.props.pl, "the second line starts at the icon's column");
  for (const [n, id] of [[1, "pr-op-example-org/widgets-1"], [2, "pr-op-example-org/widgets-2"], [3, "pr-bot-3"]]) {
    const t = byId(ra, id), p = byId(rn, id);
    assert.ok(t && p, id);
    assert.equal(t.kind, "v_flex", `#${n} tagged`);
    assert.equal(dotOf(t).props.absolute, true, `#${n} dot out of the flow`);
    assert.equal(t.kids[1].props.px, p.props.px, `#${n} first line inset`);
    assert.equal(t.kids[2].props.pl, t.kids[1].props.px, `#${n} second line starts under the badge`);
    assert.equal(p.kind, "h_flex", `#${n} untagged: one line`);
  }
});

test("badge then title order of a PR line is unchanged by a tag", () => {
  const m = boot(seenWith(BASE));
  const first = byId(m.render({}), "pr-op-example-org/widgets-1").kids[1];
  const order = first.kids.map((k) => (k.kind === "h_flex" ? "badge" : k.props?.flex_1 ? "title" : "other"));
  assert.deepEqual(order.slice(0, 2), ["badge", "title"]);
});

test("PR tags: new bot PR, checks failing; the second line is part of the hover card trigger and its click", () => {
  const m = boot(seenWith(BASE));
  const root = byId(m.render({}), "pr-bot-3");
  assert.deepEqual(texts(root.kids[2]), ["new", " · ", "new bot PR"]);
  const open = byId(m.render({}), "pr-op-example-org/widgets-1");
  assert.deepEqual(texts(open.kids[2]), ["new", " · ", "checks failing"]);
  assert.equal(typeof open.props.on_click, "function");
  assert.equal(typeof open.props.on_mouse_move, "function");
});

test("issue rows draw no state mark, whatever their state; their title starts at the icon column", () => {
  const m = boot(seenWith(BASE));
  const root = m.render({});
  for (const id of ["wi:w:issues-a:1", "wi:w:issues-a:2"]) {
    const row = byId(root, id);
    const line = row.kind === "v_flex" ? row.kids.find((k) => k.kind === "h_flex") : row;
    assert.equal(line.props.pl, 26);
    assert.ok(!texts(line).some((s) => ["○", "✕", "!", "●"].includes(s)), id);
    assert.equal(line.kids[0].props.flex_1, true, "the title is the first child");
  }
  const job = byId(root, "wi:w:ci:w");
  assert.ok(texts(job).includes("!"), "a job row keeps its mark");
});

test("Issues section sits between CI failures and Bot PRs, one heading per source: count, no issues, no answer", () => {
  const m = boot(seenWith(BASE));
  const root = m.render({});
  const list = byId(root, "watch-list").kids;
  const ids = list.map((e) => e.props?.id).filter(Boolean);
  const at = (id) => ids.indexOf(id);
  assert.ok(at("watch-ci") < at("watch-issues") && at("watch-issues") < at("watch-bots"), ids.join());
  const t = texts(root);
  assert.ok(t.includes("Issues"));
  assert.ok(t.includes("2 issues"));
  assert.ok(t.includes("no issues"), "an empty issues source");
  assert.ok(t.includes("no answer · exit 1"), "an issues source without an answer");
  assert.equal(texts(byId(root, "watch-issues")).at(-1), "2", "the section count");
  assert.ok(texts(byId(root, "watch-ci")).includes("1"), "CI failures count only job sources' failing items (the issue item in state fail is no failure)");
  assert.ok(!texts(root).includes("1 issue"), "plural for two");
});

test("an issues source without items or answer is still in the Issues section; with no issues source there is no section", () => {
  const m = boot(seenWith(BASE), { ...DOC, watch: [], sources: [{ machine: null, source: "x", ok: true, kind: "issues" }] });
  const root = m.render({});
  assert.ok(texts(root).includes("Issues") && texts(root).includes("no issues"));
  assert.ok(!texts(root).includes("CI failures"), "no job source: no CI section");
  const none = boot(seenWith(BASE), { ...DOC, sources: SOURCES.filter((s) => s.kind !== "issues") });
  assert.ok(!texts(none.render({})).includes("Issues"));
});

test("an issue after the baseline is new with its note; before it, no tag; updated is changed", () => {
  const m = boot(seenWith({ ...BASE, "w:issues-a:2": { t: NOW / 1000 - 90000, red: false, last: 1 } }), { ...DOC, watch: [...DOC.watch, { key: "w:issues-a:3", source: "issues-a", machine: null, id: "3", title: "#3 Third", state: "info", time: NOW / 1000 - 10, note: "updated, 3 comments" }] });
  const root = m.render({});
  assert.deepEqual(texts(byId(root, "wi:w:issues-a:1").kids[2]), ["new", " · ", "opened"]);
  assert.deepEqual(texts(byId(root, "wi:w:issues-a:3").kids[2]), ["new", " · ", "updated, 3 comments"]);
  assert.equal(byId(root, "wi:w:issues-a:2").kind, "h_flex", "older than the baseline and seen: no tag");
  const again = boot(seenWith({ ...BASE, "w:issues-a:1": { t: NOW / 1000 - 600, red: false, last: 1 } }));
  assert.deepEqual(texts(byId(again.render({}), "wi:w:issues-a:1").kids[2]).slice(0, 1), ["changed"]);
});

test("a first open of an issues source writes its baseline and tags no issue of it; one that arrives while open is tagged", () => {
  const m = boot({}, { ...DOC, watch: DOC.watch.filter((i) => i.source !== "issues-a") .concat([{ key: "w:issues-a:1", source: "issues-a", machine: null, id: "1", title: "#1 Old", state: "info", time: NOW / 1000 - 5000 }]) });
  const seen = world.shared["pi-foreman.watch-seen"].entries;
  assert.ok(seen["src:issues-a"] && seen["src:issues-b"], "baselines written");
  assert.ok(Math.abs(seen["src:issues-a"].t - NOW / 1000) < 5, "in unix seconds");
  assert.ok(!m.marks.has("w:issues-a:1"), "present at the first look: untagged");
  world.shared["pi-foreman.watch"] = { ...world.shared["pi-foreman.watch"], rev: 1, watch: [...world.shared["pi-foreman.watch"].watch, { key: "w:issues-a:9", source: "issues-a", machine: null, id: "9", title: "#9 Fresh", state: "info", time: NOW / 1000 + 5 }] };
  m.watchRefresh(cx());
  assert.deepEqual(m.marks.get("w:issues-a:9"), { tag: "new", why: "new issue" });
});

test("the summary line counts new and changed, and is absent without tags", () => {
  const m = boot(seenWith({ ...BASE, "w:ci:j": { t: null, red: false, last: 1 } }));
  const sum = byId(m.render({}), "watch-summary");
  assert.equal(texts(sum)[0].startsWith("Since your last look: "), true);
  const parts = texts(sum)[0].slice("Since your last look: ".length).split(" · ");
  assert.ok(parts.some((p) => /^\d+ new$/.test(p)) && parts.some((p) => p === "1 changed"), texts(sum)[0]);
  const none = boot(seenWith({ ...BASE, "w:ci:j": { t: null, red: true, last: 1 }, "pr:example-org/widgets#1": { t: null, red: true, last: 1 }, "pr:acme/service#3": { t: null, red: false, last: 1 }, "w:issues-a:1": { t: NOW / 1000, red: false, last: 1 } }));
  assert.equal(byId(none.render({}), "watch-summary"), undefined);
});

test("the bell goes to 0 when the window opens, the tags stay; the next open has none", () => {
  const sidebar = Object.create(Mod.prototype);
  world.props = { sample: true }; world.shared = {}; world.agents = []; world.terminals = [];
  sidebar.init({}, cx());
  sidebar.render({});
  sidebar.publishWatch(cx());
  assert.ok(sidebar.bell > 0, `bell ${sidebar.bell}`);
  const doc = world.shared["pi-foreman.watch"];
  const first = Object.create(Mod.prototype);
  world.props = { view: "watch", overlay: "ov9" };
  first.init({}, cx());
  assert.ok(first.marks.size > 0, "tags at the first open");
  const tagsAtOpen = first.marks.size;
  world.props = { sample: true };
  sidebar.publishWatch(cx());
  assert.equal(sidebar.bell, 0, "the bell counts only the unseen");
  first.watchRefresh(cx());
  assert.equal(first.marks.size, tagsAtOpen, "the tags stay while the window is open");
  world.props = { view: "watch", overlay: "ov9" };
  const second = Object.create(Mod.prototype);
  second.init({}, cx());
  assert.equal(second.marks.size, 0, "a new open starts with no tags");
  assert.ok(doc);
});

test("a folded source shows the count of its tagged rows; a capped Open PRs group names the hidden tagged ones", () => {
  const m = boot(seenWith(BASE));
  m.folded = new Set(["wsrc:|ci", "wsrc:|issues-a"]);
  const root = m.render({});
  const head = (id) => texts(byId(root, id));
  assert.ok(head("wsh:wsrc:|ci").includes(" · 1 new"));
  assert.ok(head("wsh:wsrc:|issues-a").includes(" · 1 new"), "the issues source");
  const many = Array.from({ length: 12 }, (_, i) => pr(20 + i, { checks: ["fail"] }));
  const capped = boot(seenWith({ ...BASE, "w:ci:j": { t: null, red: true, last: 1 } }), { ...DOC, prs: many });
  const r2 = capped.render({});
  const more = byId(r2, "opm-example-org/widgets");
  assert.ok(more, "a capped group has its more line");
  assert.ok(texts(more).some((s) => /^ · \d+ new$/.test(s)), texts(more).join("|"));
  capped.folded.add("opg:example-org/widgets");
  assert.ok(texts(byId(capped.render({}), "oph-example-org/widgets")).some((s) => /^ · 12 new$/.test(s)), "folded group header");
});

test("Open PRs says what it lists: not tracked by a session", () => {
  assert.ok(texts(boot(seenWith(BASE)).render({})).includes("not tracked by a session"));
});

test("a doc is parsed again only when its revision changes (a doc without one: when its text changes)", () => {
  const m = boot(seenWith(BASE), { ...DOC, rev: 5 });
  const ent = m.watchEnt;
  m.watchRefresh(cx());
  assert.equal(m.watchEnt, ent, "same revision: nothing rebuilt");
  world.shared["pi-foreman.watch"] = { ...DOC, rev: 6, watch: [] };
  m.watchRefresh(cx());
  assert.notEqual(m.watchEnt, ent);
  const plain = boot(seenWith(BASE));
  const e2 = plain.watchEnt;
  plain.watchRefresh(cx());
  assert.equal(plain.watchEnt, e2, "no revision, same text");
});
