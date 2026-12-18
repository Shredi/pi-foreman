// D352: the ledger block of a reviewer opens with the items of the verdict items line (every launch kind but high-stakes); the items the task cites,
// else the whole ledger, follow as scope context with no verdict on them.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { donePathOf } from "../ledgerrules.ts";
import { world } from "./_r46world.ts";
import { reviewLedgerBlock } from "../ledgerblock.ts";

const LEDGER = `# Ledger: x\nTier: standard\n\n${Array.from({ length: 12 }, (_, i) => `- [${i === 6 ? " " : "x"}] ${i + 1}. thing ${i + 1}\n  > note ${i + 1}`).join("\n")}\n`;
const blockOf = (task: string): string => /\[pi-foreman ledger items\][^\n]*\n([\s\S]*?)\[end of ledger items\]/.exec(task)?.[0] ?? "";
const itemsOf = (b: string): string[] => [...b.matchAll(/\] (\d+)\. thing/g)].map((m) => m[1]);
const lineIds = (task: string): string[] => (/these items only: ([^.]*)\./.exec(task)?.[1] ?? "").split(", ").filter(Boolean);

for (const tag of ["", "[pre-pr] ", "[second-opinion] "]) {
  test(`D352: ${tag || "item"} review without items, task citing item 12, own open item 7: the block opens with 7, shows 12 as context, the line names 7`, async (t) => {
    const w = world(t);
    const a = await w.adapter("startup");
    await a.writeLedger(LEDGER);
    const r = await a.reviewLaunch(`${tag}review item 12 of the diff`);
    assert.equal(r.blocked, null, String(r.blocked));
    const b = blockOf(r.task);
    assert.match(b, /^\[pi-foreman ledger items\] Items for the verdict of this review/);
    assert.deepEqual(itemsOf(b), ["7", "12"]);
    assert.ok(b.indexOf("Scope context") > b.indexOf("] 7. thing 7") && b.indexOf("Scope context") < b.indexOf("] 12. thing 12"), b);
    assert.deepEqual(lineIds(r.task), ["7"]);
  });
}

test("D352: an empty verdict list says no item is up for a verdict, then the cited context; no cited item gives the whole ledger as context without the verdict items", () => {
  const empty = reviewLedgerBlock(LEDGER, "review item 12", null, []);
  assert.match(empty, /^\[pi-foreman ledger items\] No ledger item is up for a verdict in this review\.\nScope context/);
  assert.deepEqual(itemsOf(empty), ["12"]);
  const whole = reviewLedgerBlock(LEDGER, "review the diff", null, [7]);
  assert.deepEqual(itemsOf(whole), ["7", "1", "2", "3", "4", "5", "6", "8", "9", "10", "11", "12"]);
  assert.equal(whole.match(/> note 7/g)?.length, 1, "the verdict item's note shows once, under the verdict item, not repeated in the context");
  assert.equal(whole.match(/> note 8/g)?.length, 1);
});

test("D352: high-stakes fallback (no verdict list) is unchanged: whole ledger, no verdict heading", () => {
  const b = reviewLedgerBlock(LEDGER, "", null);
  assert.match(b, /^\[pi-foreman ledger\] The ledger of this round/);
  assert.doesNotMatch(b, /Items for the verdict/);
});

test("dual-file: [pre-pr] launch and resume validate closed items in .done.md; normal review Scope context includes .done.md", async (t) => {
  const w = world(t);
  const a = await w.adapter("startup");
  const ledgerFile = path.join(w.project, ".workflow", "LEDGER-x.md");
  await a.writeLedger("# Ledger: x\nTier: standard\n\n- [ ] 2. open item\n- [ ] V. verify\n");
  fs.writeFileSync(donePathOf(ledgerFile), "- [x] 1. closed item in done\n");

  // Normal review Scope context includes closed items from .done.md
  const normal = await a.reviewLaunch("review the diff");
  assert.equal(normal.blocked, null, String(normal.blocked));
  assert.match(normal.task, /Scope context[\s\S]*1\. closed item in done/);

  // [pre-pr] launch naming closed item 1 from .done.md passes validation
  const prePr = await a.reviewLaunch("[pre-pr] review item 1 and 2", { items: [1, 2] });
  assert.equal(prePr.blocked, null, String(prePr.blocked));
  assert.deepEqual(lineIds(prePr.task), ["1", "2"]);
  assert.match(prePr.task, /1\. closed item in done/);

  // [pre-pr] resume naming closed item 1 from .done.md passes validation
  a.endRun(prePr.id, "Overall verdict: FAIL\n1. FAIL: needs check");
  const res = (await a.fire("tool_call", { toolName: "subagent", toolCallId: "res1", input: { action: "resume", id: `run-${prePr.id}`, items: [1], message: "recheck item 1" } })) as { block?: boolean; reason?: string } | undefined;
  assert.equal(res, undefined, String(res?.reason));
});
