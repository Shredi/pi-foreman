// The owner dialog fits the pane (ownerdialog.ts fitDialogBody, FittedSelector): the options, the hint and the bottom border stay on screen,
// the body is cut detail first, a cut leaves one marker line, and a body that fits is drawn exactly as before.
import { test } from "node:test";
import assert from "node:assert/strict";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { FOOTER_RESERVE, fitDialogBody, ownerDialogParts, shapedSelect } from "../ownerdialog.ts";
import type { DialogParts, DialogSpec } from "../ownerdialog.ts";

initTheme("dark");

const theme = { fg: (_tok: string, s: string) => s };
const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");
const CHOICES = ["revise", "reject", "approve"];

function spec(over: Partial<DialogSpec> = {}): DialogSpec {
  return {
    ask: "Approve the plan for demo?",
    summary: "Builders start only after you approve.",
    facts: [["Plan", "Demo"], ["Version", "1a2b3c4d"]],
    links: [{ label: "Plan page", path: "/tmp/pages/demo/plan.html", text: "open the plan page", kind: "page", url: "http://127.0.0.1:9/p/demo" }],
    detail: Array.from({ length: 60 }, (_, i) => `summary line ${i + 1}`),
    answers: "revise: you say what to change   approve: builders start",
    ...over,
  };
}

test("fitDialogBody: a body that fits comes back unchanged, byte for byte", () => {
  const { parts } = ownerDialogParts(spec({ detail: ["one", "two"] }), null, false);
  const all = [...parts.summary, ...parts.facts, ...parts.links, ...parts.detail, ...parts.answers];
  assert.deepEqual(fitDialogBody(parts, { rows: 60, width: 80, otherRows: 15 }), all);
});

test("fitDialogBody: a long detail is cut from the end, the marker names the served URL, links and answers stay", () => {
  const { parts } = ownerDialogParts(spec(), null, false);
  const out = fitDialogBody(parts, { rows: 30, width: 80, otherRows: 15 });
  assert.ok(out.length <= 15, `body ${out.length} rows`);
  assert.ok(out.includes("  summary line 1"));
  assert.ok(!out.includes("  summary line 60"));
  const marker = out.find((l) => l.startsWith("… "));
  assert.match(marker ?? "", /^… \d+ more lines, full plan: http:\/\/127\.0\.0\.1:9\/p\/demo$/);
  assert.ok(out.some((l) => l.includes("Plan page:")));
  assert.ok(out.at(-1)?.includes("builders start"));
  // the hidden count adds up: shown detail lines + hidden = all
  const shown = out.filter((l) => /^ {2}summary line \d+$/.test(l)).length;
  assert.equal(shown + Number(/\d+/.exec(marker!)![0]), 60);
});

test("fitDialogBody: without links the marker has no address; with a path link it names the path", () => {
  const noLink = ownerDialogParts(spec({ links: undefined }), null, false).parts;
  const out = fitDialogBody(noLink, { rows: 30, width: 80, otherRows: 15 });
  assert.ok(out.some((l) => /^… \d+ more lines$/.test(l)));
  const path = ownerDialogParts(spec({ links: [{ label: "Plan page", path: "/tmp/p.html", text: "x", kind: "page" }] }), null, false).parts;
  assert.ok(fitDialogBody(path, { rows: 30, width: 80, otherRows: 15 }).some((l) => l.endsWith("full plan: /tmp/p.html")));
});

test("fitDialogBody: a long single wrapped line is cut to the rows that fit", () => {
  const parts: DialogParts = { summary: [], facts: [], links: [], detail: ["", `  ${"word ".repeat(200)}`], answers: [] };
  const out = fitDialogBody(parts, { rows: 20, width: 40, otherRows: 15 });
  assert.ok(out.length <= 5);
  assert.match(out.at(-1)!, /^… \d+ more lines$/);
});

test("fitDialogBody: the summary is cut after the detail", () => {
  const parts: DialogParts = { summary: Array.from({ length: 30 }, (_, i) => `s${i}`), facts: [], links: [], detail: ["", "  d1"], answers: ["", "ANS"] };
  const out = fitDialogBody(parts, { rows: 20, width: 80, otherRows: 15 });
  assert.ok(!out.includes("  d1"));
  assert.ok(out.includes("s0") && !out.includes("s29"));
  assert.equal(out.at(-1), "ANS");
});

test("fitDialogBody: a tiny pane shrinks the body to the marker, then to nothing", () => {
  const { parts } = ownerDialogParts(spec(), null, false);
  const one = fitDialogBody(parts, { rows: 17, width: 80, otherRows: 15 });
  assert.equal(one.length, 2 - 1);
  assert.match(one[0], /^… \d+ more lines/);
  assert.deepEqual(fitDialogBody(parts, { rows: 10, width: 80, otherRows: 15 }), []);
});

test("the selector at 30 rows x 80 columns: every option, the hint and the bottom border stay inside the pane", async () => {
  let comp: { render(w: number): readonly string[] } | undefined;
  const tui = { requestRender: () => undefined, terminal: { rows: 30, columns: 80 } };
  const ui = {
    theme,
    custom: (factory: (...a: unknown[]) => never) => new Promise(() => { comp = factory(tui, theme, {}, () => undefined) as never; }),
  } as never;
  void shapedSelect(ui, "tui", spec(), CHOICES, { style: { theme, links: false } });
  const lines = comp!.render(80);
  assert.ok(lines.length <= 30 - FOOTER_RESERVE, `${lines.length} rows`);
  const text = lines.map(strip).join("\n");
  for (const c of CHOICES) assert.ok(text.includes(c), c);
  assert.match(text, /navigate/);
  assert.match(text, /more lines, full plan: http:\/\/127\.0\.0\.1:9\/p\/demo/);
  assert.match(lines.at(-1)!, /─/);
  assert.ok(lines.every((l) => visibleWidth(l) <= 80));
  // a resize refits: a taller pane shows more, a shorter one fewer rows
  tui.terminal.rows = 60;
  const tall = comp!.render(80).length;
  tui.terminal.rows = 20;
  const short = comp!.render(80).length;
  assert.ok(tall > lines.length && short < lines.length, `${short} < ${lines.length} < ${tall}`);
  assert.ok(short <= 20 - FOOTER_RESERVE);
});

test("the selector with a short body draws exactly what Pi's selector draws without the fit", async () => {
  const mk = (rows: number | undefined) => {
    let comp: { render(w: number): readonly string[] } | undefined;
    const tui = { requestRender: () => undefined, ...(rows ? { terminal: { rows } } : {}) };
    const ui = { theme, custom: (factory: (...a: unknown[]) => never) => new Promise(() => { comp = factory(tui, theme, {}, () => undefined) as never; }) } as never;
    void shapedSelect(ui, "tui", spec({ detail: ["a dim line"] }), CHOICES, { style: { theme, links: false } });
    return comp!.render(80);
  };
  assert.deepEqual(mk(50), mk(undefined));
});
