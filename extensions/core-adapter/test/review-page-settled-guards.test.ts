import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { PAGE_MAX_BYTES } from "../pages.ts";
import { renderReviewPage } from "../reviewpage.ts";
import { Show } from "../show.ts";
import { setup, worktree } from "./_hsrig.ts";
import { ask, entry, html, mockUrl, pages, refuse, review, settled, until } from "./_review-page-settled.ts";

test("one lift settles both stopped checkouts but leaves a normal note alone", async (t) => {
  mockUrl(t);
  const { w, a } = await setup(t);
  const other = worktree(w, "other-review", true);
  for (const cwd of [w.project, other]) {
    await review(a, cwd);
    await review(a, cwd);
  }
  const dir = pages(w.project, a);
  await a.tool("foreman_show")!.execute("note", { title: "Normal note", markdown: "ordinary text" }, undefined, undefined, a.ctx);
  const normal = html(dir, 3);
  await ask(a);
  await Promise.all([settled(dir, 1), settled(dir, 2)]);
  assert.equal(entry(dir, 3)?.state, "shown");
  assert.equal(html(dir, 3), normal);
});

test("missing page files and failed settlement writes do not block a lift", async (t) => {
  mockUrl(t);
  const { w, a } = await setup(t);
  const other = worktree(w, "other-review", true);
  for (const cwd of [w.project, other]) {
    await review(a, cwd);
    await review(a, cwd);
  }
  const dir = pages(w.project, a);
  fs.unlinkSync(path.join(dir, "note-1.html"));
  const file = path.join(dir, "note-2.html");
  const rename = fs.promises.rename;
  const mock = t.mock.method(fs.promises, "rename", async (...[src, dst]: Parameters<typeof rename>) => {
    if (dst === file) throw Object.assign(new Error("unwritable"), { code: "EACCES" });
    await rename(src, dst);
  });
  t.after(() => mock.mock.restore());
  await ask(a);
  assert.equal(await refuse(a, w.project), "");
  assert.equal(await refuse(a, other), "");
  await until(async () => (await w.traceEvents()).some((e) => e.event === "show_error" && e.kind === "settle" && e.errorKind === "EACCES"), "write failure not traced");
  assert.equal(fs.existsSync(path.join(dir, "note-1.html")), false);
  assert.equal(entry(dir, 1)?.state, "shown");
  assert.equal(entry(dir, 2)?.state, "shown");
});

test("settlement is restricted to regular, bounded review notes in this show's index", async (t) => {
  const { w, root } = await setup(t);
  const show = Show.start({ sessionId: "settlement-guards", agentDir: path.join(root, "agent"), cwd: w.project, home: root, platform: process.platform, scratchDir: ".workflow/scratch", handoffDir: null });
  assert.ok(show);
  const source = renderReviewPage(w.project, { run: "run-1", head: null, entries: [] }, null);
  const foreign = path.join(root, "note-1.html");
  fs.writeFileSync(foreign, source);
  const note = async () => (await show.note("Review decisions", "", source)).page!;
  const first = await note();
  const link = await note();
  const large = await note();
  const normal = (await show.note("Normal note", "ordinary text")).page!;
  const dir = path.dirname(first);
  fs.unlinkSync(link);
  fs.linkSync(foreign, link);
  fs.appendFileSync(large, " ".repeat(PAGE_MAX_BYTES));
  show.settlePages([foreign, link, large, normal]);
  await show.idle();
  assert.equal(fs.readFileSync(foreign, "utf8"), source);
  assert.deepEqual([1, 2, 3, 4].map((n) => entry(dir, n)?.state), Array(4).fill("shown"));
  show.settlePages([process.platform === "linux" ? first : first.toUpperCase()]);
  await settled(dir, 1);
  // A vanished pages directory is never re-created by settlement.
  fs.rmSync(dir, { recursive: true });
  show.settlePages([first]);
  await show.idle();
  assert.ok(!fs.existsSync(dir));
});
