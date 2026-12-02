import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { world } = stubs;

const SPEC = { mod: "pi-foreman", kind: "window", key: "pi-foreman.watch", keep: true, width: 520, height: 0.7, props: { view: "watch" } };
const cx = () => { const c = { notify() {}, spawn: (f) => f(c), timer: { every(_ms, f) { (c.ticks ??= []).push(f); } }, sleep: () => new Promise(() => {}), stop_propagation() {} }; return c; };
const start = async (props, commands) => {
  world.overlays = []; world.execCalls = []; world.props = props; world.commands = [...commands];
  const m = Object.create(Mod.prototype);
  const c = cx();
  m.init({}, c);
  for (const f of c.ticks ?? []) f(c);
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
};

test("the sidebar copy opens the window on the command watch, with the bell's spec", async () => {
  try { await start({ sample: true }, ["watch"]); assert.deepEqual(world.overlays, [SPEC]); } finally { world.props = undefined; }
});

test("unknown commands do nothing", async () => {
  try { await start({ sample: true }, ["focus", "nope"]); assert.deepEqual(world.overlays, []); } finally { world.props = undefined; }
});

test("the watch copy does not listen", async () => {
  try { await start({ view: "watch", overlay: "ov1" }, ["watch"]); assert.deepEqual(world.overlays, []); assert.deepEqual(world.commands, ["watch"]); } finally { world.props = undefined; }
});
