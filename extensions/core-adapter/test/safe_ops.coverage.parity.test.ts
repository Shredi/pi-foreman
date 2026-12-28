// Live arguments for the library paths that the safe_ops CLI never calls directly.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { hostPathEnv } from "../paritykit.ts";
import { pyJsonDumps } from "../pyjson.ts";
import { Precondition, withGitContext, WorktreeRemains } from "../safeops-core.ts";
import { ignoredInfo, ignoredText } from "../safeops-nested.ts";
import { defaultSpawner } from "../spawn.ts";
import { needPython, runLive, type LiveCase } from "./_parity.ts";
import { SCRIPTS } from "./_pylib.ts";
import { initRepo, realIo } from "./_safeops.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const NL = process.platform === "win32" ? "\r\n" : "\n";

async function sameHelper(t: TestContext, code: string, c: Pick<LiveCase, "main" | "setup" | "stdin">): Promise<string | undefined> {
  const py = await needPython(t);
  if (!py) return;
  const folder = mkTestTmp("pf-safeops-cover-");
  t.after(() => rmTestTmp(folder));
  const script = path.join(folder, "driver.py");
  fs.writeFileSync(script, `import json, os, subprocess, sys\nsys.path.insert(0, sys.argv[1])\nimport safe_ops as ops\n${code}`);
  const [result] = await runLive(py, { ...c, python: { script }, argv: [SCRIPTS], env: hostPathEnv(), flagSets: [["-X", "utf8", "-E", "-s"]] });
  assert.equal(result!.python.exit, 0, result!.python.stderr);
  assert.equal(result!.comparison.equal, true, JSON.stringify(result!.comparison.diffs));
  return result!.ts.stdout;
}

test("preview git mode agrees on arguments and keeps the index untouched", async (t) => {
  const got = await sameHelper(t, `
with open('.git/index', 'rb') as index:
    before = index.read()
real = subprocess.run
calls = []
def spy(args, **kw):
    calls.append(args[1:])
    return real(args, **kw)
subprocess.run = spy
with ops.preview_git_probes():
    result = ops.git(['status', '--short'], os.getcwd(), check=True)
with open('.git/index', 'rb') as index:
    print(json.dumps([calls, result, index.read() == before]))
`, {
    setup: ({ cwd }) => {
      initRepo(cwd);
      fs.utimesSync(path.join(cwd, "tracked.txt"), 1_262_304_000, 1_262_304_000);
    },
    main: async (_argv, io) => {
      const index = path.join(io.cwd, ".git", "index");
      const before = fs.readFileSync(index);
      const calls: string[][] = [];
      const preview = realIo(io, (cmd, args, opts) => {
        calls.push(args);
        return defaultSpawner(cmd, args, opts);
      });
      const { code, out, err } = await withGitContext(preview, { preview: true }, (ctx) => ctx.git(["status", "--short"], io.cwd, true));
      return { exit: 0, stdout: pyJsonDumps([calls, [BigInt(code), out, err], fs.readFileSync(index).equals(before)]) + NL, stderr: "" };
    },
  });
  if (got) assert.deepEqual(JSON.parse(got), [[[
    "-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never", "-c", `core.hooksPath=${process.platform === "win32" ? "nul" : "/dev/null"}`,
    "--no-pager", "--no-optional-locks", "status", "--short",
  ]], [0, "", ""], true]);
});

test("the WorktreeRemains library exception agrees as text", async (t) => {
  const got = await sameHelper(t, `print(str(ops.WorktreeRemains(sys.stdin.read())))`, {
    stdin: "a folder remains; you can delete it by hand",
    main: (_argv, io) => Promise.resolve({ exit: 0, stdout: String(new WorktreeRemains(io.stdin)) + NL, stderr: "" }),
  });
  if (got) assert.equal(got.trimEnd(), "worktree_remains: a folder remains; you can delete it by hand");
});

test("ignored refusals agree on the displayed sample and the exact omitted count", async (t) => {
  const args: [string, string[], number][] = [["worktree_dirty", [], 0], ["ignored_files", [], 0], ["ignored_files", ["a"], 0], ["ignored_files", ["a", "b", "c", "d"], 0], ["ignored_files", ["a", "b", "c"], 60]];
  const got = await sameHelper(t, `
result = []
for name, files, count in json.loads(sys.stdin.read()):
    exc = ops.Precondition(name, files=files, total=count)
    result.append([ops.ignored_text(exc), ops.ignored_info(exc)])
print(json.dumps(result))
`, {
    stdin: JSON.stringify(args),
    main: (_argv, io) => {
      const rows = (JSON.parse(io.stdin) as typeof args).map(([name, files, count]) => {
        const exc = new Precondition(name, "", files, count);
        return [ignoredText(exc), new Map(ignoredInfo(exc))];
      });
      return Promise.resolve({ exit: 0, stdout: pyJsonDumps(rows) + NL, stderr: "" });
    },
  });
  if (got) assert.deepEqual(JSON.parse(got), [
    ["worktree_dirty", { files: [], filesMore: 0 }],
    ["ignored_files", { files: [], filesMore: 0 }],
    ["ignored_files (a)", { files: ["a"], filesMore: 0 }],
    ["ignored_files (a, b, c, +1 more)", { files: ["a", "b", "c"], filesMore: 1 }],
    ["ignored_files (a, b, c, +57 more)", { files: ["a", "b", "c"], filesMore: 57 }],
  ]);
});
