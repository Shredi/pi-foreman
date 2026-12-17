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
const byId = (root, prefix) => walk(root).filter((e) => String(e.props.id ?? "").startsWith(prefix));
const texts = (el) => walk(el).flatMap((e) => (e.kids ?? []).filter((k) => typeof k === "string"));
const count = (root, text) => texts(root).filter((x) => x === text).length;

function render({ agents, terminals, roots, needsMe = false }) {
  stubs.world.agents = agents;
  stubs.world.terminals = terminals;
  stubs.world.spaces = [{ id: 1, machine: null }];
  stubs.world.execCalls = [];
  stubs.world.runCalls = [];
  stubs.world.props = {};
  const mod = Object.create(Mod.prototype);
  mod.init({}, { timer: { every() {} }, spawn() {}, notify() {} });
  mod.needsMe = needsMe;
  mod.idleHour = false;
  mod.radar = new Map([["local", { ok: true, tree: roots, openPrs: [], tried: Date.now() }]]);
  return { mod, root: mod.render({}) };
}

test("restart case: child with gone parent renders once under new parent terminal with address and click peeks it", () => {
  const { root } = render({
    agents: [{ address: "t-new", pane: "p1", space: 1, space_name: "work", status: "idle", program: { name: "pi" } }],
    terminals: [
      { address: "t-new", state: "live", foreground: { pid: 10 } },
      { address: "t-kid", state: "live", parent: "t-old", name: "fm-kid-111111" },
    ],
    roots: [treeOf(sess("r-new", "round-a", { pid: 10, hcTerminal: "t-new" }, [
      sess("fm-kid-111111", "kid-b", { hcTerminal: "t-kid", state: "ask", sym: "needs-you", asks: [{ q: "ok?" }], parent: "r-new" }),
    ]))],
  });
  assert.equal(count(root, "kid-b"), 1);
  assert.equal(count(root, "2 sessions"), 1);
  assert.equal(byId(root, "row:hc:t-kid").length, 1);
  const [name] = byId(root, "name:hc:t-kid");
  assert.ok(name);
  name.props.on_click({}, { spawn: (fn) => fn() });
  assert.deepEqual(stubs.world.runCalls, [["terminal.peek", { terminal: "t-kid" }]]);
});

test("restart from a grandchild keeps all three sessions visible once and Needs me finds the blocked tab", () => {
  const scenario = {
    agents: [
      { address: "t-b", pane: "p2", space: 1, space_name: "work", tab_name: "waiting", status: "blocked", program: { name: "pi" } },
      { address: "t-c", pane: "p3", space: 1, space_name: "work", tab_name: "caller", status: "working", program: { name: "pi" } },
    ],
    terminals: [
      { address: "t-a", state: "live", parent: "t-c", agent: "pi" },
      { address: "t-b", state: "live", parent: "t-old", status: "blocked", agent: "pi" },
      { address: "t-c", state: "live", parent: "t-b", agent: "pi" },
    ],
    roots: [treeOf(sess("a", "resumed", { hcTerminal: "t-a", state: "working", sym: "working" }, [
      sess("b", "waiting", { hcTerminal: "t-b", state: "blocked", sym: "needs-you" }, [
        sess("c", "caller", { hcTerminal: "t-c", state: "working", sym: "working" }),
      ]),
    ]))],
  };
  const { root } = render(scenario);
  assert.equal(byId(root, "agent:t-b").length, 1);
  for (const name of ["waiting", "caller", "resumed"]) assert.equal(count(root, name), 1, name);
  assert.equal(byId(root, "row:hc:t-a").length, 1);
  const { root: filtered } = render({ ...scenario, needsMe: true });
  assert.equal(byId(filtered, "agent:t-b").length, 1);
  assert.equal(count(filtered, "waiting"), 1);
  assert.equal(count(filtered, "caller"), 0);
  assert.equal(count(filtered, "resumed"), 0);
});

test("three sessions A restarted, B adopted, C below B (before live file, long label) render three rows", () => {
  const longLabel = "very-long-session-label-over-22-chars";
  const { root } = render({
    agents: [{ address: "t-a", pane: "p1", space: 1, space_name: "work", tab_name: "round-a", status: "working", program: { name: "pi" } }],
    terminals: [
      { address: "t-a", state: "live", foreground: { pid: 10 } },
      { address: "t-b", state: "live", parent: "t-old", name: "fm-b-111111" },
      { address: "t-c", state: "live", parent: "t-b", name: "fm-very-long-session-l-222222" },
    ],
    roots: [treeOf(sess("r-a", "round-a", { pid: 10, hcTerminal: "t-a", state: "working", sym: "working" }, [
      sess("r-b", "child-b", { hcTerminal: "t-b", state: "working", sym: "working", parent: "r-a" }, [
        sess("r-c-reg", longLabel, { hcTerminal: "t-c", state: "working", sym: "working", parent: "r-b" }),
      ]),
    ]))],
  });
  assert.equal(count(root, "round-a"), 1);
  assert.equal(count(root, "child-b"), 1);
  assert.equal(count(root, longLabel), 1);
  assert.equal(count(root, "3 sessions"), 1);
  assert.equal(byId(root, "row:hc:t-b").length, 1);
  assert.equal(byId(root, "row:hc:t-c").length, 1);
  byId(root, "name:hc:t-c")[0].props.on_click({}, { spawn: (fn) => fn() });
  assert.deepEqual(stubs.world.runCalls, [["terminal.peek", { terminal: "t-c" }]]);
});

test("registry-only local sessions join their listed tab and pane-less terminal by address", () => {
  const parent = treeOf(sess("reg-parent", "registry parent", { hcTerminal: "t-tab", state: "lost" }, [
    sess("reg-kid", "long registry child name before project trust", { hcTerminal: "t-kid", state: "lost" }),
  ]));
  const { root } = render({
    agents: [{ address: "t-tab", pane: "p1", space: 1, tab_name: "other tab name", status: "idle", program: { name: "pi" } }],
    terminals: [
      { address: "t-tab", state: "live", foreground: { pid: 10 } },
      { address: "t-kid", state: "live", parent: "t-gone", name: "different-terminal-name", foreground: { pid: 20 } },
    ],
    roots: [parent],
  });
  assert.equal(parent.liveHc, true);
  assert.equal(parent.sessions[0].liveHc, true);
  assert.equal(count(root, "2 sessions"), 1, "the listed tab has the registry tree, not just its terminal row");
  assert.equal(count(root, "long registry child name before project trust"), 1);
  assert.equal(byId(root, "row:hc:t-kid").length, 1);
  assert.equal(count(root, "elsewhere"), 0);
  assert.equal(count(root, "Detached"), 0);
});

test("listed child of a restarted parent is nested once, parent count equals its rows", () => {
  const { root } = render({
    agents: [
      { address: "t-new", pane: "p1", space: 1, space_name: "work", status: "idle", program: { name: "pi" } },
      { address: "t-kid", pane: "p2", space: 1, space_name: "work", status: "idle", tab_name: "kid-tab", program: { name: "pi" } },
    ],
    terminals: [
      { address: "t-new", state: "live", foreground: { pid: 10 } },
      { address: "t-kid", state: "live", parent: "t-old", foreground: { pid: 20 } },
    ],
    roots: [treeOf(sess("r-new", "round-a", { pid: 10, hcTerminal: "t-new" }, [
      sess("r-kid", "kid-b", { pid: 20, hcTerminal: "t-kid", parent: "r-new" }),
    ]))],
  });
  assert.equal(byId(root, "agent:t-kid").length, 0, "no top-level agent block for adopted tab");
  assert.equal(count(root, "kid-b"), 1);
  assert.equal(count(root, "2 sessions"), 1);
});

for (const tabbed of [false, true]) {
  test(`stale adopted child (tabbed=${tabbed}) with mismatched pid stays visible with blocked grandchild and Needs-me finds it`, () => {
    const agents = [{ address: "t-new", pane: "p1", space: 1, space_name: "work", tab_name: "round-a", status: "working", program: { name: "pi" } }];
    if (tabbed) agents.push({ address: "t-kid", pane: "p2", space: 1, space_name: "work", status: "working", tab_name: "kid-tab", program: { name: "pi" } });
    const { root } = render({
      agents,
      terminals: [
        { address: "t-new", state: "live", foreground: { pid: 10 } },
        { address: "t-kid", state: "live", parent: "t-old", foreground: { pid: 111 }, name: "stale-kid" },
        { address: "t-gkid", state: "live", parent: "t-kid", name: "grandkid" },
      ],
      roots: [treeOf(sess("r-new", "round-a", { pid: 10, hcTerminal: "t-new", state: "working", sym: "working" }, [
        sess("r-kid", "stale-kid-node", { pid: 222, hcTerminal: "t-kid", state: "stale", sym: "stale", parent: "r-new" }, [
          sess("r-gkid", "blocked-grandkid", { hcTerminal: "t-gkid", state: "ask", sym: "needs-you", asks: [{ q: "ok?" }], parent: "r-kid" }),
        ]),
      ]))],
      needsMe: true,
    });
    assert.ok(texts(root).includes("round-a"));
    assert.ok(texts(root).includes("blocked-grandkid"));
    assert.equal(byId(root, "row:hc:t-kid").length, 1);
    assert.equal(byId(root, "row:hc:t-gkid").length, 1);
    assert.equal(byId(root, "agent:t-kid").length, 0, "not duplicated as a top-level block");
  });
}

test("reused hcTerminal after parent restart: waiting child sharing address with closed sibling renders with click target", () => {
  const { root } = render({
    agents: [{ address: "t7", pane: "p1", space: 1, space_name: "work", status: "idle", tab_name: "restarted", program: { name: "pi" } }],
    terminals: [
      { address: "t7", state: "live", foreground: { pid: 345 } },
      { address: "t5", state: "live", parent: "t4", name: "fm-new-111111", status: "blocked", foreground: { pid: 123 } },
    ],
    roots: [treeOf(sess("fm-parent-222222", "restarted", { pid: 345, hcTerminal: "t7" }, [
      sess("fm-old-111111", "old", { hcTerminal: "t5", state: "closed", parent: "fm-parent-222222" }),
      sess("fm-new-111111", "new", { hcTerminal: "t5", state: "lost", regOpen: true, parent: "fm-parent-222222" }),
    ]))],
  });
  assert.equal(count(root, "new"), 1);
  assert.equal(count(root, "old"), 0);
  assert.equal(byId(root, "row:hc:t5").length, 1);
  const [name] = byId(root, "name:hc:t5");
  assert.ok(name, "clickable terminal row exists");
  name.props.on_click({}, { spawn: (fn) => fn() });
  assert.deepEqual(stubs.world.runCalls, [["terminal.peek", { terminal: "t5" }]]);
});
