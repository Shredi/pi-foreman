// The redraw retry: a render that did not finish (renderOpen or renderBroke at the tick) makes the tick ask for one redraw (cx.notify), at
// most once per 10 s, independent of the 10-minute toast.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { world } = stubs;

function mod() {
  world.agents = []; world.terminals = []; world.notices = [];
  const m = Object.create(Mod.prototype);
  m.changed = {}; m.feed = []; m.folded = new Set();
  m.radar = new Map([["local", { ok: true, tree: [], openPrs: [], openPrsAt: Date.now(), tried: Date.now() }]]);
  m.busy = new Map(); m.recs = new Map(); m.childPi = new Set();
  m.foremanProp = undefined; m.hcProp = undefined;
  return m;
}
function run(f) {
  const real = Date.now;
  let now = 1_800_000_000_000;
  Date.now = () => now;
  let n = 0;
  const cx = { notify() { n++; } };
  try { return f({ cx, count: () => n, advance: (ms) => { now += ms; } }); } finally { Date.now = real; }
}

test("renderOpen set at the tick asks for a redraw", () => run(({ cx, count }) => {
  const m = mod();
  m.renderOpen = true;
  m.renderNotice(cx);
  assert.equal(count(), 1);
}));

test("a retry render cut short and the next tick within 10 s: no second notify, the wish stays", () => run(({ cx, count, advance }) => {
  const m = mod();
  m.renderOpen = true;
  m.renderNotice(cx);
  advance(3000);
  m.renderOpen = true; // the retry render was cut short too
  m.renderNotice(cx);
  assert.equal(count(), 1);
  assert.equal(m.retryDue, true, "the flag stays");
  advance(7000);
  m.renderNotice(cx);
  assert.equal(count(), 2, "due after 10 s");
}));

test("no render in between, a tick after 10 s asks again", () => run(({ cx, count, advance }) => {
  const m = mod();
  m.renderOpen = true;
  m.renderNotice(cx);
  m.renderNotice(cx);
  assert.equal(count(), 1);
  advance(10000);
  m.retryDue = true;
  m.renderNotice(cx);
  assert.equal(count(), 2);
}));

test("a finished render clears the wish: no retry", () => run(({ cx, count, advance }) => {
  const m = mod();
  m.renderOpen = true;
  m.renderNotice(cx);
  advance(3000);
  m.renderOpen = true;
  m.renderNotice(cx); // wish kept (flag within 10 s)
  m.render({}); // a render that reaches its end
  advance(20000);
  m.renderNotice(cx);
  assert.equal(count(), 1);
  assert.equal(m.retryDue, false);
}));

test("renderBroke alone (renderOpen clear) asks for a retry", () => run(({ cx, count }) => {
  const m = mod();
  m.renderBroke = true;
  m.renderNotice(cx);
  assert.equal(count(), 1);
}));

test("no cx: still valid, nothing thrown", () => run(() => {
  const m = mod();
  m.renderOpen = true;
  assert.doesNotThrow(() => m.renderNotice());
}));

test("the retry is independent of the toast floor", () => run(({ cx, count, advance }) => {
  const m = mod();
  m.renderOpen = true; m.renderNotice(cx);
  advance(10000);
  m.renderOpen = true; m.renderNotice(cx);
  assert.equal(count(), 2);
  assert.equal(world.notices.filter((n) => /did not finish drawing/.test(n.title)).length, 1, "one toast within the 10 minutes");
}));
