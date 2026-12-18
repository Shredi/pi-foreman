// D74: foreman_ledger add takes `texts` and upsert takes `entries`: all validated first, then applied one after another.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { LEDGER_BATCH_MAX, planLedgerCall } from "../ledgercall.ts";
import { logPathOf, donePathOf } from "../ledgerrules.ts";
import { readLedgerPair } from "../ledgerpath.ts";
import { setup } from "./_hsrig.ts";
import type { Rig } from "./_hsrig.ts";

const gate = { last: null, revised: false };
const plan = (params: Record<string, unknown>, child = false) => planLedgerCall(params, { child, gate });
const refused = (params: Record<string, unknown>, child = false): string => {
  const r = plan(params, child);
  assert.ok("error" in r, JSON.stringify(params));
  return r.error;
};

test("add: texts become one add call each, in order; text and texts together are refused", () => {
  assert.deepEqual(plan({ action: "add", texts: ["a", " b "] }), { calls: [["add", "a"], ["add", "b"]], items: "", attested: false });
  assert.match(refused({ action: "add", text: "x", texts: ["a"] }), /not both/);
});

test("add: a bad texts list refuses the whole call", () => {
  for (const texts of [[], ["a", ""], ["a", "two\nlines"], ["a", 3], "a", Array.from({ length: LEDGER_BATCH_MAX + 1 }, (_, i) => `t${i}`)]) refused({ action: "add", texts });
  assert.ok("calls" in plan({ action: "add", texts: Array.from({ length: LEDGER_BATCH_MAX }, (_, i) => `t${i}`) }));
});

test("upsert: entries become one upsert each; both forms together are refused", () => {
  assert.deepEqual(plan({ action: "upsert", entries: [{ item: 2, text: "x" }, { text: "new" }, { item: "v", text: "y" }] }), { calls: [], items: "2,V", attested: false, upserts: [{ item: "2", text: "x" }, { item: null, text: "new" }, { item: "V", text: "y" }] });
  assert.match(refused({ action: "upsert", entries: [{ text: "x" }], text: "y" }), /not both/);
  assert.match(refused({ action: "upsert", entries: [{ text: "x" }], item: 1 }), /not both/);
});

test("upsert: a malformed entry, a duplicate item or a list over the limit refuses the whole call", () => {
  const bad: unknown[] = [[], [{ item: 1 }], [{ item: "x", text: "t" }], [{ item: 1, text: "a" }, { item: "1", text: "b" }], [{ text: "two\nlines" }], [{ text: "t", extra: 1 }], ["t"], Array.from({ length: LEDGER_BATCH_MAX + 1 }, (_, i) => ({ text: `t${i}` }))];
  for (const entries of bad) refused({ action: "upsert", entries });
});

test("a reviewer child may not add or upsert in a list", () => {
  refused({ action: "add", texts: ["a", "b"] }, true);
  refused({ action: "upsert", entries: [{ item: 1, text: "a" }] }, true);
});

const call = async (a: Rig, params: Record<string, unknown>): Promise<{ text: string; isError: boolean }> => {
  const r = (await a.tool("foreman_ledger")!.execute("id", params, undefined, undefined, a.ctx)) as { content: { text: string }[]; isError?: boolean };
  return { text: r.content.map((c) => c.text).join("\n"), isError: r.isError === true };
};
const LEDGER = "# Ledger: x\nTier: standard\n\n- [x] 1. one\n- [ ] 2. two\n- [ ] 3. three\n- [ ] V. fresh-eyes verification passed\n";

test("wiring: three texts in one call get three new numbers in order", async (t) => {
  const { a, w } = await setup(t);
  await a.writeLedger(LEDGER);
  const r = await call(a, { action: "add", texts: ["four", "five", "six"] });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /added 4: .*four\nadded 5: .*five\nadded 6: .*six\n/);
  const file = fs.readFileSync(path.join(w.project, ".workflow", "LEDGER-x.md"), "utf8");
  assert.match(file, /\] 4\. four\n[\s\S]*\] 5\. five\n[\s\S]*\] 6\. six\n/);
});

test("wiring: two upserts change both texts and keep both states; one unknown item refuses the call and changes nothing", async (t) => {
  const { a, w } = await setup(t);
  await a.writeLedger(LEDGER);
  const file = path.join(w.project, ".workflow", "LEDGER-x.md");
  const before = fs.readFileSync(file, "utf8");
  const none = await call(a, { action: "upsert", entries: [{ item: 1, text: "uno" }, { item: 9, text: "nine" }] });
  assert.equal(none.isError, true);
  assert.equal(fs.readFileSync(file, "utf8"), before, "nothing was written");
  const r = await call(a, { action: "upsert", entries: [{ item: 1, text: "uno" }, { item: 2, text: "dos" }] });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /upserted 1[\s\S]*upserted 2/);
  const now = fs.readFileSync(file, "utf8");
  assert.match(now, /- \[x\] 1\. uno\n/);
  assert.match(now, /- \[ \] 2\. dos\n/);
});

test("wiring: three texts in one add call each get their own ledger add hint in .log; a single add gets one too", async (t) => {
  const { a, w } = await setup(t);
  await a.writeLedger(LEDGER);
  const file = path.join(w.project, ".workflow", "LEDGER-x.md");
  const log = logPathOf(file);
  const r = await call(a, { action: "add", texts: ["four", "five", "six"] });
  assert.equal(r.isError, false, r.text);
  const logText = fs.readFileSync(log, "utf8");
  for (const n of ["4", "5", "6"]) {
    const word = n === "4" ? "four" : n === "5" ? "five" : "six";
    assert.match(logText, new RegExp(`\\[${n}\\] ledger add: ${word}`), n);
  }
  assert.equal(logText.match(/ledger add: /g)?.length, 3, "one hint per new item, none bare");
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /ledger add:/, "live ledger stays free of hints");
  const one = await call(a, { action: "add", text: "seven" });
  assert.equal(one.isError, false, one.text);
  assert.match(fs.readFileSync(log, "utf8"), /\[7\] ledger add: seven/);
});

test("slim receipts: add/upsert/note/mark/defer return counts and only status lists open items", async (t) => {
  const { a } = await setup(t);
  await a.writeLedger(LEDGER);
  const added = await call(a, { action: "add", text: "four" });
  assert.equal(added.isError, false, added.text);
  assert.match(added.text, /counts: 4 open, 1 closed/);
  assert.doesNotMatch(added.text, /- \[ \] 2\. two/, "add receipt does not dump status");

  const up = await call(a, { action: "upsert", item: 2, text: "two updated" });
  assert.equal(up.isError, false, up.text);
  assert.match(up.text, /counts: 4 open, 1 closed/);
  assert.doesNotMatch(up.text, /- \[ \] 3\. three/);

  const noted = await call(a, { action: "note", item: 2, text: "note text" });
  assert.equal(noted.isError, false, noted.text);
  assert.match(noted.text, /counts: 4 open, 1 closed/);
  assert.doesNotMatch(noted.text, /- \[ \] 3\. three/);

  const marked = await call(a, { action: "mark", items: [2] });
  assert.equal(marked.isError, false, marked.text);
  assert.match(marked.text, /counts: 3 open, 2 closed/);
  assert.doesNotMatch(marked.text, /- \[ \] 3\. three/);

  const deferred = await call(a, { action: "defer", item: 3, text: "later" });
  assert.equal(deferred.isError, false, deferred.text);
  assert.match(deferred.text, /counts: 2 open, 3 closed/);
  assert.doesNotMatch(deferred.text, /- \[ \] 4\. four/);

  const st = await call(a, { action: "status" });
  assert.equal(st.isError, false, st.text);
  assert.match(st.text, /4\. four/);
});

test("dual-file upsert: updates closed item in .done.md, dedupes upsert({text}) against .done.md, refuses symlink .done.md, refuses ambiguous", async (t) => {
  const { a, w } = await setup(t);
  const file = path.join(w.project, ".workflow", "LEDGER-x.md");
  const doneFile = donePathOf(file);
  await a.writeLedger("# Ledger: x\nTier: standard\n\n- [ ] 2. open item\n- [ ] V. fresh-eyes verification passed\n");
  fs.writeFileSync(doneFile, "- [x] 1. closed item\n");

  const upClosed = await call(a, { action: "upsert", item: 1, text: "closed updated" });
  assert.equal(upClosed.isError, false, upClosed.text);
  assert.match(upClosed.text, /upserted 1/);
  assert.match(upClosed.text, /counts: 2 open, 1 closed/);
  assert.match(fs.readFileSync(doneFile, "utf8"), /- \[x\] 1\. closed updated/);
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /1\. closed updated/);

  const dup = await call(a, { action: "upsert", text: "closed updated" });
  assert.equal(dup.isError, false, dup.text);
  assert.match(dup.text, /item 1 already has this text \(no-op\)/);
  assert.equal(readLedgerPair(file).live?.includes("closed updated"), false);

  const batch = await call(a, { action: "upsert", entries: [{ item: 1, text: "closed batch" }, { item: 2, text: "open batch" }] });
  assert.equal(batch.isError, false, batch.text);
  assert.match(fs.readFileSync(doneFile, "utf8"), /- \[x\] 1\. closed batch/);
  assert.match(fs.readFileSync(file, "utf8"), /- \[ \] 2\. open batch/);

  fs.appendFileSync(doneFile, "- [x] 2. dup in done\n");
  const ambig = await call(a, { action: "upsert", item: 2, text: "nope" });
  assert.equal(ambig.isError, true);
  assert.match(ambig.text, /ambiguous/);

  fs.rmSync(doneFile);
  const target = path.join(w.project, ".workflow", "other.md");
  fs.writeFileSync(target, "- [x] 1. sym\n");
  try {
    fs.symlinkSync(target, doneFile);
    const sym = await call(a, { action: "upsert", item: 1, text: "fail" });
    assert.equal(sym.isError, true);
    assert.match(sym.text, /done file is not a regular file/);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EPERM" && (err as NodeJS.ErrnoException).code !== "EACCES") throw err;
  }
});

test("ensureVItem skips adding V. to live when V. already exists in .done.md", async (t) => {
  const { a, w } = await setup(t, { tier: "trivial", noOwner: true });
  const file = path.join(w.project, ".workflow", "LEDGER-x.md");
  await a.writeLedger("# Ledger: x\nTier: trivial\n\n- [ ] 1. work\n");
  fs.writeFileSync(donePathOf(file), "- [x] V. fresh-eyes verification passed\n");
  await a.command("ceremony", "standard");
  await new Promise((r) => setTimeout(r, 150));
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /V\. fresh-eyes/, "V. not duplicated into live");
});
