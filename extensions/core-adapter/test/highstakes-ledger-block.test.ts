// The ledger block of a [high-stakes] launch: the items of its `items` field, else every open item, never the ids of its task text; past 12 a count line.
import assert from "node:assert/strict";
import { test } from "node:test";
import { build, launch, setup } from "./_hsrig.ts";

const item = (n: number, open = true) => `- [${open ? " " : "x"}] ${n}. item ${n}`;
const itemLines = (task: string): string[] => task.split("\n").filter((l) => /^- \[.\] \d+\. item/.test(l));

test("a high-stakes launch with items [1, 3, 5] gets exactly those three lines, whatever its task text cites", async (t) => {
  const { a, w } = await setup(t);
  await build(a, {}, w.project); // a normal PASS stands: the high-stakes launch is no longer early
  await a.writeLedger(`# Ledger: x\nTier: standard\n\n${[1, 2, 3, 4, 5].map((n) => item(n)).join("\n")}\n- [ ] V. verify\n`);
  const r = await launch(a, "reviewer", "[high-stakes] review items 1-5", { items: [1, 3, 5] });
  assert.equal(r.blocked, null, String(r.blocked));
  assert.deepEqual(itemLines(String(r.input.task)), [item(1), item(3), item(5)]);
});

/** A normal PASS stands, the ledger holds `body`, and a [high-stakes] launch without items goes out; returns its task text. */
async function hsTask(t: Parameters<typeof setup>[0], body: string): Promise<string> {
  const { a, w } = await setup(t);
  await build(a, {}, w.project);
  await a.writeLedger(`# Ledger: x\nTier: standard\n\n${body}\n`);
  const r = await launch(a, "reviewer", "[high-stakes] review the change");
  assert.equal(r.blocked, null, String(r.blocked));
  return String(r.input.task);
}

test("a high-stakes launch without items lists every open item", async (t) => {
  assert.deepEqual(itemLines(await hsTask(t, [item(1, false), item(2), item(3)].join("\n"))), [item(2), item(3)]);
});

test("a high-stakes launch with 14 open items gets 12 lines and the +2 line", async (t) => {
  const task = await hsTask(t, Array.from({ length: 14 }, (_, i) => item(i + 1)).join("\n"));
  assert.equal(itemLines(task).length, 12);
  assert.match(task, /\(\+2 more items on the ledger, not shown\)\n\[end of ledger items\]/);
});
