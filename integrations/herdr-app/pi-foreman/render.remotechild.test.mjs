import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { sess, treeOf } = await import("./fixtures.mjs");

const walk = (el, out = []) => {
  if (!el || typeof el !== "object") return out;
  out.push(el);
  el.kids?.forEach((k) => walk(k, out));
  if (el.contentEl) walk(el.contentEl, out);
  return out;
};
const texts = (el) => walk(el).flatMap((e) => (e.kids ?? []).filter((k) => typeof k === "string"));
const count = (root, text) => texts(root).filter((x) => x === text).length;

const agent = (address, over = {}) => ({ address, pane: `p-${address}`, space: 1, space_name: "s", status: "idle", program: { name: "pi" }, ...over });
const child = (over = {}) => sess("fm-label-a1b2c3", "label@box1", { machine: "box1", hcTerminal: "box1/t7", state: "idle", sym: "waiting", parent: "p", attach: "t3", ...over });

// The parent `p` (agent t5) with one remote child; its local `hc attach` mirror t3 is an hc child of t5 and, as Herdr lists it, an agent too.
function render({ nodeOver = {}, mirrorListed = true, mirrorLive = true, remoteKey = null } = {}) {
  stubs.world.agents = [agent("t5"), ...(mirrorListed ? [agent("t3", { title: "fm-box1-label" })] : []), ...(remoteKey ? [agent("box1/t7", { space: 2, app: "pi" })] : [])];
  stubs.world.terminals = [
    { address: "t5", state: "live", foreground: { pid: 7 } },
    { address: "t3", state: mirrorLive ? "live" : "closed", name: "fm-box1-label", parent: "t5", agent: "pi", status: "done", turn: 3, argv: ["sh", "-c", 'exec "$HC" attach box1/t7'] },
  ];
  stubs.world.spaces = [{ id: 1, machine: null }, { id: 2, machine: "box1" }];
  stubs.world.execCalls = [];
  stubs.world.runCalls = [];
  const mod = Object.create(Mod.prototype);
  mod.changed = {}; mod.feed = []; mod.folded = new Set();
  mod.radar = new Map([["local", { ok: true, tree: [treeOf(sess("p", "parent", { pid: 7, hcTerminal: "t5" }, [child(nodeOver)]))], openPrs: [], tried: Date.now() }],
    ...(remoteKey ? [["box1", { ok: true, tree: [treeOf(sess(remoteKey, "label", { hcTerminal: "t7", state: "idle", sym: "waiting" }))], openPrs: [], tried: Date.now() }]] : []),
  ]);
  mod.busy = new Map(); mod.recs = new Map(); mod.childPi = new Set();
  mod.poll = () => {};
  return mod.render({});
}

for (const listed of [true, false]) {
  test(`remote child row is listed under its parent (mirror ${listed ? "listed as an agent" : "a pane-less terminal"})`, () => {
    const root = render({ mirrorListed: listed });
    assert.equal(count(root, "label@box1"), 1);
    assert.ok(texts(root).some((x) => /2 sessions/.test(x)), "count");
  });

  test(`remote child waiting on the owner shows Needs you (mirror ${listed ? "listed" : "pane-less"})`, () => {
    const root = render({ mirrorListed: listed, nodeOver: { state: "blocked", sym: "needs-you" } });
    assert.equal(count(root, "label@box1"), 1);
    assert.equal(count(root, "Needs you"), 1);
  });
}

// The remote machine's own radar lists the session under the same key the local registry stored for it (the child id).
for (const [name, nodeOver] of [["remote child row is listed under its parent", {}], ["remote child waiting on the owner shows Needs you", { state: "blocked", sym: "needs-you" }]]) {
  test(`${name} (the remote radar node shares the registry key)`, () => {
    const root = render({ remoteKey: "fm-label-a1b2c3", nodeOver });
    assert.equal(count(root, "label@box1"), 1);
    if (nodeOver.sym) assert.equal(count(root, "Needs you"), 1);
  });
}
