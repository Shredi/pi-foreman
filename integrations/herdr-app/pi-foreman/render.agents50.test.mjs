import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { parseRadarDoc, buildTree } = await import("./model.js");
const { sess } = await import("./fixtures.mjs");

// D292: 50 agents, each joined to a radar session. A render that ends clears renderOpen, so the "did not finish drawing" notice does
// not come from load or from a slow render; a slow render only leaves one trace line on the next tick.
function mod(n = 50) {
  const roots = [];
  stubs.world.agents = [];
  stubs.world.terminals = [];
  stubs.world.notices = [];
  for (let i = 0; i < n; i++) {
    roots.push(sess(`s${i}`, `session-${i}`, { pid: 100 + i, state: i % 4 === 0 ? "working" : "idle", sym: i % 4 === 0 ? "working" : "idle" }));
    stubs.world.agents.push({ address: `t${i}`, pane: `p${i}`, space: 1 + (i % 4), space_name: `space-${i % 4}`, status: i % 4 === 0 ? "working" : "idle", focused: false, app: "pi", program: { name: "pi" } });
    stubs.world.terminals.push({ address: `t${i}`, state: "live", foreground: { pid: 100 + i } });
  }
  const d = parseRadarDoc(JSON.stringify({ v: 1, roots, openPrs: [] }));
  const m = Object.create(Mod.prototype);
  m.changed = {}; m.feed = []; m.folded = new Set(); m.vp = { width: 400, height: 900 };
  m.radar = new Map([["local", { ok: true, tree: buildTree(d.nodes), tried: Date.now(), openPrs: d.openPrs, openPrsAt: Date.now() }]]);
  m.busy = new Map(); m.recs = new Map(); m.childPi = new Set(); m.poll = () => {};
  return m;
}

test("50 agents: render ends with renderOpen clear and the next tick raises no notice", () => {
  const m = mod();
  for (let i = 0; i < 5; i++) m.render({});
  assert.equal(m.renderOpen, false);
  m.renderNotice();
  assert.deepEqual(stubs.world.notices, []);
});

test("a render over 16 ms leaves one trace line on the next tick, none for a fast one", () => {
  const lines = [];
  const log = console.log;
  const now = Date.now;
  console.log = (s) => lines.push(String(s));
  try {
    Date.now = () => 1_000_000;
    const m = mod();
    m.render({});
    m.renderNotice();
    assert.deepEqual(lines, [], "a fast render is not traced");
    // the render reads the clock first at its start and last at its end: jump 40 ms between them
    let calls = 0;
    Date.now = () => (calls++ === 0 ? 1_000_000 : 1_000_040);
    m.render({});
    Date.now = now;
    m.renderNotice();
    assert.equal(lines.length, 1);
    assert.match(lines[0], /1 renders over 16 ms .*slowest \d+ ms, 50 agents/);
    m.renderNotice();
    assert.equal(lines.length, 1, "traced once");
  } finally {
    console.log = log;
    Date.now = now;
  }
});
