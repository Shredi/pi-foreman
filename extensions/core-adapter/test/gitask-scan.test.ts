// Keep literal git starts in gitask.ts or in the counted exceptions below. Like
// windowshide-scan, this reads syntax trees, not command lines or variable values.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const ROOT = path.join(import.meta.dirname, "..", "..", "..");
const ADAPTER = "extensions/core-adapter";
const MODULE = `${ADAPTER}/gitask.ts`;
const SEAM = "setGitAnswerForTest";

type Exception = { file: string; fn: string; count: number; reason: string };
const NEXT = "moves in the next PR";
const RUNNER = "standalone JavaScript test runner";
const ALLOW: Exception[] = [
  { file: `${ADAPTER}/commentonly.ts`, fn: "git", count: 1, reason: "dependent steps with a temporary index" },
  { file: `${ADAPTER}/diffscan.ts`, fn: "git", count: 1, reason: "diffs and file contents with a large buffer" },
  { file: `${ADAPTER}/foreman-update-check.ts`, fn: "harnessId", count: 1, reason: "injected spawn for parity with the Python twin" },
  { file: `${ADAPTER}/gate.ts`, fn: "gitOut", count: 1, reason: NEXT },
  { file: `${ADAPTER}/gate.ts`, fn: "pushConfigured", count: 1, reason: NEXT },
  { file: `${ADAPTER}/harnessid.mjs`, fn: "harnessId", count: 1, reason: "plain JavaScript imported by setup.mjs" },
  { file: `${ADAPTER}/judgetrust.ts`, fn: "gitRun", count: 1, reason: "trust check with its own environment" },
  { file: `${ADAPTER}/orient.ts`, fn: "git", count: 1, reason: "file listing with a large buffer" },
  { file: `${ADAPTER}/ownertext.ts`, fn: "projectNameOf", count: 1, reason: NEXT },
  { file: `${ADAPTER}/ownworktree.ts`, fn: "worktreeTop", count: 1, reason: NEXT },
  { file: `${ADAPTER}/parityreport.ts`, fn: "packageHead", count: 1, reason: "temporary parity recorder" },
  { file: `${ADAPTER}/permconfig.ts`, fn: "realGit", count: 1, reason: NEXT },
  { file: `${ADAPTER}/pkgcheck.ts`, fn: "clone", count: 1, reason: "injected spawner, quiet environment and neutral folder" },
  { file: `${ADAPTER}/pkgcheck.ts`, fn: "remote", count: 1, reason: "network question (ls-remote); injected spawner, quiet environment and neutral folder" },
  { file: `${ADAPTER}/pkghandover.ts`, fn: "handOver", count: 1, reason: "injected spawner, quiet environment and neutral folder" },
  { file: `${ADAPTER}/pkgupdates.ts`, fn: "gitHead", count: 1, reason: "injected spawner, quiet environment and neutral folder" },
  { file: `${ADAPTER}/planreview.ts`, fn: "planDiffLines", count: 1, reason: "diff of two temporary files, not a repository question" },
  { file: `${ADAPTER}/readonlystate.ts`, fn: "spawnGit", count: 1, reason: "cancellation, SIGKILL and a large buffer" },
  { file: `${ADAPTER}/registry.ts`, fn: "symlinkedNodeModules", count: 1, reason: NEXT },
  { file: `${ADAPTER}/registry.ts`, fn: "linkedNodeModules", count: 1, reason: NEXT },
  { file: `${ADAPTER}/returntobase.ts`, fn: "realGit", count: 1, reason: "fetch, switch, merge and branch deletion" },
  { file: `${ADAPTER}/sessionfolder.ts`, fn: "git", count: 1, reason: "fetch, worktree add and merge; needs stderr" },
  { file: `${ADAPTER}/settled.ts`, fn: "run", count: 1, reason: "dependent ancestor and tree checks" },
  { file: `${ADAPTER}/shellwriteguard.ts`, fn: "runGit", count: 1, reason: "dependent steps of the write guard" },
  { file: `${ADAPTER}/testmiss.ts`, fn: "git", count: 1, reason: "one deadline over several steps" },
  { file: `${ADAPTER}/worktreeroot.ts`, fn: "git", count: 1, reason: NEXT },
  { file: "scripts/foreman_test_map.mjs", fn: "git", count: 1, reason: "standalone JavaScript developer tool" },
  { file: "scripts/foreman_test_run.mjs", fn: "git", count: 2, reason: RUNNER },
  { file: "scripts/foreman_test_run.mjs", fn: "ask", count: 1, reason: RUNNER },
  { file: "scripts/foreman_test_run.mjs", fn: "programRecord", count: 1, reason: RUNNER },
  { file: "scripts/foreman_test_run.mjs", fn: "ignoredEntries", count: 1, reason: RUNNER },
];

function scan(sources: Iterable<[string, string]>, allow: readonly Exception[]): string[] {
  const problems: string[] = [];
  const counts = new Map<string, number>();
  const keyOf = (file: string, fn: string): string => `${file} (${fn})`;
  const limits = new Map(allow.map((entry) => [keyOf(entry.file, entry.fn), entry.count]));
  for (const [file, text] of sources) {
    if (file === MODULE) continue;
    const kind = file.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
    const visit = (node: ts.Node, fn: string): void => {
      if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)) {
        const parent = node.parent;
        fn = node.name?.getText(sf) ?? (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) ? parent.name.getText(sf) : fn);
      }
      const line = () => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === SEAM) {
        problems.push(`${file}:${line()}: product code names ${SEAM}`);
      }
      if (ts.isCallExpression(node)) {
        const [program, args] = node.arguments;
        if (program && ts.isStringLiteralLike(program) && program.text === "git" &&
            (!args || (!ts.isStringLiteralLike(args) && !ts.isTemplateExpression(args)))) {
          const key = keyOf(file, fn);
          const count = (counts.get(key) ?? 0) + 1;
          counts.set(key, count);
          if (count > (limits.get(key) ?? 0)) problems.push(`${file}:${line()} (${fn}): direct git start; use gitask.ts`);
        }
      }
      ts.forEachChild(node, (child) => visit(child, fn));
    };
    visit(sf, "<top level>");
  }
  for (const entry of allow) {
    const key = keyOf(entry.file, entry.fn);
    const found = counts.get(key) ?? 0;
    if (found < entry.count) problems.push(`stale exception: ${key}, found ${found} of ${entry.count} starts (${entry.reason})`);
  }
  return problems;
}

test("tracked product sources have no new direct git starts or test seam references", () => {
  const files = execFileSync("git", ["ls-files", "-z", "--", ADAPTER, "scripts", "bin", "setup", "integrations", "setup.mjs"], {
    cwd: ROOT, encoding: "utf8", windowsHide: true,
  }).split("\0").filter((file) => /\.(ts|mjs|js)$/.test(file) && !/\.test\.(ts|mjs|js)$/.test(file) &&
    !file.split("/").some((part) => part === "test" || part === "tests"));
  assert.deepEqual(scan(files.map((file) => [file, fs.readFileSync(path.join(ROOT, file), "utf8")]), ALLOW), []);
});

test("scan rejects a new direct git start, even in a listed function", () => {
  const file = "scripts/runner.mjs";
  const src = "const run = () => { io.spawn('git', argv); spawn('git', ['status']); };";
  assert.deepEqual(scan([[file, src]], []), [
    `${file}:1 (run): direct git start; use gitask.ts`,
    `${file}:1 (run): direct git start; use gitask.ts`,
  ]);
  assert.deepEqual(scan([[file, src]], [{ file, fn: "run", count: 1, reason: "standalone runner" }]), [
    `${file}:1 (run): direct git start; use gitask.ts`,
  ]);
});

test("scan rejects a stale exception and ignores messages, comments and template text", () => {
  const file = "x.ts";
  const src = "function run() { /* spawn('git', args) */ judgeHit('git', 'text'); judgeHit('git', `text ${n}`); }";
  assert.deepEqual(scan([[file, src]], [{ file, fn: "run", count: 1, reason: "standalone runner" }]), [
    "stale exception: x.ts (run), found 0 of 1 starts (standalone runner)",
  ]);
});

test("only gitask.ts may name the test setter in product sources", () => {
  assert.deepEqual(scan([[MODULE, "export function setGitAnswerForTest(fn) {}"], ["x.ts", 'import { setGitAnswerForTest as change } from "./gitask.ts";']], []), [
    "x.ts:1: product code names setGitAnswerForTest",
  ]);
});
