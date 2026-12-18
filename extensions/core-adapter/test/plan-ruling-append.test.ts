// an appended ruling never changes the plan version, whatever the plan file ended in; a changed body does.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tick, world } from "./_r46world.ts";
import type { Block } from "./_r46world.ts";
import { planBody, planVersionHash } from "../checkpoint.ts";

const BODY = "# Widget\n\n## Goal\nShip it.\n";
const RULING = "## Ruling\nGo on.\n";
const ENDINGS = ["", "\n", "\n\n\n", "  \n", "   ", "\t\r\n\r\n", " \n \n"];

test("the version of a body ending in blank lines, spaces or nothing equals the version after a ruling is appended", () => {
  for (const end of ENDINGS) {
    const before = Buffer.from(`${BODY.trimEnd()}${end}`);
    const after = Buffer.concat([before, Buffer.from(`${before.length && !before.toString().endsWith("\n") ? "\n" : ""}\n${RULING}`)]);
    assert.equal(planVersionHash(after), planVersionHash(before), JSON.stringify(end));
  }
  assert.equal(planVersionHash(Buffer.from(`${BODY}\n${RULING}`)), planVersionHash(Buffer.from(BODY)));
  assert.equal(planBody(Buffer.alloc(0)).length, 0, "an empty file stays empty");
  assert.notEqual(planVersionHash(Buffer.from(`${BODY.replace("Ship it.", "Ship it twice.")}\n${RULING}`)), planVersionHash(Buffer.from(BODY)), "a body edit is a new version");
});

test("a trailing 0xA0 byte of a multi-byte character is kept", () => {
  const withNbsp = Buffer.from("# Widget\n\nGoal: a \n", "utf8").subarray(0, -1); // ends in 0xC2 0xA0
  assert.deepEqual([...planBody(withNbsp).subarray(-3)], [0xc2, 0xa0, 0x0a]);
});

const planPhase = (r: Block): boolean => r?.block === true && /\[launch_refused:plan_phase\]/.test(r.reason ?? "");
type A = Awaited<ReturnType<ReturnType<typeof world>["adapter"]>>;
const triage = (a: A, tier: string) => a.tool("foreman_triage")!.execute("tr", { tier, reason: "test" }, undefined, undefined, a.ctx);
const kept = async (w: ReturnType<typeof world>): Promise<unknown[]> => (await w.traceEvents()).filter((e) => e.event === "plan_phase" && e.decision === "kept").map((e) => e.cause);

for (const end of ["\n\n\n", "   \n", ""]) {
  test(`plan phase: a ruling appended in a later batch to a plan ending in ${JSON.stringify(end)} keeps the review current and the PASS ends the phase`, async (t) => {
    const w = world(t, { handoff: true, parent: true, ceremony: { default: "standard" } });
    process.env.PI_FOREMAN_PLAN_PHASE = "1";
    const a = await w.adapter("startup");
    fs.appendFileSync(w.planFile, "\n## Decisions and assumptions\nNone.\n\n## Open questions\nNone.");
    fs.appendFileSync(w.planFile, end);
    await a.writeLedger("# Ledger: x\nTier: standard\n\n- [ ] 1. item\n");
    await triage(a, "standard");
    const run = await a.reviewLaunch();
    assert.equal(run.blocked, null, String(run.blocked));
    await a.fire("message_end", { message: { role: "assistant", content: [{ type: "text", text: "waiting" }] } });
    fs.appendFileSync(w.planFile, `${end.endsWith("\n") || end === "" ? "" : "\n"}\n${RULING}`);
    a.endRun(run.id, "Overall verdict: PASS");
    await tick();
    assert.equal(planPhase(await a.launch("builder")), false, "the PASS ended the phase");
    assert.deepEqual(await kept(w), []);
  });
}

test("plan phase: a body edit plus a ruling keeps the phase with cause changed_since_review and the refusal says the body changed", async (t) => {
  const w = world(t, { handoff: true, parent: true, ceremony: { default: "standard" } });
  process.env.PI_FOREMAN_PLAN_PHASE = "1";
  const a = await w.adapter("startup");
  fs.appendFileSync(w.planFile, "\n## Decisions and assumptions\nNone.\n\n## Open questions\nNone.\n");
  await a.writeLedger("# Ledger: x\nTier: standard\n\n- [ ] 1. item\n");
  await triage(a, "standard");
  const run = await a.reviewLaunch();
  assert.equal(run.blocked, null, String(run.blocked));
  await a.fire("message_end", { message: { role: "assistant", content: [{ type: "text", text: "waiting" }] } });
  fs.writeFileSync(w.planFile, fs.readFileSync(w.planFile, "utf8").replace("Ship it.", "Ship it twice.") + `\n${RULING}`);
  a.endRun(run.id, "Overall verdict: PASS");
  await tick();
  const r = await a.launch("builder");
  assert.ok(planPhase(r));
  assert.deepEqual(await kept(w), ["changed_since_review"]);
  assert.match(r?.reason ?? "", /plan body changed since its last plan review passed/);
});
