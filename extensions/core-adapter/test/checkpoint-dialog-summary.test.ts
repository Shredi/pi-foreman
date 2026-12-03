// D272: the checkpoint dialog body shows the plan's Summary section and the plan file (with a plan page).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tick, world } from "./_r46world.ts";

const PLAN = "# Widget plan\n\n## Summary\n\n**Goal:** ship the widget to every owner.\n\n- Two small steps.\n\n## Details\nHidden detail.\n\n## Where this belongs\nThe harness.\n";

type Ui = { select: (...a: unknown[]) => Promise<unknown> };

test("checkpoint dialog: the body carries the Summary section text and a File line with the plan path", async (t) => {
  const w = world(t);
  fs.writeFileSync(w.planFile, PLAN);
  const a = await w.adapter("startup");
  assert.equal(await a.review("PASS"), null);
  const titles: string[] = [];
  const ctx = a.ctx as unknown as { ui: Ui; mode: string };
  ctx.mode = "rpc";
  ctx.ui.select = async (title: unknown) => (titles.push(String(title)), "approve");
  await a.checkpoint();
  await tick();
  const body = titles[0];
  assert.match(body, /Summary\n +\*\*Goal:\*\* ship the widget to every owner\./);
  assert.match(body, /Two small steps\./);
  assert.doesNotMatch(body, /Hidden detail/);
  assert.match(body, /File: +\.workflow\/scratch\/plan-widget\.md/);
  assert.match(body, /Plan page:/, "the page link stays");
});
