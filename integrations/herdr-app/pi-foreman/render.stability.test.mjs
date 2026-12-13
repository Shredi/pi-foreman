import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { parseRadarDoc, buildTree } = await import("./model.js");
const { sess } = await import("./fixtures.mjs");
const { world } = stubs;

// A radar like the owner's: sessions three deep, runs under them, a remote child, PRs on dots, every session with a show dir.
const show = (k) => ({ dir: `/s/${k}`, plan: 2, note: 1 });
const radar = () => {
  const roots = [];
  for (let i = 0; i < 4; i++) {
    roots.push(sess(`s${i}`, `session-${i}`, { pid: 100 + i, hcTerminal: `t${i}`, show: show(`s${i}`), dots: [{ n: 70 + i, state: "ok", label: `#${70 + i}`, src: "pr" }] }, [
      sess(`c${i}`, `child-${i}`, { hcTerminal: `t${100 + i}`, show: show(`c${i}`), parent: `s${i}` }, [
        sess(`g${i}`, `grand-${i}`, { hcTerminal: `t${200 + i}`, show: show(`g${i}`), parent: `c${i}` }, [sess(`gg${i}`, `great-${i}`, { show: show(`gg${i}`) })]),
      ]),
      sess(`r${i}`, `remote-${i}`, { machine: "box1", hcTerminal: `box1/t7${i}`, show: show(`r${i}`), attach: `t${300 + i}`, parent: `s${i}` }),
    ]));
  }
  return roots;
};
const pagesJson = () => JSON.stringify({
  v: 1,
  pages: [
    { id: "plan", kind: "plan", title: "The plan", state: "waits for you", version: 2, at: new Date(Date.now() - 600000).toISOString(), file: "plan.html" },
    { id: "note-1", kind: "note", title: "A note", state: "draft", version: 1, at: new Date(Date.now() - 300000).toISOString(), file: "note-1.html" },
  ],
  events: [{ at: new Date().toISOString(), kind: "plan", text: "published v2", page: "plan.html" }],
});
const reset = () => {
  world.agents = []; world.terminals = [];
  for (let i = 0; i < 4; i++) {
    world.agents.push({ address: `t${i}`, pane: `p${i}`, space: 1, space_name: "s", status: i % 2 ? "working" : "idle", program: { name: "pi" }, app: "pi" });
    world.terminals.push({ address: `t${i}`, state: "live", foreground: { pid: 100 + i } });
    world.terminals.push({ address: `t${100 + i}`, state: "live", parent: `t${i}`, agent: "pi", status: "working" });
    world.terminals.push({ address: `t${200 + i}`, state: "live", parent: `t${100 + i}`, agent: "pi", status: "idle" });
  }
  world.spaces = [{ id: 1, machine: null }, { id: 2, machine: "box1" }];
  world.shared = {}; world.files = new Map(); world.reads = []; world.notices = []; world.execFn = undefined; world.execCalls = []; world.overlays = []; world.props = undefined;
};
const mod = () => {
  const d = parseRadarDoc(JSON.stringify({ v: 1, roots: radar(), openPrs: [] }));
  const m = Object.create(Mod.prototype);
  m.init({}, { timer: { every() {} }, spawn() {}, notify() {} });
  m.radar = new Map([["local", { ok: true, tree: buildTree(d.nodes), nodes: d.nodes, tried: Date.now(), openPrs: [], openPrsAt: Date.now() }]]);
  m.poll = () => {};
  return m;
};
const cxOf = () => { const cx = { spawn: (f) => f(cx), notify() { cx.n = (cx.n ?? 0) + 1; }, sleep: () => new Promise(() => {}) }; return cx; };
const walk = (el, out = []) => { if (el && typeof el === "object") { out.push(el); el.kids?.forEach((k) => walk(k, out)); if (el.contentEl) walk(el.contentEl, out); if (el.props?.trigger) walk(el.props.trigger, out); } return out; };
const texts = (el) => walk(el).flatMap((e) => (e.kids ?? []).filter((k) => typeof k === "string"));
const tick = () => new Promise((r) => setImmediate(r));

test("pages.json as pi writes it: a first read puts the newest page on line 2 of every local session card", async () => {
  reset();
  const m = mod();
  for (const k of ["s0", "c0", "g0", "gg0", "s1"]) world.files.set(`/s/${k}/pages/pages.json`, pagesJson());
  assert.ok(texts(m.render({})).includes("no pages yet"), "before the read: none");
  const cx = cxOf();
  m.pollShows(cx, Date.now());
  await tick();
  assert.deepEqual(m.pagesOf("local", "/s/gg0").map((p) => p.id), ["note-1", "plan"], "newest first");
  assert.ok(cx.n >= 1, "the read asks for a redraw");
  const t = texts(m.render({}));
  assert.ok(t.filter((s) => s === "Note · A note ·").length >= 3, "the cards of sessions with a pages.json name their page");
  assert.ok(world.reads.some(([p, on]) => p === "/s/s0/pages/pages.json" && on === null), "read from this computer");
});

test("redrawing after a read, a hover, a tick and a page open never recurses (a host that re-fires every hover handler per render)", async () => {
  reset();
  const m = mod();
  for (const k of ["s0", "c0", "g0", "gg0"]) world.files.set(`/s/${k}/pages/pages.json`, pagesJson());
  m.pollShows(cxOf(), Date.now());
  await tick();
  let root = m.render({});
  const hovers = walk(root).filter((e) => e.props?.on_hover && e.props?.id);
  assert.ok(hovers.length >= 4, "cards and agent boxes carry a hover handler");
  // The host: after a notify it draws again and reports hovered=true for every row under the pointer, whatever it reported before.
  let depth = 0;
  const cx = { notify() { if (++depth > 50) throw new RangeError("Maximum call stack size exceeded"); try { root = m.render({}); for (const h of ids(root)) h.props.on_hover(true, cx); } finally { depth--; } } };
  const ids = (r) => walk(r).filter((e) => e.props?.on_hover && ["card:", "agentbox:"].some((p) => String(e.props.id).startsWith(p)));
  for (const h of ids(root).slice(0, 3)) h.props.on_hover(true, cx);
  assert.ok(m.hovering.size >= 3, "the rows under the pointer stay hovered");
  assert.equal(depth, 0);
  m.tickClocks(cx);
});

test("unreadSessions walks a node reached twice (or a cycle through a parent link) once", () => {
  reset();
  const m = mod();
  const a = { type: "session", id: "a", node: { show: { dir: "/s/a" }, title: "a" }, address: "t1", children: [] };
  const b = { type: "session", id: "b", node: { show: { dir: "/s/b" }, title: "b" }, address: "t2", children: [a] };
  a.children.push(b);
  m.pgs.set("local|/s/a", { hint: "", read: 0, idx: { pages: [{ id: "plan", kind: "plan", file: "plan.html", title: "", state: "", version: 1, at: 1 }], events: [] } });
  const out = m.unreadSessions([b, a], "t1");
  assert.deepEqual(out.map((e) => e.dir), ["/s/a"]);
});

test("rendering twice with unchanged data writes no shared state, and draws no element twice", async () => {
  reset();
  const m = mod();
  for (const k of ["s0", "c0", "g0", "gg0"]) world.files.set(`/s/${k}/pages/pages.json`, pagesJson());
  m.pollShows(cxOf(), Date.now());
  await tick();
  const writes = [];
  world.shared = new Proxy({}, { set: (t, k, v) => { writes.push(k); t[k] = v; return true; } });
  m.render({});
  m.render({});
  m.render({});
  assert.deepEqual(writes, [], "render writes nothing (writes belong to handlers and ticks)");
});
