import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { parseRadarDoc, buildTree } = await import("./model.js");
const { world } = stubs;

const walk = (el, out = []) => { if (el && typeof el === "object") { out.push(el); el.kids?.forEach((k) => walk(k, out)); if (el.contentEl) walk(el.contentEl, out); if (el.props?.trigger) walk(el.props.trigger, out); } return out; };
const texts = (el) => walk(el).flatMap((e) => (e.kids ?? []).filter((k) => typeof k === "string"));
const cx = { n: 0, notify() { this.n++; } };
const prs = (n) => Array.from({ length: n }, (_, i) => ({ repo: "example-org/widgets", number: i + 1, title: `Change ${i + 1}`, state: "open", mergeable: "MERGEABLE", url: `https://example.test/p/${i + 1}`, checks: [{ n: "build", state: "fail" }], headRefName: `f/${i}` }));
function mod(n, extra = {}) {
  world.agents = []; world.terminals = []; world.shared = {}; world.overlays = [];
  const d = parseRadarDoc(JSON.stringify({ v: 1, roots: [], openPrs: prs(n), openPrsAt: new Date().toISOString(), ...extra }));
  const m = Object.create(Mod.prototype);
  m.changed = {}; m.feed = []; m.folded = new Set(); m.busy = new Map(); m.recs = new Map(); m.childPi = new Set(); m.poll = () => {};
  m.radar = new Map([["local", { ok: true, tree: buildTree(d.nodes), nodes: d.nodes, openPrs: d.openPrs, openPrsAt: Date.now(), tried: Date.now(), prAuthors: d.prAuthors ?? [] }]]);
  m.bell = null;
  return m;
}
const bell = (m) => walk(m.render({})).find((e) => e.props?.id === "watch-open");

test("no bell before a radar answered; quiet at 0; the count when something is new", () => {
  const m = mod(0);
  m.radar.clear();
  m.publishWatch(cx);
  assert.equal(bell(m), undefined);
  const q = mod(0);
  q.publishWatch(cx);
  assert.equal(bell(q).props.tooltip, "Watch: nothing new");
  const r = mod(3);
  r.publishWatch(cx);
  assert.equal(bell(r).props.tooltip, "Watch: 3 new since you last looked");
  assert.ok(texts(bell(r)).includes("3"));
});

test("99+ above 99, bell in the title bar, click opens a window overlay", () => {
  const m = mod(120);
  m.publishWatch(cx);
  assert.ok(texts(bell(m)).includes("99+"));
  const ids = walk(m.render({})).map((e) => e.props?.id).filter((x) => x === "plan-open" || x === "watch-open");
  assert.deepEqual(ids, ["watch-open"], "no Plan pill; the bell stays");
  bell(m).props.on_click({}, cx);
  assert.deepEqual(world.overlays[0], { mod: "pi-foreman", kind: "window", key: "pi-foreman.watch", keep: true, width: 520, height: 0.7, props: { view: "watch" } });
});

test("publishWatch writes the doc only when its content changed, and the sidebar draws no Open PRs", () => {
  const m = mod(2);
  let writes = 0;
  const real = world.shared;
  world.shared = new Proxy(real, { set(t, k, v) { if (k === "pi-foreman.watch") writes++; t[k] = v; return true; } });
  m.publishWatch(cx); m.publishWatch(cx);
  assert.equal(writes, 1);
  m.radar.get("local").openPrsAt = Date.now() + 1000; // a new listing time alone
  m.publishWatch(cx);
  assert.equal(writes, 1);
  assert.ok(!texts(m.render({})).includes("Open PRs"));
  assert.ok(real["pi-foreman.watch-clock"].at > 0);
});

test("bot PRs are flagged from the machine's authors, [bot] stripped", () => {
  const m = mod(1, { prAuthors: ["Renovate"] });
  m.radar.get("local").openPrs[0].author = "renovate[bot]";
  const body = m.buildWatch(Date.now());
  assert.equal(body.prs[0].bot, true);
});
