import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { endRecord, setup } from "./_hsrig.ts";
import { scriptBody } from "./_review-page-html.ts";
import { ask, entry, fail, html, mockUrl, pages, refuse, review, settled, start } from "./_review-page-settled.ts";

for (const way of ["prompt after reload", "answered ask", "parent brief", "/ceremony"] as const) {
  test(`review page settles on ${way}`, async (t) => {
    mockUrl(t);
    const { w, a } = await setup(t, way === "parent brief" ? { world: { handoff: true, parent: true } } : {});
    await review(a, w.project);
    await review(a, w.project);
    const dir = pages(w.project, a);
    const old = entry(dir, 1);
    assert.equal(old?.state, "shown");
    const data = scriptBody(html(dir, 1), '<script type="application/json" id="review-data">');
    let b = a;
    if (way === "prompt after reload") {
      await a.down("reload");
      b = await w.adapter("reload");
      await b.ownerPrompt();
    } else if (way === "answered ask") await ask(a);
    else if (way === "/ceremony") await a.command("ceremony", "trivial");
    else fs.writeFileSync(path.join(w.handoff, "brief-1.md"), "go on\n");
    assert.equal(await refuse(b, w.project), "");
    await settled(dir, 1);
    assert.deepEqual(entry(dir, 1), { ...old, state: "settled" });
    assert.match(html(dir, 1), /<body data-settled>/);
    assert.equal(scriptBody(html(dir, 1), '<script type="application/json" id="review-data">'), data);
  });
}

test("a newer FAIL settles only its predecessor; a PASS then settles that FAIL", async (t) => {
  mockUrl(t);
  const { w, a } = await setup(t);
  const cwd = w.project;
  const newer = await start(a, cwd);
  const passing = await start(a, cwd);
  await review(a, cwd);
  await review(a, cwd);
  await endRecord(a, newer, "reviewer", fail, cwd);
  const dir = pages(cwd, a);
  await settled(dir, 1);
  assert.equal(entry(dir, 2)?.state, "shown");
  await endRecord(a, passing, "reviewer", { verdict: "pass" }, cwd);
  await settled(dir, 2);
  assert.equal(entry(dir, 3), undefined);
  assert.match(await refuse(a, cwd), /last review passed/);
});
