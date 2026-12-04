// The page header shows the title once: a markdown body whose first block is an H1 with the title does not repeat it (plan, note and
// result pages, all through renderPage). The plan bytes and their hash are not changed; an H1 that differs from the title is kept;
// an HTML plan has no harness header, so its own h1 is the only one.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";
import { sha256 } from "../checkpoint.ts";
import { foldPlanSection, renderPage, withoutTitleH1 } from "../pages.ts";
import { Show } from "../show.ts";
import type { PlanJson } from "../show.ts";

const count = (html: string, needle: string): number => html.split(needle).length - 1;
const TITLE = "Plan: features from defect report";
const PLAN = `# ${TITLE}\n\n## Summary\n\nGoal: ship the fix.\n\n## Steps\n\n1. Change it.\n`;

test("markdown plan with its title as the first H1 renders the title once", () => {
  const html = renderPage({ title: TITLE, kicker: "Plan v1 · draft · 1234abcd", markdown: PLAN, fold: foldPlanSection, source: "plan.md" });
  assert.equal(count(html, `<h1>${TITLE}</h1>`), 1);
  assert.equal(count(html, "<h1>"), 1);
  assert.match(html, /Goal: ship the fix\./);
});

test("markdown page without the fold layout also renders the title once", () => {
  const html = renderPage({ title: "Result", kicker: "Result · v1", markdown: "# Result\n\nDone.\n", source: "result.md" });
  assert.equal(count(html, "<h1>Result</h1>"), 1);
  assert.match(html, /Done\./);
});

test("a first H1 that differs from the title is kept", () => {
  const html = renderPage({ title: TITLE, kicker: "Plan v1 · draft · 1234abcd", markdown: "# Something else\n\n## Summary\n\nGoal.\n", fold: foldPlanSection, source: "plan.md" });
  assert.equal(count(html, `<h1>${TITLE}</h1>`), 1);
  assert.equal(count(html, "<h1>Something else</h1>"), 1);
});

test("an H1 with the title that is not the first block is kept", () => {
  const html = renderPage({ title: TITLE, kicker: "k", markdown: `Intro line.\n\n# ${TITLE}\n\nBody.\n`, source: "x.md" });
  assert.equal(count(html, `<h1>${TITLE}</h1>`), 2);
});

test("withoutTitleH1 drops only the leading H1 and leaves the caller's markdown alone", () => {
  const md = `\n\n# ${TITLE}\n\n## Summary\n`;
  const before = md;
  assert.equal(withoutTitleH1(md, TITLE), "\n\n\n## Summary\n");
  assert.equal(md, before);
  assert.equal(withoutTitleH1("# Other\n", TITLE), "# Other\n");
  assert.equal(withoutTitleH1("## Plan\n", "Plan"), "## Plan\n");
});

test("plan: one title on the page, the plan bytes and their hash unchanged", async (t) => {
  const root = fs.realpathSync.native(mkTestTmp("pf-pagetitle-"));
  t.after(() => rmTestTmp(root));
  const ws = path.join(root, "ws");
  const scratch = path.join(ws, ".workflow/scratch");
  const handoff = path.join(root, "handoffs", "20260101-120000-job");
  for (const d of [path.join(ws, ".git"), scratch, handoff, path.join(root, "agent")]) fs.mkdirSync(d, { recursive: true });
  const file = path.join(scratch, "plan-widget.md");
  fs.writeFileSync(file, PLAN);
  const show = Show.start({ agentDir: path.join(root, "agent"), sessionId: "s1", cwd: ws, home: root, platform: process.platform, scratchDir: ".workflow/scratch", handoffDir: handoff, trace: () => undefined } as never)!;
  show.planWritten(file);
  await show.idle();
  const j = JSON.parse(fs.readFileSync(path.join(show.dir, "plan.json"), "utf8")) as PlanJson;
  assert.equal(j.hash, sha256(Buffer.from(PLAN)));
  assert.equal(fs.readFileSync(file, "utf8"), PLAN);
  const dir = path.join(show.dir, "pages");
  const page = fs.readFileSync(path.join(dir, fs.readdirSync(dir).find((n) => n.endsWith(".html"))!), "utf8");
  assert.equal(count(page, `<h1>${TITLE}</h1>`), 1);
});

test("note: a markdown note whose first line is its title shows the title once", async (t) => {
  const root = fs.realpathSync.native(mkTestTmp("pf-notetitle-"));
  t.after(() => rmTestTmp(root));
  const ws = path.join(root, "ws");
  for (const d of [path.join(ws, ".git"), path.join(root, "agent")]) fs.mkdirSync(d, { recursive: true });
  const show = Show.start({ agentDir: path.join(root, "agent"), sessionId: "s1", cwd: ws, home: root, platform: process.platform, scratchDir: ".workflow/scratch", handoffDir: null, trace: () => undefined } as never)!;
  await show.note("Findings", "# Findings\n\nTwo items.\n");
  await show.idle();
  const dir = path.join(show.dir, "pages");
  const page = fs.readFileSync(path.join(dir, fs.readdirSync(dir).find((n) => /^note-.*\.html$/.test(n))!), "utf8");
  assert.equal(count(page, "<h1>Findings</h1>"), 1);
  assert.match(page, /Two items\./);
});

test("HTML plan: the model's own h1 is the only title (no harness header is added)", async (t) => {
  const root = fs.realpathSync.native(mkTestTmp("pf-htmltitle-"));
  t.after(() => rmTestTmp(root));
  const ws = path.join(root, "ws");
  const scratch = path.join(ws, ".workflow/scratch");
  const handoff = path.join(root, "handoffs", "20260101-120000-job");
  for (const d of [path.join(ws, ".git"), scratch, handoff, path.join(root, "agent")]) fs.mkdirSync(d, { recursive: true });
  const file = path.join(scratch, "plan-widget.html");
  fs.writeFileSync(file, "<html><body><h1>Widget plan</h1><section><h2>For the owner</h2><p>Goal: ship.</p></section></body></html>");
  const show = Show.start({ agentDir: path.join(root, "agent"), sessionId: "s1", cwd: ws, home: root, platform: process.platform, scratchDir: ".workflow/scratch", handoffDir: handoff, trace: () => undefined } as never)!;
  show.planWritten(file);
  await show.idle();
  const dir = path.join(show.dir, "pages");
  const page = fs.readFileSync(path.join(dir, fs.readdirSync(dir).find((n) => n.endsWith(".html"))!), "utf8");
  assert.equal(count(page, "<h1>"), 1);
  assert.equal(count(page, "Widget plan"), 1);
});
