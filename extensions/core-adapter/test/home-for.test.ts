// homeFor (env.ts): the home dir the way Node's os.homedir() finds it, so the agent dir matches Pi's on Windows.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { homeFor, piAgentDir } from "../env.ts";

test("win32 uses USERPROFILE and ignores a stale HOME", () => {
  const env = { HOME: "/c/Users/stale", USERPROFILE: "C:\\Users\\real" };
  assert.equal(homeFor(env, "win32"), "C:\\Users\\real");
  assert.equal(piAgentDir(env, homeFor(env, "win32")), path.join("C:\\Users\\real", ".pi", "agent"));
});

test("POSIX uses HOME", () => {
  const env = { HOME: "/home/me", USERPROFILE: "C:\\x" };
  assert.equal(homeFor(env, "linux"), "/home/me");
  assert.equal(piAgentDir(env, homeFor(env, "linux")), path.join("/home/me", ".pi", "agent"));
});

test("an unset variable falls back to os.homedir()", () => {
  assert.equal(homeFor({}, "linux"), os.homedir());
  assert.equal(homeFor({ HOME: "/h" }, "win32"), os.homedir());
});

test("PI_CODING_AGENT_DIR wins over the home dir", () => {
  const env = { USERPROFILE: "C:\\Users\\real", PI_CODING_AGENT_DIR: "D:\\agent" };
  assert.equal(piAgentDir(env, homeFor(env, "win32")), "D:\\agent");
});
