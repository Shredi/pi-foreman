import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { world } from "./_r46world.ts";

const BAD = "# Notes\n\n## Work\nJust a note.\n";
const FORM = /plan form is wrong|Summary section reads like jargon|Summary section misses parts of its form/;

for (const [tool, ext] of [["write", "md"], ["write", "html"], ["edit", "md"]]) {
  test(`unbound plan-notes.${ext}: ${tool} runs without form advice`, async (t) => {
    const w = world(t);
    const a = await w.adapter("startup");
    const file = path.join(path.dirname(w.planFile), `plan-notes.${ext}`);
    fs.writeFileSync(file, ext === "html" ? "<html><body><h2>Work</h2><p>Just a note.</p></body></html>" : BAD);
    const result = await a.call(tool, { path: file, ...(tool === "edit" ? { edits: [{ oldText: "old", newText: "new" }] } : { content: "x" }) });
    assert.equal(result.block, undefined);
    if (ext === "html") assert.match(fs.readFileSync(path.join(path.dirname(file), "plan-notes.md"), "utf8"), /Just a note/, "the copy still gets written");
    assert.doesNotMatch(result.note, FORM);
  });
}

test("binding LEDGER-x turns on form advice for plan-x, not a different plan", async (t) => {
  const w = world(t);
  const a = await w.adapter("startup");
  const file = path.join(path.dirname(w.planFile), "plan-x.md");
  fs.writeFileSync(file, BAD);
  fs.writeFileSync(w.planFile, BAD);
  const write = async (p: string) => (await a.call("write", { path: p, content: "x" })).note;
  const before = await write(file);
  await a.writeLedger("# Ledger: x\nTier: heavy\n\n- [ ] 1. item\n");
  assert.match(await write(file), FORM);
  assert.doesNotMatch(await write(w.planFile), FORM);
  assert.doesNotMatch(before, FORM);
});

test("a checkpoint makes its exact plan path eligible for form advice without a bound ledger", async (t) => {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  const other = path.join(path.dirname(w.planFile), "plan-other.md");
  fs.writeFileSync(other, BAD);
  const before = await a.call("write", { path: other, content: "x" });
  assert.equal((await a.checkpoint()).decision, "approve");
  fs.writeFileSync(w.planFile, BAD);
  assert.match((await a.call("write", { path: w.planFile, content: "x" })).note, FORM);
  assert.doesNotMatch((await a.call("write", { path: other, content: "x" })).note, FORM);
  assert.doesNotMatch(before.note, FORM);
});
