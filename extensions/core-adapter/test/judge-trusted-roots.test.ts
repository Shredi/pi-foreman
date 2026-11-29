// Trusted skill scripts: the writable set comes from the gate's write roots (a child in a submodule writes the whole tree), relative config entries are
// ignored, and the git runner drops every GIT_* variable.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Classifier } from "../classifier.ts";
import type { ClassifierCtx, JudgeCall } from "../classifier.ts";
import { judgeReadScope } from "../judgereads.ts";
import type { JudgeReadScope } from "../judgereads.ts";

const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "judge-trust-roots-")));
const sysTmp = path.join(base, "systmp");
fs.mkdirSync(sysTmp, { recursive: true });
// os.tmpdir() reads TMPDIR on POSIX and TEMP/TMP on Windows: set all three so the temp dir (a writable folder) is outside the fixtures
const TMP_VARS = ["TMPDIR", "TEMP", "TMP"];
const oldTmp = TMP_VARS.map((k) => process.env[k]);
for (const k of TMP_VARS) process.env[k] = sysTmp;
after(() => {
  TMP_VARS.forEach((k, i) => {
    if (oldTmp[i] === undefined) delete process.env[k];
    else process.env[k] = oldTmp[i];
  });
  fs.rmSync(base, { recursive: true, force: true });
});
const home = path.join(base, "home");
const agent = path.join(home, ".pi", "agent");
fs.mkdirSync(agent, { recursive: true });

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
const repo = (dir: string, files: Record<string, string>): string => {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  for (const [n, t] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, n)), { recursive: true });
    fs.writeFileSync(path.join(dir, n), t);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return fs.realpathSync.native(dir);
};

function rig(replies: string[]) {
  const calls: string[] = [];
  const registry = {
    find: () => ({ id: "m" }),
    complete: async (_m: never, c: { messages: { content: string }[] }) => {
      calls.push(c.messages[0].content);
      return { content: [{ type: "text", text: replies[Math.min(calls.length - 1, replies.length - 1)] }], stopReason: "stop", usage: { input: 1, output: 1 } };
    },
  };
  const c: ClassifierCtx = { registry: registry as never, config: { providers: { fake: { roles: { review: { model: "fake/m" } } } } }, provider: "fake", timeoutMs: 5000 };
  return { c, calls };
}
const R = (...paths: string[]): string => JSON.stringify({ verdict: "read", paths, reason: "need it" });
const CLEAR = JSON.stringify({ verdict: "clear", reason: "ok" });
async function followUp(cwd: string, scope: JudgeReadScope, paths: string[]): Promise<string> {
  const { c, calls } = rig([R(...paths), CLEAR]);
  const call: JudgeCall = { tool: "bash", payload: "bash skill.sh", reason: "danger-inline-code: runs code the harness cannot read", kind: "owner", role: "foreman", cwd, worktree: cwd, defaultBranch: "main", readScope: scope };
  await new Classifier().judge(call, c);
  assert.equal(calls.length, 2);
  return calls[1];
}
const marks = (second: string): string[] => second.split("\n").filter((l) => l.startsWith("trusted: ")).map((l) => l.slice(9));

test("a child in a submodule: a committed script in the hub's trusted folder gets no mark when the write root is the hub", async () => {
  const hub = repo(path.join(base, "hub"), { "skills/x.sh": "echo hi\n" });
  const sub = repo(path.join(hub, "sub"), { "a.txt": "a\n" });
  const trusted = path.join(hub, "skills");
  const lifted = judgeReadScope({ cwd: sub, worktree: hub, agentDir: agent, home, config: { gate: { trustedSkillFolders: [trusted] } }, writeRoots: [hub] }) as JudgeReadScope;
  assert.deepEqual(marks(await followUp(sub, lifted, [path.join(trusted, "x.sh")])), []);
  // the control: a write root that does not cover the folder leaves the mark
  const narrow = judgeReadScope({ cwd: sub, worktree: sub, agentDir: agent, home, config: { gate: { trustedSkillFolders: [trusted] } }, writeRoots: [sub] }) as JudgeReadScope;
  assert.deepEqual(marks(await followUp(sub, narrow, [path.join(trusted, "x.sh")])), [path.join(trusted, "x.sh")]);
});

test("a relative gate.trustedSkillFolders entry is ignored; an absolute one stays", () => {
  const abs = repo(path.join(base, "abs"), { "s.sh": "x\n" });
  const s = judgeReadScope({ cwd: base, worktree: base, agentDir: agent, home, config: { gate: { trustedSkillFolders: ["skills", "./abs", "../x", abs] } } }) as JudgeReadScope;
  assert.deepEqual(s.trusted, [abs]);
  const none = judgeReadScope({ cwd: base, worktree: base, agentDir: agent, home, config: { gate: { trustedSkillFolders: ["abs"] } } }) as JudgeReadScope;
  assert.equal(none.trusted, undefined);
});

test("the git runner drops every GIT_* variable and turns fsmonitor off", async () => {
  const skills = repo(path.join(base, "skills-env"), { "ok.sh": "x\n" });
  const work = path.join(base, "work-env");
  fs.mkdirSync(work, { recursive: true });
  const scope = judgeReadScope({ cwd: work, worktree: work, agentDir: agent, home, config: { gate: { trustedSkillFolders: [skills] } } }) as JudgeReadScope;
  const saved: Record<string, string | undefined> = {};
  const set: Record<string, string> = { GIT_OBJECT_DIRECTORY: path.join(base, "no-objects"), GIT_NAMESPACE: "evil", GIT_COMMON_DIR: path.join(base, "no-common"), GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.bare", GIT_CONFIG_VALUE_0: "true" };
  for (const [k, v] of Object.entries(set)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    assert.deepEqual(marks(await followUp(work, scope, [path.join(skills, "ok.sh")])), [path.join(skills, "ok.sh")]);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  const src = fs.readFileSync(new URL("../judgetrust.ts", import.meta.url), "utf8");
  assert.match(src, /core\.fsmonitor=false/);
});
