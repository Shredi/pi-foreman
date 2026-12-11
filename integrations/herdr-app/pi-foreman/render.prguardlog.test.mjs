import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");

// D349: the first PR error since the last log line is logged on the tick, once per RENDER_NOTICE_MS (600 s), apart from the toast.
function capture(fn) {
  const lines = [];
  const log = console.log;
  const now = Date.now;
  console.log = (s) => lines.push(String(s));
  try { fn((t) => { Date.now = () => t; }); } finally { console.log = log; Date.now = now; }
  return lines;
}

test("two throws in one interval log one line with the first error; the next interval logs again", () => {
  const lines = capture((at) => {
    stubs.world.notices = [];
    const m = Object.create(Mod.prototype);
    at(1_000_000);
    m.prGuard(() => { throw new TypeError("first " + "x".repeat(300)); }, null);
    m.prGuard(() => { throw new RangeError("second"); }, null);
    m.renderNotice();
    m.renderNotice();
    m.prGuard(() => { throw new Error("later"); }, null);
    at(1_000_000 + 300_000);
    m.renderNotice();
    at(1_000_000 + 600_001);
    m.renderNotice();
  });
  assert.equal(lines.length, 2);
  assert.match(lines[0], /TypeError: first x+$/);
  assert.ok(lines[0].length < 300, "cut to 200 characters of error text");
  assert.doesNotMatch(lines[0], /second/);
  assert.match(lines[1], /Error: later/);
});
