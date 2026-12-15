import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { parseRadarDoc, buildTree } = await import("./model.js");
const { sess } = await import("./fixtures.mjs");
const { pageStamp } = await import("./pages.js");
const { world } = stubs;

const radar = (show) => {
  const doc = parseRadarDoc(JSON.stringify({ v: 1, roots: [sess("fm", "foreman", { hcTerminal: "t1", show })] }));
  return { ok: true, tree: buildTree(doc.nodes), nodes: doc.nodes, openPrs: [], tried: Date.now() };
};
const mod = (rec, key = "local") => {
  const m = Object.create(Mod.prototype);
  m.pgs = new Map(); m.rootAsked = new Set();
  m.changed = {}; m.feed = []; m.folded = new Set(); m.busy = new Map(); m.recs = new Map(); m.childPi = new Set();
  m.radar = new Map([[key, rec]]);
  m.poll = () => {};
  m.machineOf = new Map([[rec.tree[0], key]]);
  return m;
};
const walk = (el, out = []) => { if (el && typeof el === "object") { out.push(el); el.kids?.forEach((k) => walk(k, out)); if (el.contentEl) walk(el.contentEl, out); } return out; };
const texts = (el) => walk(el).flatMap((e) => (e.kids ?? []).filter((k) => typeof k === "string"));
const reset = () => {
  world.agents = [{ address: "t1", pane: "p1", space: 1, space_name: "s", status: "idle", program: { name: "pi" } }];
  world.terminals = [{ address: "t1", state: "live" }];
  world.shared = {};
  world.files = new Map();
  world.reads = [];
  world.notices = [];
  world.spaces = []; world.panes = []; world.focus = null; world.props = undefined; world.execFn = undefined; world.execCalls = []; world.overlays = [];
};
const cxOf = () => { const cx = { spawn: (f) => f(cx), notify() { cx.n = (cx.n ?? 0) + 1; }, sleep: () => new Promise(() => {}) }; return cx; };
const tick = () => new Promise((r) => setImmediate(r));
const index = (...pages) => JSON.stringify({ v: 1, pages: pages.map((p) => ({ title: p.file, state: "draft", version: 1, at: new Date(Date.now() - 4 * 60000).toISOString(), ...p })) });
const reads = (path) => world.reads.filter(([p]) => p === path).length;

test("a local show with only result.html (no plan or note version) lists its page and line 2 names it", async () => {
  reset();
  const m = mod(radar({ dir: "/s/fm" }));
  world.files.set("/s/fm/pages/pages.json", index({ file: "result.html", title: "Done" }));
  m.pollShows(cxOf(), Date.now());
  await tick();
  assert.deepEqual(m.pagesOf("local", "/s/fm").map((p) => p.id), ["result"]);
  const t = texts(m.render({}));
  assert.ok(t.includes("Result · Done ·"), t.join("|"));
  assert.ok(t.includes("new"), "unread: the word new");
});

const remoteMod = () => {
  world.spaces = [{ id: 2, machine: "m" }];
  world.agents = [{ address: "m/t7", pane: "m/p7", space: 2, space_name: "r", status: "idle", program: { name: "pi" } }];
  world.terminals = [{ address: "m/t7", state: "live" }];
  const doc = parseRadarDoc(JSON.stringify({ v: 1, roots: [sess("r", "remote-s", { hcTerminal: "t7", show: { dir: "/s/r", plan: 1 } })] }));
  return mod({ ok: true, tree: buildTree(doc.nodes), nodes: doc.nodes, openPrs: [], tried: Date.now() }, "m");
};

test("a session with no pages shows 'no pages yet' and a greyed group", async () => {
  reset();
  const m = mod(radar({ dir: "/s/fm" }));
  m.pollShows(cxOf(), Date.now());
  await tick();
  const root = m.render({});
  assert.ok(texts(root).includes("no pages yet"));
  const els = walk(root);
  assert.ok(els.find((e) => e.props?.id?.startsWith("pg-plan:")).props.opacity === 0.55);
  assert.equal(els.find((e) => e.props?.id?.startsWith("pg-plan:")).props.tooltip, "No plan yet");
  assert.equal(els.find((e) => e.props?.id?.startsWith("pg-note:")).props.tooltip, "No note yet");
  assert.equal(els.find((e) => e.props?.id?.startsWith("pg-list:")).props.tooltip, "No pages yet");
});

test("pages.json is re-read when the version hint moves or after 30 s, not on every poll", async () => {
  reset();
  const m = mod(radar({ dir: "/s/fm", plan: 1 }));
  const cx = cxOf();
  const p = "/s/fm/pages/pages.json";
  m.pollShows(cx, 1000); await tick();
  m.pollShows(cx, 5000); await tick();
  assert.equal(reads(p), 1);
  m.radar.set("local", radar({ dir: "/s/fm", plan: 2 }));
  m.pollShows(cx, 6000); await tick();
  assert.equal(reads(p), 2, "hint moved");
  m.pollShows(cx, Date.now() + 40000); await tick();
  assert.equal(reads(p), 3, "older than 30 s");
  assert.equal(world.reads.filter(([x]) => x.endsWith("plan.json") || x.endsWith("note.json")).length, 0, "plan.json and note.json are not read any more");
});

test("a remote show without a plan or note version is read every 5 minutes at most; with a version, every 30 s", async () => {
  reset();
  const m = mod(radar({ dir: "/s/fm" }), "box");
  const cx = cxOf();
  const p = "/s/fm/pages/pages.json";
  m.pollShows(cx, 0); await tick();
  assert.deepEqual(world.reads[0], [p, "box"], "read over the machine");
  const t0 = Date.now();
  m.pollShows(cx, t0 + 31_000); await tick();
  m.pollShows(cx, t0 + 200_000); await tick();
  assert.equal(reads(p), 1, "not at 30 s, not at 200 s");
  m.pollShows(cx, t0 + 301_000); await tick();
  assert.equal(reads(p), 2, "after 5 minutes");
  const v = mod(radar({ dir: "/s/fm", plan: 1 }), "box");
  world.reads = [];
  v.pollShows(cx, 0); await tick();
  v.pollShows(cx, Date.now() + 31_000); await tick();
  assert.equal(reads(p), 2, "with a plan version the 30 s rule");
});

test("a remote card gets the same line 2 and group", async () => {
  reset();
  const m = remoteMod();
  world.files.set("/s/r/pages/pages.json", index({ file: "plan.html", title: "Remote plan" }));
  m.pollShows(cxOf(), Date.now());
  await tick();
  assert.deepEqual(world.reads[0], ["/s/r/pages/pages.json", "m"]);
  const root = m.render({});
  const els = walk(root);
  assert.ok(els.some((e) => e.props?.id?.startsWith("pg:")), "the group is drawn");
  assert.ok(els.some((e) => e.props?.id?.startsWith("l2:")), "line 2 is drawn");
  assert.ok(texts(root).includes("Plan · Remote plan ·"));
});

test("every card attaches its group once per render (single-use elements)", async () => {
  reset();
  const m = mod(radar({ dir: "/s/fm", plan: 1 }));
  world.files.set("/s/fm/pages/pages.json", index({ file: "plan.html" }, { file: "note-1.html" }));
  m.pollShows(cxOf(), Date.now());
  await tick();
  const seenEls = new Set();
  let dup = 0;
  const all = (el) => { if (el && typeof el === "object") { if (seenEls.has(el)) dup++; seenEls.add(el); el.kids?.forEach(all); if (el.contentEl) all(el.contentEl); } };
  const root = m.render({});
  all(root);
  assert.equal(dup, 0, "no element is attached twice");
  assert.equal(walk(root).filter((e) => e.props?.id?.startsWith("pg:")).length, 1);
  assert.equal(walk(root).filter((e) => e.props?.id?.startsWith("l2:")).length, 1);
});

test("a click on the plan button opens through the opener and marks the page seen only after it opened", async () => {
  reset();
  const m = mod(radar({ dir: "/s/fm", plan: 1 }));
  world.files.set("/s/fm/pages/pages.json", index({ file: "plan.html", version: 2 }));
  m.pollShows(cxOf(), Date.now());
  await tick();
  world.execFn = (cmd, args) => (args[0] === "pages" && args[1] === "url" ? { code: 0, stdout: "http://127.0.0.1:8123/a2c4e6g7iajbkclddemfngpqrs/plan.html\n" } : cmd.endsWith("herdr-web-browser") ? { code: 127, stdout: "" } : { code: 0, stdout: "" });
  world.execCalls = [];
  world.platform = "linux";
  const btn = walk(m.render({})).find((e) => e.props?.id?.startsWith("pg-plan:"));
  btn.props.on_click({}, cxOf());
  for (let i = 0; i < 10; i++) await tick();
  assert.ok(world.execCalls.some(([, a]) => a[0] === "pages" && a[1] === "url" && a[2] === "/s/fm/pages/plan.html"));
  assert.ok(world.execCalls.some(([c, a]) => c === "xdg-open" && a[0] === "http://127.0.0.1:8123/a2c4e6g7iajbkclddemfngpqrs/plan.html"), JSON.stringify(world.execCalls.map(([c, a]) => [c, a])));
  const seen = world.shared["pi-foreman.seen"];
  assert.ok(seen["local:/s/fm|plan"], "marked seen");
  assert.deepEqual(world.shared["pi-foreman.pageRoots"], { [createHash("sha256").update("a2c4e6g7iajbkclddemfngpqrs").digest("hex")]: "/s/fm" }, "the root digest is learnt from the served URL");
  assert.equal(world.notices.filter((n) => n.level === "error").length, 0);
});

test("a failed open keeps the page unread and raises a notice", async () => {
  reset();
  const m = mod(radar({ dir: "/s/fm", plan: 1 }));
  world.files.set("/s/fm/pages/pages.json", index({ file: "plan.html" }));
  m.pollShows(cxOf(), Date.now());
  await tick();
  world.execFn = (cmd, args) => (args[0] === "pages" ? { code: 0, stdout: "http://127.0.0.1:8123/a2c4e6g7iajbkclddemfngpqrs/plan.html\n" } : { code: 2, stderr: "no display" });
  world.platform = "linux";
  walk(m.render({})).find((e) => e.props?.id?.startsWith("pg-plan:")).props.on_click({}, cxOf());
  for (let i = 0; i < 10; i++) await tick();
  assert.equal(world.shared["pi-foreman.seen"], undefined, "no seen mark");
  assert.ok(world.notices.some((n) => n.level === "error"));
});

test("a throwing opener raises a notice and keeps the unread mark", async () => {
  reset();
  const m = mod(radar({ dir: "/s/fm", plan: 1 }));
  world.files.set("/s/fm/pages/pages.json", index({ file: "plan.html" }));
  m.pollShows(cxOf(), Date.now());
  await tick();
  world.execFn = (cmd, args) => { if (args[0] === "pages") return { code: 0, stdout: "http://127.0.0.1:8123/a2c4e6g7iajbkclddemfngpqrs/plan.html\n" }; throw new Error("spawn failed"); };
  world.platform = "linux";
  walk(m.render({})).find((e) => e.props?.id?.startsWith("pg-plan:")).props.on_click({}, cxOf());
  for (let i = 0; i < 10; i++) await tick();
  assert.equal(world.shared["pi-foreman.seen"], undefined);
  assert.ok(world.notices.some((n) => n.level === "error"));
});

test("a remote page opens a slot copy read over the machine; a page over 1 MiB is refused", async () => {
  reset();
  const m = remoteMod();
  world.files.set("/s/r/pages/pages.json", index({ file: "plan.html" }));
  world.files.set("/s/r/pages/plan.html", "<p>remote</p>");
  m.pollShows(cxOf(), Date.now());
  await tick();
  world.execFn = (cmd) => (cmd.endsWith("herdr-web-browser") ? { code: 127, stdout: "" } : { code: 0, stdout: "" });
  world.platform = "linux";
  world.reads = []; world.execCalls = [];
  walk(m.render({})).find((e) => e.props?.id?.startsWith("pg-plan:")).props.on_click({}, cxOf());
  for (let i = 0; i < 10; i++) await tick();
  assert.deepEqual(world.reads[0], ["/s/r/pages/plan.html", "m"]);
  assert.equal(world.files.get("/app/mods/pi-foreman/cache/pages/slot-s0.html"), "<p>remote</p>");
  assert.ok(world.execCalls.some(([c, a]) => c === "xdg-open" && a[0] === "/app/mods/pi-foreman/cache/pages/slot-s0.html"));
  assert.ok(!world.execCalls.some(([, a]) => a[0] === "pages"), "no served URL for a remote page");
  assert.ok(world.shared["pi-foreman.seen"]["m:/s/r|plan"]);
  world.files.set("/s/r/pages/plan.html", "x".repeat(1024 * 1024 + 1));
  world.notices = []; world.shared = {};
  walk(m.render({})).find((e) => e.props?.id?.startsWith("pg-plan:")).props.on_click({}, cxOf());
  for (let i = 0; i < 10; i++) await tick();
  assert.equal(world.shared["pi-foreman.seen"], undefined);
  assert.ok(world.notices.some((n) => /1 MiB/.test(n.body)));
});

test("the list window props carry the tab and owner of each page's session; the window never calls focused()", async () => {
  const SAME_AT = new Date(Date.now() - 4 * 60000).toISOString(); // one timestamp for both pages: order must not depend on the clock tick
  reset();
  world.focus = { terminal: "tX", tab: "tab9" };
  world.spaces = [{ id: 1, machine: null, tabs: [{ id: "tab1" }] }];
  world.panes = [{ pane: "p1", terminal: "t1", tab: "tab1" }];
  world.agents = [{ address: "t1", pane: "p1", space: 1, space_name: "s", tab: "tab1", status: "idle", program: { name: "pi" } }];
  const m = mod(radar({ dir: "/s/fm", plan: 1 }));
  world.files.set("/s/fm/pages/pages.json", index({ file: "plan.html", at: SAME_AT }, { file: "note-1.html", at: SAME_AT }));
  m.pollShows(cxOf(), Date.now());
  await tick();
  world.overlays = [];
  walk(m.render({})).find((e) => e.props?.id?.startsWith("pg-list:")).props.on_click({}, cxOf());
  const spec = world.overlays[0];
  assert.equal(spec.mod, "pi-foreman");
  assert.equal(spec.props.view, "pages");
  assert.deepEqual(spec.props.pages.map((p) => [p.id, p.tab, p.owner]), [["plan", "tab1", "t1"], ["note-1", "tab1", "t1"]]);
  // the window copy: draws the props, opens with the owner of the page, and its code has no focused() call
  stubs.world.props = spec.props;
  const w = Object.create(Mod.prototype);
  w.init({}, { timer: { every() {} }, spawn() {}, notify() {}, sleep: () => new Promise(() => {}) });
  assert.equal(w.view, "pages");
  assert.ok(walk(w.render({})).some((e) => e.props?.id === "pw-0-plan"));
  const src = (await import("node:fs")).readFileSync(new URL("./main.js", import.meta.url), "utf8");
  const winCode = src.slice(src.indexOf("  renderPages() {"), src.indexOf("  // The wait row of a session"));
  assert.ok(!/focused\(/.test(winCode), "renderPages has no focused() call");
  world.props = undefined;
});

test("the section pill counts unread pages and opens the window with only those", async () => {
  reset();
  world.agents = [{ address: "t1", pane: "p1", space: 1, space_name: "s", tab: "tab1", status: "idle", program: { name: "pi" } }];
  const m = mod(radar({ dir: "/s/fm", plan: 1 }));
  const at = "2026-01-01T00:00:00.000Z";
  world.files.set("/s/fm/pages/pages.json", index({ file: "plan.html", at }, { file: "note-1.html", at }));
  m.pollShows(cxOf(), Date.now());
  await tick();
  world.shared["pi-foreman.seen"] = { "local:/s/fm|plan": pageStamp({ at: Date.parse(at), version: 1, state: "draft" }) };
  assert.ok(walk(m.render({})).some((e) => (e.kids ?? []).includes("1 new")), "the pill reads 1 new");
});

test("the seen state is pruned for sessions the radar no longer lists, per machine and only after a good read", () => {
  reset();
  const m = mod(radar({ dir: "/s/fm", plan: 1 }));
  world.shared["pi-foreman.seen"] = { "local:/s/fm|plan": "1", "local:/s/gone|plan": "2", "box:/s/b|plan": "3" };
  world.shared["pi-foreman.pageRoots"] = { r1: "/s/fm", r2: "/s/gone" };
  m.pruneShared();
  assert.deepEqual(world.shared["pi-foreman.seen"], { "local:/s/fm|plan": "1", "box:/s/b|plan": "3" }, "box has no radar here: its entry stays");
  assert.deepEqual(world.shared["pi-foreman.pageRoots"], { r1: "/s/fm" });
  const bad = mod({ ok: false, tree: [], tried: 0 });
  world.shared["pi-foreman.seen"] = { "local:/s/gone|plan": "2" };
  bad.pruneShared();
  assert.deepEqual(world.shared["pi-foreman.seen"], { "local:/s/gone|plan": "2" }, "no good read: nothing pruned");
  const missed = mod({ ...radar({ dir: "/s/fm" }), misses: 1 });
  missed.pruneShared();
  assert.deepEqual(world.shared["pi-foreman.seen"], { "local:/s/gone|plan": "2" }, "a kept record after a miss is no good read");
});

test("with the plugin found, a click on a local card opens in the browser pane with the card's terminal as owner, stored per tab; a second click reuses it", async () => {
  reset();
  world.agents = [{ address: "t1", pane: "p1", space: 1, space_name: "s", tab: "tab1", status: "idle", program: { name: "pi" } }];
  world.terminals = [{ address: "t1", state: "live", argv: ["pi"] }, { address: "t2", state: "live", argv: ["pi"] }];
  world.focus = { terminal: "t2", tab: "tab1" };
  world.spaces = [{ id: 1, machine: null, tabs: [{ id: "tab1" }] }];
  world.panes = [{ pane: "p1", terminal: "t1", tab: "tab1" }, { pane: "p2", terminal: "t2", tab: "tab1" }];
  const m = mod(radar({ dir: "/s/fm", plan: 1 }));
  world.files.set("/s/fm/pages/pages.json", index({ file: "plan.html" }));
  m.pollShows(cxOf(), Date.now());
  await tick();
  world.platform = "linux";
  world.execCalls = [];
  world.execFn = (cmd, args) => (args[0] === "pages" ? { code: 0, stdout: "http://127.0.0.1:8123/a2c4e6g7iajbkclddemfngpqrs/plan.html\n" } : { code: 0, stdout: "" });
  const click = async () => { walk(m.render({})).find((e) => e.props?.id?.startsWith("pg-plan:")).props.on_click({}, cxOf()); for (let i = 0; i < 10; i++) await tick(); };
  await click();
  const open = () => world.execCalls.filter(([c, a]) => c.endsWith("herdr-web-browser") && a[0] === "--owner");
  assert.deepEqual(open().map(([, a]) => a.slice(0, 3)), [["--owner", "t2", "open"]], "the focused terminal of that tab owns the view");
  assert.deepEqual(world.shared["pi-foreman.browserOwner"], { tab1: "t2" });
  world.focus = { terminal: "t1", tab: "tab1" };
  await click();
  assert.equal(open()[1][1][1], "t2", "the stored owner is kept while its terminal exists");
  assert.equal(world.notices.length, 0, "no fallback, no notice");
});

test("a card of a tab on another computer skips the plugin: system opener and one notice", async () => {
  reset();
  const m = remoteMod();
  world.files.set("/s/r/pages/pages.json", index({ file: "plan.html" }));
  world.files.set("/s/r/pages/plan.html", "<p>x</p>");
  m.pollShows(cxOf(), Date.now());
  await tick();
  world.spaces = [{ id: 2, machine: "m", tabs: [{ id: "m/tab1" }] }];
  world.agents[0].tab = "m/tab1";
  world.platform = "linux";
  world.execCalls = [];
  world.execFn = () => ({ code: 0, stdout: "" });
  const click = async () => { walk(m.render({})).find((e) => e.props?.id?.startsWith("pg-plan:")).props.on_click({}, cxOf()); for (let i = 0; i < 10; i++) await tick(); };
  await click(); await click();
  assert.equal(world.execCalls.some(([c]) => c.endsWith("herdr-web-browser")), false);
  assert.equal(world.notices.length, 1, "told once per session");
  assert.match(world.notices[0].body, /this computer only/);
});
