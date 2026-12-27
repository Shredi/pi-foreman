import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as path from "node:path";
import { CloseFlow, closeReportArgs, parseCloseReport, type CloseReport } from "../close.ts";
import { PrWatches } from "../prwatch.ts";
import { readCleanupWorktrees, selfFinishForClose, type SelfFinishDeps } from "../selffinish.ts";
import { K, snap, git, py, ran, world, spellings, type World } from "./_close-merged-world.ts";

function anotherWorktree(w: World, branch: string, publish = false) {
  const wt = path.join(path.dirname(w.wt), branch);
  git(w.repo, "worktree", "add", "-qb", branch, wt);
  fs.writeFileSync(path.join(wt, `${branch}.txt`), "another feature\n");
  git(wt, "add", ".");
  git(wt, "commit", "-qm", branch);
  const tip = git(wt, "rev-parse", "HEAD");
  if (publish) git(wt, "push", "-qu", "origin", branch);
  return { path: wt, branch, tip };
}

async function runTempMergeClose(w: World, watches: PrWatches, d: Pick<SelfFinishDeps, "status"> & Partial<SelfFinishDeps>, report = false) {
  const spawned: string[][] = [];
  const notes: { text: string; level: string }[] = [];
  const file = path.join(w.handoff, "result.md");
  fs.writeFileSync(file, "# Result\n");
  const sessionId = "child-1";
  let parsed: CloseReport | null = null;
  const flow = new CloseFlow({
    activeWaits: () => [], activeRuns: () => 0, sendUserMessage: () => undefined, runSync: async () => ({ text: "sync", ok: true }),
    retro: async () => "", reply: () => undefined, notify: (text, level) => void notes.push({ text, level }), trace: () => undefined,
    markCause: () => undefined, writeStub: () => undefined, exists: fs.existsSync, setTimer: () => () => undefined,
    watchedPrs: () => watches.numbers(), refreshWatched: () => watches.refresh(), mergedPr: () => watches.ownMergedPr()?.n ?? null,
    appendResult: (p, s) => fs.appendFileSync(p, s),
    report: report ? async () => {
      const args = closeReportArgs({ sessionId, stateDir: w.state, cwd: w.wt, file, trusted: false });
      parsed = parseCloseReport(JSON.parse(await py(args)));
      assert.ok(parsed);
      return parsed;
    } : undefined,
    selfFinish: (req, report) => selfFinishForClose({
      cwd: w.wt, handoff: w.handoff, stateDir: w.state, sessionId, pid: 0, trusted: false,
      git: async (a, dir) => { try { return git(dir ?? w.wt, ...a); } catch { return null; } },
      closeScript: py, spawnCleanup: (a) => void spawned.push(a), ...d,
      manifestWorktrees: () => readCleanupWorktrees(w.state, sessionId), handover: report?.handover,
    }, req.pr!.n, watches.mergedCreatedPrs(), async () => K),
  });
  const ctx = { isIdle: () => true, shutdown: () => undefined };
  await flow.request({ source: "intercom-parent", file }, ctx, false, true);
  flow.onModelReply("stop");
  await flow.onSettled(ctx);
  return { file, text: fs.readFileSync(file, "utf8"), spawned, notes, report: parsed as CloseReport | null };
}

function roundWatches() {
  return new PrWatches({ send: () => undefined, trace: () => undefined, idle: () => true, now: () => 0, intervalMs: () => 1000, timers: { set: () => 0, clear: () => undefined }, fresh: async () => "merged", child: () => true });
}

for (const bad of ["", "."]) test(`cleanup manifest ignores a ${bad ? "relative" : "blank"} drop but honors an absolute drop`, () => {
  const w = world(true);
  try {
    const own = { path: process.cwd(), branch: "own" };
    const dropped = { path: w.wt, branch: "feat" };
    const session = path.join(w.state, "sessions", "child-1");
    fs.mkdirSync(session, { recursive: true });
    const entries = [own, dropped].map((e) => ({ kind: "worktree", ...e }));
    assert.equal(path.resolve(bad), own.path);
    fs.writeFileSync(path.join(session, "manifest.json"), JSON.stringify({ entries, dropped: [bad, dropped.path] }));
    assert.deepEqual(readCleanupWorktrees(w.state, "child-1"), [own]);
  } finally {
    w.cleanup();
  }
});

test("the copied world's origin points inside that world", () => {
  const w = world();
  try {
    const origin = git(w.repo, "remote", "get-url", "origin");
    assert.equal(path.relative(w.root, origin), "origin.git", origin);
  } finally {
    w.cleanup();
  }
});

test("two PRs opened here, one unwatched and re-armed: close names and removes both worktrees", async () => {
  const w = world();
  try {
    const second = anotherWorktree(w, "second");
    git(w.repo, "merge", "--squash", second.branch);
    git(w.repo, "commit", "-qm", "second squash");
    const secondKey = { ...K, n: K.n + 1 };
    const watches = roundWatches();
    watches.start(K, snap(), null, false, true);
    await watches.refresh();
    watches.start(secondKey, snap(), null, false, true);
    assert.equal(watches.unwatch(secondKey.n), 1);
    watches.start(secondKey, snap(), null, false, false, undefined, false, true);
    const res = await runTempMergeClose(w, watches, { status: async (n) => ran({ state: "merged", baseRef: "main", headRefName: n === K.n ? "feat" : second.branch, headSha: n === K.n ? w.tip : second.tip }) });
    assert.equal(res.spawned.length, 1, res.text);
    assert.ok(res.spawned[0].includes("--also"), res.text);
    assert.ok(res.text.includes("## Merge cleanup"));
    for (const [n, p, branch] of [[K.n, w.wt, "feat"], [secondKey.n, second.path, second.branch]] as const) {
      assert.ok(res.text.includes(`PR #${n}:`), res.text);
      assert.ok(res.text.split("\n").some((l) => l.includes(`and branch ${branch} are removed`) && spellings(p, path.sep).some((s) => l.includes(s))), res.text);
    }
    await py(res.spawned[0]);
    for (const [p, branch] of [[w.wt, "feat"], [second.path, second.branch]]) {
      assert.equal(fs.existsSync(p), false);
      assert.equal(git(w.repo, "branch", "--list", branch), "");
    }
    assert.ok(fs.existsSync(path.join(w.repo, "README")));
  } finally {
    w.cleanup();
  }
});

for (const kind of ["single disposable", "batch disposable", "kept notes"] as const) {
  test(`close report vs. Merge cleanup: ${kind}`, async () => {
    const w = world();
    try {
      const names = kind === "batch disposable" ? ["second", "third"] : ["second"];
      const targets = names.map((branch) => anotherWorktree(w, branch, true));
      const watches = roundWatches();
      const disposable = kind !== "kept notes";
      for (const [i, wt] of targets.entries()) {
        const rel = disposable ? "node_modules/log" : "round-notes.txt";
        const file = path.join(wt.path, ".workflow", rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "notes\n");
        await py(["record", "--state", w.state, "--session", "child-1", "--kind", "worktree", "--path", wt.path, "--branch", wt.branch]);
        watches.start({ ...K, n: K.n + i }, snap(), null, false, true);
      }
      const res = await runTempMergeClose(w, watches, {
        status: async (n) => {
          const wt = targets[n - K.n];
          return ran({ state: "merged", baseRef: "main", headRefName: wt.branch, headSha: wt.tip });
        },
      }, true);
      assert.ok(res.report);
      const section = res.text.split("## Merge cleanup")[1];
      assert.ok(section, res.text);
      if (disposable) {
        assert.equal(res.report.removed, targets.length);
        assert.equal(res.spawned.length, 0);
        assert.equal(res.notes.find((n) => n.text.includes("already removed"))?.level, "info");
        for (const wt of targets) {
          assert.equal(fs.existsSync(wt.path), false);
          assert.equal(section.split("\n").filter((l) => l.includes(wt.path)).length, 1, res.text);
        }
        assert.equal(section.includes("not checked out"), false);
        assert.equal(fs.existsSync(path.join(w.handoff, "workflow", "LEDGER-x.md")), true, "the own cwd's workflow was archived");
        assert.equal(fs.existsSync(path.join(w.handoff, "workflow", "node_modules")), false);
        assert.equal(fs.existsSync(path.join(w.handoff, "workflow-2")), false);
      } else {
        assert.equal(res.report.removed, 0);
        assert.match(res.report.handover[0]?.reason ?? "", /ignored_files/);
        assert.equal(res.spawned.length, 1, res.text);
        assert.equal(section.split("\n").filter((l) => l.includes("and branch second are removed")).length, 1, res.text);
        assert.equal(section.includes("and branch second stay"), false, res.text);
        assert.equal(fs.readFileSync(path.join(w.handoff, "workflow", "round-notes.txt"), "utf8"), "notes\n");
        await py(res.spawned[0]);
        assert.equal(fs.existsSync(targets[0].path), false);
      }
    } finally {
      w.cleanup();
    }
  });
}
