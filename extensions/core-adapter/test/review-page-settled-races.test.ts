import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { endRecord, setup } from "./_hsrig.ts";
import { patientSpawner } from "./_light-spawner.ts";
import { ask, entry, fail, mockUrl, pages, refuse, review, settled, start, until } from "./_review-page-settled.ts";

const pause = () => {
  let release = () => {};
  let enter = () => {};
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  return { entered, enter, wait, release };
};

for (const stage of ["findings", "note write", "URL lookup"] as const) {
  test(`lift while review page waits for ${stage} settles it without stale notices`, { timeout: 30000 }, async (t) => {
    const hold = pause();
    const sent: { message: { customType: string; content: string } }[] = [];
    const base = patientSpawner();
    let slow = false;
    const { w, a } = await setup(t, { world: { sent, spawner: async (...args: Parameters<typeof base>) => {
      if (stage === "findings" && slow && args[1].some((arg) => arg.endsWith("foreman_findings.py"))) {
        hold.enter();
        await hold.wait;
      }
      return base(...args);
    } } });
    const notice = "http://example.test/test-review-page";
    mockUrl(t, async (file) => {
      if (stage === "URL lookup") { hold.enter(); await hold.wait; }
      return `${notice}/${file.endsWith("note-1.html") ? "old" : "new"}`;
    });
    if (stage === "note write") {
      const file = path.join(pages(w.project, a), "note-1.html");
      const rename = fs.promises.rename;
      const mock = t.mock.method(fs.promises, "rename", async (...[src, dst]: Parameters<typeof rename>) => {
        await rename(src, dst);
        if (dst === file) { hold.enter(); await hold.wait; }
      });
      t.after(() => mock.mock.restore());
    }
    const newer = await start(a, w.project);
    assert.equal(newer.blocked, null);
    await review(a, w.project);
    const run = await start(a, w.project);
    slow = true;
    const ended = endRecord(a, run, "reviewer", fail, w.project);
    try {
      await hold.entered;
      // Recording findings can start before the verdict reaches the cap.
      await until(async () => (await w.traceEvents()).some((e) => e.event === "review_loop" && e.runId === `run-${run.id}`), "cap not set");
      await ask(a);
      // Record the newer FAIL while the older one is still suspended. reviewSync drains them in order.
      assert.ok(a.record(newer.id, fail));
      a.endRunAs(newer.id, "reviewer", "report", w.project);
    } finally {
      hold.release();
      await ended;
    }
    const dir = pages(w.project, a);
    const text = await refuse(a, w.project);
    assert.ok(text.includes(`run-${newer.id}`), text);
    await settled(dir, 1);
    assert.equal(entry(dir, 2)?.state, "shown");
    assert.deepEqual(w.notes.filter((n) => n.startsWith("Review page: ")), [`Review page: ${notice}/new`]);
    const messages = sent.filter(({ message }) => message.customType === "pi-foreman-review-loop");
    assert.equal(messages.length, 1);
    assert.match(messages[0]!.message.content, new RegExp(`review run-${newer.id} `));
  });
}
