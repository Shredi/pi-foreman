// The shadow replay answers these children from the record; no Git command runs.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import type { ParityRecord, RecordedChild } from "../paritykit.ts";
import { replayPortOnRecord } from "../parityreplay.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const roots = { home: "/HOME", agentDir: "/HOME/.pi/agent", cwd: "/REPO", repoTop: "/REPO", tmp: "/TMP" };
const locked = process.platform === "win32" || process.getuid?.() === 0;
const gitOptions = ["-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never", "-c", "core.hooksPath=empty"];

interface Case {
  name: string;
  program?: string;
  args?: string[];
  exit?: number;
  error?: string;
  target?: (r: { sandbox: string; outside: string }) => string;
  setup?: (cwd: string, outside: string) => void | (() => void);
  removed?: boolean;
  relativeCwd?: boolean;
  diverges?: boolean;
  skip?: boolean;
}
const cases: Case[] = [
  { name: "matched plain Git, target relative to the child's cwd", removed: true },
  { name: "child cwd relative to the port's cwd", relativeCwd: true, removed: true },
  { name: "matched Git executable with safe_ops options", program: path.join("bin", "GIT.EXE"), args: [...gitOptions, "worktree", "remove"], removed: true },
  {
    name: "nested junction or symlink is a leaf",
    setup: (cwd, outside) => fs.symlinkSync(outside, path.join(cwd, "wt", "nested", "link"), "junction"),
    removed: true,
  },
  { name: "sandbox itself", target: ({ sandbox }) => sandbox },
  { name: "outside the sandbox (same name prefix)", target: ({ outside }) => outside },
  {
    name: "target is a link to a folder in the sandbox",
    target: () => "alias",
    setup: (cwd) => fs.symlinkSync(path.join(cwd, "wt"), path.join(cwd, "alias"), "junction"),
  },
  {
    name: "target has a parent link to a folder in the sandbox",
    target: () => path.join("alias", "wt"),
    setup: (cwd) => fs.symlinkSync(cwd, path.join(cwd, "alias"), "junction"),
  },
  { name: "nonzero Git exit", exit: 1 },
  { name: "recorded child error despite exit zero", error: "CalledProcessError" },
  { name: "other Git command", args: ["worktree", "add"] },
  { name: "other program", program: "not-git" },
  { name: "extra option", args: ["worktree", "remove", "--force"] },
  { name: "different leading Git options", args: ["-c", "core.fsmonitor=true", ...gitOptions.slice(2), "worktree", "remove"] },
  { name: "unmatched child", diverges: true },
  {
    name: "file-system refusal leaves the folder for comparison",
    skip: locked,
    setup: (cwd) => {
      const dir = path.join(cwd, "wt", "nested");
      fs.chmodSync(dir, 0o500);
      return () => fs.chmodSync(dir, 0o700);
    },
  },
];

for (const c of cases) {
  test(`projected Git removal: ${c.name}`, { skip: c.skip }, async (t) => {
    const dir = fs.realpathSync.native(mkTestTmp("pf-parity-git-remove-"));
    t.after(() => rmTestTmp(dir));
    const sandbox = path.join(dir, "sandbox"), outside = path.join(dir, "sandbox-other");
    fs.mkdirSync(sandbox);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "keep"), "outside");
    const program = c.program ?? "git";
    const args = [...(c.args ?? ["worktree", "remove"]), c.target?.({ sandbox, outside }) ?? "wt"];
    const cwd = c.relativeCwd ? "main" : path.join(roots.cwd, "main");
    const child: RecordedChild = { argv: [program, ...args], cwd, stdin: "", env: {}, exit: c.exit ?? 0, stdout: "child answer", stderr: "", error: c.error };
    if (c.diverges) child.argv = [program, "status"];
    const record: ParityRecord = {
      v: 1, module: "toy", scriptHash: "toy", entry: "adapter", flags: [], argv: [], stdin: "", env: {}, cwd: roots.cwd, roots,
      clock: 0, reads: [], lists: [], effects: [], children: [child], exit: 0, stdout: "", stderr: "", flags2: {},
    };
    const run = await replayPortOnRecord(async (_argv, io) => {
      const main = path.join(io.cwd, "main");
      const wt = path.join(main, "wt");
      fs.mkdirSync(path.join(wt, "nested"), { recursive: true });
      fs.writeFileSync(path.join(wt, "nested", "keep"), "worktree");
      const reset = c.setup?.(main, outside);
      try {
        const options = { cwd: c.relativeCwd ? "main" : main, timeoutMs: 1000 };
        if (c.diverges) await assert.rejects(io.spawn(program, args, options), /diverged at child 0/);
        else {
          const answer = await io.spawn(program, args, options);
          assert.deepEqual([answer.code, answer.stdout], [c.exit ?? 0, "child answer"]);
        }
        assert.equal(fs.existsSync(wt), !c.removed);
        if (!c.removed) assert.equal(fs.readFileSync(path.join(wt, "nested", "keep"), "utf8"), "worktree");
        if (args.at(-1)?.startsWith("alias")) assert.equal(fs.lstatSync(path.join(main, "alias")).isSymbolicLink(), true);
        return { exit: 0, stdout: "", stderr: "" };
      } finally {
        reset?.();
      }
    }, record, { base: { make: () => sandbox, remove: rmTestTmp } });
    try {
      assert.equal(run.observed.exit, 0, run.observed.stderr);
      assert.equal(run.diverged, c.diverges ? "diverged at child 0" : undefined);
      assert.deepEqual(run.observed.effects, [], "the projection is a child effect, not a port operation");
      assert.equal(fs.readFileSync(path.join(outside, "keep"), "utf8"), "outside");
    } finally {
      run.sandbox.remove();
    }
  });
}
