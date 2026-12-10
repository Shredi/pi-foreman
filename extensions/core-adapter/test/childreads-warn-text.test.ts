// D97: the 50 % read warning of an explorer or reviewer says how many reads remain and that the child may continue;
// the launch receipt names the effective read deny. Builder texts and the deny text are unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ChildReads } from "../childreads.ts";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

const warnOf = (role: string): string => {
  const c = new ChildReads();
  for (let i = 1; i < 3; i++) c.check("read", String(i), {}, { warn: 3, deny: 10, role });
  return (c.check("read", "3", {}, { warn: 3, deny: 10, role }) as { text: string }).text;
};

for (const role of ["reviewer", "explorer"]) {
  test(`${role} warn text names the remaining reads and says to continue`, () => {
    const text = warnOf(role);
    assert.equal(text, "pi-foreman: read budget 3 of 10 read calls; 7 left. Continue the task; at 10 further reads are refused.");
    assert.doesNotMatch(text, /return your report|Wrap up/i);
  });
}

// D347+: the deny text names the top-level launch key `reads` below the role maximum, says no higher allowance is possible at the maximum (split the
// work), and says reads inside one codemode script count once. The counting is unchanged.
const denyOf = (limits: { warn: number; deny: number; role: string; max?: number }) => {
  const c = new ChildReads();
  for (let i = 1; i <= limits.deny; i++) c.check("read", String(i), {}, limits);
  return (c.check("read", String(limits.deny + 1), {}, limits) as { reason: string }).reason;
};

test("deny text of a reviewer and a builder names the reads launch key below the role maximum", () => {
  const tail = " The top-level launch key reads raises this limit on a relaunch, up to 3. Reads inside one codemode script count once.";
  assert.equal(denyOf({ warn: 1, deny: 1, role: "reviewer", max: 3 }), `pi-foreman: [child_read_budget_exceeded] 1 read calls (limit 1). Stop reading: return your report now with what you have. If you cannot finish, start it with "STATUS: stuck" and say what is missing.${tail}`);
  assert.equal(denyOf({ warn: 1, deny: 1, role: "builder", max: 3 }), `pi-foreman: [child_read_budget_exceeded] 1 read calls (limit 1). Further reads are refused. Make your edits now with what you know. If you cannot edit without more reads, end with STATUS: stuck and say what is missing.${tail}`);
});

test("deny text at the role maximum says no higher allowance is possible and asks for the work to be split", () => {
  const tail = " This launch is at the role maximum of 1 reads: no higher allowance is possible, so split the work into smaller launches. Reads inside one codemode script count once.";
  assert.equal(denyOf({ warn: 1, deny: 1, role: "reviewer", max: 1 }), `pi-foreman: [child_read_budget_exceeded] 1 read calls (limit 1). Stop reading: return your report now with what you have. If you cannot finish, start it with "STATUS: stuck" and say what is missing.${tail}`);
});

test("builder warn text is unchanged", () => {
  assert.equal(warnOf("builder"), "pi-foreman: read budget 3 of 10 read calls. Stop reading and write the code now with what you know; at 10 further reads are refused.");
});

test("the launch receipt of a reviewer names the effective read deny", async (t) => {
  const r = await r11Rig(t, {}, { ctx: reviewAllowOpts().ctx, config: { ...reviewAllowOpts().config }, deps: { mcpChild: { resolveRoot: () => null } } });
  const input = { agent: "reviewer", task: "check it", reads: 50 };
  const { id, res } = await r.launch(input);
  assert.equal(res, undefined);
  const text = JSON.stringify(await r.started(id, input, `run-${id}`));
  assert.match(text, /reads: 50 \(warn at 35\)/);
});
