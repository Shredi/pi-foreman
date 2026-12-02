import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { world } = stubs;

const cx = () => { const c = { notify() {}, spawn: (f) => f(c), timer: { every(_ms, f) { (c.ticks ??= []).push(f); } }, sleep: () => new Promise(() => {}), stop_propagation() {} }; return c; };
const NOW = Date.now();
const DOC = { v: 1, cleared: [], prs: [{ number: 1, repo: "example-org/widgets", group: "example-org/widgets", title: "Change", checks: ["fail"], jobs: [], href: "https://example.test/p/1" }], watch: [], sources: [] };

test("a view:\"watch\" copy starts no exec, writes no radar/watch/clock key, sets no agent order, posts no notice, even across timer ticks", async () => {
  world.execCalls = []; world.notices = []; world.agentOrder = []; world.writes = [];
  world.props = { view: "watch", overlay: "ov1" };
  world.shared = { "pi-foreman.watch": DOC, "pi-foreman.watch-clock": { at: NOW, machines: {} } };
  const c = cx();
  try {
    const m = Object.create(Mod.prototype);
    m.init({}, c);
    m.render({});
    for (const f of c.ticks ?? []) f(c);
    m.render({});
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    assert.deepEqual(world.execCalls, [], "no exec (radar, prs poll, watch poll, pages ensure)");
    assert.deepEqual(world.notices, []);
    assert.deepEqual(world.agentOrder, []);
    assert.deepEqual(world.writes, []);
    assert.equal(world.shared["pi-foreman.radar"], undefined);
    assert.equal(world.shared["pi-foreman.watch"], DOC);
    assert.deepEqual(world.shared["pi-foreman.watch-clock"], { at: NOW, machines: {} });
  } finally { world.props = undefined; }
});
