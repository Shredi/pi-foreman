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

test("fitDialogBody: a long detail is cut from the end; the marker is a plain count, the link block and the answers stay", () => {
  const { parts } = ownerDialogParts(spec(), null, false);
  const out = fitDialogBody(parts, { rows: 30, width: 80, otherRows: 15 });
  assert.ok(out.length <= 15, `body ${out.length} rows`);
  assert.ok(out.includes("  summary line 1"));
  assert.ok(!out.includes("  summary line 60"));
  const marker = out.find((l) => l.startsWith("… "));
  assert.match(marker ?? "", /^… \d+ more lines$/);
  // the link block stays on screen and the URL is drawn once (the marker does not repeat it)
  assert.ok(out.includes("  Plan page:"));
  assert.equal(out.filter((l) => l.includes("http://127.0.0.1:9/p/demo")).length, 1);
  assert.ok(out.at(-1)?.includes("builders start"));
  // the hidden count adds up: shown detail lines + hidden = all
  const shown = out.filter((l) => /^ {2}summary line \d+$/.test(l)).length;
  assert.equal(shown + Number(/\d+/.exec(marker!)![0]), 60);
});

test("fitDialogBody: without links the marker has no address; a path link block stays on screen", () => {
  const noLink = ownerDialogParts(spec({ links: undefined }), null, false).parts;
  const out = fitDialogBody(noLink, { rows: 30, width: 80, otherRows: 15 });
  assert.ok(out.some((l) => /^… \d+ more lines$/.test(l)));
  const path = ownerDialogParts(spec({ links: [{ label: "Plan page", path: "/tmp/p.html", text: "x", kind: "page" }] }), null, false).parts;
  const pathOut = fitDialogBody(path, { rows: 30, width: 80, otherRows: 15 });
  assert.ok(pathOut.some((l) => l.endsWith("/tmp/p.html")));
  assert.ok(pathOut.some((l) => /^… \d+ more lines$/.test(l)));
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

test("fitDialogBody: a tiny pane shrinks the body to the link block and the marker, which are never dropped", () => {
  const { parts } = ownerDialogParts(spec(), null, false);
  // the floor: the link block without its leading blank line, then the marker
  const one = fitDialogBody(parts, { rows: 17, width: 80, otherRows: 15 });
  assert.deepEqual(one.slice(0, 2), ["  Plan page:", "  http://127.0.0.1:9/p/demo"]);
  assert.equal(one.length, 3);
  assert.match(one[2], /^… \d+ more lines$/);
  const tiny = fitDialogBody(parts, { rows: 10, width: 80, otherRows: 15 });
  assert.deepEqual(tiny, one);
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
  assert.match(text, /Plan page:/);
  assert.match(text, /… \d+ more lines/);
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

test("fitDialogBody: the marker counts source lines, not wrapped rows", () => {
  const parts: DialogParts = { summary: [], facts: [], links: [], detail: Array.from({ length: 40 }, (_, i) => `  ${"x".repeat(60)} ${i}`), answers: [] };
  const out = fitDialogBody(parts, { rows: 25, width: 40, otherRows: 15 });
  const marker = out.find((l) => l.startsWith("… "))!;
  const hidden = Number(/\d+/.exec(marker)![0]);
  const shownFull = out.filter((l) => /^ {2}x{37}/.test(l) || l.startsWith("x")).length;
  assert.ok(hidden >= 30 && hidden <= 40, marker);
  assert.ok(shownFull > 0 && hidden + Math.ceil(shownFull / 2) <= 40 + 1, `${hidden} hidden, ${shownFull} shown rows`);
});

test("fitDialogBody: a tail is cut last and from its head; the marker names the full-text file", () => {
  const tail = ["", ...Array.from({ length: 12 }, (_, i) => `cmd ${i + 1}`)];
  let wrote = 0;
  const parts: DialogParts = { summary: ["head a", "head b"], facts: [], links: [], detail: ["d1", "d2", "d3"], tail, tailFile: { path: "/tmp/full.txt", write: () => (wrote++, true) }, answers: [], what: "full command" };
  const out = fitDialogBody(parts, { rows: 20, width: 80, otherRows: 12 });
  assert.equal(out.at(-1), "cmd 12");
  assert.ok(!out.includes("cmd 1"));
  assert.ok(out.length <= 8, `${out.length}`);
  assert.ok(out.includes("… 7 earlier lines, full command: /tmp/full.txt") || out.some((l) => /^… \d+ earlier lines, full command: \/tmp\/full\.txt$/.test(l)), out.join("|"));
  assert.ok(wrote >= 1);
  // no file: the marker says so
  const bare: DialogParts = { ...parts, tailFile: undefined };
  assert.ok(fitDialogBody(bare, { rows: 20, width: 80, otherRows: 12 }).some((l) => /earlier lines \(the text is cut, no file/.test(l)));
  // a tail that fits, with only the head cut: no file is written
  wrote = 0;
  const small: DialogParts = { ...parts, tail: ["", "cmd"], detail: Array.from({ length: 30 }, (_, i) => `d${i}`) };
  const o2 = fitDialogBody(small, { rows: 20, width: 80, otherRows: 12 });
  assert.equal(o2.at(-1), "cmd");
  assert.ok(o2.some((l) => /^… \d+ more lines/.test(l)));
  assert.equal(wrote, 0);
});

test("the fit is live: a long body in a short pane is cut by the selector (fails if the description is not found)", async () => {
    const ui = {
    theme,
    custom: (factory: (...a: unknown[]) => never) =>
      new Promise((resolve) => {
        const comp = factory({ requestRender: () => undefined, terminal: { rows: 25, columns: 80 } }, theme, {}, resolve) as never as { render(w: number): readonly string[] };
        const lines = comp.render(80);
        assert.ok(lines.length <= 25 - 5, `${lines.length} rows`);
        assert.ok(lines.some((l) => /more lines/.test(strip(l))));
        resolve("approve");
      }),
  } as never;
  assert.equal(await shapedSelect(ui, "tui", spec(), CHOICES), "approve");
});
