import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("../pi-foreman/stubs-hooks.mjs", import.meta.url);
await import("../pi-foreman/stubs.mjs");
const { default: Stub } = await import("./main.js");

test("the stub draws one line that says the pages are in the sidebar now", () => {
  const root = new Stub().render();
  const text = (el) => [...(el.kids ?? []).filter((k) => typeof k === "string"), ...(el.kids ?? []).filter((k) => k && typeof k === "object").flatMap(text)];
  assert.match(text(root).join(" "), /sidebar/);
});
