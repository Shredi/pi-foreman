import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { LiveState, liveDir } from "../livestate.ts";
import { trackedTmp } from "./_tmpbase.ts";

const read = (d: string, id: string) => JSON.parse(fs.readFileSync(path.join(liveDir(d), `${id}.json`), "utf8"));
const tick = () => new Promise<void>((r) => setImmediate(r));

test("no stamp given: none of the four session-ops fields is written (older record shape)", () => {
  const d = trackedTmp("lso-");
  LiveState.start({ agentDir: d, sessionId: "a", cwd: "/w", mode: "rpc", env: {} }, () => [])?.stop();
  const f = read(d, "a");
  for (const k of ["pi", "editorEmpty", "scriptJob", "shareJoined"]) assert.equal(k in f, false, k);
});

test("pi stamp and the three booleans are written together and follow their sources on each write", () => {
  const d = trackedTmp("lso-");
  let empty = true;
  let job = false;
  let joined = false;
  const l = LiveState.start({ agentDir: d, sessionId: "b", cwd: "/w", mode: "rpc", env: {}, pi: { version: "1.10.0" }, editorEmpty: () => empty, scriptJob: () => job, shareJoined: () => joined }, () => []);
  assert.ok(l);
  const a = read(d, "b");
  assert.deepEqual(a.pi, { version: "1.10.0" });
  assert.equal(a.editorEmpty, true);
  assert.equal(a.scriptJob, false);
  assert.equal(a.shareJoined, false);
  empty = false;
  job = true;
  joined = true;
  l.flush();
  const b = read(d, "b");
  assert.equal(b.editorEmpty, false);
  assert.equal(b.scriptJob, true);
  assert.equal(b.shareJoined, true);
  l.stop();
});

test("a null Pi version is written as null; a throwing editor getter reads false (fails the restart check)", () => {
  const d = trackedTmp("lso-");
  const l = LiveState.start({ agentDir: d, sessionId: "c", cwd: "/w", mode: "rpc", env: {}, pi: { version: null }, editorEmpty: () => { throw new Error("no ui"); } }, () => []);
  const a = read(d, "c");
  assert.deepEqual(a.pi, { version: null });
  assert.equal(a.editorEmpty, false);
  assert.equal(a.scriptJob, false);
  assert.equal(a.shareJoined, false);
  l?.stop();
});

test("one key typed after an idle gap: the deferred write reads editorEmpty false", async () => {
  const d = trackedTmp("lso-");
  let text = "";
  const l = LiveState.start({ agentDir: d, sessionId: "e", cwd: "/w", mode: "tui", env: {}, pi: { version: "1" }, editorEmpty: () => text === "" }, () => []);
  assert.ok(l);
  assert.equal(read(d, "e").editorEmpty, true);
  (l as unknown as { lastWrite: number }).lastWrite = Date.now() - 60_000; // an idle gap: the next write is not held back
  // Pi runs the terminal-input handler before the editor applies the key
  l.onInput();
  text = "x";
  assert.equal(read(d, "e").editorEmpty, true, "not written synchronously");
  await tick();
  await tick();
  assert.equal(read(d, "e").editorEmpty, false);
  l.stop();
});

test("a key inside the write gap is written after the gap, not at once", async () => {
  const d = trackedTmp("lso-");
  let text = "";
  const l = LiveState.start({ agentDir: d, sessionId: "f", cwd: "/w", mode: "tui", env: {}, pi: { version: "1" }, editorEmpty: () => text === "" }, () => []);
  assert.ok(l);
  text = "x";
  l.onInput();
  await tick();
  await tick();
  assert.equal(read(d, "f").editorEmpty, true, "inside the 1 s gap");
  l.flush();
  assert.equal(read(d, "f").editorEmpty, false);
  l.stop();
});

test("stop() runs the input unsubscribe once", () => {
  const d = trackedTmp("lso-");
  const l = LiveState.start({ agentDir: d, sessionId: "g", cwd: "/w", mode: "tui", env: {} }, () => []);
  assert.ok(l);
  let n = 0;
  l.inputUnsub = () => {
    n++;
  };
  l.stop();
  l.stop();
  assert.equal(n, 1);
});

test("a throwing scriptJob or shareJoined getter is written true (fails closed); a throwing editor getter false", () => {
  const d = trackedTmp("lso-");
  const boom = (): boolean => {
    throw new Error("x");
  };
  const l = LiveState.start({ agentDir: d, sessionId: "f", cwd: "/w", mode: "rpc", env: {}, pi: { version: "1" }, editorEmpty: boom, scriptJob: boom, shareJoined: boom }, () => []);
  const a = read(d, "f");
  assert.equal(a.editorEmpty, false);
  assert.equal(a.scriptJob, true);
  assert.equal(a.shareJoined, true);
  l?.stop();
});
