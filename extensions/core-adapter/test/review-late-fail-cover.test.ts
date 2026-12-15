// A same_tree alias must not bring back a PASS that a late FAIL (after a reload) or a failed review sync link withdrew (invalidatePasses leaves a FAIL with the checkout).
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { setup, launch, endRecord, pr, git, build } from "./_hsrig.ts";

const FAIL = { verdict: "fail", findings: [{ kind: "defect", class: "race", file: "a.ts", line: 1, text: "race" }] };

function gitThrowsOnce(t: { after: (f: () => void) => void }): { arm: () => void; threw: () => boolean } {
  const orig = cp.execFile;
  let threw = false;
  let armed = false;
  (cp as unknown as { execFile: unknown }).execFile = function (...args: unknown[]): unknown {
    const list = args[1];
    if (!threw && armed && args[0] === "git" && Array.isArray(list) && list.join(" ").startsWith("rev-parse --verify --quiet HEAD")) {
      threw = true;
      throw new Error("one-off Git error");
    }
    return Reflect.apply(orig, cp, args);
  };
  syncBuiltinESMExports();
  t.after(() => {
    (cp as unknown as { execFile: unknown }).execFile = orig;
    syncBuiltinESMExports();
  });
  return { arm: () => { armed = true; }, threw: () => threw };
}

test("Probe 1a: headless PASS with cwd+tree invalidated by late FAIL after reload must not be revived by same_tree coverAliases", async (t) => {
  const { w, a } = await setup(t, { world: { realSnapshot: true } });
  const proj = fs.realpathSync.native(w.project);
  fs.writeFileSync(path.join(proj, "a.ts"), "export const x = 1;\n");
  git(proj, "add", "a.ts");
  git(proj, "commit", "-q", "-m", "code");
  const r1 = await launch(a, "reviewer", "[pre-pr] review code", { cwd: proj });
  assert.equal(r1.blocked, null);
  // move HEAD while reviewer runs by committing a tracked .workflow/ file: full commit tree changes, non-.workflow/ worktree tree stays identical!
  fs.mkdirSync(path.join(proj, ".workflow"), { recursive: true });
  fs.writeFileSync(path.join(proj, ".workflow", "note.txt"), "hi\n");
  git(proj, "add", "-f", ".workflow/note.txt");
  git(proj, "commit", "-q", "-m", "wf only");
  await endRecord(a, r1, "reviewer", { verdict: "pass" } as never, proj);
  await new Promise((r) => setTimeout(r, 300));
  const r2 = await launch(a, "reviewer", "[pre-pr] review again", { cwd: proj });
  assert.equal(r2.blocked, null);
  const runId = `run-${r2.id}`;
  await a.down("reload");
  const b = await w.adapter("reload");
  assert.ok(a.record(r2.id, FAIL as never));
  b.endEvent({ runId, agent: "reviewer", status: "completed", success: true, results: [{ agent: "reviewer", status: "completed", success: true, cwd: proj, output: "report" }] });
  await new Promise((r) => setTimeout(r, 300));
  const res = await pr(b);
  assert.notEqual(res, "", "PR must be refused after late FAIL even when earlier PASS was headless with same_tree");
});

test("Probe 1b: headless PASS with cwd+tree invalidated by reviewSyncFailed must not be revived by same_tree coverAliases", async (t) => {
  const { w, a } = await setup(t, { world: { realSnapshot: true } });
  const proj = fs.realpathSync.native(w.project);
  fs.writeFileSync(path.join(proj, "a.ts"), "export const x = 1;\n");
  git(proj, "add", "a.ts");
  git(proj, "commit", "-q", "-m", "code");
  const r1 = await launch(a, "reviewer", "[pre-pr] review code", { cwd: proj });
  assert.equal(r1.blocked, null);
  fs.mkdirSync(path.join(proj, ".workflow"), { recursive: true });
  fs.writeFileSync(path.join(proj, ".workflow", "note.txt"), "hi\n");
  git(proj, "add", "-f", ".workflow/note.txt");
  git(proj, "commit", "-q", "-m", "wf only");
  await endRecord(a, r1, "reviewer", { verdict: "pass" } as never, proj);
  await new Promise((r) => setTimeout(r, 300));
  const r2 = await launch(a, "reviewer", "[pre-pr] review again", { cwd: proj });
  assert.equal(r2.blocked, null);
  const g = gitThrowsOnce(t);
  a.endRunAs(r2.id, "reviewer", "Overall verdict: PASS", proj);
  g.arm();
  await a.launch("explorer");
  assert.ok(g.threw());
  assert.ok((await w.traceEvents()).some((e) => e.event === "review_sync_error"));
  const res = await pr(a);
  assert.notEqual(res, "", "PR must be refused after reviewSyncFailed even when earlier PASS was headless with same_tree");
});

test("Fault 2(b): a persisted shadow route ends with a FAIL after a reload: the earlier PASS stands, no after_reload record", async (t) => {
  const { w, a } = await setup(t);
  await build(a, {}, w.project);
  const l1 = await launch(a, "reviewer", "[pre-pr] review whole change", { cwd: w.project });
  assert.equal(l1.blocked, null);
  await endRecord(a, l1, "reviewer", { verdict: "pass" } as never, w.project);
  const l = await launch(a, "reviewer", "[pre-pr] review again", { cwd: w.project });
  assert.equal(l.blocked, null);
  const runId = `run-${l.id}`;
  const route = w.entries.find((e) => e.customType === "pi-foreman-ledger-route" && (e.data as { run: string }).run === runId);
  assert.ok(route);
  (route.data as { review: { shadow: boolean } }).review.shadow = true;
  await a.down("reload");
  const b = await w.adapter("reload");
  assert.ok(a.record(l.id, FAIL as never));
  b.endEvent({ runId, agent: "reviewer", status: "completed", success: true, results: [{ agent: "reviewer", status: "completed", success: true, cwd: w.project, output: "report" }] });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await pr(b), "", "a shadow run's FAIL withdraws nothing");
  assert.equal((await w.traceEvents()).filter((e) => e.via === "after_reload").length, 0);
});
