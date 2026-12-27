import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { cleanArchiveText } from "../archive-report.ts";
import { CloseFlow, type CloseDeps } from "../close.ts";
import { selfFinish, type SelfFinishDeps, type Worktree } from "../selffinish.ts";
import { trackedTmp } from "./_tmpbase.ts";

function world() {
  const dir = trackedTmp("pf-cleanup-naming-");
  const worktree = (branch: string | null, name = branch ?? "detached"): Worktree => {
    const p = path.join(dir, name);
    fs.mkdirSync(p);
    return { path: p, branch };
  };
  const main = worktree("main");
  const own = worktree("own");
  const target = worktree("topic");
  const tip = "a".repeat(40);
  const list = (wts: Worktree[]) => wts.map((w) => `worktree ${w.path}\nHEAD ${tip}\n${w.branch ? `branch refs/heads/${w.branch}` : "detached"}\n`).join("\n");
  const deps: SelfFinishDeps = {
    cwd: own.path, handoff: dir, sessionId: "s", stateDir: dir, trusted: false, pid: 0,
    git: async (a) => a[0] === "worktree" ? list([main, own, target]) : a[0] === "symbolic-ref" ? own.branch : tip,
    closeScript: async () => '{"ok":true}', spawnCleanup: () => assert.fail("only naming is tested here"),
    status: async () => ({ kind: "ran", result: { state: "merged", baseRef: "main", headRefName: "topic", headSha: tip } }),
  };
  return { dir, main, own, target, tip, list, deps, worktree };
}

test("Merge cleanup names absent worktrees together and handovers with the report reason; no duplicate for a target", async () => {
  const w = world();
  const gone = [path.join(w.dir, "gone1"), path.join(w.dir, "gone2")];
  const kept = w.worktree("feat\u202e", "keep\u202e");
  const notChecked = w.worktree("extra");
  const created = [...gone.map((p) => ({ path: p, branch: "x" })), kept, notChecked, w.target];
  const fin = await selfFinish({ ...w.deps, manifestWorktrees: () => created, handover: [
    { path: path.join(kept.path, "."), reason: "dirty\ntext" },
    { path: w.target.path, reason: "autoClean off" },
  ] }, 7);
  assert.deepEqual(fin.lines.slice(1), [
    `worktree ${cleanArchiveText(kept.path)} and branch feat? stay (dirty?text)`,
    `worktree ${notChecked.path} stays (not checked)`,
    `worktree ${w.own.path} stays (not checked)`,
    `no longer on disk: ${gone.join(", ")}`,
  ]);
  assert.equal(fin.lines.filter((l) => l.includes(w.target.path)).length, 1);
  assert.ok(fin.spawn);
  assert.ok([w.main, w.own, w.target, kept, notChecked].every((wt) => fs.existsSync(wt.path)));
});

test("Merge cleanup names the own linked checkout even without a report or manifest", async () => {
  const w = world();
  const fin = await selfFinish({ ...w.deps, manifestWorktrees: () => [] }, 7);
  assert.ok(fin.lines.includes(`worktree ${w.own.path} stays (not checked)`));
  assert.equal(fin.lines.some((l) => l.includes(w.main.path)), false);
});

test("one PR reports kept on each refusal, but not on an accepted cleanup", async () => {
  const w = world();
  for (const [condition, wts, cwd, branch, head, tip, check, kept] of [
    ["no root", [w.main, w.target], w.own.path, "own", "topic", w.tip, true, true],
    ["head branch absent", [w.main, w.own], w.own.path, "own", "topic", w.tip, true, true],
    ["detached", [w.main, { ...w.own, branch: null }], w.own.path, null, null, w.tip, true, true],
    ["main checkout", [w.main, w.target], w.main.path, "main", "main", w.tip, true, true],
    ["base branch", [{ ...w.main, branch: "old" }, { ...w.own, branch: "main" }], w.own.path, "main", "main", w.tip, true, true],
    ["no tip", [w.main, w.own, w.target], w.own.path, "own", "topic", null, true, true],
    ["refused", [w.main, w.own, w.target], w.own.path, "own", "topic", w.tip, false, true],
    ["accepted", [w.main, w.own, w.target], w.own.path, "own", "topic", w.tip, true, false],
  ] as const) {
    const fin = await selfFinish({ ...w.deps, cwd,
      git: async (a) => a[0] === "worktree" ? w.list([...wts]) : a[0] === "symbolic-ref" ? branch : tip,
      status: async () => ({ kind: "ran", result: { state: "merged", baseRef: "main", headRefName: head, headSha: w.tip } }),
      closeScript: async () => JSON.stringify({ ok: check, reason: "worktree_dirty" }),
    }, 7);
    assert.equal(fin.kept, kept, condition);
    assert.equal(!!fin.spawn, !kept, condition);
  }
});

for (const state of ["no merged PR", "missing self-finish", "throwing self-finish", "fallback without kept", "already removed"] as const) test(`close cleanup notice: ${state}`, async () => {
  const notes: { text: string; level: string }[] = [];
  const sections: string[] = [];
  const d: CloseDeps = {
    activeRuns: () => 0, activeWaits: () => [], sendUserMessage: () => undefined, runSync: async () => ({ text: "sync", ok: true }),
    retro: async () => "", reply: () => undefined, notify: (text, level) => void notes.push({ text, level }), trace: () => undefined,
    markCause: () => undefined, writeStub: () => undefined, exists: () => true, setTimer: () => () => undefined,
    mergedPr: () => state === "no merged PR" ? null : 7, appendResult: (_f, text) => void sections.push(text),
    selfFinish: state === "missing self-finish" ? undefined : async () => {
      if (state === "throwing self-finish") throw new Error("unavailable");
      if (state === "no merged PR") assert.fail("self-finish should not run");
      return state === "already removed" ? { lines: ["cleanup: worktree is already removed"], kept: false } : { lines: ["cleanup: not started (no usable Python)"] };
    },
  };
  const close = new CloseFlow(d);
  const ctx = { isIdle: () => true, shutdown: () => undefined };
  await close.request({ source: "intercom-parent", file: "/fake/result.md" }, ctx, false, true);
  close.onModelReply("stop");
  await close.onSettled(ctx);
  const note = notes.find((x) => x.text.startsWith("cleanup:"));
  if (state === "no merged PR") {
    assert.deepEqual(sections, []);
    assert.equal(note, undefined);
  } else {
    assert.equal(sections.length, 1);
    assert.match(sections[0], /^\n## Merge cleanup\n/);
    assert.equal(note?.level, state === "already removed" ? "info" : "warning");
  }
});
