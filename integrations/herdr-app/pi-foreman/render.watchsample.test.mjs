import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { world } = stubs;

test("the sample view publishes watch data: a bell count, CI items of two sources and an error source, bot PRs and open PRs", () => {
  world.props = { sample: true }; world.shared = {};
  try {
    const m = Object.create(Mod.prototype);
    m.init({}, { notify() {}, spawn() {}, timer: { every() {} }, sleep: () => new Promise(() => {}) });
    const doc = world.shared["pi-foreman.watch"];
    assert.ok(m.bell >= 3, `bell ${m.bell}`);
    assert.deepEqual(doc.sources.map((s) => [s.source, s.ok]).sort(), [["gh-issues", true], ["github-ci", true], ["status-page", false], ["zuul", true]]);
    assert.equal(doc.watch.length, 5);
    assert.deepEqual(doc.prs.filter((p) => p.bot).map((p) => p.number).sort(), [807, 812]);
    assert.ok(doc.prs.some((p) => p.number === 441 && !p.bot));
  } finally { world.props = undefined; }
});
