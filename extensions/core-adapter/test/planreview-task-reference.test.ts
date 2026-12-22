import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { PLAN, world } from "./_r46world.ts";
import { trackedTmp } from "./_tmpbase.ts";

function worldInSpacedCheckout(t: TestContext) {
  const key = process.platform === "win32" ? "TEMP" : "TMPDIR";
  const old = process.env[key];
  process.env[key] = trackedTmp("pf-plan review-");
  try {
    return world(t);
  } finally {
    if (old === undefined) delete process.env[key];
    else process.env[key] = old;
  }
}

for (const saved of [false, true]) {
  for (const prefix of ["", "@"]) {
    test(`plan-review snapshots a ${saved ? "saved" : "fresh"} plan in a spaced checkout (${prefix ? "@ reference" : "literal path"})`, async (t) => {
      const w = worldInSpacedCheckout(t);
      assert.match(w.project, / /);
      const a = await w.adapter("startup");
      const dir = path.join(path.dirname(w.planFile), "show", a.ctx.sessionManager.getSessionId());
      const snapshot = path.join(dir, "plan.ruled.md");
      const content = saved ? `${PLAN}\nSecond draft.\n` : PLAN;
      if (saved) await a.fileCall("write", { path: w.planFile, content }, () => fs.writeFileSync(w.planFile, content));
      assert.equal(fs.existsSync(snapshot), false, "the launch, not a save, rolls the snapshot");

      const r = await a.reviewLaunch(`[plan-review] review ${prefix}.workflow/scratch/plan-widget.md`);
      assert.equal(r.blocked, null);
      assert.match(r.task, /Summary section .+: present/);
      await a.down(); // drain the publication queue
      if (saved) assert.ok(fs.existsSync(path.join(dir, "plan.json")), "the save was observed");
      assert.equal(fs.readFileSync(snapshot, "utf8"), content);
    });
  }
}
