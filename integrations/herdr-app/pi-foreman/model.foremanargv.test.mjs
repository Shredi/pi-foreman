import test from "node:test";
import assert from "node:assert/strict";
import { foremanArgvFor, hasForemanProp, parseRadarDoc } from "./model.js";

const listed = { alpha: { foremanArgv: ["node", "/opt/foreman.mjs"] } };

test("foremanArgvFor: prop object entry > string prop (local only) > the radar list (remote only) > foreman", () => {
  assert.deepEqual(foremanArgvFor({ alpha: "/p/foreman" }, "alpha", listed), ["/p/foreman"]);
  assert.deepEqual(foremanArgvFor({ local: "/l/foreman" }, null, listed), ["/l/foreman"]);
  assert.deepEqual(foremanArgvFor("/s/foreman", null, listed), ["/s/foreman"]);
  assert.deepEqual(foremanArgvFor("/s/foreman", "alpha", listed), ["node", "/opt/foreman.mjs"], "a string prop is local only");
  assert.deepEqual(foremanArgvFor(undefined, "alpha", listed), ["node", "/opt/foreman.mjs"]);
  assert.deepEqual(foremanArgvFor(undefined, "beta", listed), ["foreman"]);
  assert.deepEqual(foremanArgvFor(undefined, null, listed), ["foreman"], "the list is for remote machines");
  assert.deepEqual(foremanArgvFor(undefined, "alpha", undefined), ["foreman"]);
  assert.deepEqual(foremanArgvFor(undefined, "alpha", { alpha: { foremanArgv: ["-x"] } }), ["foreman"]);
});

test("hasForemanProp tells a prop entry from none", () => {
  assert.equal(hasForemanProp(undefined, "alpha"), false);
  assert.equal(hasForemanProp({ beta: "x" }, "alpha"), false);
  assert.equal(hasForemanProp({ alpha: "x" }, "alpha"), true);
  assert.equal(hasForemanProp("x", "alpha"), false);
  assert.equal(hasForemanProp("x", null), true);
});

const doc = (machines) => JSON.stringify({ v: 1, now: "2026-01-01T00:00:00Z", roots: [], machines });

test("parseRadarDoc keeps valid machines and drops bad entries", () => {
  const d = parseRadarDoc(doc({
    ok: { foremanArgv: ["node", "C:\\x\\foreman.mjs"] },
    badword: { foremanArgv: ["a;b"] },
    many: { foremanArgv: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] },
    notarray: { foremanArgv: "foreman" },
    dash: { foremanArgv: ["-x"] },
    empty: { foremanArgv: [] },
    "bad name!": { foremanArgv: ["foreman"] },
  }));
  assert.deepEqual(d.machines, { ok: { foremanArgv: ["node", "C:\\x\\foreman.mjs"] } });
});

test("parseRadarDoc has no machines key when none is usable or given", () => {
  assert.equal("machines" in parseRadarDoc(doc({ a: { foremanArgv: [] } })), false);
  assert.equal("machines" in parseRadarDoc(doc("x")), false);
  assert.equal("machines" in parseRadarDoc(JSON.stringify({ v: 1, now: "2026-01-01T00:00:00Z", roots: [] })), false);
});
