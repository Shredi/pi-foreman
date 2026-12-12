import test from "node:test";
import assert from "node:assert/strict";
import { createOpener } from "./opener.js";
import { raiseCalls } from "./logic.js";

const panes = [{ pane: "p1", terminal: "t7", tab: "tabA" }, { pane: "p2", terminal: "t8", tab: "tabB" }];
const spaces = [
  { id: "s1", machine: null, active: false, tabs: [{ id: "tabA", active: true }, { id: "tabC", active: false }] },
  { id: "s2", machine: "m", active: true, tabs: [{ id: "tabB", active: true }] },
];

test("raiseCalls: shown tab and space -> nothing; hidden space -> space then tab only when needed", () => {
  assert.deepEqual(raiseCalls(panes, spaces, "t8"), []);
  assert.deepEqual(raiseCalls(panes, spaces, "t7"), [["space.select", { id: "s1" }]]);
  const s2 = [{ ...spaces[0], active: true, tabs: [{ id: "tabA", active: false }] }];
  assert.deepEqual(raiseCalls(panes, s2, "t7"), [["tab.select", { id: "tabA" }]]);
  assert.deepEqual(raiseCalls(panes, spaces, "nope"), []);
  assert.deepEqual(raiseCalls(undefined, undefined, "t7"), []);
});

function host(raise) {
  const files = new Map();
  return {
    files,
    exec: async (cmd, args) => (args[0] === "--version" ? { code: 0 } : { code: 0 }),
    window: () => ({ platform: "linux" }), notify: () => "n",
    readTextFile: async (p) => files.get(p) ?? null, writeTextFile: async (p, t) => { files.set(p, t); return null; },
    appHome: () => "/app", home: () => "/home/u", raise,
  };
}
const logs = (h) => [...h.files.entries()].filter(([p]) => p.endsWith("opener.log")).flatMap(([, t]) => t.trim().split("\n")).map((l) => JSON.parse(l));

test("a successful plugin open raises the owner once; a failed raise is logged and the open stays a success", async () => {
  const seen = [];
  const h = host((o) => { seen.push(o); });
  assert.equal(await createOpener(h).openUrl("http://127.0.0.1:1/a/p.html", { owner: "t7" }), true);
  assert.deepEqual(seen, ["t7"]);
  const h2 = host(() => { throw new Error("no such tab"); });
  assert.equal(await createOpener(h2).openUrl("http://127.0.0.1:1/a/p.html", { owner: "t7" }), true);
  assert.match(logs(h2)[0].reason, /could not show the owner's tab: .*no such tab/);
});

test("a fallback to the system opener does not raise", async () => {
  const seen = [];
  const h = host((o) => seen.push(o));
  h.exec = async (cmd, args) => { if (cmd.endsWith("herdr-web-browser")) throw new Error("cannot start: program not found"); return { code: 0 }; };
  await createOpener(h).openUrl("http://127.0.0.1:1/a/p.html", { owner: "t7" });
  assert.deepEqual(seen, []);
});
