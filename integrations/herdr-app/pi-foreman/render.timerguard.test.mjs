// Each step of the 1 s timer runs on its own: a step that throws does not stop the steps after it (sidebar view and watch view).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { world } = stubs;

function mount(props) {
  let tick = null;
  const cx = { spawn() {}, notify() {}, timer: { every: (_ms, f) => { tick = f; } }, sleep: () => new Promise(() => {}) };
  world.agents = []; world.spaces = []; world.execFn = () => new Promise(() => {});
  world.props = props;
  const m = Object.create(Mod.prototype);
  m.init(props, cx);
  world.props = undefined;
  return { m, cx, tick };
}

test("sidebar timer: a throwing first step does not stop the later ones", () => {
  const { m, cx, tick } = mount({});
  const ran = [];
  const boom = () => { throw new Error("boom"); };
  for (const name of ["listenCommands", "poll", "pollPrs", "pollWatch", "publishWatch", "unpress", "tickClocks"]) m[name] = (...a) => { ran.push(name); boom(a); };
  assert.doesNotThrow(() => tick(cx));
  assert.deepEqual(ran, ["listenCommands", "poll", "pollPrs", "pollWatch", "publishWatch", "unpress", "tickClocks"], "every step ran although each threw");
});

test("watch view timer: a throwing step does not stop the later ones", () => {
  const { m, cx, tick } = mount({ view: "watch" });
  const ran = [];
  for (const name of ["unpress", "tickClocks", "watchRefresh"]) m[name] = () => { ran.push(name); throw new Error("boom"); };
  assert.doesNotThrow(() => tick(cx));
  assert.deepEqual(ran, ["unpress", "tickClocks", "watchRefresh"]);
});
