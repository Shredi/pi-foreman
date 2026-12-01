// D253: a transient keep (hc get fails, another run holds the lock) exits 75 so the hook checks again at the next prompt, at most three times in a row;
// every decision and its reason is in `<terminal>.last`; sweepNotes removes `.last` files with the notes.
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { RECHECK_EXIT, runPaneResume } from "../paneresume-cli.ts";
import type { PaneResumeDeps, PiChild } from "../paneresume-cli.ts";
import { NOTE_MAX_AGE_MS, TRANSIENT_MAX, lastPath, panesDir, takeLock, writeNote } from "../paneresume-core.ts";
import { sweepNotes } from "../paneresume.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const SID = "11111111-2222-3333-4444-555555555555";

class FakeStdin extends EventEmitter {
  isTTY = true;
  setRawMode(): void {}
  resume(): void {}
  pause(): void {}
}

function rig(t: TestContext) {
  const root = fs.realpathSync(mkTestTmp("pf-prtrans-"));
  t.after(() => rmTestTmp(root));
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "project");
  fs.mkdirSync(cwd, { recursive: true });
  const sessionFile = path.join(agentDir, "sessions", "--p--", `2026_${SID}.jsonl`);
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: SID })}\n`);
  const now = Date.now();
  writeNote(agentDir, { v: 1, sessionId: SID, sessionFile, cwd, terminal: "t1", socket: "/s/sock", createdMs: 1000, rootPid: 50, writtenAt: now - 10_000 });
  fs.mkdirSync(path.join(agentDir, "pi-foreman", "state", "live"), { recursive: true });
  fs.writeFileSync(path.join(agentDir, "pi-foreman", "state", "live", `${SID}.json`), JSON.stringify({ state: "working", hcTerminal: "t1", pid: 999_999_999, heartbeatAt: new Date(now - 5000).toISOString(), cwd }));
  const out: string[] = [];
  const spawns: EventEmitter[] = [];
  const deps = (over: Partial<PaneResumeDeps> = {}): Partial<PaneResumeDeps> => ({
    env: { HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: "/s/sock", PATH: process.env.PATH },
    agentDir, platform: "linux", now: () => Date.now(), uptimeS: () => 3600, stdin: new FakeStdin() as unknown as PaneResumeDeps["stdin"], stdoutIsTty: true,
    out: (l) => void out.push(l), hcGet: async () => ({ createdMs: 1000, pid: 777 }), pidAlive: () => false, countdownMs: 5,
    spawnPi: () => {
      const c = new EventEmitter();
      spawns.push(c);
      setImmediate(() => {
        c.emit("spawn");
        c.emit("exit", 0, null);
      });
      return c as unknown as PiChild;
    },
    ...over,
  });
  const last = (): Record<string, unknown> => JSON.parse(fs.readFileSync(lastPath(agentDir, "t1"), "utf8"));
  return { agentDir, deps, out, spawns, last, argv: ["--shell-pid", "777"] };
}

test("hc get times out once: exit 75, the record names hc_error; the next run resumes Pi", async (t) => {
  const r = rig(t);
  assert.equal(await runPaneResume(r.argv, r.deps({ hcGet: async () => "error" })), RECHECK_EXIT);
  assert.equal(r.last().reason, "hc_error");
  assert.equal(r.last().action, "keep");
  assert.equal(r.last().exit, 75);
  assert.equal(r.last().transient, 1);
  assert.deepEqual(r.out, [], "nothing on the screen");
  await runPaneResume(r.argv, r.deps({ env: { HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: "/s/sock", PATH: process.env.PATH, PI_FOREMAN_SHELL_PATH: process.env.PATH } }));
  assert.equal(r.spawns.length, 1, "Pi was resumed");
  assert.equal(r.last().action, "resume");
  assert.equal(r.last().transient, 0);
});

test("the fourth hc_error in a row exits 0: a dead terminal tool does not slow every prompt", async (t) => {
  const r = rig(t);
  const codes: number[] = [];
  for (let n = 0; n <= TRANSIENT_MAX; n++) codes.push(await runPaneResume(r.argv, r.deps({ hcGet: async () => "error" })));
  assert.deepEqual(codes, [75, 75, 75, 0]);
  assert.equal(r.last().transient, TRANSIENT_MAX + 1);
  assert.equal(r.last().exit, 0);
});

test("locked is transient too: exit 75 and the record says locked", async (t) => {
  const r = rig(t);
  assert.equal(takeLock(r.agentDir, SID), true);
  assert.equal(await runPaneResume(r.argv, r.deps()), RECHECK_EXIT);
  assert.equal(r.last().reason, "locked");
  assert.equal(r.spawns.length, 0);
});

test("a plain keep (nested shell) exits 0 and resets the count", async (t) => {
  const r = rig(t);
  await runPaneResume(r.argv, r.deps({ hcGet: async () => "error" }));
  assert.equal(r.last().transient, 1);
  assert.equal(await runPaneResume(r.argv, r.deps({ hcGet: async () => ({ createdMs: 1000, pid: 5 }) })), 0);
  assert.equal(r.last().reason, "nested_shell");
  assert.equal(r.last().transient, 0);
});

test("sweepNotes removes an old .last file with or without its note and keeps a fresh one", (t) => {
  const r = rig(t);
  const dir = panesDir(r.agentDir);
  const old = path.join(dir, "gone.last");
  const fresh = path.join(dir, "fresh.last");
  fs.writeFileSync(old, "{}\n");
  fs.writeFileSync(fresh, "{}\n");
  const longAgo = new Date(Date.now() - NOTE_MAX_AGE_MS - 3_600_000);
  fs.utimesSync(old, longAgo, longAgo);
  sweepNotes(r.agentDir, Date.now());
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(fresh), true);
});

test("the cap counts per shell: a new shell's first hc_error exits 75 again", async (t) => {
  const r = rig(t);
  const codes: number[] = [];
  for (let n = 0; n <= TRANSIENT_MAX; n++) codes.push(await runPaneResume(r.argv, r.deps({ hcGet: async () => "error" })));
  assert.deepEqual(codes, [75, 75, 75, 0]);
  assert.equal(await runPaneResume(["--shell-pid", "778"], r.deps({ hcGet: async () => "error" })), RECHECK_EXIT);
  assert.equal(r.last().transient, 1);
  assert.equal(r.last().shellPid, 778);
});
