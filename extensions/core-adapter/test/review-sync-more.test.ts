// A failed review sync link withdraws the PASS for every reader (mark V, the finish), and a failed ledger mark link neither blocks later marks nor withdraws a later PASS.
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { setup, launch, pr, end, endRecord, traces, settle, build } from "./_hsrig.ts";
import { openSteps, requiredSteps } from "../bound.ts";
import { combined } from "../reviewgates.ts";
import { patientSpawner } from "./_light-spawner.ts";
import type { Rig } from "./_hsrig.ts";

const LEDGER = "# Ledger: x\nTier: standard\n\n- [ ] 1. item\n- [ ] V. fresh-eyes verification passed\n";
const markV = async (a: Rig): Promise<string> => {
  const r = (await a.tool("foreman_ledger")!.execute("id", { action: "mark", items: ["V"] }, undefined, undefined, a.ctx)) as { content: { text: string }[] };
  return r.content.map((c) => c.text).join("\n");
};

/** The next `git rev-parse --verify --quiet HEAD` after `arm()` throws once. */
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

test("mark V right after a PASS whose sync link fails is refused, and the finish counts the reviewer step open", async (t) => {
  const { w, a } = await setup(t);
  await a.writeLedger(LEDGER);
  const b = await launch(a, "builder", "build the widget", { cwd: w.project });
  await end(a, b, "builder", "done", w.project);
  const l = await launch(a, "reviewer", "[pre-pr] review whole change", { cwd: w.project });
  assert.equal(l.blocked, null);
  const g = gitThrowsOnce(t);
  a.endRunAs(l.id, "reviewer", "Overall verdict: PASS", w.project);
  g.arm();
  const text = await markV(a); // no wait: the run end has set the PASS, its sync link is about to throw
  assert.ok(g.threw());
  assert.match(text, /V closes after a reviewer PASS that still stands|refused/, text);
  assert.ok((await w.traceEvents()).some((e) => e.event === "review_sync_error"));
  // the persisted gates (what the finish gate reads): no PASS stands, the reviewer step is open
  const entry = w.ceremonyEntries().at(-1);
  assert.ok(entry);
  const gates = (entry.data as { gate: { reviewGates: Record<string, never> } }).gate;
  assert.notEqual(combined(gates.reviewGates).last, "pass");
  assert.deepEqual(openSteps({ builder: 1, reviewer: 1 }, requiredSteps({ standard: ["builder", "reviewer"] }, "standard"), "pass", combined(gates.reviewGates)), ["reviewer"]);
});

test("one throwing ledger mark link leaves later marks working and a later PASS standing", async (t) => {
  let fail = true;
  const base = patientSpawner();
  const { w, a } = await setup(t, { world: { spawner: (async (command: string, args: string[], options: never) => {
    if (fail && args.some((x) => x.endsWith("ledger.py")) && args.includes("mark")) {
      fail = false;
      throw new Error("one-off mark error");
    }
    return base(command, args, options);
  }) as never } });
  await a.writeLedger(LEDGER);
  const b = await launch(a, "builder", "build the widget", { cwd: w.project });
  await end(a, b, "builder", "done", w.project);
  const l = await launch(a, "reviewer", "[pre-pr] review whole change", { cwd: w.project, items: [1] });
  assert.equal(l.blocked, null);
  await endRecord(a, l, "reviewer", { verdict: "pass", items: [{ id: 1, result: "pass" }] } as never, w.project);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(fail, false, "the mark link threw");
  const errs = (await traces(w, "review_sync_error")).filter((e) => e.source === "mark");
  assert.equal(errs.length, 1);
  assert.equal(await pr(a), "", "the PASS of the review whose mark failed stands");
  // a later PASS: the chain still works and marks
  const l2 = await launch(a, "reviewer", "[pre-pr] review again", { cwd: w.project, items: [1] });
  assert.equal(l2.blocked, null, String(l2.blocked));
  await endRecord(a, l2, "reviewer", { verdict: "pass", items: [{ id: 1, result: "pass" }] } as never, w.project);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await pr(a), "");
  assert.equal((await traces(w, "review_sync_error")).length, 1, "no further error");
  assert.ok((await traces(w, "ledger_mark_by_review")).length >= 1, "a later mark works");
});

test("the settle (finish) gate counts the reviewer step open after a PASS whose sync link failed", async (t) => {
  const { w, a } = await setup(t);
  await build(a, {}, w.project);
  const l = await launch(a, "reviewer", "[pre-pr] review whole change", { cwd: w.project });
  assert.equal(l.blocked, null);
  const g = gitThrowsOnce(t);
  a.endRunAs(l.id, "reviewer", "Overall verdict: PASS", w.project);
  g.arm();
  const text = await settle(a);
  assert.ok(g.threw());
  assert.match(text, /requires reviewer/);
});
