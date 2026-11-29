// Hardening of the declared files (judgedeclared.ts) and the writable set (judgereads.ts): the safe open of package.json / justfile, /tmp as a writable folder
// for trusted skill folders, and the single decision that gives a judge call its read scope and declared block (`declaredFor`).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Classifier, judgeRequestText } from "../classifier.ts";
import type { ClassifierCtx, JudgeCall } from "../classifier.ts";
import { declaredFor, declaredTasks } from "../judgedeclared.ts";
import { judgeReadScope, readHooks } from "../judgereads.ts";
import type { JudgeReadScope } from "../judgereads.ts";

const win32 = process.platform === "win32";
// native: the production paths are native real paths (Windows keeps 8.3 short names in plain realpathSync, so the hook's `real === file` would never match)
const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "judge-decl-hard-")));
const tmpTrusted: string[] = [];
after(() => {
  readHooks.afterStat = undefined;
  fs.rmSync(base, { recursive: true, force: true });
  for (const d of tmpTrusted) fs.rmSync(d, { recursive: true, force: true });
});
const home = path.join(base, "home");
const agent = path.join(home, ".pi", "agent");
const wt = path.join(base, "proj");
for (const d of [agent, wt]) fs.mkdirSync(d, { recursive: true });
const scopeAt = (cwd: string, config: Record<string, unknown> = {}): JudgeReadScope => judgeReadScope({ cwd, worktree: wt, agentDir: agent, home, config }) as JudgeReadScope;

test("a FIFO named justfile does not hang and gives no block", { skip: win32 }, () => {
  const dir = path.join(wt, "fifo");
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("mkfifo", [path.join(dir, "justfile")]);
  assert.deepEqual(declaredTasks(scopeAt(dir), wt), []);
});

test("a file swapped for a symlink between the check and the open gives no block", { skip: win32 }, () => {
  const dir = path.join(wt, "swap");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "justfile");
  const other = path.join(dir, "other.txt");
  fs.writeFileSync(file, "check:\n  true\n");
  fs.writeFileSync(other, "secret\n");
  assert.equal(declaredTasks(scopeAt(dir), wt).length, 1, "without the swap the file is shown");
  readHooks.afterStat = (real) => {
    if (real !== file) return;
    fs.rmSync(file);
    fs.symlinkSync(other, file);
  };
  try {
    assert.deepEqual(declaredTasks(scopeAt(dir), wt), []);
  } finally {
    readHooks.afterStat = undefined;
  }
});

test("a file rewritten between the check and the open (new state) gives no block", () => {
  const dir = path.join(wt, "rewrite");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "justfile");
  fs.writeFileSync(file, "a:\n  true\n");
  readHooks.afterStat = (real) => {
    if (real === file) fs.writeFileSync(file, "b:\n  false and more text\n");
  };
  try {
    assert.deepEqual(declaredTasks(scopeAt(dir), wt), []);
  } finally {
    readHooks.afterStat = undefined;
  }
});

test("a file with a second hard link gives no block", { skip: win32 }, () => {
  const dir = path.join(wt, "hard");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "justfile"), "a:\n  true\n");
  fs.linkSync(path.join(dir, "justfile"), path.join(dir, "alias"));
  assert.deepEqual(declaredTasks(scopeAt(dir), wt), []);
});

test("the writable set holds the real paths of /tmp and /var/tmp", { skip: win32 }, () => {
  const scope = scopeAt(wt, { gate: { trustedSkillFolders: [agent] } });
  for (const t of ["/tmp", "/var/tmp"]) if (fs.existsSync(t)) assert.ok(scope.writable?.includes(fs.realpathSync.native(t)), t);
  assert.equal(new Set(scope.writable).size, scope.writable?.length, "no duplicates");
});

test("a trusted folder under /tmp gets no mark", { skip: win32 || !fs.existsSync("/tmp") }, async () => {
  const dir = fs.realpathSync(fs.mkdtempSync("/tmp/judge-decl-trust-"));
  tmpTrusted.push(dir);
  const git = (...a: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  git("init", "-q");
  fs.writeFileSync(path.join(dir, "s.sh"), "x\n");
  git("add", "-A");
  git("commit", "-q", "-m", "i");
  const scope = judgeReadScope({ cwd: wt, worktree: wt, agentDir: agent, home, config: { gate: { trustedSkillFolders: [dir] } } }) as JudgeReadScope;
  const replies = [JSON.stringify({ verdict: "read", paths: [path.join(dir, "s.sh")], reason: "n" }), JSON.stringify({ verdict: "clear", reason: "ok" })];
  const calls: string[] = [];
  const registry = {
    find: () => ({ id: "m" }),
    complete: async (_m: never, c: { messages: { content: string }[] }) => {
      calls.push(c.messages[0].content);
      return { content: [{ type: "text", text: replies[Math.min(calls.length - 1, 1)] }], stopReason: "stop", usage: { input: 1, output: 1 } };
    },
  };
  const ctx: ClassifierCtx = { registry: registry as never, config: { providers: { fake: { roles: { review: { model: "fake/m" } } } } }, provider: "fake", timeoutMs: 5000 };
  const call: JudgeCall = { tool: "bash", payload: "bash s.sh", reason: "danger-inline-code: x", kind: "owner", role: "foreman", cwd: wt, worktree: wt, defaultBranch: "main", readScope: scope };
  await new Classifier().judge(call, ctx);
  assert.equal(calls.length, 2);
  assert.ok(!calls[1].split("\n").some((l) => l.startsWith("trusted: ")));
  assert.ok(typeof judgeRequestText === "function");
});

test("declaredFor: shown for a plain call; none when a NO_READS label, a withheld label, noReads or judgeReads: false", () => {
  fs.writeFileSync(path.join(wt, "justfile"), "check:\n  true\n");
  const make = () => judgeReadScope({ cwd: wt, worktree: wt, agentDir: agent, home, config: {} });
  const ok = declaredFor(["danger-inline-code"], false, make, wt);
  assert.ok(ok.readScope);
  assert.deepEqual(ok.declared.map((d) => d.path), ["justfile"]);
  for (const [labels, noReads] of [[["danger-remote"], false], [["danger-remote-command"], false], [["danger-delete-unknown-target"], false], [["danger-unknown-write-target"], false], [["danger-inline-code", "danger-remote"], false], [["danger-inline-code"], true]] as const) {
    let made = false;
    const r = declaredFor(labels, noReads, () => ((made = true), make()), wt);
    assert.equal(r.readScope, undefined, labels.join());
    assert.deepEqual(r.declared, []);
    assert.equal(made, false, "the scope is not even built");
  }
  const off = declaredFor(["danger-inline-code"], false, () => judgeReadScope({ cwd: wt, worktree: wt, agentDir: agent, home, config: { gate: { judgeReads: false } } }), wt);
  assert.equal(off.readScope, undefined);
  assert.deepEqual(off.declared, []);
});
