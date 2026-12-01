// `lastEventAt` is the idle clock of the sidebar's "Idle 1h+" filter: a turn start, a turn end and an owner dialog opening each move it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LiveState } from "../livestate.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("agent start, owner dialog open and settle each set lastEventAt to a later time", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "ls-idle-"));
  const l = LiveState.start({ agentDir: d, sessionId: "i", cwd: "/w", mode: "rpc", env: {} }, () => [])!;
  const at = () => Date.parse(l.snapshot().lastEventAt);
  let prev = at();
  const steps: Array<[string, () => void]> = [
    ["onAgentStart", () => l.onAgentStart()],
    ["owner dialog open", () => assert.equal(l.uiKey("prompt_start").opened, true)],
    ["onSettled", () => l.onSettled(true)],
  ];
  for (const [name, act] of steps) {
    await sleep(15);
    act();
    const now = at();
    assert.ok(now > prev, `${name} moves lastEventAt`);
    prev = now;
  }
  l.stop();
  fs.rmSync(d, { recursive: true, force: true });
});
