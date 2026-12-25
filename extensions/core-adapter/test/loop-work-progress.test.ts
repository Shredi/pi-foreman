// The code cap counts verdicts, not work: a builder, a changed tree or a reload between FAILs does not reset it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { sharedWorld, tick, world } from "./_r46world.ts";
import { lightSpawner } from "./_light-spawner.ts";
import { codeReview, loopRefused } from "./_loopstop.ts";
import type { RecSpec } from "./_verdict-rig.ts";

const standard = { headless: true, ceremony: { default: "standard" } };

function repo(dir: string): void {
  fs.rmSync(path.join(dir, ".git"), { recursive: true, force: true });
  const git = (...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "core.autocrlf=false", ...a], { encoding: "utf8" });
  git("init", "-q");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "base");
}

// One repository for the cases below: built once, put back by the world's reset. The cases do not test the python guards, so the spawn gate
// answers allow, the config CLI runs once (nothing changes the config between the cases) and the reports name no file, so the findings record has none.
const shared = sharedWorld({ ...standard, git: "real", spawner: lightSpawner({ memoConfig: true, noFindings: true }) }, async (w) => repo(w.project));

// the record call of a FAIL on item `n` with a finding that names no file (a text report no longer carries the item: the record does)
// the items a record may fail are the launch's items, so the ledger holds them open
const LEDGER = "# Loop\nTier: standard\n\n- [ ] 1. one\n- [ ] 2. two\n- [ ] 3. three\n- [ ] 4. four\n- [ ] V. verify\n";
const reportItem = (n: number, note: string): RecSpec => ({ verdict: "fail", items: [{ id: n, result: "fail" }], findings: [{ kind: "defect", text: note }] });
const loopStops = async (w: ReturnType<typeof world>): Promise<number> => (await w.traceEvents()).filter((r) => r.event === "review_loop").length;
let edits = 0;
const change = (w: ReturnType<typeof world>): void => fs.writeFileSync(path.join(w.project, "a.txt"), `a${++edits}\n`);

test("FAIL, changed tree, FAIL with another finding: the next builder is refused", async () => {
  const w = await shared();
  const a = await w.adapter("startup");
  await a.writeLedger(LEDGER);
  assert.equal(await codeReview(a, reportItem(2, "the guard is missing"), 1), null);
  assert.equal(await a.launch("builder"), undefined);
  change(w);
  assert.equal(await codeReview(a, reportItem(2, "a different problem under the same item"), 2), null);
  assert.equal(await loopStops(w), 1);
  assert.ok(loopRefused(await a.launch("builder")));
});

test("a builder run that changes nothing between two FAILs of the same item still stops the loop", async () => {
  const w = await shared();
  const a = await w.adapter("startup");
  await a.writeLedger(LEDGER);
  assert.equal(await codeReview(a, reportItem(2, "x"), 1), null);
  assert.equal(await a.launch("builder"), undefined);
  assert.equal(await codeReview(a, reportItem(2, "x"), 2), null);
  assert.equal(await loopStops(w), 1);
  assert.ok(loopRefused(await a.launch("builder")));
});

test("a changed tree with no builder run or edit in between still stops the loop", async () => {
  const w = await shared();
  const a = await w.adapter("startup");
  await a.writeLedger(LEDGER);
  assert.equal(await codeReview(a, reportItem(2, "x"), 1), null);
  change(w);
  assert.equal(await codeReview(a, reportItem(2, "x"), 2), null);
  assert.equal(await loopStops(w), 1);
});

test("the first FAIL after a lift by owner prompt stops again, even after a builder changes the tree", async () => {
  const w = await shared();
  const a = await w.adapter("startup");
  await a.writeLedger(LEDGER);
  assert.equal(await codeReview(a, reportItem(4, "first"), 1), null);
  assert.equal(await a.launch("builder"), undefined);
  assert.equal(await codeReview(a, reportItem(4, "first"), 2), null);
  assert.equal(await loopStops(w), 1, "the stop is set");
  assert.ok(loopRefused(await a.launch("builder")));
  await a.ownerPrompt();
  assert.equal(await a.launch("builder"), undefined, "the stop is lifted");
  change(w);
  assert.equal(await codeReview(a, reportItem(4, "one new finding in the new code"), 3), null);
  assert.equal(await loopStops(w), 2, "the second stop is set");
  assert.ok(loopRefused(await a.launch("builder")));
});

test("the first FAIL after a lift by brief stops again, even after a code change", async () => {
  const w = await shared();
  const a = await w.adapter("startup");
  await a.writeLedger(LEDGER);
  assert.equal(await codeReview(a, reportItem(4, "first"), 1), null);
  assert.equal(await a.launch("builder"), undefined);
  assert.equal(await codeReview(a, reportItem(4, "first"), 2), null);
  assert.ok(loopRefused(await a.launch("builder")));
  fs.writeFileSync(path.join(w.handoff, "brief-1.md"), "go on differently\n");
  assert.equal(await a.launch("builder"), undefined, "the brief lifts the stop");
  change(w);
  assert.equal(await codeReview(a, reportItem(4, "again"), 3), null);
  assert.equal(await loopStops(w), 2);
  assert.ok(loopRefused(await a.launch("builder")));
});

test("reload: the first FAIL survives a prompt and a reload", async () => {
  const w = await shared();
  const a = await w.adapter("startup");
  await a.writeLedger(LEDGER);
  assert.equal(await codeReview(a, reportItem(2, "x"), 1), null);
  assert.equal(await a.launch("builder"), undefined);
  change(w);
  await a.ownerPrompt();
  await a.down();
  const b = await w.adapter("reload");
  await tick(50);
  assert.equal(await codeReview(b, reportItem(2, "y"), 2), null);
  assert.equal(await loopStops(w), 1);
  assert.ok(loopRefused(await b.launch("builder")));
});
