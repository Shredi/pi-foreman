// The checkpoint dialog body when the plan page cannot be written: the File line and the Summary still show, and the page line names the reason.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tick, world } from "./_r46world.ts";

const PLAN = "# Widget plan\n\n## Summary\n\n**Goal:** ship the widget to every owner.\n\n- Two small steps.\n\n## Details\nHidden detail.\n\n## Where this belongs\nThe harness.\n";

type Ui = { select: (...a: unknown[]) => Promise<unknown> };

test("checkpoint dialog: without a plan page the body still carries the Summary and the File line", async (t) => {
  const w = world(t);
  fs.writeFileSync(w.planFile, PLAN);
  fs.writeFileSync(path.join(w.project, ".workflow", "scratch", "show"), "a file where the show dir should be\n");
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
  assert.match(body, /File: +\.workflow\/scratch\/plan-widget\.md/);
  assert.match(body, /Plan page: not available/);
  assert.doesNotMatch(body, /Hidden detail/);
});
