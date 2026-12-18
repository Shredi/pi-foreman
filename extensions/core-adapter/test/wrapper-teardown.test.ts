// The fake-wrapper teardown never signals a process by pid, and a hanging fake exits once teardown signals it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { endFakeAndRemove, FAKE_HEAD } from "./_fakewrapper.ts";

test("teardown never signals a process by pid: no kill path in the helper, no process.kill or spawn during teardown", () => {
  const src = fs.readFileSync(new URL("./_fakewrapper.ts", import.meta.url), "utf8").replace(/^\/\/.*$/gm, "");
  assert.doesNotMatch(src, /process\.kill|taskkill|SIGKILL|SIGTERM|child_process|\bpids?\b/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fw-"));
  const orig = process.kill.bind(process);
  let calls = 0;
  process.kill = (() => { calls++; return true; }) as typeof process.kill;
  try { endFakeAndRemove(dir); } finally { process.kill = orig; }
  assert.equal(calls, 0);
  assert.equal(fs.existsSync(dir), false);
});

test("a hanging fake keeps running until teardown signals it, then exits and the dir is removed", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fw-"));
  const script = path.join(dir, "fake.mjs");
  fs.writeFileSync(script, [...FAKE_HEAD, "hang();"].join("\n"));
  const child = spawn(process.execPath, [script], { cwd: dir, env: { ...process.env, FAKE_DIR: dir }, stdio: "ignore" });
  let exited = false;
  const done = new Promise<void>((res) => child.on("exit", () => { exited = true; res(); }));
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(exited, false);
  endFakeAndRemove(dir);
  await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error("fake did not exit")), 10_000).unref())]);
  assert.equal(exited, true);
  assert.equal(fs.existsSync(dir), false);
});
