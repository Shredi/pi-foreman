// The plan checkpoint dialog in a short pane (ownerdialog.ts fitDialogBody, FittedSelector): a cut drops the link block (the marker
// carries its URL once) and gives the rows to the plan's Summary; a heading alone at the cut edge gives its row to the text.
import { test } from "node:test";
import assert from "node:assert/strict";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { FOOTER_RESERVE, fitDialogBody, ownerDialogParts, shapedSelect } from "../ownerdialog.ts";
import type { DialogParts, DialogSpec } from "../ownerdialog.ts";
import { ownerSummary } from "../ownertext.ts";

initTheme("dark");

const theme = { fg: (_tok: string, s: string) => s };
const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");
const CHOICES = ["revise", "reject", "approve"];
const URL_ = "http://127.0.0.1:8123/p/plan-demo.html";

function planMarkdown(steps: number): string {
  const lines = Array.from({ length: steps }, (_, i) => `${i + 1}. Step ${i + 1} of the demo plan: one plain sentence per step.`);
  return ["# Plan: demo", "", "## Summary", "", "**Goal:** A long plan whose Summary is taller than the pane.", "", ...lines, "", "## Where this belongs", "", "Demo."].join("\n");
}

/** The checkpoint's spec as index.ts builds it: summary, three facts, the plan page link, the plan's Summary and the answers. */
function checkpointSpec(steps: number): DialogSpec {
  const planDetail = [...ownerSummary(planMarkdown(steps)).split("\n"), "", "File: .workflow/scratch/plan-demo.md", ""];
  return {
    ask: "Approve the plan for demo?",
    summary: "Builders start only after you approve. Read the plan page first.",
    facts: [["Plan", "demo"], ["Version", "0123abcd"], ["Review", "PASS"]],
    links: [{ label: "Plan page", path: "/tmp/fitdemo/plan-demo.html", text: "open the plan page", kind: "page", url: URL_ }],
    detail: [...planDetail, "The page is served by this machine's page server."],
    answers: "revise: you say what to change   reject: the work stops   approve: builders start",
  };
}

/** The selector's lines at a pane size; `rows` undefined draws Pi's selector without the fit. */
function render(spec: DialogSpec, rows: number | undefined, columns = 100): string[] {
  let comp: { render(w: number): readonly string[] } | undefined;
  const tui = { requestRender: () => undefined, ...(rows ? { terminal: { rows, columns } } : {}) };
  const ui = { theme, custom: (factory: (...a: unknown[]) => never) => new Promise(() => { comp = factory(tui, theme, {}, () => undefined) as never; }) } as never;
  void shapedSelect(ui, "tui", spec, CHOICES, { style: { theme, links: false } });
  return [...comp!.render(columns)];
}

test("checkpoint at 100x30: the plan's Summary shows its goal and step 1; the URL is on screen once; no link block", () => {
  const lines = render(checkpointSpec(60), 30).map(strip);
  assert.ok(lines.length <= 30 - FOOTER_RESERVE, `${lines.length} rows`);
  const text = lines.join("\n");
  assert.ok(lines.some((l) => l.includes("**Goal:**")), text);
  assert.ok(lines.some((l) => /^\s*1\. Step 1 of the demo plan/.test(l)), text);
  assert.equal(lines.filter((l) => l.includes(URL_)).length, 1, text);
  assert.ok(!lines.some((l) => l.includes("Plan page:")), text);
  assert.match(lines.find((l) => l.includes(URL_))?.trimEnd() ?? "", /more lines, full plan: http:\/\/127\.0\.0\.1:8123\/p\/plan-demo\.html$/);
  for (const c of CHOICES) assert.ok(lines.some((l) => l.includes(c)), c);
  assert.ok(lines.some((l) => /navigate/.test(l)));
  assert.match(lines.at(-1) ?? "", /─/);
});

test("checkpoint with a short plan at 100x30: the link block is drawn exactly as without the fit", () => {
  const spec = checkpointSpec(3);
  assert.deepEqual(render(spec, 60), render(spec, undefined));
  assert.ok(render(spec, 60).map(strip).some((l) => l.includes("Plan page:")));
});

test("fitDialogBody: a heading alone at the cut edge gives its row to the text below it", () => {
  const parts: DialogParts = { summary: [], facts: [], links: [], detail: ["", "  Summary", "  **Goal:** the goal.", "  1. Step one.", "  2. Step two."], answers: ["", "ANS"] };
  const out = fitDialogBody(parts, { rows: 11, width: 80, otherRows: 6 });
  assert.ok(!out.includes("  Summary"), out.join("|"));
  assert.ok(out.includes("  **Goal:** the goal."), out.join("|"));
  assert.equal(out.at(-1), "ANS");
});

test("fitDialogBody: a sentence alone at the cut edge is not a heading and stays", () => {
  const parts: DialogParts = { summary: [], facts: [], links: [], detail: ["", "  Builders start only after you approve.", "  Next line."], answers: ["", "ANS"] };
  const out = fitDialogBody(parts, { rows: 11, width: 80, otherRows: 6 });
  assert.ok(out.includes("  Builders start only after you approve."), out.join("|"));
});
