import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { endRecord, launch, setup, type Rig } from "./_hsrig.ts";
import type { RecSpec } from "./_verdict-rig.ts";
import { pageLinks } from "../pagelinks.ts";
import { pageUrlFor } from "../pageserver.ts";
import { findingsDirOf } from "../findings.ts";
import { scriptBody } from "./_review-page-html.ts";

const finding = { kind: "defect", file: "src/x.ts", line: 7, class: "other", text: "fix: clear — broken" } as const;
const fail = { verdict: "fail", findings: [finding] } satisfies RecSpec;
const url = (n: number) => `http://127.0.0.1:47317/test-secret/note-${n}.html`;
const runReview = (a: Rig, cwd: string, spec: RecSpec) => launch(a, "reviewer", "[pre-pr] review this branch", { cwd, ...(spec.items ? { items: spec.items.map(({ id }) => id) } : {}) });
async function review(a: Rig, cwd: string, spec: RecSpec, reportPath?: string) {
  const r = await runReview(a, cwd, spec);
  assert.equal(r.blocked, null, String(r.blocked));
  if (reportPath) {
    assert.ok(a.record(r.id, spec));
    const before = await a.recordTraces();
    a.endEvent({ runId: `run-${r.id}`, status: "completed", success: true, results: [{ agent: "reviewer", status: "completed", success: true, cwd, artifactPaths: { outputPath: reportPath } }] });
    const end = Date.now() + 15000;
    while (await a.recordTraces() === before && Date.now() < end) { /* wait for persisted review */ }
    assert.ok(await a.recordTraces() > before);
  } else await endRecord(a, r, "reviewer", spec, cwd);
  return `run-${r.id}`;
}
const refuse = async (a: Rig, cwd: string) => (await launch(a, "builder", "fix the work", { cwd, size: { files: ["src/x.ts"] } })).blocked ?? "";
const status = (a: Rig) => a.tool("foreman_ledger")!.execute("id", { action: "status" }, undefined, undefined, a.ctx);
const pages = (project: string, session: string) => path.join(project, ".workflow", "scratch", "show", session, "pages");
const htmlNotes = (dir: string) => fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^note-\d+\.html$/.test(f)) : [];
const dataOf = (html: string): { checkout: string; header: string; report: string | null; entries: { label: string; kind: string; findingId?: string; file?: string; line?: number; text: string }[] } => {
  const raw = scriptBody(html, '<script type="application/json" id="review-data">');
  assert.ok(raw, "a review page holds a JSON data block");
  return JSON.parse(raw);
};

for (const [name, spec, labels] of [
  ["mixed", { verdict: "fail", findings: [finding, { kind: "now", text: "clean up later" }], items: [{ id: 1, result: "fail", note: "independent item" }, { id: "V", result: "fail" }] }, ["F1", "F2", "I1", "IV"]],
  ["item-only", { verdict: "fail", items: [{ id: "V", result: "fail" }] }, ["IV"]],
  ["finding-only", fail, ["F1"]],
] as const satisfies readonly (readonly [string, RecSpec, readonly string[]])[]) {
  test(`review page: ${name} labels and header agree with chat after reload`, async (t) => {
    const { w, a, root, seed } = await setup(t);
    const dir = pages(w.project, a.ctx.sessionManager.getSessionId());
    await review(a, w.project, fail);
    assert.deepEqual(htmlNotes(dir), [], "no page before the cap");
    const report = name === "mixed" ? path.join(root, "report & 'text'.md") : undefined;
    if (report) fs.writeFileSync(report, "Report\n");
    const run = await review(a, w.project, spec, report);
    assert.deepEqual(htmlNotes(dir), ["note-1.html"]);
    const page = path.join(dir, "note-1.html");
    const html = fs.readFileSync(page, "utf8");
    assert.match(html, /Review decisions/);
    assert.match(html, /Previous verdict: FAIL.*Latest verdict: FAIL/);
    assert.match(html, /position:\s*sticky/);
    assert.doesNotMatch(html, /<a\b/);
    const data = dataOf(html);
    assert.equal(data.checkout, w.project);
    assert.equal(data.report, report ?? null);
    assert.equal(data.header, `review ${run} ${seed.slice(0, 8)}`);
    assert.deepEqual(data.entries.map((e) => e.label), labels);
    if (name === "mixed") {
      assert.deepEqual(data.entries.slice(1).map((e) => e.text), ["clean up later", "independent item", "no note"]);
      assert.equal(data.entries[1]?.findingId, undefined);
    }
    const located = data.entries.find((e) => e.file === finding.file);
    if (located) {
      assert.equal(located.line, 7);
      assert.equal(located.kind, "defect");
      const findDir = findingsDirOf(path.join(root, "agent"));
      const rows = fs.readdirSync(findDir).filter((f) => f.endsWith(".jsonl")).flatMap((f) => fs.readFileSync(path.join(findDir, f), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { runId: string; type: string; id: string }));
      assert.equal(located.findingId, rows.find((r) => r.runId === run && r.type === "finding")?.id);
      assert.match(located.findingId ?? "", /^[a-f0-9]{12}$/);
    }
    const text = await refuse(a, w.project);
    assert.ok(text.includes(page) && text.includes(data.header), text);
    if (located?.findingId) {
      assert.ok(text.includes(`F1 defect (finding ${located.findingId})`));
      assert.ok(JSON.stringify(await status(a)).includes(`F1 defect (finding ${located.findingId})`));
    }
    assert.deepEqual([...text.matchAll(/^([FI]\w+): <choice>$/gm)].map((m) => m[1]), labels);
    await a.down("reload");
    const b = await w.adapter("reload");
    assert.equal(await refuse(b, w.project), text);
    assert.equal(fs.readFileSync(page, "utf8"), html);
    assert.deepEqual(htmlNotes(dir), ["note-1.html"], "reload does not write a second note");
  });
}

const deliveries = ["served", "unreachable", "off", "remote", "headless", "no scratch", "write error"] as const;
for (const mode of deliveries) {
  test(`review page: ${mode} delivery keeps the secret UI-only`, async (t) => {
    const sent: { message: { customType: string; content: string }; options: unknown }[] = [];
    const headless = mode === "headless";
    const { w, a } = await setup(t, {
      world: { sent, headless },
      ...(mode === "off" ? { cfg: { pages: { server: { enabled: false } } } } : {}),
      ...(mode === "remote" ? { cfg: { pages: { server: { baseUrl: "http://remote.test" } } } } : {}),
      ...(mode === "no scratch" ? { before: (cwd) => {
        const scratch = path.join(cwd, ".workflow", "scratch");
        const target = `${scratch}-target`;
        fs.renameSync(scratch, target);
        fs.symlinkSync(target, scratch, "junction");
      } } : {}),
    });
    // The world restores the session environment, including this flag, at teardown.
    if (mode === "remote") process.env.PI_FOREMAN_REMOTE_PARENT = "1";
    const dir = pages(w.project, a.ctx.sessionManager.getSessionId());
    if (mode === "write error") {
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      fs.writeFileSync(dir, "not a directory\n");
    }
    const { resolve } = mockPages(t, (p, kind, cfg) => {
      assert.equal(kind, "dir");
      if (mode === "off") return pageUrlFor(p, kind, cfg, {
        env: {}, ensure: () => assert.fail("disabled page should not check the server"),
      });
      if (mode === "unreachable") throw new Error("server unavailable");
      return Promise.resolve(url(1));
    });
    await review(a, w.project, fail);
    const run = await review(a, w.project, fail);
    const text = await refuse(a, w.project);
    for (const modelText of [text, JSON.stringify(await status(a)), JSON.stringify(sent), JSON.stringify(w.ceremonyEntries())]) {
      assert.doesNotMatch(modelText, /test-secret|127\.0\.0\.1/);
    }
    assert.match(text, new RegExp(`review ${run} [a-f0-9]{8}\\nF1: <choice>`));
    const notes = w.notes.filter((n) => n.includes("test-secret"));
    if (mode === "served") {
      assert.deepEqual(notes, [`Review page: ${url(1)}`]);
      assert.match(text, /A review page went to the owner/);
      assert.doesNotMatch(text, /note-1\.html/);
    } else {
      assert.deepEqual(notes, []);
      assert.doesNotMatch(text, /went to the owner/);
      if (mode === "no scratch" || mode === "write error") assert.doesNotMatch(text, /note-1\.html/);
      else assert.ok(text.includes(path.join(dir, "note-1.html")), text);
    }
    assert.equal(resolve(), ["remote", "headless", "no scratch", "write error"].includes(mode) ? 0 : 1);
  });
}

function mockPages(t: TestContext, link: typeof pageLinks.url) {
  let calls = 0;
  const mock = t.mock.method(pageLinks, "url", ((...args: Parameters<typeof pageLinks.url>) => { calls++; return link(...args); }));
  t.after(() => mock.mock.restore());
  return { resolve: () => calls };
}

test("review page: a newer FAIL in a stopped checkout writes and notifies again; PASS does neither", async (t) => {
  const { w, a } = await setup(t);
  mockPages(t, async (p) => url(Number(/note-(\d+)\.html$/.exec(p)?.[1])));
  const cwd = w.project;
  const outstanding = await runReview(a, cwd, fail);
  const passing = await runReview(a, cwd, { verdict: "pass" });
  const afterPass = await runReview(a, cwd, fail);
  assert.equal(outstanding.blocked, null);
  assert.equal(passing.blocked, null);
  assert.equal(afterPass.blocked, null);
  await review(a, cwd, fail);
  const old = await review(a, cwd, fail);
  await endRecord(a, outstanding, "reviewer", { verdict: "fail", findings: [{ ...finding, text: "newest defect" }] }, cwd);
  const dir = pages(cwd, a.ctx.sessionManager.getSessionId());
  assert.deepEqual(htmlNotes(dir), ["note-1.html", "note-2.html"]);
  assert.deepEqual(w.notes.filter((n) => n.startsWith("Review page:")), [1, 2].map((n) => `Review page: ${url(n)}`));
  const page = dataOf(fs.readFileSync(path.join(dir, "note-2.html"), "utf8"));
  assert.equal(page.entries[0]?.text, "newest defect");
  assert.match(page.header, new RegExp(`^review run-${outstanding.id} `));
  assert.ok(!JSON.stringify(await status(a)).includes(old));
  await endRecord(a, passing, "reviewer", { verdict: "pass" }, cwd);
  assert.deepEqual(htmlNotes(dir), ["note-1.html", "note-2.html"]);
  assert.equal(w.notes.filter((n) => n.startsWith("Review page:")).length, 2);
  assert.match(await refuse(a, cwd), /last review passed/);
  await endRecord(a, afterPass, "reviewer", fail, cwd);
  assert.deepEqual(htmlNotes(dir), ["note-1.html", "note-2.html", "note-3.html"]);
  const latest = fs.readFileSync(path.join(dir, "note-3.html"), "utf8");
  assert.match(latest, /Previous verdict: PASS.*Latest verdict: FAIL/);
  assert.equal(w.notes.filter((n) => n.startsWith("Review page:")).length, 3);
});
