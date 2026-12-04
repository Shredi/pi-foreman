// foreman_worktree_add: a new branch and folder from the code behind `foreman_session_open {worktree: true}` (foreman_session.py add_worktree),
// refused for an existing branch or path, a bad base and in a child; foreman_worktree_remove cleans the folder once its branch is merged.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { registerSafeOps } from "../safeops.ts";
import type { SafeOpsSession } from "../safeops.ts";
import { resolvePython } from "../python.ts";
import { defaultSpawner } from "../spawn.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "scripts", "safe_ops.py");
type Tool = { name: string; parameters: { required: string[] }; execute: (...a: unknown[]) => Promise<{ content: { text: string }[]; details: Record<string, any>; isError?: boolean }> };

const py = await resolvePython({ envPath: process.env.PI_FOREMAN_PYTHON, platform: process.platform, spawner: defaultSpawner });
const hasGit = spawnSync("git", ["--version"]).status === 0;
const skip = !py.ok ? "no Python >= 3.13" : !hasGit ? "no git" : false;

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function rig(agentDir: string, o: { isChild?: boolean; sessionChild?: boolean } = {}) {
  const tools = new Map<string, Tool>();
  const session: SafeOpsSession = { python: py.ok ? py.info.executable : null, isChild: o.sessionChild ?? o.isChild ?? false, opsConfig: {}, trace: () => {} };
  const names = registerSafeOps({ registerTool: (t: unknown) => void tools.set((t as Tool).name, t as Tool) } as never, {
    isChild: o.isChild ?? false,
    session: async () => session,
    script: SCRIPT,
    spawner: defaultSpawner,
    env: () => ({ PATH: process.env.PATH ?? "", PI_CODING_AGENT_DIR: agentDir }),
  });
  const call = (name: string, params: Record<string, unknown>, cwd: string) => tools.get(name)!.execute("id1", params, undefined, undefined, { cwd });
  return { names, call };
}

function fixture() {
  const tmp = fs.realpathSync(mkTestTmp("pf-wt-add-"));
  const agent = path.join(tmp, "agent");
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(agent, { recursive: true });
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "a.txt"), "a");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-q", "-m", "one");
  return { tmp, agent, repo, root: path.join(tmp, "repo.worktrees") };
}

test("worktree add: registered for the foreman, deferred sibling of remove, not in a child", () => {
  assert.ok(rig("/x").names.includes("foreman_worktree_add"));
  assert.ok(!rig("/x", { isChild: true }).names.includes("foreman_worktree_add"));
  assert.ok((JSON.parse(fs.readFileSync(path.resolve(path.dirname(SCRIPT), "..", "config", "foreman.defaults.json"), "utf8")).tools.deferred as string[]).includes("foreman_worktree_add"));
});

test("worktree add: a child session is refused and nothing is made", { skip }, async () => {
  const f = fixture();
  try {
    const h = rig(f.agent, { sessionChild: true });
    const r = await h.call("foreman_worktree_add", { name: "w1" }, f.repo);
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /foreman only/);
    assert.equal(fs.existsSync(path.join(f.root, "w1")), false);
  } finally {
    rmTestTmp(f.tmp);
  }
});

test("worktree add: creates a new branch from the current branch under the configured dir", { skip }, async () => {
  const f = fixture();
  try {
    git(f.repo, "checkout", "-q", "-b", "round/x");
    fs.writeFileSync(path.join(f.repo, "b.txt"), "b");
    git(f.repo, "add", "b.txt");
    git(f.repo, "commit", "-q", "-m", "two");
    const h = rig(f.agent);
    const r = await h.call("foreman_worktree_add", { name: "w1" }, f.repo);
    assert.equal(r.isError, undefined, r.content[0].text);
    const wt = path.join(f.root, "w1");
    assert.equal(r.details.result.path, wt);
    assert.equal(r.details.result.branch, "round/w1");
    assert.equal(r.details.result.base, "round/x");
    assert.equal(r.details.result.baseSha, git(f.repo, "rev-parse", "round/x"));
    assert.equal(git(wt, "rev-parse", "--abbrev-ref", "HEAD"), "round/w1");
    assert.equal(git(wt, "rev-parse", "HEAD"), git(f.repo, "rev-parse", "round/x"));
    assert.equal(git(f.repo, "rev-parse", "--abbrev-ref", "HEAD"), "round/x"); // the current checkout is untouched
    assert.ok(path.relative(f.root, fs.realpathSync(wt)).split(path.sep)[0] === "w1");
  } finally {
    rmTestTmp(f.tmp);
  }
});

test("worktree add: an existing branch, an existing path, a bad base and a bad name are refused", { skip }, async () => {
  const f = fixture();
  try {
    const h = rig(f.agent);
    git(f.repo, "branch", "round/taken");
    const branch = await h.call("foreman_worktree_add", { name: "taken" }, f.repo);
    assert.equal(branch.isError, true);
    assert.match(branch.content[0].text, /branch exists/);
    assert.equal(fs.existsSync(path.join(f.root, "taken")), false);
    assert.equal(git(f.repo, "rev-parse", "round/taken"), git(f.repo, "rev-parse", "main")); // not moved
    fs.mkdirSync(path.join(f.root, "there"), { recursive: true });
    const exists = await h.call("foreman_worktree_add", { name: "there" }, f.repo);
    assert.equal(exists.isError, true);
    assert.match(exists.content[0].text, /path exists/);
    const base = await h.call("foreman_worktree_add", { name: "w2", base: "nope" }, f.repo);
    assert.equal(base.isError, true);
    assert.match(base.content[0].text, /base is not a local branch or commit/);
    assert.equal(git(f.repo, "branch", "--list", "round/w2"), "");
    for (const name of ["../escape", "a/b", ".x"]) {
      const bad = await h.call("foreman_worktree_add", { name }, f.repo);
      assert.equal(bad.isError, true, name);
    }
    assert.equal(fs.existsSync(path.join(f.tmp, "escape")), false);
  } finally {
    rmTestTmp(f.tmp);
  }
});

test("worktree add: foreman_worktree_remove cleans the folder once its branch is merged", { skip }, async () => {
  const f = fixture();
  try {
    const h = rig(f.agent);
    const r = await h.call("foreman_worktree_add", { name: "w3" }, f.repo);
    assert.equal(r.isError, undefined, r.content[0].text);
    const wt = r.details.result.path as string;
    fs.writeFileSync(path.join(wt, "c.txt"), "c");
    git(wt, "add", "c.txt");
    git(wt, "commit", "-q", "-m", "work");
    git(f.repo, "merge", "-q", "--no-ff", "-m", "merge", "round/w3");
    const rm = await h.call("foreman_worktree_remove", { path: wt }, f.repo);
    assert.equal(rm.isError, undefined, rm.content[0].text);
    assert.equal(fs.existsSync(wt), false);
    assert.equal(git(f.repo, "branch", "--list", "round/w3"), "");
  } finally {
    rmTestTmp(f.tmp);
  }
});

test("worktree add: a cwd outside a git checkout and a base starting with - are refused in the tool's words, not the CLI's", { skip }, async () => {
  const f = fixture();
  try {
    const h = rig(f.agent);
    const notRepo = await h.call("foreman_worktree_add", { name: "w3" }, f.tmp);
    assert.equal(notRepo.isError, true);
    assert.match(notRepo.content[0].text, /cwd is not inside a git checkout/);
    assert.doesNotMatch(notRepo.content[0].text, /--worktree|--cwd/);
    const dash = await h.call("foreman_worktree_add", { name: "w3", base: "-x" }, f.repo);
    assert.equal(dash.isError, true);
    assert.doesNotMatch(dash.content[0].text, /--base/);
  } finally {
    rmTestTmp(f.tmp);
  }
});
