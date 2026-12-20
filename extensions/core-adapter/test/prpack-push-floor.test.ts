// pr_create's push check through the adapter's real wiring (index.ts `pushRefusal`: the protected-branch check on the PR's checkout branch), not the injected fake of prpack.test.ts. The reviewer gate is off so only the push step decides.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { r11Rig } from "./_r11rig.ts";
import { defaultSpawner } from "../spawn.ts";
import type { Spawner } from "../spawn.ts";

type T = Parameters<typeof r11Rig>[0];
type Tool = { name: string; execute: (...a: unknown[]) => Promise<{ content: { text: string }[]; details: Record<string, unknown> }> };

const git = (cwd: string, ...args: string[]): void => void execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdio: "ignore" });

/** A rig with the PR tools on, a repository on `branch` with one commit, and a spawner that answers the PR script and records it (every other spawn runs for real). */
async function prRig(t: T, branch: string, ceremony: Record<string, unknown> = {}) {
  const tools = new Map<string, Tool>();
  const hostCalls: string[] = [];
  const spawner: Spawner = async (command, args, o) => {
    if (!args.some((a) => a.endsWith("safe_ops.py"))) return defaultSpawner(command, args, o);
    hostCalls.push(o.input ?? "");
    return { code: 0, stdout: JSON.stringify({ ok: true, action: "pr_create", number: 7, url: "https://github.com/acme/app/pull/7" }) + "\n", stderr: "", timedOut: false };
  };
  const c = await r11Rig(t, { reviewBeforePr: false, ...ceremony }, {
    config: { tools: { pr: true } },
    piExtra: { registerTool: (def: unknown) => void tools.set((def as Tool).name, def as Tool) },
    deps: { spawner },
  });
  git(c.project, "init", "-q", "-b", "main");
  git(c.project, "commit", "-q", "--allow-empty", "-m", "init");
  if (branch !== "main") git(c.project, "checkout", "-q", "-b", branch);
  await c.restart();
  const create = (params: Record<string, unknown> = { body: "b" }) => tools.get("pr_create")!.execute("id1", { title: "t", ...params }, undefined, undefined, c.ctx);
  return { create, hostCalls, project: c.project };
}

test("pr_create from the default branch is refused by the protected-branch check, with no host call", async (t: T) => {
  const r = await prRig(t, "main");
  const res = await r.create();
  assert.equal(res.details.decision, "push_refused");
  assert.match(res.content[0].text, /^pr_create: the protected-branch check refuses a pull request from this branch \(.*git-push-protected.*\); nothing was done\.$/s);
  assert.deepEqual(r.hostCalls, []);
});

test("pr_create from a feature branch passes the push step and reaches the host call", async (t: T) => {
  const r = await prRig(t, "feat/x");
  const res = await r.create();
  assert.equal(res.details.decision, "ran");
  assert.equal(r.hostCalls.length, 1);
});

test("pr_create bodyFile uses the configured scratch directory, not the default", async (t: T) => {
  const r = await prRig(t, "feat/x", { scratchDir: "notes/drafts" });
  const draft = path.join(r.project, "notes", "drafts", "pr.md");
  const outside = path.join(r.project, ".workflow", "scratch", "pr.md");
  for (const p of [draft, outside]) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, "PR text");
  }
  assert.match((await r.create({ bodyFile: outside })).content[0].text, /inside.*scratch/);
  assert.deepEqual(r.hostCalls, []);
  const accepted = await r.create({ bodyFile: draft });
  assert.equal(accepted.details.decision, "ran", accepted.content[0].text);
  assert.equal(r.hostCalls.length, 1);
  assert.equal((JSON.parse(r.hostCalls[0]) as { args: { body: string } }).args.body, "PR text");
});

test("pr_create bodyFile with cwd uses the session's scratch, never the other checkout's", async (t: T) => {
  const r = await prRig(t, "feat/x");
  const other = path.join(path.dirname(r.project), "other");
  git(r.project, "worktree", "add", "-q", "-b", "feat/y", other);
  const relative = path.join(".workflow", "scratch", "pr.md");
  for (const folder of [r.project, other]) {
    const p = path.join(folder, relative);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, folder === other ? "other checkout" : "session draft");
  }
  assert.match((await r.create({ cwd: other, bodyFile: path.join(other, relative) })).content[0].text, /inside.*scratch/);
  assert.deepEqual(r.hostCalls, []);
  const accepted = await r.create({ cwd: other, bodyFile: relative });
  assert.equal(accepted.details.decision, "ran", accepted.content[0].text);
  assert.equal(r.hostCalls.length, 1);
  const req = JSON.parse(r.hostCalls[0]) as { cwd: string; args: { body: string } };
  assert.equal(req.cwd, other);
  assert.equal(req.args.body, "session draft");
});

test("pr_create bodyFile: a scratch root that becomes a symlink is disabled", async (t) => {
  const r = await prRig(t, "feat/x");
  const scratch = path.join(r.project, ".workflow", "scratch");
  const target = fs.mkdtempSync(path.join(r.project, "drafts-"));
  fs.writeFileSync(path.join(target, "pr.md"), "not scratch");
  try {
    fs.symlinkSync(target, scratch, "dir");
  } catch (e) {
    if (process.platform !== "win32" || (e as NodeJS.ErrnoException).code !== "EPERM") throw e;
    try {
      fs.symlinkSync(target, scratch, "junction");
    } catch (junctionError) {
      if ((junctionError as NodeJS.ErrnoException).code !== "EPERM") throw junctionError;
      t.skip("cannot create a symlink or junction on Windows (EPERM)");
      return;
    }
  }
  const refused = await r.create({ bodyFile: path.join(scratch, "pr.md") });
  assert.deepEqual(r.hostCalls, []);
  assert.match(refused.content[0].text, /scratch.*disabled/);
});

test("pr_create bodyFile refuses when the session has no scratch (readonly)", async (t: T) => {
  const r = await prRig(t, "feat/x", { foremanEdits: "readonly" });
  const scratch = path.join(r.project, ".workflow", "scratch");
  fs.mkdirSync(scratch, { recursive: true });
  fs.writeFileSync(path.join(scratch, "pr.md"), "not enabled");
  const refused = await r.create({ bodyFile: path.join(scratch, "pr.md") });
  assert.deepEqual(r.hostCalls, []);
  assert.match(refused.content[0].text, /scratch.*disabled/);
});
