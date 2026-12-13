import test from "node:test";
import assert from "node:assert/strict";
import { parseRadarDoc, joinPath } from "./model.js";

const doc = (roots) => parseRadarDoc(JSON.stringify({ v: 1, roots }));
const sess = (key, over = {}, children = []) => ({ key, kind: "session", name: key, state: "idle", children, ...over });

test("a session's show pointer is read with checked types", () => {
  const n = doc([sess("a", { show: { dir: "/s/a", plan: 3, note: 1, ruled: 2, extra: "x" } })]).nodes[0];
  assert.deepEqual(n.show, { dir: "/s/a", plan: 3, note: 1 });
  assert.deepEqual(doc([sess("a", { show: { dir: "/s/a" } })]).nodes[0].show, { dir: "/s/a" });
  assert.deepEqual(doc([sess("a", { show: { dir: "/s/a", plan: "3", note: 1.5 } })]).nodes[0].show, { dir: "/s/a" });
});

test("a show pointer without a usable dir is dropped, so is an over-long one", () => {
  for (const show of [null, "x", [], {}, { dir: "" }, { dir: 5 }, { dir: "/" + "d".repeat(1030), plan: 1 }]) {
    assert.equal("show" in doc([sess("a", { show })]).nodes[0], false, JSON.stringify(show)?.slice(0, 30));
  }
  assert.equal("show" in doc([sess("a")]).nodes[0], false);
});

test("joinPath keeps the separator the folder uses", () => {
  assert.equal(joinPath("/a/b/", "pages"), "/a/b/pages");
  assert.equal(joinPath("C:\\a\\b", "pages"), "C:\\a\\b\\pages");
});
