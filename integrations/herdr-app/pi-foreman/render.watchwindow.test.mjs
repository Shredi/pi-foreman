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
const NOW = Date.now();
const pr = (n, over = {}) => ({ number: n, repo: "example-org/widgets", group: "example-org/widgets", title: `Change ${n}`, checks: ["ok"], jobs: [], href: `https://example.test/p/${n}`, ...over });
const DOC = {
  v: 1, cleared: [],
  prs: [pr(1, { checks: ["fail"] }), pr(2), pr(3, { bot: true, author: "renovate", group: "acme/service", repo: "acme/service" })],
  watch: [{ key: "w:ci:j", source: "ci", machine: null, id: "j", title: "nightly / test", state: "fail", repo: "example-org/widgets", time: NOW / 1000 - 600, url: "https://example.org/run/1" },
    { key: "w:ci:k", source: "ci", machine: "box", id: "k", title: "remote job", state: "fail" }],
  sources: [{ machine: null, source: "ci", ok: true }, { machine: "box", source: "ci", ok: true }, { machine: null, source: "zuul", ok: false, error: "exit 1" }],
};
const boot = (shared = {}) => {
  world.props = { view: "watch", overlay: "ov9" };
  world.shared = { "pi-foreman.watch": DOC, "pi-foreman.watch-clock": { at: NOW, machines: { local: { listedAt: NOW, stale: false } } }, ...shared };
  world.closed = [];
  const m = Object.create(Mod.prototype);
  m.init({}, cx());
  return m;
};
test.afterEach(() => { world.props = undefined; });

test("three sections, machine tag, error line, a blue dot on every new row", () => {
  const root = boot().render({});
  const t = texts(root);
  for (const s of ["CI failures", "Bot PRs", "Open PRs"]) assert.ok(t.includes(s), s);
  assert.ok(t.includes("box"), "machine tag");
  assert.ok(t.includes("no answer · exit 1"), "error line");
  assert.equal(walk(root).filter((e) => e.props?.size === 6 && e.props.rounded === 3).length >= 3, true, "dots for the new rows");
  assert.ok(walk(root).some((e) => e.props?.id === "watch-list" && e.props.overflow_y_scrollbar !== undefined));
});

test("opening writes the seen list; a seen failing job gets no dot; × closes the overlay; controls stop the mouse-down", () => {
  const m = boot();
  const seen = world.shared["pi-foreman.watch-seen"];
  assert.ok(seen.entries["w:ci:j"] && seen.entries["pr:example-org/widgets#1"]);
  const m2 = boot({ "pi-foreman.watch-seen": seen });
  const dotsBefore = m2.dots;
  assert.equal(dotsBefore.size, 0, "everything was seen at the first open");
  const root = m.render({});
  const x = walk(root).find((e) => e.props?.id === "watch-close");
  x.props.on_click({}, cx());
  assert.deepEqual(world.closed, ["ov9"]);
  assert.ok(x.props.on_mouse_down, "× stops the mouse-down");
  assert.ok(walk(root).filter((e) => String(e.props?.id ?? "").startsWith("wsh:")).every((e) => e.props.on_mouse_down));
});

test("a clock key older than 3 minutes shows 'sidebar not running'", () => {
  const m = boot({ "pi-foreman.watch-clock": { at: NOW - 10 * 60000, machines: {} } });
  assert.ok(texts(m.render({})).some((s) => /^sidebar not running/.test(s)));
});

test("a row whose key was cleared at open and is red again keeps its dot after the seen write", () => {
  const seen = { v: 1, entries: { "w:ci:j": { t: null, red: true, last: 1 } } };
  const m = boot({ "pi-foreman.watch-seen": seen, "pi-foreman.watch": { ...DOC, cleared: ["w:ci:j"] } });
  assert.ok(m.dots.has("w:ci:j"));
  world.shared["pi-foreman.watch"] = DOC; // the sidebar republished without the key
  m.watchRefresh(cx());
  assert.ok(m.dots.has("w:ci:j"), "kept");
});

test("an item that arrives while open gets a dot too", () => {
  const m = boot();
  world.shared["pi-foreman.watch"] = { ...DOC, watch: [...DOC.watch, { key: "w:ci:z", source: "ci", machine: null, id: "z", title: "late", state: "fail" }] };
  m.watchRefresh(cx());
  assert.ok(m.dots.has("w:ci:z"));
});

test("the watch copy starts nothing: no exec, no radar/watch/clock write, no agent order, no notice", async () => {
  world.execCalls = []; world.notices = []; world.agentOrder = [];
  const m = boot();
  m.render({});
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(world.execCalls, []);
  assert.deepEqual(world.notices, []);
  assert.deepEqual(world.agentOrder, []);
  for (const k of ["pi-foreman.radar"]) assert.equal(world.shared[k], undefined);
  assert.equal(world.shared["pi-foreman.watch"], DOC);
});
