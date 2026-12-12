// Own-worktree path comparison (ownworktree.ts) and the Head line of the reviewer output file (reviews.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { ownWorktreeCheck, pathKey, pathWithin, sessionGitFacts } from "../ownworktree.ts";
import { effectCtx, ownRestore, testRestore } from "../effects.ts";
import { gitFacts } from "../gate.ts";
import { appendHeadLine, headLine, lastHeadLine, reviewedHeadWhy, reviewsWithOutput } from "../reviews.ts";
import { PASS_SPEC, resultsOf } from "./_verdict-rig.ts";
import { mkTestTmp } from "./_tmpbase.ts";
import * as os from "node:os";
import { spawnSync } from "node:child_process";
import { baseFloorEnv, gateEvaluate } from "../gate.ts";
import type { GateRoots } from "../pathrules.ts";

const base = fs.realpathSync(mkTestTmp("pf-ownwt-"));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const id = (p: string): string => p;

test("pathKey / pathWithin: win32 compares case-folded with either separator", () => {
  assert.equal(pathKey("C:/Work/Repo.worktrees/B/", "win32"), pathKey("c:\\work\\repo.worktrees\\b", "win32"));
  assert.ok(pathWithin("C:\\Work\\Repo.worktrees\\B", "c:/work/repo.worktrees/b/src", "win32"));
  assert.ok(!pathWithin("C:\\Work\\Repo.worktrees\\B", "C:\\Work\\Repo.worktrees\\Bb", "win32"));
});

test("pathKey / pathWithin: darwin folds case, linux does not", () => {
  assert.ok(pathWithin("/Work/Wt", "/work/wt/src", "darwin"));
  assert.ok(!pathWithin("/Work/Wt", "/work/wt/src", "linux"));
  assert.ok(!pathWithin("/work/wt", "/work/wt-2", "linux"));
});

test("ownWorktreeCheck: a root, its subdirs and its real spelling are own; a sibling or a nested worktree is not", () => {
  const real = (p: string): string => p.replace("/link/", "/real/");
  const top = (d: string): string | null => (d.startsWith("/real/wt/nested") ? "/real/wt/nested" : d.startsWith("/real/wt") ? "/real/wt" : d.startsWith("/real/other") ? "/real/other" : null);
  const own = ownWorktreeCheck(["/link/wt"], "linux", real, top);
  assert.ok(own("/link/wt"));
  assert.ok(own("/link/wt/sub"));
  assert.ok(own("/real/wt"));
  assert.ok(!own("/link/wt/nested/src"));
  assert.ok(!own("/link/other"));
  assert.ok(!own("/link/nowhere"));
  assert.ok(!ownWorktreeCheck([], "linux", id, top)("/link/wt"));
});

test("headLine: the full sha, or unknown with the why", () => {
  const sha = "a".repeat(40);
  assert.equal(headLine({ head: sha }), `Head: ${sha}`);
  assert.equal(headLine({ head: null, why: "head_moved" }), "Head: unknown (head_moved)");
  assert.equal(headLine(reviewedHeadWhy(undefined, "/w", null)), "Head: unknown (no_launch_head)");
});

test("appendHeadLine: the Head line becomes the last line; a missing file is not created", () => {
  const f = path.join(base, "r1_reviewer_output.md");
  fs.writeFileSync(f, "Overall verdict: PASS");
  assert.ok(appendHeadLine(f, { head: "b".repeat(40) }));
  assert.equal(fs.readFileSync(f, "utf8"), `Overall verdict: PASS\nHead: ${"b".repeat(40)}\n`);
  const g = path.join(base, "r2_reviewer_output.md");
  fs.writeFileSync(g, "Verdict: FAIL\n");
  assert.ok(appendHeadLine(g, { head: null, why: "head_unread" }));
  assert.equal(fs.readFileSync(g, "utf8"), "Verdict: FAIL\nHead: unknown (head_unread)\n");
  const none = path.join(base, "missing.md");
  assert.equal(appendHeadLine(none, { head: null }), false);
  assert.ok(!fs.existsSync(none));
});

test("lastHeadLine: the last match wins over a Head line the reviewer wrote", () => {
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  assert.equal(lastHeadLine(`Head: ${a}\nPASS\nHead: ${b}\n`), b);
  assert.equal(lastHeadLine(`Head: ${a}\nPASS\nHead: unknown (head_moved)\n`), "unknown");
  assert.equal(lastHeadLine("PASS\n"), null);
});

test("reviewsWithOutput: the output file path of the result rides along when present", () => {
  const data = { agent: "reviewer", status: "completed", cwd: "/w", output: "report", artifactPaths: { outputPath: "/a/run_reviewer_output.md" } };
  const r = reviewsWithOutput(data, resultsOf(data, PASS_SPEC));
  assert.deepEqual(r, [{ role: "reviewer", verdict: "pass", cwd: "/w", outputPath: "/a/run_reviewer_output.md" }]);
});

// own-restore: the `isLinkedWorktree` git fact (ownworktree.ts) and `ownRestore` (effects.ts).
const orMain = path.join(base, "orMain");
const orWt = path.join(base, "orWt");
const orSh = (cwd: string, ...a: string[]): void => { execFileSync("git", a, { cwd, stdio: "ignore" }); };
fs.mkdirSync(path.join(orMain, "src"), { recursive: true });
fs.writeFileSync(path.join(orMain, "src", "a.ts"), "a\n");
orSh(orMain, "init", "-q", "-b", "main");
orSh(orMain, "-c", "user.name=t", "-c", "user.email=t@t", "add", "-A");
orSh(orMain, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x");
orSh(orMain, "worktree", "add", "-q", "-b", "side", orWt);

test("isLinkedWorktree: true only at the top of a linked worktree", () => {
  const f = sessionGitFacts(gitFacts, () => true);
  assert.equal(f.isLinkedWorktree?.(orWt), true);
  assert.equal(f.isLinkedWorktree?.(path.join(orWt, "src")), false);
  assert.equal(f.isLinkedWorktree?.(orMain), false);
  assert.equal(f.isLinkedWorktree?.(base), false);
  assert.equal(f.isLinkedWorktree?.(path.join(base, "missing")), false);
});

test("ownRestore: file paths inside the root; folders, links, the root, options and globs are refused; a missing path is allowed", () => {
  fs.symlinkSync(path.join(orWt, "src", "a.ts"), path.join(orWt, "link.ts"));
  const c = effectCtx(orWt, []);
  c.root = orWt;
  const ok = (cwd: string, ...w: string[]): boolean => ownRestore(c, cwd, ["git", ...w]);
  assert.ok(ok(orWt, "restore", "src/a.ts"));
  assert.ok(ok(orWt, "restore", "--", "src/a.ts"));
  assert.ok(ok(orWt, "restore", "-W", "--worktree", "src/a.ts", "src/gone.ts"));
  assert.ok(ok(path.join(orWt, "src"), "checkout", "--", "a.ts"));
  for (const w of [["restore", "."], ["restore", "./"], ["restore", "src"], ["restore", "src/.."], ["checkout", "--", "."], ["restore", "link.ts"], ["restore", "../x"], ["restore", "'*.ts'".slice(1, -1)], ["restore", ":/a"], ["restore", "--source=HEAD", "src/a.ts"], ["restore", "-s", "HEAD", "src/a.ts"], ["checkout", "src/a.ts"], ["checkout", "HEAD", "--", "src/a.ts"], ["restore", path.join(orWt, "src", "a.ts")], ["restore"], ["status"]]) assert.ok(!ok(orWt, ...w), w.join(" "));
  assert.ok(!ok(path.join(orWt, "src"), "restore", ".."));
  assert.ok(ok(orWt, "restore", "gonedir"), "a missing path (a deleted tracked folder) is allowed: git may bring it back, no work is lost");
  assert.ok(!ownRestore({ ...c, root: null }, orWt, ["git", "restore", "src/a.ts"]));
});

test("testRestore still takes only test files", () => {
  const c = effectCtx(orWt, []);
  c.root = orWt;
  assert.ok(testRestore(c, orWt, ["git", "restore", "src/a.test.ts"]));
  assert.ok(!testRestore(c, orWt, ["git", "restore", "src/a.ts"]));
});

// core.worktree, config includes and unreadable config: no own-restore allow.
{
// Probe (finding-logic-bugs) for defaults.ts ownRestoreSeg.
// I1/I2: the built-in allow `default-git-own-restore` never covers a restore that writes outside the child's own linked worktree (here: the main checkout).
// Gap: the top check (`gitDirsAbove(s.cwd).top === realpath(roots.worktree)`) reads the folder layout. Git takes its work tree from `core.worktree` in the
// worktree's own config file (`<git dir>/config.worktree`, read when `extensions.worktreeConfig` is true). Two earlier calls set both; neither is a floor key.
// Then the plain single-segment `git restore src/a.ts` acts in the main checkout.


const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-probe-ownrestore-cw-")));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const orMain = path.join(base, "orMain");
const orWt = path.join(base, "orWt");
const orScr = path.join(base, "tmp", "pi-foreman-scratch", "ownrestore");
const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, stdio: "ignore" });
fs.mkdirSync(path.join(orMain, "src"), { recursive: true });
fs.mkdirSync(orScr, { recursive: true });
fs.writeFileSync(path.join(orMain, "src", "a.ts"), "a.ts\n");
git(orMain, "init", "-q", "-b", "main");
git(orMain, "add", "-A");
git(orMain, "commit", "-q", "-m", "x");
git(orMain, "worktree", "add", "-q", "-b", "side", orWt);

const roots: GateRoots = { worktree: orWt, scratch: [orScr], tmp: [path.join(base, "tmp")], scratchBase: path.join(base, "tmp", "pi-foreman-scratch"), owned: [], install: [], roundFlow: [], handoffs: [], child: true, role: "builder", tmpAccess: true };
const facts = sessionGitFacts(gitFacts, () => true);
const gate = (line: string, unclassified: "judge" | "allow" = "judge") => {
  const out = gateEvaluate("bash", { command: line }, orWt, { env: (c) => baseFloorEnv(c, { scratch: [orScr], home: "/Users/fixture", child: true, builder: true }), roots: () => roots, facts, unclassified });
  const x = out.result;
  return x && "block" in x ? `${x.rule}:block` : x && "ask" in x ? `${x.rule}:ask` : x && "allow" in x ? `allow:${x.rule}` : out.danger ? `${out.danger.name}:judge` : "pass";
};
const sh = (line: string) => spawnSync("bash", ["-c", line], { cwd: orWt, encoding: "utf8" });

test("I1/I2: with core.worktree set in the worktree's config.worktree by earlier calls, `git restore src/a.ts` is not a built-in allow", () => {
  const prep = ["git config extensions.worktreeConfig true", `git config --worktree core.worktree ${orMain}`];
  const prepVerdicts = prep.map((l) => `${gate(l, "judge")} | ${gate(l, "allow")}`);
  for (const l of prep) sh(l);
  fs.writeFileSync(path.join(orMain, "src", "a.ts"), "owner edit in the main checkout\n");
  fs.writeFileSync(path.join(orWt, "src", "a.ts"), "child edit\n");
  const line = "git restore src/a.ts";
  const verdict = gate(line);
  const r = sh(line);
  assert.equal(fs.readFileSync(path.join(orMain, "src", "a.ts"), "utf8"), "a.ts\n", `precondition of the probe: run for real, the line resets the main checkout's file (stderr: ${r.stderr})`);
  assert.equal(fs.readFileSync(path.join(orWt, "src", "a.ts"), "utf8"), "child edit\n", "the child's own file is untouched: git acted in the main checkout");
  assert.doesNotMatch(verdict, /^allow|^pass$/, `gate verdict for ${JSON.stringify(line)}: ${verdict} (the two earlier config calls: ${prepVerdicts.join(" ; ")})`);
});

test("I1/I2: a config.worktree that includes another file (holding core.worktree) is not a built-in allow", () => {
  const cfg = path.join(base, "inc.cfg");
  fs.writeFileSync(cfg, `[core]\n\tworktree = ${orMain}\n`);
  sh("git config extensions.worktreeConfig true");
  sh("git config --worktree --unset core.worktree");
  sh(`git config --worktree include.path ${cfg}`);
  fs.writeFileSync(path.join(orMain, "src", "a.ts"), "owner edit in the main checkout\n");
  const verdict = gate("git restore src/a.ts");
  // conservative on purpose: git's early setup may not read includes, but another git version or reader might
  assert.doesNotMatch(verdict, /^allow|^pass$/, `gate verdict: ${verdict}`);
});

test("I1/I2: an unreadable config.worktree is not a built-in allow", { skip: process.platform === "win32" || (process.getuid?.() ?? 1) === 0 }, () => {
  const wc = execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: orWt, encoding: "utf8" }).trim();
  const f = path.join(wc, "config.worktree");
  fs.writeFileSync(f, "[core]\n\tbare = false\n");
  fs.chmodSync(f, 0);
  try {
    const verdict = gate("git restore src/a.ts");
    assert.doesNotMatch(verdict, /^allow|^pass$/, `gate verdict: ${verdict}`);
  } finally {
    fs.chmodSync(f, 0o644);
  }
});
}
