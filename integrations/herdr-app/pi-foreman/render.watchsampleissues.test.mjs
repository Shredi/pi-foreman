import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { world } = stubs;

test("the sample has an issues source with two issues, and its seen list tags new and changed rows", () => {
  world.props = { sample: true }; world.shared = {};
  try {
    const m = Object.create(Mod.prototype);
    m.init({}, { notify() {}, spawn() {}, timer: { every() {} }, sleep: () => new Promise(() => {}) });
    const doc = world.shared["pi-foreman.watch"];
    const src = doc.sources.find((s) => s.source === "gh-issues");
    assert.equal(src.kind, "issues");
    assert.equal(doc.watch.filter((i) => i.source === "gh-issues").length, 2);
    assert.equal(m.bell, 6, "3 new (job, bot PR, issue) and 3 changed (job, PR, issue)");
  } finally { world.props = undefined; }
});

test("the sample rewrites an older seen list at start, so a restart gives the same tags", () => {
  world.props = { sample: true }; world.shared = { "pi-foreman.watch-seen": { v: 1, entries: { "w:zuul:acme/service/tox-py313": { t: 1, red: true, last: 1 } } } };
  try {
    const m = Object.create(Mod.prototype);
    m.init({}, { notify() {}, spawn() {}, timer: { every() {} }, sleep: () => new Promise(() => {}) });
    assert.equal(m.bell, 6);
  } finally { world.props = undefined; }
});
