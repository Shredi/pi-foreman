import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { attachName, buildTree, parseRadarDoc } = await import("./model.js");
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
const footer = (root) => texts(root).find((s) => / agents · /.test(s));

function render({ agents = [], terminals = [], roots = [], needsMe = false, idleHour = false } = {}) {
  stubs.world.agents = agents;
  stubs.world.terminals = terminals;
  stubs.world.spaces = [{ id: 1, machine: null }];
  stubs.world.execCalls = [];
  stubs.world.runCalls = [];
  stubs.world.props = {};
  const mod = Object.create(Mod.prototype);
  mod.init({}, { timer: { every() {} }, spawn() {}, notify() {} });
  mod.needsMe = needsMe;
  mod.idleHour = idleHour;
  mod.radar = new Map([["local", { ok: true, tree: roots, openPrs: [], tried: Date.now() }]]);
  return { mod, root: mod.render({}) };
}

test("Detached group appears after space groups and click peeks the orphan terminal", () => {
  const { root } = render({
    agents: [{ address: "t1", pane: "p1", space: 1, space_name: "main", status: "idle", program: { name: "pi" } }],
    terminals: [
      { address: "t1", state: "live", foreground: { pid: 10 } },
      { address: "t-orp", state: "live", parent: "t-gone", name: "fm-orp-1" },
    ],
    roots: [
      treeOf(sess("p1", "top-one", { pid: 10, hcTerminal: "t1" })),
      treeOf(sess("orp", "lost-round", { hcTerminal: "t-orp", state: "idle", sym: "idle" })),
    ],
  });
  const ts = texts(root);
  assert.ok(ts.includes("Detached"));
  assert.ok(ts.indexOf("main") < ts.indexOf("Detached"));
  assert.equal(count(root, "lost-round"), 1);
  const [name] = byId(root, "name:hc:t-orp");
  name.props.on_click({}, { spawn: (fn) => fn() });
  assert.deepEqual(stubs.world.runCalls, [["terminal.peek", { terminal: "t-orp" }]]);
});

test("Detached group works with no listed agent and suppresses empty text", () => {
  const { root } = render({
    agents: [],
    terminals: [{ address: "t-orp", state: "live", parent: "t-gone" }],
    roots: [treeOf(sess("orp", "solo-orphan", { hcTerminal: "t-orp", state: "idle", sym: "idle" }))],
  });
  const ts = texts(root);
  assert.ok(ts.includes("Detached"));
  assert.ok(ts.includes("solo-orphan"));
  assert.ok(!ts.includes("No agent status yet."));
  assert.equal(footer(root), "1 agents · 0 need you");
});

test("Detached root session counts (R8/R9): live child -> 2 sessions, alone -> no badge, ended remote -> 1, done local -> no badge", () => {
  // 1. Live child -> "2 sessions"
  const withLive = render({
    terminals: [
      { address: "t-orp", state: "live", parent: "t-gone" },
      { address: "t-kid", state: "live", parent: "t-orp" },
    ],
    roots: [treeOf(sess("orp", "orp-parent", { hcTerminal: "t-orp" }, [
      sess("kid", "orp-kid", { hcTerminal: "t-kid", parent: "orp" }),
    ]))],
  }).root;
  assert.equal(count(withLive, "2 sessions"), 1);

  // 2. Alone -> no badge
  const alone = render({
    terminals: [{ address: "t-orp", state: "live", parent: "t-gone" }],
    roots: [treeOf(sess("orp", "orp-alone", { hcTerminal: "t-orp" }))],
  }).root;
  assert.equal(texts(alone).filter((s) => / sessions$/.test(s)).length, 0);

  // 3. Ended remote child with live mirror -> drawn once, counts 1 (no badge)
  const KA = "fm-alpha-a1b2c3";
  const endedRemote = render({
    terminals: [
      { address: "t-orp", state: "live", parent: "t-gone" },
      { address: "t-mir", state: "live", parent: "t-orp", name: attachName("box1", KA), agent: "pi", status: "done", argv: ["/x/hc", "attach", "box1/t9"] },
    ],
    roots: [treeOf(sess("orp", "orp-rem", { hcTerminal: "t-orp" }, [
      sess(KA, "alpha@box1", { machine: "box1", hcTerminal: "box1/t9", state: "closed", parent: "orp" }),
    ]))],
  }).root;
  assert.equal(count(endedRemote, "alpha@box1"), 1);
  assert.equal(texts(endedRemote).filter((s) => / sessions$/.test(s)).length, 0);

  // 4. Recently quit (done) local child -> hidden by sessionTree, counts 1 (no badge)
  const doneLocal = render({
    terminals: [{ address: "t-orp", state: "live", parent: "t-gone" }],
    roots: [treeOf(sess("orp", "orp-done", { hcTerminal: "t-orp" }, [
      sess("done-kid", "quit-kid", { state: "done", parent: "orp" }),
    ]))],
  }).root;
  assert.equal(count(doneLocal, "quit-kid"), 0);
  assert.equal(texts(doneLocal).filter((s) => / sessions$/.test(s)).length, 0);
});

test("listed descendant of an orphan is drawn once inside Detached, not as a top-level block", () => {
  const { root } = render({
    agents: [{ address: "t-tab", pane: "p2", space: 1, space_name: "main", status: "working", tab_name: "tab-kid", program: { name: "pi" } }],
    terminals: [
      { address: "t-orp", state: "live", parent: "t-gone" },
      { address: "t-tab", state: "live", parent: "t-gone", foreground: { pid: 20 } },
    ],
    roots: [treeOf(sess("orp", "orp-root", { hcTerminal: "t-orp" }, [
      sess("tab", "tab-kid-node", { pid: 20, hcTerminal: "t-tab", parent: "orp" }),
    ]))],
  });
  assert.equal(byId(root, "agent:t-tab").length, 0);
  assert.equal(count(root, "tab-kid-node"), 1);
  assert.equal(count(root, "2 sessions"), 1);
});

test("Needs-me filter: busy listed agent + blocked orphan shows orphan, no Nothing needs you, counts both", () => {
  const { root } = render({
    agents: [{ address: "t1", pane: "p1", space: 1, space_name: "main", status: "working", program: { name: "pi" } }],
    terminals: [
      { address: "t1", state: "live", foreground: { pid: 10 } },
      { address: "t-orp", state: "live", parent: "t-gone" },
    ],
    roots: [
      treeOf(sess("p1", "busy-tab", { pid: 10, hcTerminal: "t1", state: "working", sym: "working" })),
      treeOf(sess("orp", "blocked-orp", { hcTerminal: "t-orp", state: "ask", sym: "needs-you", asks: [{ q: "ok?" }] })),
    ],
    needsMe: true,
  });
  const ts = texts(root);
  assert.ok(!ts.includes("busy-tab"));
  assert.ok(ts.includes("Detached"));
  assert.ok(ts.includes("blocked-orp"));
  assert.ok(!ts.some((s) => s.startsWith("Nothing needs you")));
  assert.equal(footer(root), "2 agents · 1 need you · 1 busy hidden");
});

test("Needs-me filter: busy listed agent + busy orphan shows Nothing needs you with combined hidden count", () => {
  const { root } = render({
    agents: [{ address: "t1", pane: "p1", space: 1, space_name: "main", status: "working", program: { name: "pi" } }],
    terminals: [
      { address: "t1", state: "live", foreground: { pid: 10 } },
      { address: "t-orp", state: "live", parent: "t-gone" },
    ],
    roots: [
      treeOf(sess("p1", "busy-tab", { pid: 10, hcTerminal: "t1", state: "working", sym: "working" })),
      treeOf(sess("orp", "busy-orp", { hcTerminal: "t-orp", state: "working", sym: "working" })),
    ],
    needsMe: true,
  });
  const ts = texts(root);
  assert.ok(!ts.includes("Detached"));
  assert.ok(ts.includes("Nothing needs you · 2 busy hidden"));
  assert.equal(footer(root), "2 agents · 0 need you · 2 busy hidden");
});

test("Needs-me filter on a Detached parent with a blocked child and a busy sibling shows only the blocked path", () => {
  const { root } = render({
    terminals: [
      { address: "t-orp", state: "live", parent: "t-gone" },
      { address: "t-busy", state: "live", parent: "t-orp" },
      { address: "t-ask", state: "live", parent: "t-orp" },
    ],
    roots: [treeOf(sess("orp", "orp-parent", { hcTerminal: "t-orp", state: "working", sym: "working" }, [
      sess("busy", "busy-sib", { hcTerminal: "t-busy", state: "working", sym: "working", parent: "orp" }),
      sess("ask", "blocked-kid", { hcTerminal: "t-ask", state: "ask", sym: "needs-you", asks: [{ q: "ok?" }], parent: "orp" }),
    ]))],
    needsMe: true,
  });
  const ts = texts(root);
  assert.ok(ts.includes("orp-parent"));
  assert.ok(ts.includes("blocked-kid"));
  assert.ok(!ts.includes("busy-sib"));
  assert.equal(count(root, "3 sessions"), 1, "pre-filter session count stays");
});

test("Idle 1h+ filter counts and filters Detached items like top-level rows", () => {
  const { root } = render({
    agents: [{ address: "t1", pane: "p1", space: 1, space_name: "main", status: "working", program: { name: "pi" } }],
    terminals: [
      { address: "t1", state: "live", foreground: { pid: 10 } },
      { address: "t-orp-idle", state: "live", parent: "t-gone" },
      { address: "t-orp-fresh", state: "live", parent: "t-gone" },
    ],
    roots: [
      treeOf(sess("p1", "busy-tab", { pid: 10, hcTerminal: "t1", state: "working", sym: "working" })),
      treeOf(sess("o1", "stale-orp", { hcTerminal: "t-orp-idle", state: "idle", sym: "idle", idle_s: 4000 })),
      treeOf(sess("o2", "fresh-orp", { hcTerminal: "t-orp-fresh", state: "idle", sym: "idle", idle_s: 120 })),
    ],
    idleHour: true,
  });
  const ts = texts(root);
  assert.ok(ts.includes("Detached"));
  assert.ok(ts.includes("stale-orp"));
  assert.ok(!ts.includes("fresh-orp"));
  assert.equal(footer(root), "3 agents · 1 idle 1h+ · 2 hidden");
});

test("terminals without a radar node (shell and pi mirror) with gone parent do not appear in Detached", () => {
  const { root } = render({
    terminals: [
      { address: "t-shell", state: "live", parent: "t-gone", name: "zsh" },
      { address: "t-mirror", state: "live", parent: "t-gone", agent: "pi", name: "fm-box1-x-1234" },
    ],
    roots: [],
  });
  const ts = texts(root);
  assert.ok(!ts.includes("Detached"));
  assert.ok(!ts.includes("zsh"));
  assert.ok(ts.includes("No agent status yet."));
});

// Use radar's serialized order and terminal addresses, not hand-built sidebar nodes.
for (const restarted of [false, true]) {
  const location = restarted ? "after parent restart" : "in Detached";
  test(`reused hcTerminal with two open records: newer child is clickable ${location}`, () => {
    const doc = execFileSync("python", ["-B", "-c", `
import datetime
import sys
from unittest.mock import patch

sys.path.insert(0, 'scripts')
import foreman_radar as f

now = 1800000000
def stamp(age):
    return datetime.datetime.fromtimestamp(now - age).isoformat()

def entry(label, age):
    return dict(label=label, child=f'fm-{label}-111111', handoff=f'/m/{label}', cwd='.', backend='hc',
                opened=stamp(age), status='open', hc=dict(address='t5', parent='t4'), parent='fm-parent-222222')

live = []
if sys.argv[1] == 'restarted':
    live.append(dict(label='restarted', sessionId='abc', intercomId='fm-parent-222222', hcTerminal='t7',
                     state='idle', heartbeatAt=stamp(5), startedAt=stamp(20), lastEventAt=stamp(5), pid=345))
with patch.object(f, 'hc_terminal_addresses', return_value={'t5', 't7'}), patch.object(f, 'process_alive', return_value=False):
    registry = f.mark_gone([entry('old', 900), entry('new', 200)], live, now)
    roots = f.build(dict(live=live, registry=registry, handoffs={}, usage={}, trace={}), now)
    roots = [n for n in roots if f.finish(n, now, 24)]
    roots.sort(key=lambda n: (f.rank(n), n['started']))
    print(f.json_line(roots, now, 'unicode', f.load_symbols()))
`, restarted ? "restarted" : "detached"], { cwd: new URL("../../../", import.meta.url), encoding: "utf8" });
    const child = { address: "t5", state: "live", parent: "t4", name: "fm-new-111111", status: "blocked", foreground: { pid: 123 } };
    const { root } = render({
      agents: restarted ? [{ address: "t7", pane: "p1", space: 1, tab_name: "restarted", status: "idle", program: { name: "pi" } }] : [],
      terminals: restarted ? [{ address: "t7", state: "live", foreground: { pid: 345 } }, child] : [child],
      roots: buildTree(parseRadarDoc(doc).nodes),
    });
    assert.equal(texts(root).includes("Detached"), !restarted);
    assert.equal(count(root, "new"), 1);
    const names = byId(root, "name:hc:t5");
    assert.equal(names.length, 1);
    assert.ok(texts(names[0]).includes("new"), "the terminal row belongs to the newer session");
    names[0].props.on_click({}, { spawn: (fn) => fn() });
    assert.deepEqual(stubs.world.runCalls, [["terminal.peek", { terminal: "t5" }]]);
  });
}

for (const [source, title] of [
  ["live", "blocked child with its own live file beats an older registry record"],
  ["restart", "recently restarted registry child beats a later-opened record"],
]) {
  test(`reused hcTerminal: ${title} and its row peeks the terminal`, () => {
    const doc = execFileSync("python", ["-B", "-c", `
import datetime
import sys
from unittest.mock import patch

sys.path.insert(0, 'scripts')
import foreman_radar as f

now = 1800000000
parent = 'fm-parent-222222'

def stamp(age):
    return datetime.datetime.fromtimestamp(now - age).isoformat()

def entry(label, age):
    return dict(label=label, child=f'fm-{label}-111111', handoff=f'/m/{label}', cwd='.', backend='hc',
                opened=stamp(age), status='open', hc=dict(address='t5', parent='t4'), parent=parent)

live = [dict(label='restarted', sessionId='abc', intercomId=parent, hcTerminal='t7', state='idle',
             heartbeatAt=stamp(5), startedAt=stamp(20), lastEventAt=stamp(5), pid=345)]
handoffs = {}
if sys.argv[1] == 'live':
    old, new = entry('old', 85), entry('new', 40)
    live.append(dict(label='new', sessionId='current', intercomId=new['child'], hcTerminal='t5', state='blocked',
                     heartbeatAt=stamp(5), startedAt=stamp(40), lastEventAt=stamp(5), pid=123))
    registry = [old, new]
else:
    new, old = entry('new', 1600), entry('old', 900)
    new['restartedEpoch'] = now - 200
    handoffs['new'] = dict(child=new['child'], parent=parent, has=['brief.md'], piSessionId='sess-aaaa1111')
    registry = [new, old]

with patch.object(f, 'hc_terminal_addresses', return_value={'t5', 't7'}), patch.object(f, 'process_alive', side_effect=lambda p: p in (123, 345)):
    registry = f.mark_gone(registry, live, now)
    roots = f.build(dict(live=live, registry=registry, handoffs=handoffs, usage={}, trace={}), now)
    roots = [n for n in roots if f.finish(n, now, 24)]
    print(f.json_line(roots, now, 'unicode', f.load_symbols()))
`, source], { cwd: new URL("../../../", import.meta.url), encoding: "utf8" });
    const { root } = render({
      agents: [{ address: "t7", pane: "p1", space: 1, tab_name: "restarted", status: "idle", program: { name: "pi" } }],
      terminals: [
        { address: "t7", state: "live", foreground: { pid: 345 } },
        { address: "t5", state: "live", parent: "t4", name: "fm-new-111111", status: "blocked", foreground: { pid: 123 } },
      ],
      roots: buildTree(parseRadarDoc(doc).nodes),
    });
    assert.equal(count(root, "new"), 1);
    const names = byId(root, "name:hc:t5");
    assert.equal(names.length, 1);
    assert.ok(texts(names[0]).includes("new"), "t5 must belong to the new child");
    assert.equal(typeof names[0].props.on_click, "function");
    names[0].props.on_click({}, { spawn: (fn) => fn() });
    assert.deepEqual(stubs.world.runCalls, [["terminal.peek", { terminal: "t5" }]]);
  });
}

test("reused hcTerminal: waiting orphan sharing address with a retained closed entry renders in Detached with click target", () => {
  const { root } = render({
    agents: [],
    terminals: [{ address: "t5", state: "live", parent: "t4", name: "fm-new-111111", status: "blocked", foreground: { pid: 123 } }],
    roots: [
      treeOf(sess("fm-old-111111", "old", { hcTerminal: "t5", state: "closed", parent: "fm-missing-222222" })),
      treeOf(sess("fm-new-111111", "new", { hcTerminal: "t5", state: "lost", regOpen: true, parent: "fm-missing-222222" })),
    ],
  });
  const ts = texts(root);
  assert.ok(ts.includes("Detached"));
  assert.equal(count(root, "new"), 1);
  assert.equal(byId(root, "row:hc:t5").length, 1);
  const [name] = byId(root, "name:hc:t5");
  assert.ok(name);
  name.props.on_click({}, { spawn: (fn) => fn() });
  assert.deepEqual(stubs.world.runCalls, [["terminal.peek", { terminal: "t5" }]]);
});

for (const scenario of ["done", "closed", "dead-process", "older-lost"]) {
  for (const restarted of [false, true]) {
    test(`retained ${scenario} presence: waiting child peeks its terminal ${restarted ? "after parent restart" : "in Detached"}`, () => {
      const output = execFileSync("python", ["-B", "-c", `
import datetime
import json
import sys
from unittest.mock import patch

sys.path.insert(0, 'scripts')
import foreman_radar as f
import foreman_session as s

now = 1800000000
scenario, mode = sys.argv[1:]
parent = 'fm-parent-222222'

def stamp(age):
    return datetime.datetime.fromtimestamp(now - age).isoformat()

def entry(label, age, status='open', owner=parent):
    return dict(label=label, child=f'fm-{s.slug_of(label)}-111111', handoff=f'/m/{label}', cwd='.', backend='hc',
                opened=stamp(age), status=status, hc=dict(address='t5', parent='t4'), parent=owner)

old = entry('old', 900, 'closed' if scenario in ('done', 'closed') else 'open', 'fm-other-333333')
label = 'child-with-a-long-label' if scenario == 'older-lost' else 'new'
new = entry(label, 40 if scenario == 'dead-process' else 200)
beat = stamp(80 if scenario == 'dead-process' else 700)
live = [dict(label='old', sessionId='prev', intercomId=old['child'], hcTerminal='t5',
             state='done' if scenario == 'done' else 'idle', heartbeatAt=beat, startedAt=stamp(900),
             lastEventAt=beat, pid=None if scenario == 'older-lost' else 88888)]
if mode == 'restarted':
    live.append(dict(label='restarted', sessionId='abc', intercomId=parent, hcTerminal='t7', state='idle',
                     heartbeatAt=stamp(5), startedAt=stamp(20), lastEventAt=stamp(5), pid=345))
with patch.object(f, 'hc_terminal_addresses', return_value={'t5', 't7'}), patch.object(f, 'process_alive', side_effect=lambda p: p in (123, 345)):
    registry = f.mark_gone([old, new], live, now)
    roots = f.build(dict(live=live, registry=registry, handoffs={}, usage={}, trace={}), now)
    roots = [n for n in roots if f.finish(n, now, 24, f.DONE_TTL_MINUTES)]
    print(json.dumps(dict(doc=f.json_line(roots, now, 'unicode', f.load_symbols()), label=label, terminal=s.hc_name(new['child']))))
`, scenario, restarted ? "restarted" : "detached"], { cwd: new URL("../../../", import.meta.url), encoding: "utf8" });
      const { doc, label, terminal } = JSON.parse(output);
      const child = { address: "t5", state: "live", parent: "t4", name: terminal, status: "blocked", foreground: { pid: 123 } };
      const { root } = render({
        agents: restarted ? [{ address: "t7", pane: "p1", space: 1, tab_name: "restarted", status: "idle", program: { name: "pi" } }] : [],
        terminals: restarted ? [{ address: "t7", state: "live", foreground: { pid: 345 } }, child] : [child],
        roots: buildTree(parseRadarDoc(doc).nodes),
      });
      assert.equal(texts(root).includes("Detached"), !restarted);
      assert.equal(count(root, label), 1);
      const [name] = byId(root, "name:hc:t5");
      assert.ok(name && texts(name).includes(label), "the reused terminal row belongs to the waiting child");
      name.props.on_click({}, { spawn: (fn) => fn() });
      assert.deepEqual(stubs.world.runCalls, [["terminal.peek", { terminal: "t5" }]]);
    });
  }
}
