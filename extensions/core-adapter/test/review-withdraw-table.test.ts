// Every standing PASS form is withdrawn at once by a late FAIL (after a reload) and by a failed review-sync link (index.ts invalidatePasses, reviewSyncFailed).
//
// The readers that let a PASS count (derived by grep over index.ts, reviews.ts, reviewcover.ts, reviewgates.ts, ledgercall.ts), with the PASS shape each reads:
//   RECORDS (s.reviews through gateReviews):
//   - index.ts:5268 PR gate (prGateRefusal: passHeads(records) = the heads whose LATEST record is a PASS, headlessPass(records) = the newest code record is a PASS without head, for the unbound refusal text); reviews.ts:309 / :326.
//   - reviews.ts:453 siblingRefusal (pr_create {cwd: sibling}; records of that checkout via index.ts:8144, passHeads over them: a PASS of a sibling counts although another checkout's FAIL on the same head hides it from the session-wide passHeads).
//   - index.ts:8138 / :8142 the same readers fed to the pr_create tool (reviewed heads, headless).
//   - index.ts:1197 PR feed reviewedHeads (passHeads); index.ts:1204 reviewFactsForHead (prready.ts) and :1213 reviewFactsFor (prbody.ts): a PR is ready / its body shows the PASS of its head.
//   - reviews.ts:316 passCheckouts: the (checkout, head) pairs whose latest verdict is a PASS (invalidatePasses' input).
//   - index.ts:2135 coverAliases (reviewcover.ts:27) via coverNow / coverHead (:2156) / coverFor (:2148, run at :5267 and :8135): the newest non-alias record of each checkout, a PASS with a tree, is copied to a commit of that tree (via same_tree).
//   GATES (s.reviewGates, one entry per checkout plus SESSION_WIDE):
//   - reviewgates.ts:87 vOpen / :90 vAccepts: ledgercall.ts:288 refuses mark V without a PASS; index.ts:5689 the repeat-review refusal reads vAccepts + standsFor (reviewgates.ts:181).
//   - reviewgates.ts:18 stands (last PASS, not revised): index.ts:7486 / :7641 touch-ups, index.ts:7869 / :7887 / :7889 / :7942 the finish gate (agent_before_settle), reviewgates.ts:51 goneDropped, :65 settledDropped, :79 :80 coveredDropped, :144 openPathList.
//   - index.ts:8324 foreman_triage: reviewFailed = combined gate last FAIL or failed === true (lowering the tier is refused).
//   - index.ts:8789 ledger note: headlessPass after an attested mark.
// Rows: the PASS shapes; columns: the readers a user can drive (PR gate / pr_create {cwd}, mark V, finish settle, foreman_triage lowering); triggers: late FAIL after a reload, review sync error.
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { setup, launch, end, endRecord, pr, git, settle, worktree, type Rig, type World } from "./_hsrig.ts";

const FAIL = { verdict: "fail", findings: [{ kind: "defect", class: "race", file: "a.ts", line: 1, text: "race" }] };
const CLOSED = "# Ledger: x\nTier: standard\n\n- [x] 1. item\n- [x] V. fresh-eyes verification passed\n";
const LEDGER = "# Ledger: x\nTier: standard\n\n- [ ] 1. item\n- [ ] V. fresh-eyes verification passed\n";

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

const text = (r: { content?: { text?: string }[] }): string => (r.content ?? []).map((c) => c.text ?? "").join("\n");
async function prCreateCwd(a: Rig, cwd: string): Promise<string> {
  const r = (await a.tool("pr_create")!.execute("id", { title: "t", body: "b", cwd }, undefined, undefined, a.ctx)) as { details?: { decision?: string }; content?: { text?: string }[] };
  return r.details?.decision ?? "";
}
const markV = async (a: Rig): Promise<string> => text((await a.tool("foreman_ledger")!.execute("id", { action: "mark", items: ["V"] }, undefined, undefined, a.ctx)) as never);
const lower = async (a: Rig): Promise<string> => text((await a.tool("foreman_triage")!.execute("id", { tier: "trivial", risk: [], reason: "small" }, undefined, undefined, a.ctx)) as never);

type RowName = "headed" | "headless cwd+tree" | "headless no cwd" | "sibling same head as FAIL" | "sibling other head" | "two checkouts passed";
type Ctx = { w: World; a: Rig; proj: string; sib: string | null };

async function passIn(a: Rig, cwd: string | null, spec: unknown = { verdict: "pass" }, endCwd?: string): Promise<void> {
  const r = await launch(a, "reviewer", "[pre-pr] review", cwd ? { cwd } : {});
  assert.equal(r.blocked, null);
  await endRecord(a, r, "reviewer", spec as never, endCwd ?? cwd ?? undefined);
  await new Promise((x) => setTimeout(x, 100));
}

async function arrange(t: Parameters<typeof setup>[0], row: RowName): Promise<Ctx> {
  const { w, a } = await setup(t, { noOwner: true, cfg: { tools: { pr: true } }, world: row === "headless cwd+tree" ? { realSnapshot: true } : undefined });
  await a.writeLedger(CLOSED); // the finish gate reads a closed ledger; assertWithdrawn opens it for mark V
  const proj = fs.realpathSync.native(w.project);
  const b = await launch(a, "builder", "build the widget", { cwd: proj });
  await end(a, b, "builder", "done", proj);
  let sib: string | null = null;
  if (row === "headed") await passIn(a, proj);
  else if (row === "headless cwd+tree") {
    fs.writeFileSync(path.join(proj, "a.ts"), "export const x = 1;\n");
    git(proj, "add", "a.ts");
    git(proj, "commit", "-q", "-m", "code");
    const r1 = await launch(a, "reviewer", "[pre-pr] review code", { cwd: proj });
    fs.mkdirSync(path.join(proj, ".workflow"), { recursive: true }); // HEAD moves, the work tree without .workflow/ stays: a same_tree PASS with checkout and tree, no head
    fs.writeFileSync(path.join(proj, ".workflow", "note.txt"), "hi\n");
    git(proj, "add", "-f", ".workflow/note.txt");
    git(proj, "commit", "-q", "-m", "wf only");
    await endRecord(a, r1, "reviewer", { verdict: "pass" } as never, proj);
    await new Promise((x) => setTimeout(x, 300));
  } else if (row === "headless no cwd") await passIn(a, null, { verdict: "pass" }, fs.mkdtempSync(path.join(os.tmpdir(), "wt-nocwd-")));
  else if (row === "sibling same head as FAIL") {
    sib = worktree(w, "sib-same", false);
    await passIn(a, sib);
    await passIn(a, proj, FAIL);
  } else if (row === "sibling other head") {
    sib = worktree(w, "sib-other", true);
    await passIn(a, sib);
  } else {
    sib = worktree(w, "sib-two", true);
    await passIn(a, proj);
    await passIn(a, sib);
  }
  return { w, a, proj, sib };
}

/** Every reader, after the trigger: the PASS no longer counts. */
async function assertWithdrawn(a: Rig, c: Ctx, label: string): Promise<void> {
  assert.match(await settle(a), /requires reviewer|review/i, `${label}: finish settle`);
  await a.writeLedger(LEDGER);
  assert.notEqual(await pr(a), "", `${label}: PR gate (session checkout)`);
  if (c.sib) assert.equal(await prCreateCwd(a, c.sib), "pr_refused", `${label}: pr_create {cwd: sibling}`);
  assert.match(await markV(a), /refused/, `${label}: mark V`);
  assert.match(await lower(a), /refused|review_failed/i, `${label}: foreman_triage lowering`);
}

const ROWS: RowName[] = ["headed", "headless cwd+tree", "headless no cwd", "sibling same head as FAIL", "sibling other head", "two checkouts passed"];

for (const row of ROWS) {
  test(`withdraw table: ${row} x late FAIL after reload`, async (t) => {
    const c = await arrange(t, row);
    const r3 = await launch(c.a, "reviewer", "[pre-pr] review again", { cwd: c.proj });
    assert.equal(r3.blocked, null);
    const runId = `run-${r3.id}`;
    await c.a.down("reload");
    const b = await c.w.adapter("reload");
    assert.ok(c.a.record(r3.id, FAIL as never));
    b.endEvent({ runId, agent: "reviewer", status: "completed", success: true, results: [{ agent: "reviewer", status: "completed", success: true, cwd: c.proj, output: "report" }] });
    await new Promise((x) => setTimeout(x, 300));
    await assertWithdrawn(b, c, row);
  });

  test(`withdraw table: ${row} x review sync error`, async (t) => {
    const c = await arrange(t, row);
    const r3 = await launch(c.a, "reviewer", "[pre-pr] review again", { cwd: c.proj });
    assert.equal(r3.blocked, null);
    const g = gitThrowsOnce(t);
    c.a.endRunAs(r3.id, "reviewer", "Overall verdict: PASS", c.proj);
    g.arm();
    const ex = await launch(c.a, "explorer", "check", { cwd: c.proj });
    assert.ok(g.threw(), "the sync link threw");
    await end(c.a, ex, "explorer", "done", c.proj);
    assert.ok((await c.w.traceEvents()).some((e) => e.event === "review_sync_error"));
    await assertWithdrawn(c.a, c, row);
  });
}

test("withdraw table: a new reviewer PASS after the sync error allows lowering and mark V again", async (t) => {
  const c = await arrange(t, "headed");
  const r3 = await launch(c.a, "reviewer", "[pre-pr] review again", { cwd: c.proj });
  const g = gitThrowsOnce(t);
  c.a.endRunAs(r3.id, "reviewer", "Overall verdict: PASS", c.proj);
  g.arm();
  const ex = await launch(c.a, "explorer", "check", { cwd: c.proj });
  assert.ok(g.threw());
  await end(c.a, ex, "explorer", "done", c.proj);
  await c.a.writeLedger(LEDGER);
  assert.match(await markV(c.a), /refused/);
  assert.match(await lower(c.a), /refused|review_failed/i);
  await passIn(c.a, c.proj);
  assert.doesNotMatch(await markV(c.a), /refused/, "mark V works after the new PASS");
  assert.doesNotMatch(await lower(c.a), /refused|review_failed/i, "lowering works after the new PASS");
});

test("Probe C1/C2: an explorer launched after a sync failure; settle skips while it runs and refuses once it ended", async (t) => {
  const { w, a } = await setup(t);
  const b = await launch(a, "builder", "build the widget", { cwd: w.project });
  await end(a, b, "builder", "done", w.project);
  await end(a, await launch(a, "reviewer", "[pre-pr] review the branch", { cwd: w.project }), "reviewer", "Overall verdict: PASS", w.project);
  const l = await launch(a, "reviewer", "[pre-pr] review whole change", { cwd: w.project });
  const g = gitThrowsOnce(t);
  a.endRunAs(l.id, "reviewer", "Overall verdict: PASS", w.project);
  g.arm();
  const ex = await launch(a, "explorer", "check something", { cwd: w.project });
  assert.ok(g.threw());
  assert.equal(ex.blocked, null);
  assert.equal(await settle(a), "", "finish gate is skipped while the explorer is active");
  await end(a, ex, "explorer", "done", w.project);
  assert.match(await settle(a), /requires reviewer/, "after the explorer ended the finish gate refuses");
});
