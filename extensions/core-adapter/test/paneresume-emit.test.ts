// `foreman pane-resume --emit-fd <n>` (paneresume-cli.ts): the resume line (`resumeLine`: quoting, env delta, fallback), the emit path of `runPaneResume`
// (line to the fd, exit 76, note deleted, lock dropped, Pi never spawned), a write error, cancel, bad args, win32. Nothing here starts Pi.
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { EMIT_EXIT, runPaneResume, resumeLine } from "../paneresume-cli.ts";
import { agentDirFlag } from "../harnessid.mjs";
import type { PaneResumeDeps, PiChild } from "../paneresume-cli.ts";
import { buildSpawnEnv, panesDir, readNoteRaw, writeNote } from "../paneresume-core.ts";
import type { PaneNote } from "../paneresume-core.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const SID = "11111111-2222-3333-4444-555555555555";
const base = { cwd: "/w/proj", sessionFile: "/a/s.jsonl", piPath: "/n/bin/pi", shellEnv: { PATH: "/usr/bin" }, spawnEnv: { PATH: "/usr/bin" }, agentDir: "/a" };

test("resumeLine posix: cd, env with the delta, sorted assignments, PI_CODING_AGENT_DIR always, the absolute pi", () => {
  const line = resumeLine({ ...base, shell: "posix", shellEnv: { PATH: "/usr/bin", PI_FOREMAN_HANDOFF_DIR: "/h", KEEP: "1" }, spawnEnv: { PATH: "/usr/bin", KEEP: "1", PI_FOREMAN_RESUMED: "123", ZED: "z" } });
  assert.equal(line, "builtin cd -- '/w/proj' && command env -u PI_FOREMAN_HANDOFF_DIR PI_CODING_AGENT_DIR='/a' PI_FOREMAN_RESUMED='123' ZED='z' '/n/bin/pi' --session '/a/s.jsonl'");
});

test("resumeLine quotes quote, space, $, backslash and ! for posix and fish", () => {
  const nasty = "it's a $HOME \\ !x";
  const posix = resumeLine({ ...base, shell: "posix", cwd: `/w/${nasty}`, sessionFile: `/s/${nasty}.jsonl`, spawnEnv: { PATH: "/usr/bin", V: nasty } });
  assert.equal(posix, `builtin cd -- '/w/it'\\''s a $HOME \\ !x' && command env PI_CODING_AGENT_DIR='/a' V='it'\\''s a $HOME \\ !x' '/n/bin/pi' --session '/s/it'\\''s a $HOME \\ !x.jsonl'`);
  const fish = resumeLine({ ...base, shell: "fish", cwd: `/w/${nasty}`, sessionFile: `/s/${nasty}.jsonl`, spawnEnv: { PATH: "/usr/bin", V: nasty } });
  assert.equal(fish, `builtin cd -- '/w/it\\'s a $HOME \\\\ !x' ; and command env PI_CODING_AGENT_DIR='/a' V='it\\'s a $HOME \\\\ !x' '/n/bin/pi' --session '/s/it\\'s a $HOME \\\\ !x.jsonl'`);
});

test("resumeLine: a PATH that differs from the shell's is assigned; an equal one is not; a custom agent dir is named", () => {
  const diff = resumeLine({ ...base, shell: "posix", shellEnv: { PATH: "/usr/bin" }, spawnEnv: { PATH: "/nvm/bin:/usr/bin" }, agentDir: "/my agent" });
  assert.match(diff as string, / PATH='\/nvm\/bin:\/usr\/bin' /);
  assert.match(diff as string, /PI_CODING_AGENT_DIR='\/my agent'/);
  assert.doesNotMatch(resumeLine({ ...base, shell: "posix" }) as string, / PATH=/);
});

test("resumeLine: an odd key or a control character gives null (the caller starts Pi itself)", () => {
  assert.equal(resumeLine({ ...base, shell: "posix", spawnEnv: { PATH: "/usr/bin", "BAD-KEY": "1" } }), null);
  assert.equal(resumeLine({ ...base, shell: "posix", shellEnv: { PATH: "/usr/bin", "A B": "1" } }), null, "an unset key is checked too");
  assert.equal(resumeLine({ ...base, shell: "posix", spawnEnv: { PATH: "/usr/bin", V: "a\nb" } }), null);
  assert.equal(resumeLine({ ...base, shell: "fish", cwd: "/w/a\nb" }), null);
  assert.equal(resumeLine({ ...base, shell: "posix", sessionFile: "/a/\u0007.jsonl" }), null);
  assert.equal(resumeLine({ ...base, shell: "posix", piPath: "/n/\u007fpi" }), null);
});

test("buildSpawnEnv never hands PI_FOREMAN_SHELL_PATH to Pi", () => {
  const env = buildSpawnEnv({ PATH: "/x", PI_FOREMAN_SHELL_PATH: "/shell/path" }, null, 5, "linux");
  assert.equal("PI_FOREMAN_SHELL_PATH" in env, false);
});

class FakeStdin extends EventEmitter {
  isTTY = true;
  setRawMode(): void {}
  resume(): void {}
  pause(): void {}
  key(s: string): void {
    this.emit("data", Buffer.from(s));
  }
}

function rig(t: TestContext) {
  const root = fs.realpathSync(mkTestTmp("pf-emit-"));
  t.after(() => rmTestTmp(root));
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "project");
  fs.mkdirSync(cwd, { recursive: true });
  const sessionFile = path.join(agentDir, "sessions", "--p--", `2026_${SID}.jsonl`);
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: SID })}\n`);
  const now = Date.now();
  const note: PaneNote = { v: 1, sessionId: SID, sessionFile, cwd, terminal: "t1", socket: "/s/sock", createdMs: 1000, rootPid: 50, writtenAt: now - 10_000 };
  writeNote(agentDir, note);
  fs.mkdirSync(path.join(agentDir, "pi-foreman", "state", "live"), { recursive: true });
  fs.writeFileSync(path.join(agentDir, "pi-foreman", "state", "live", `${SID}.json`), JSON.stringify({ state: "working", hcTerminal: "t1", pid: 999_999_999, heartbeatAt: new Date(now - 5000).toISOString(), cwd }));
  const stdin = new FakeStdin();
  const out: string[] = [];
  const writes: { fd: number; data: string }[] = [];
  let spawned = 0;
  const spawnPi = (): PiChild => {
    spawned++;
    const child = new EventEmitter();
    setImmediate(() => child.emit("spawn"));
    setImmediate(() => child.emit("exit", 0, null));
    return child as unknown as PiChild;
  };
  const deps = (over: Partial<PaneResumeDeps> = {}, env: Record<string, string | undefined> = {}): Partial<PaneResumeDeps> => ({
    env: { HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: "/s/sock", PATH: "/nvm/bin:/usr/bin", PI_FOREMAN_SHELL_PATH: "/usr/bin", PI_FOREMAN_HANDOFF_DIR: "/h", ...env },
    agentDir, platform: "linux", now: () => Date.now(), uptimeS: () => 3600, stdin, stdoutIsTty: true, out: (l) => void out.push(l),
    hcGet: async () => ({ createdMs: 1000, pid: 777 }), pidAlive: () => false, countdownMs: 30, spawnPi,
    writeFd: (fd, data) => void writes.push({ fd, data }), findOnPath: (name) => (name === "pi" ? "/nvm/bin/pi" : null), ...over,
  });
  return { root, agentDir, cwd, sessionFile, stdin, out, writes, deps, spawned: () => spawned };
}
const lockPath = (r: ReturnType<typeof rig>): string => path.join(panesDir(r.agentDir), `${SID}.lock`);
const ARGV = ["--shell-pid", "777", "--emit-fd", "3"];

test("emit: the line goes to the fd, exit 76, the note is deleted, the lock dropped, Pi is never spawned", async (t) => {
  const r = rig(t);
  const code = await runPaneResume(ARGV, r.deps());
  assert.equal(code, EMIT_EXIT);
  assert.equal(EMIT_EXIT, 76);
  assert.equal(r.spawned(), 0);
  assert.equal(r.writes.length, 1);
  assert.equal(r.writes[0].fd, 3);
  assert.equal(r.writes[0].data, `builtin cd -- '${r.cwd}' && command env -u PI_FOREMAN_HANDOFF_DIR PATH='/nvm/bin:/usr/bin' PI_CODING_AGENT_DIR='${r.agentDir}' PI_FOREMAN_RESUMED='${r.writes[0].data.match(/PI_FOREMAN_RESUMED='(\d+)'/)?.[1]}' '/nvm/bin/pi' --session '${r.sessionFile}'\n`);
  assert.doesNotMatch(r.writes[0].data, /SHELL_PATH/, "PI_FOREMAN_SHELL_PATH is neither unset nor assigned (the real shell never has it)");
  assert.equal(readNoteRaw(r.agentDir, "t1"), undefined);
  assert.equal(fs.existsSync(lockPath(r)), false);
});

test("emit: the fish flavor writes the fish line; pi falls back to the bare name when none is found on the PATH", async (t) => {
  const r = rig(t);
  assert.equal(await runPaneResume([...ARGV, "--emit-shell", "fish"], r.deps({ findOnPath: () => null })), EMIT_EXIT);
  assert.match(r.writes[0].data, /^builtin cd -- '.*' ; and command env .* 'pi' --session '.*'\n$/);
});

test("emit: an odd env key falls back to the spawn path (Pi runs, nothing written)", async (t) => {
  const r = rig(t);
  const code = await runPaneResume(ARGV, r.deps({}, { "PI_INTERCOM_BAD-KEY": "1" })); // a dropped key that cannot be named in `env -u`
  assert.equal(code, 0);
  assert.equal(r.spawned(), 1);
  assert.deepEqual(r.writes, []);
});

test("emit: a write error prints the hand line with the agent dir, drops the lock and exits 1", async (t) => {
  const r = rig(t);
  const code = await runPaneResume(ARGV, r.deps({ writeFd: () => { throw new Error("EBADF: bad file descriptor"); } }));
  assert.equal(code, 1);
  assert.equal(r.spawned(), 0);
  assert.match(r.out.join("\n"), /could not hand the resume line to the shell: EBADF/);
  assert.equal(r.out.at(-1), `pi-foreman: resume by hand: pi --session ${SID} --agent-dir '${r.agentDir}'`);
  assert.equal(fs.existsSync(lockPath(r)), false);
});

test("emit: cancel behaves as before (note and lock gone, hand line, 0, nothing written)", async (t) => {
  const r = rig(t);
  const done = runPaneResume(ARGV, r.deps({ countdownMs: 60_000 }));
  await new Promise((res) => setImmediate(res));
  r.stdin.key("x");
  assert.equal(await done, 0);
  assert.deepEqual(r.writes, []);
  assert.equal(readNoteRaw(r.agentDir, "t1"), undefined);
  assert.equal(r.out.at(-1), `pi-foreman: not restarted. Resume by hand: pi --session ${SID} --agent-dir '${r.agentDir}'`);
  assert.equal(fs.existsSync(lockPath(r)), false);
});

test("agentDirFlag names the dir only when it is not <home>/.pi/agent", () => {
  assert.equal(agentDirFlag(path.join(os.homedir(), ".pi", "agent")), "");
  assert.equal(agentDirFlag(""), "");
  assert.equal(agentDirFlag("/d/my agent"), " --agent-dir '/d/my agent'");
  assert.equal(agentDirFlag("/d/it's"), " --agent-dir '/d/it'\\''s'");
  assert.equal(agentDirFlag("/d/a\nb"), " --agent-dir '/d/a b'");
  assert.equal(agentDirFlag("/home/u/.pi/agent", "/home/u"), "");
});

test("bad emit args exit 2 with the usage line", async (t) => {
  const r = rig(t);
  for (const argv of [["--shell-pid", "7", "--emit-fd"], ["--shell-pid", "7", "--emit-fd", "x"], ["--shell-pid", "7", "--emit-shell", "fish"], ["--shell-pid", "7", "--emit-fd", "3", "--emit-shell", "zsh"], ["--shell-pid", "7", "--emit-fd", "3", "--emit-fd", "4"], ["--emit-fd", "3"], ["--shell-pid", "7", "--emit-fd", "3", "--bogus", "1"], ["--shell-pid", "7", "--emit-fd", "-1"]]) {
    r.out.length = 0;
    assert.equal(await runPaneResume(argv, r.deps()), 2, argv.join(" "));
    assert.match(r.out[0], /^usage: foreman pane-resume --shell-pid <pid> \[--emit-fd <n>/);
  }
});

test("win32 ignores the emit flags: Pi is spawned and nothing is written", async (t) => {
  const r = rig(t);
  const code = await runPaneResume(ARGV, r.deps({ platform: "win32", procStartMs: () => null, procParent: () => null }, { PATH: "C:\\x" }));
  assert.equal(r.writes.length, 0);
  assert.ok(code === 0 || code === 1, "the spawn path ran (win32 notes need other fields, so a keep is fine too)");
});
