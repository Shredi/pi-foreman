// The agent-dir fallback of foreman_config.py `resolve_agent_dir` (line 1054, `Path.home() / ".pi" / "agent"`). The live parity sandbox always sets PI_CODING_AGENT_DIR,
// so the comparison tests cannot reach it; this unit test pins the TS twin against the values the Python code gives (`Path.home()` reads $HOME).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { homeDir, resolveAgentDir } from "../configload.ts";
import type { ConfigCtx } from "../configcore.ts";

const ctx = (env: Record<string, string>): ConfigCtx => ({ fs: {} as never, env, cwd: "/w", platform: "linux", root: "/pkg" });

describe("foreman_config resolve_agent_dir fallback", () => {
  test("no argument and no PI_CODING_AGENT_DIR: $HOME/.pi/agent", () => {
    assert.equal(resolveAgentDir(ctx({ HOME: "/h" }), null), "/h/.pi/agent");
    assert.equal(resolveAgentDir(ctx({ HOME: "/h/", PI_CODING_AGENT_DIR: "" }), null), "/h/.pi/agent");
    assert.equal(resolveAgentDir(ctx({ HOME: "/" }), null), "/.pi/agent");
  });
  test("the argument wins, then PI_CODING_AGENT_DIR", () => {
    assert.equal(resolveAgentDir(ctx({ HOME: "/h", PI_CODING_AGENT_DIR: "/e" }), "/a"), "/a");
    assert.equal(resolveAgentDir(ctx({ HOME: "/h", PI_CODING_AGENT_DIR: "/e" }), null), "/e");
  });
  test("no HOME: the RuntimeError of Path.home()", () => {
    assert.throws(() => homeDir(ctx({})), /Could not determine home directory/);
  });
});
