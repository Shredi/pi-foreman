import { test } from "node:test";
import assert from "node:assert/strict";
import { compareReview, type ReviewSamples } from "../reviewloop.ts";

test("item-only failures keep the notes verbatim across revisions, without deciding whether there was progress", () => {
  const code: ReviewSamples = new Map(), plan: ReviewSamples = new Map();
  const fail = (note: string) => ({ verdict: "fail" as const, findings: [], items: [{ id: 2, result: "fail" as const, note }] });
  assert.equal(compareReview(code, plan, "r1", "/repo", fail("first implementation has a gap")), null);
  const pair = compareReview(code, plan, "r2", "/repo", fail("DECISION: choose a different contract"));
  assert.match(pair!.prior.evidence, /item 2: first implementation has a gap/);
  assert.match(pair!.evidence, /item 2: DECISION: choose a different contract/);
  assert.equal(compareReview(code, plan, "empty", "/repo", { verdict: "fail", items: [], findings: [] }), null);
  assert.equal(compareReview(code, plan, "r3", "/repo", fail("fresh")), null);
});

// The adapter path (real tool_call): launches stay accepted after a builder changes the tree between two FAILs of the same item.
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { sharedWorld } from "./_r46world.ts";
import { lightSpawner } from "./_light-spawner.ts";
import { codeReview } from "./_loopstop.ts";

test("adapter: launches succeed after a real builder change between two FAILs of the same item", async () => {
  const w = await sharedWorld({ ceremony: { default: "standard" }, spawner: lightSpawner({ memoConfig: true, noFindings: true }) }, async (x) => {
    fs.rmSync(path.join(x.project, ".git"), { recursive: true, force: true });
    const git = (...a: string[]) => execFileSync("git", ["-C", x.project, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8" });
    git("init", "-q");
    fs.writeFileSync(path.join(x.project, "a.txt"), "a\n");
    git("add", "a.txt");
    git("commit", "-q", "-m", "base");
  })();
  const a = await w.adapter("startup");
  await a.writeLedger("# Loop\n\n- [ ] 1. one\n- [ ] 2. two\n- [ ] V. verify\n");
  const fail = (note: string) => ({ verdict: "fail" as const, items: [{ id: 2, result: "fail" as const }], findings: [{ kind: "defect" as const, text: note }] });
  assert.equal(await codeReview(a, fail("the guard is missing"), 1), null);
  assert.equal(await a.launch("builder"), undefined);
  fs.writeFileSync(path.join(w.project, "a.txt"), "changed by the builder\n");
  assert.equal(await codeReview(a, fail("a different problem under the same item"), 2), null);
  assert.equal(await a.launch("builder"), undefined);
});
