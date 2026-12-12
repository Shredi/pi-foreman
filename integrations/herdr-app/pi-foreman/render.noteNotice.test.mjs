import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { world } = stubs;

const mod = () => Object.create(Mod.prototype);
const withBlock = { id: "root", type: "column", children: [{ id: "tabs", type: "stack", children: [{ id: "pp", type: "block", content: { mod: "pi-foreman-plan" } }] }] };
const withoutBlock = { id: "root", type: "column", children: [{ id: "x", type: "block", content: { mod: "files" } }] };

test("a layout that still has the plan block gets one notice per Herdr run that the pages moved", () => {
  world.notices = []; world.shared = { layout: "foreman" }; world.layout = withBlock;
  const m = mod();
  m.planBlockNotice();
  m.planBlockNotice();
  assert.equal(world.notices.length, 1, "once");
  assert.match(world.notices[0].title, /Pages moved to the sidebar/);
  assert.match(world.notices[0].body, /pi-foreman-plan/);
  assert.match(world.notices[0].body, /docs\/herdr\.md#pages-in-the-sidebar/);
});

test("no notice when the layout has no plan block or cannot be read, and none for a note that rises", () => {
  world.notices = []; world.shared = { layout: "main" }; world.layout = withoutBlock;
  let m = mod();
  m.planBlockNotice();
  assert.equal(world.notices.length, 0);
  world.shared = { layout: "other" }; world.layout = null;
  m = mod();
  m.planBlockNotice();
  assert.equal(world.notices.length, 0);
  assert.equal(typeof m.noteNotice, "undefined", "the old no-plan-block note notice is gone");
});

test("the layout walk is cached by layout name", () => {
  world.notices = []; world.shared = { layout: "a" }; world.layout = withoutBlock;
  const m = mod();
  m.planBlockNotice();
  world.layout = withBlock;
  m.planBlockNotice();
  assert.equal(world.notices.length, 0, "same name: the cached answer");
  world.shared = { layout: "b" };
  m.planBlockNotice();
  assert.equal(world.notices.length, 1, "another layout is looked at again");
});

test("the notice tells how to add the link handler to another layout", () => {
  world.notices = []; world.shared = { layout: "lh1" }; world.layout = withBlock;
  const m = mod();
  m.planBlockNotice();
  assert.match(world.notices[0].body, /"link_handlers": \["pi-foreman"\]/);
});
