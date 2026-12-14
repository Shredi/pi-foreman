import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { PLAN, world, type WorldOpts } from "./_r46world.ts";

test("plan paths isolate comparison, across versions; a vanished second plan makes the verdict ambiguous", async (t) => {
  const sent: NonNullable<WorldOpts["sent"]> = [];
  const w = world(t, { sent, ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  const second = path.join(path.dirname(w.planFile), "plan-second.md");
  fs.writeFileSync(second, PLAN + "\nSecond plan.\n");
  const hints = () => sent.filter(({ message }) => message.customType === "pi-foreman-review-comparison");
  const fail = (id: string, text: string) => a.endRunRecord(id, { verdict: "fail", findings: [{ kind: "defect", text }] });
  const review = async (names: string) => {
    const r = await a.reviewLaunch("[plan-review] review " + names);
    assert.equal(r.blocked, null);
    return r.id;
  };
  const one = ".workflow/scratch/plan-widget.md", two = ".workflow/scratch/plan-second.md";
  fail(await review(one), "first");
  fail(await review(two), "independent");
  assert.equal(hints().length, 0);
  fs.appendFileSync(w.planFile, "\nA revised goal.\n");
  fail(await review(one), "revised");
  assert.equal(hints().length, 1);
  assert.match(hints()[0].message.content, /first[\s\S]*revised/);
  assert.doesNotMatch(hints()[0].message.content, /independent/);
  const both = await review(one + " and " + two);
  fs.renameSync(second, second + ".moved");
  fail(both, "ambiguous");
  fail(await review(one), "first after the gap");
  assert.equal(hints().length, 1);
  fail(await review(one), "second after the gap");
  assert.equal(hints().length, 2);
});
