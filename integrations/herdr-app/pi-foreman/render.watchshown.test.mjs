import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { parseRadarDoc, buildTree, attachName, radarKey } = await import("./model.js");
const { sess, treeOf } = await import("./fixtures.mjs");
const { world } = stubs;

// The sidebar copy with a radar: one drawn session row (joined to the agent t5) with PR #201, a session no row draws with PR #306 (it ended),
// and an open-PR feed. What the window lists is read from the doc the sidebar publishes.
const REPO = "example-org/app";
const pageOf = (n) => `https://example.test/${REPO}/pull/${n}`;
const ok = [{ n: "ci", state: "ok" }];
const pr = (number, over = {}) => ({ number, repo: REPO, title: `Change ${number}`, url: pageOf(number), state: "open", head: "1".repeat(40), headRefName: `feat/${number}`, mergeState: "clean", mergeable: "MERGEABLE", checks: ok, ...over });
const dot = (n) => ({ n, state: "ok", label: `#${n}`, src: "pr", url: pageOf(n) });
const prWait = (n) => ({ id: "pr_watch", kind: "pr", note: "1 pr watch", age_s: 0, left_s: 0, prs: [n] });
const drawn = (over = {}, kids = []) => sess("s-agent", "agent-a", { pid: 7, hcTerminal: "t5", dots: [dot(201)], waits: [prWait(201)], ...over }, kids);
const ended = () => sess("s-ended", "ended-b", { repoUrl: `https://example.test/${REPO}`, state: "ended", dots: [dot(306)], waits: [prWait(306)] });
const FEED = [pr(201, { checks: [{ n: "ci", state: "fail" }] }), pr(306), pr(401, { checks: [{ n: "ci", state: "fail" }] }), pr(901, { author: "renovate", checks: [{ n: "ci", state: "ok" }] })];

const cx = () => { const c = { n: 0, notify() { c.n++; } }; return c; };
function side(roots, openPrs = FEED, extra = {}) {
  world.agents = [{ address: "t5", pane: "p1", space: 1, space_name: "s", status: "idle", focused: false, program: { name: "pi" } }];
  world.terminals = [{ address: "t5", state: "live", foreground: { pid: 7 } }];
  world.shared = {}; world.props = undefined;
  const d = parseRadarDoc(JSON.stringify({ v: 1, openPrsAt: new Date().toISOString(), roots, openPrs, prAuthors: ["renovate"] }));
  const m = Object.create(Mod.prototype);
  m.changed = {}; m.feed = []; m.folded = new Set(); m.vp = { width: 1200, height: 900 }; m.hotCard = null; m.seenChips = new Set();
  m.radar = new Map([["local", { ok: true, tree: buildTree(d.nodes), nodes: d.nodes, openPrs: d.openPrs, openPrsAt: Date.now(), prAuthors: d.prAuthors, tried: Date.now() }]]);
  m.busy = new Map(); m.recs = new Map(); m.childPi = new Set(); m.poll = () => {};
  m.bell = null; m.watchShown = null; m.watchRev = 1; m.cleared = {};
  Object.assign(m, extra);
  return m;
}
const doc = () => world.shared["pi-foreman.watch"];
const listed = () => (doc()?.prs ?? []).map((p) => p.number).sort((a, b) => a - b);
/** A new record object as a poll stores it: `over` replaces fields. */
const poll = (m, over, key = "local") => m.radar.set(key, { ...m.radar.get(key), tried: Date.now(), ...over });
const watchOf = (state) => ({ ci: { ok: true, items: [{ id: "j", title: "nightly", state }] } });

test("no publish before the first render; the first render lets the next tick publish", () => {
  const m = side([drawn(), ended()]);
  m.publishWatch(cx());
  assert.equal(doc(), undefined, "nothing before a render");
  assert.ok(world.shared["pi-foreman.watch-clock"], "the heartbeat still goes out");
  m.render({});
  m.publishWatch(cx());
  assert.ok(doc());
});

test("a drawn session's PR leaves the window and the bell; a session no row draws keeps its PR; other PRs stay", () => {
  const m = side([drawn(), ended()]);
  m.render({});
  m.publishWatch(cx());
  assert.deepEqual(listed(), [306, 401, 901], "#201 is on a drawn row");
  assert.equal(m.bell, 2, "#401 (failing) and the bot PR #901; the failing #201 of the drawn row is not counted");
});

test("a drawn nested child's PR leaves the window", () => {
  const child = sess("s-kid", "kid", { repoUrl: `https://example.test/${REPO}`, dots: [dot(401)], waits: [prWait(401)] });
  const m = side([drawn({}, [child]), ended()]);
  m.render({});
  m.publishWatch(cx());
  assert.deepEqual(listed(), [306, 901]);
});

test("a remote session's PR leaves when a registry row draws it", () => {
  world.spaces = [{ id: 1, machine: null }, { id: 2, machine: "box1" }];
  const reg = sess("fm-label-a1b2c3", "label@box1", { machine: "box1", hcTerminal: "box1/t7", state: "working", sym: "working", parent: "p" });
  const m = side([sess("p", "parent", { pid: 7, hcTerminal: "t5" }, [reg])]);
  world.agents.push({ address: "box1/t7", pane: "p7", space: 2, space_name: "box1 space", status: "done", app: "pi", title: "fm-label-a1b2c3", program: { name: "pi" } });
  world.terminals.push({ address: "t3", state: "live", name: attachName("box1", "fm-label-a1b2c3"), parent: "t5", argv: ["hc", "attach", "box1/t7"] });
  const remote = treeOf(sess("rem-label-9f8e7d", "label", { hcTerminal: "t7", state: "working", sym: "working", repoUrl: `https://example.test/${REPO}`, dots: [dot(401)], waits: [prWait(401)] }));
  m.radar.set("box1", { ok: true, tree: [remote], nodes: [], openPrs: [], openPrsAt: Date.now(), tried: Date.now(), prAuthors: [] });
  m.render({});
  m.publishWatch(cx());
  assert.ok(!listed().includes(401), `listed ${listed()}`);
  world.spaces = [];
});

test("a bot PR on a drawn row leaves the window (the bell does not count it)", () => {
  const m = side([drawn({ dots: [dot(901)], waits: [prWait(901)] }), ended()]);
  m.render({});
  m.publishWatch(cx());
  assert.ok(!listed().includes(901));
  assert.equal(m.bell, 2, "#201 and #401 fail, the bot PR is gone");
});

test("the Needs-me and Idle filters do not change the window", () => {
  const off = side([drawn(), ended()]);
  off.render({}); off.publishWatch(cx());
  for (const filter of [{ needsMe: true }, { idleHour: true }]) {
    const on = side([drawn(), ended()], FEED, filter);
    on.render({}); on.publishWatch(cx());
    assert.deepEqual(listed(), [306, 401, 901], JSON.stringify(filter));
    assert.deepEqual(JSON.parse(JSON.stringify(doc().prs)), JSON.parse(JSON.stringify(off.built.body.prs)));
  }
});

test("a job that fails reaches the bell on the next tick, without a render", () => {
  const m = side([drawn(), ended()]);
  m.render({}); m.publishWatch(cx());
  const before = m.bell;
  const renders = [];
  const real = m.render; m.render = (...a) => { renders.push(1); return real.apply(m, a); };
  poll(m, { watch: watchOf("fail") });
  m.publishWatch(cx());
  assert.equal(m.bell, before + 1);
  assert.equal(doc().watch.length, 1);
  assert.equal(renders.length, 0, "no render was needed");
});

test("a feed-only change (a new bot PR, checks turning red) reaches the bell on the next tick without a render", () => {
  const m = side([drawn(), ended()]);
  m.render({}); m.publishWatch(cx());
  const before = m.bell;
  poll(m, { openPrs: [...m.radar.get("local").openPrs, { ...pr(902, { author: "renovate" }), author: "renovate" }] });
  m.publishWatch(cx());
  assert.equal(m.bell, before + 1, "a new bot PR");
  poll(m, { openPrs: m.radar.get("local").openPrs.map((p) => (p.number === 306 ? { ...p, checks: [{ n: "ci", state: "fail" }] } : p)) });
  m.publishWatch(cx());
  assert.equal(m.bell, before + 2, "checks turned red");
});

test("a session-node change holds the publish until the next render; a change of ages only does not", () => {
  const m = side([drawn(), ended()]);
  poll(m, { nodes: m.radar.get("local").nodes.map((n) => ({ ...n, blockedS: 100 })) });
  m.render({}); m.publishWatch(cx());
  const first = doc();
  // ages only: the same label, new numbers
  const rec = m.radar.get("local");
  poll(m, { nodes: rec.nodes.map((n) => ({ ...n, blockedS: 101 })) });
  poll(m, { watch: watchOf("fail") });
  m.publishWatch(cx());
  assert.notEqual(doc(), first, "ages alone hold nothing");
  const second = doc();
  // a node change: the session ended drawing a new PR (here: its name changes, which the sidebar draws)
  const nodes = m.radar.get("local").nodes.map((n) => (n.key === "s-agent" ? { ...n, name: "agent-renamed" } : n));
  poll(m, { nodes, tree: buildTree(nodes), watch: watchOf("run") });
  m.publishWatch(cx());
  assert.equal(doc(), second, "held: the sidebar has not drawn the change yet");
  m.render({});
  m.publishWatch(cx());
  assert.notEqual(doc(), second, "the render ended the wait");
});

test("nothing is built, stringified or written when nothing changed; a seen write during that still drops the bell to 0", () => {
  const m = side([drawn(), ended()]);
  m.render({}); m.publishWatch(cx());
  let builds = 0;
  const real = m.buildWatch; m.buildWatch = function (...a) { builds++; return real.apply(this, a); };
  let docWrites = 0;
  const shared = world.shared;
  world.shared = new Proxy(shared, { set(t, k, v) { if (k === "pi-foreman.watch") docWrites++; t[k] = v; return true; } });
  const stringify = JSON.stringify; let stringified = 0;
  JSON.stringify = (...a) => { stringified++; return stringify(...a); };
  try {
    m.publishWatch(cx()); m.publishWatch(cx());
    assert.equal(builds, 0, "no rebuild");
    assert.equal(docWrites, 0, "no write");
    assert.ok(stringified <= 4, `only the heartbeat and the seen list are compared (${stringified})`);
    assert.ok(m.bell > 0);
    const entries = Object.fromEntries(doc().prs.map((p) => [`pr:${p.group.toLowerCase()}#${p.number}`, { t: null, red: true, last: Date.now() }]));
    world.shared["pi-foreman.watch-seen"] = { v: 1, entries };
    m.publishWatch(cx());
    assert.equal(builds, 0, "the seen change needs no rebuild");
    assert.equal(m.bell, 0, "the bell dropped");
  } finally { JSON.stringify = stringify; }
});

test("a seen write that marks a cleared key shown drops it from the doc without a rebuild", () => {
  const m = side([drawn(), ended()]);
  poll(m, { watch: watchOf("fail") });
  m.render({}); m.publishWatch(cx());
  world.shared["pi-foreman.watch-seen"] = { v: 1, entries: { "w:ci:j": { t: null, red: true, last: 1000 } } };
  poll(m, { watch: watchOf("run") });
  m.publishWatch(cx());
  assert.deepEqual(doc().cleared, ["w:ci:j"], "red, then not red: cleared");
  world.shared["pi-foreman.watch-seen"] = { v: 1, entries: { "w:ci:j": { t: null, red: false, last: Date.now() + 5 } } };
  m.publishWatch(cx());
  assert.deepEqual(doc().cleared, [], "a later open showed it");
});

test("every content change of the doc raises its revision, seeded by the clock; an unchanged tick keeps it", () => {
  const m = side([drawn(), ended()], FEED, { watchRev: Date.now() });
  m.render({}); m.publishWatch(cx());
  const rev = doc().rev;
  assert.ok(rev >= Date.now() - 5000);
  m.publishWatch(cx());
  assert.equal(doc().rev, rev);
  poll(m, { watch: watchOf("fail") });
  m.publishWatch(cx());
  assert.ok(doc().rev > rev);
});

test("radarKey changes with every session change that sessionsKey sees (the sidebar is redrawn)", () => {
  const m = side([drawn(), ended()]);
  const a = radarKey(m.radar.get("local"));
  const nodes = m.radar.get("local").nodes.map((n) => (n.key === "s-agent" ? { ...n, name: "renamed" } : n));
  assert.notEqual(radarKey({ ...m.radar.get("local"), nodes }), a);
});
