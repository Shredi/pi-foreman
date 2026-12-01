import test from "node:test";
import assert from "node:assert/strict";
import { idleHour, IDLE_HOUR_S } from "./model.js";

const node = (over = {}) => ({ state: "idle", idleS: 3 * 3600, waits: [], tasks: [], asks: [], ...over });
const item = (status, children = []) => ({ status, urgent: status, children });

test("idle for 61 min is shown; 59 min and exactly 60 min are hidden", () => {
  assert.equal(IDLE_HOUR_S, 3600);
  assert.equal(idleHour("idle", node({ idleS: 3660 }), []), true);
  assert.equal(idleHour("idle", node({ idleS: 3540 }), []), false);
  assert.equal(idleHour("idle", node({ idleS: 3600 }), []), false);
  assert.equal(idleHour("idle", node({ idleS: null }), []), false);
  assert.equal(idleHour("idle", node({ idleS: undefined }), []), false);
});

test("a done session (turn ended, not seen) counts as idle", () => {
  assert.equal(idleHour("done", node(), []), true);
});

test("a missing node (a non-Pi agent) is never idle", () => {
  assert.equal(idleHour("idle", null, []), false);
});

test("a busy or blocked row status hides it", () => {
  for (const s of ["working", "agents", "bg", "waiting", "blocked", "hidden"]) assert.equal(idleHour(s, node(), []), false, s);
});

test("radar state other than idle hides it, even with an idle hc status", () => {
  for (const s of ["working", "lost", "stale", "done", "starting", "waiting", "blocked", "ask"]) assert.equal(idleHour("idle", node({ state: s }), []), false, s);
});

test("a wait of any kind, including a watched PR, hides it", () => {
  for (const kind of ["timer", "file", "pid", "ci", "child", "pr"]) assert.equal(idleHour("idle", node({ waits: [{ kind }] }), []), false, kind);
});

test("a background task or an ask hides it", () => {
  assert.equal(idleHour("idle", node({ tasks: [{ id: "t" }] }), []), false);
  assert.equal(idleHour("idle", node({ asks: [{ n: 1 }] }), []), false);
});

test("a working child session or a running run row hides it, at any depth; idle, done and hidden items do not", () => {
  assert.equal(idleHour("idle", node(), [item("working")]), false);
  assert.equal(idleHour("idle", node(), [item("idle", [item("agents")])]), false);
  assert.equal(idleHour("idle", node(), [item("blocked")]), false);
  assert.equal(idleHour("idle", node(), [item("idle"), item("done"), item("hidden", [item("idle")])]), true);
});
