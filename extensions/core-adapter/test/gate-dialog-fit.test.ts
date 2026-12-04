// The gate's owner dialog in the TUI is drawn through the fitting selector: a long command in a short pane keeps its three options; the
// answers, their order and the abort behaviour are those of the plain select.
import { test } from "node:test";
import assert from "node:assert/strict";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { askOwner, DIALOG_OPTIONS } from "../gatedialog.ts";
import type { OwnerAsk } from "../gatedialog.ts";

initTheme("dark");
const theme = { fg: (_t: string, s: string) => s };
const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");
const ask: OwnerAsk = { tool: "bash", payload: Array.from({ length: 12 }, (_, i) => `echo line-${i + 1}`).join("\n"), cwd: "/work", cause: "danger-x: reason" };

function tuiUi(rows: number, pick: (c: { handleInput(k: string): void }) => void) {
  const seen: { text: string; lines: number }[] = [];
  const ui = {
    theme,
    select: async () => { throw new Error("select must not be called in the TUI"); },
    input: async () => "why",
    notify: () => undefined,
    custom: (factory: (...a: unknown[]) => never) =>
      new Promise((resolve) => {
        const comp = factory({ requestRender: () => undefined, terminal: { rows, columns: 80 } }, theme, {}, resolve) as never as { render(w: number): readonly string[]; handleInput(k: string): void };
        const lines = comp.render(80);
        seen.push({ text: lines.map(strip).join("\n"), lines: lines.length });
        pick(comp);
      }),
  };
  return { ui: ui as never, seen };
}

test("a 12-line command in a 24-row pane keeps the three options and the hint, and the marker is there", async () => {
  const { ui, seen } = tuiUi(24, (c) => c.handleInput("\r"));
  const r = await askOwner(ask, { ui, mode: "tui" });
  assert.deepEqual(r, { allow: true, how: "once", notes: [] });
  assert.ok(seen[0].lines <= 24 - 5, `${seen[0].lines} rows`);
  for (const o of DIALOG_OPTIONS) assert.ok(seen[0].text.includes(o), o);
  assert.match(seen[0].text, /navigate/);
  assert.match(seen[0].text, /… \d+ earlier lines/);
  assert.match(seen[0].text, /pi-foreman: bash asks/);
});

test("in a tall pane the whole command shows, and down-down-enter picks the third option in order", async () => {
  const { ui, seen } = tuiUi(80, (c) => { c.handleInput("\x1b[B"); c.handleInput("\x1b[B"); c.handleInput("\r"); });
  const r = await askOwner(ask, { ui, mode: "tui" });
  assert.equal(r.allow, false);
  assert.equal((r as { how: string }).how, "stop");
  assert.match(seen[0].text, /echo line-12/);
  assert.doesNotMatch(seen[0].text, /more lines/);
});

test("escape is a dismissal; rpc keeps the plain select", async () => {
  const { ui } = tuiUi(40, (c) => c.handleInput("\x1b"));
  assert.equal((await askOwner(ask, { ui, mode: "tui" }) as { how: string }).how, "dismissed");
  let titled = "";
  const plain = { select: async (t: string) => ((titled = t), "allow once"), input: async () => "", notify: () => undefined, theme, custom: () => { throw new Error("no custom in rpc"); } } as never;
  assert.equal((await askOwner(ask, { ui: plain, mode: "rpc" })).allow, true);
  assert.match(titled, /^pi-foreman: bash asks\ncause: danger-x: reason\ncwd: \/work\n\necho line-1/);
});

test("a 12-line command in 30 rows with a child and a classifier keeps its last line; the marker names a file holding the whole command", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-fit-"));
  const payload = [...Array.from({ length: 11 }, (_, i) => `echo safe-${i}`), "rm -rf /tmp/DANGER-TAIL"].join("\n");
  const a: OwnerAsk = { tool: "bash", payload, cwd: "/work", cause: "danger-x: reason", classifierReason: "the judge doubts it", child: { role: "builder", run: "r1" } };
  const { ui, seen } = tuiUi(30, (c) => c.handleInput("\r"));
  await askOwner(a, { ui, mode: "tui", stateDir: dir });
  const text = seen[0].text;
  assert.ok(seen[0].lines <= 25, `${seen[0].lines} rows`);
  assert.match(text, /rm -rf \/tmp\/DANGER-TAIL/);
  for (const o of DIALOG_OPTIONS) assert.ok(text.includes(o), o);
  const m = /earlier lines, full command:\s*(\/\S*?gate-ask-\d+\.txt)/.exec(text.replace(/\s*\n\s*/g, ""));
  assert.ok(m, JSON.stringify(text));
  assert.equal(fs.readFileSync(m![1], "utf8"), payload);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a short command is drawn whole, with no marker and no trace file", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-fit-"));
  const { ui, seen } = tuiUi(60, (c) => c.handleInput("\r"));
  await askOwner({ ...ask, payload: "ls -la" }, { ui, mode: "tui", stateDir: dir });
  assert.match(seen[0].text, /ls -la/);
  assert.doesNotMatch(seen[0].text, /…/);
  assert.deepEqual(fs.readdirSync(dir), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("tiny panes (8, 10-14, 16 rows): the last command line and the marker naming the file show, and so do all three options", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  for (const rows of [8, 10, 11, 12, 13, 14, 16]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-fit-"));
    const payload = [...Array.from({ length: 11 }, (_, i) => `echo safe-${i}`), "rm -rf /tmp/DANGER-TAIL"].join("\n");
    const { ui, seen } = tuiUi(rows, (c) => c.handleInput("\r"));
    await askOwner({ ...ask, payload }, { ui, mode: "tui", stateDir: dir });
    const text = seen[0].text;
    assert.match(text, /rm -rf \/tmp\/DANGER-TAIL/, `rows ${rows}: ${text}`);
    assert.match(text.replace(/\s*\n\s*/g, ""), /earlier lines, full command:\s*\/\S*gate-ask-1\.txt/, `rows ${rows}`);
    for (const o of DIALOG_OPTIONS) assert.ok(text.includes(o), `rows ${rows}: ${o}`);
    assert.equal(fs.readFileSync(path.join(dir, "gate-ask-1.txt"), "utf8"), payload);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("two asks on one state dir get different trace files", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-fit-"));
  const mk = (tag: string) => ({ ...ask, payload: Array.from({ length: 12 }, (_, i) => `echo ${tag}-${i}`).join("\n") });
  // both asks pick their path before either writes
  const a = tuiUi(14, () => undefined);
  const b = tuiUi(14, () => undefined);
  void askOwner(mk("A"), { ui: a.ui, mode: "tui", stateDir: dir });
  void askOwner(mk("B"), { ui: b.ui, mode: "tui", stateDir: dir });
  // poll (bounded) until both dialogs rendered and wrote their files
  for (let i = 0; i < 400 && (a.seen.length < 1 || b.seen.length < 1 || fs.readdirSync(dir).length < 2); i++) await new Promise((r) => setTimeout(r, 25));
  const files = fs.readdirSync(dir).sort();
  assert.equal(files.length, 2, files.join());
  assert.notEqual(fs.readFileSync(path.join(dir, files[0]), "utf8"), fs.readFileSync(path.join(dir, files[1]), "utf8"));
  assert.match(b.seen[0].text.replace(/\s*\n\s*/g, ""), /gate-ask-2\.txt/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a command ending in newlines or a blank line keeps its last real line in tiny panes", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  for (const suffix of ["\n", "\n\n\n", "\n   "]) {
    for (const rows of [10, 12, 16]) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-fit-"));
      const payload = [...Array.from({ length: 11 }, (_, i) => `echo safe-${i}`), "rm -rf /tmp/DANGER-TAIL"].join("\n") + suffix;
      const { ui, seen } = tuiUi(rows, (c) => c.handleInput("\r"));
      await askOwner({ ...ask, payload }, { ui, mode: "tui", stateDir: dir });
      const text = seen[0].text;
      const tag = `rows ${rows} suffix ${JSON.stringify(suffix)}: ${text}`;
      assert.match(text, /rm -rf \/tmp\/DANGER-TAIL/, tag);
      assert.match(text.replace(/\s*\n\s*/g, ""), /earlier lines, full command:\s*\/\S*gate-ask-1\.txt/, tag);
      for (const o of DIALOG_OPTIONS) assert.ok(text.includes(o), tag);
      assert.equal(fs.readFileSync(path.join(dir, "gate-ask-1.txt"), "utf8"), payload);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("commandDisplay trims a huge run of blank lines in linear time and keeps the last line", async () => {
  const { commandDisplay } = await import("../gatedialog.ts");
  const a = "echo start\n" + "\n \n".repeat(50000) + "ls";
  let t = Date.now();
  const ra = commandDisplay(a);
  assert.ok(Date.now() - t < 1000);
  assert.ok(ra.text.split("\n").at(-1) === "ls");
  const b = "echo start\n" + "\n".repeat(50000) + "rm -rf /tmp/X\n";
  t = Date.now();
  const rb = commandDisplay(b);
  assert.ok(Date.now() - t < 1000);
  assert.ok(rb.text.split("\n").at(-1) === "rm -rf /tmp/X");
});

test("every pane height 1..40 at widths 40, 80, 100: the real end of the command, all options and a marker naming the trace file", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const safe = (n: number): string[] => Array.from({ length: n }, (_, i) => `echo safe-${i}`);
  const cases: Record<string, { payload: string; end: string }> = {
    oneLine: { payload: "rm -rf /tmp/DANGER-TAIL", end: "DANGER-TAIL" },
    lines40: { payload: [...safe(39), "rm -rf /tmp/DANGER-TAIL"].join("\n"), end: "DANGER-TAIL" },
    oneLong: { payload: "x".repeat(5000) + " rm -rf /tmp/DANGER-TAIL", end: "DANGER-TAIL" },
    longInShort: { payload: [...safe(5), "y".repeat(400), ...safe(3), "rm -rf /tmp/DANGER-TAIL"].join("\n"), end: "DANGER-TAIL" },
  };
  for (const [name, c] of Object.entries(cases)) {
    for (const width of [40, 80, 100]) {
      for (let rows = 1; rows <= 40; rows++) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-fit-"));
        let out: string[] = [];
        const ui = {
          theme,
          select: async () => { throw new Error("select must not be called"); },
          input: async () => "",
          notify: () => undefined,
          custom: (factory: (...a: unknown[]) => never) =>
            new Promise((resolve) => {
              const comp = factory({ requestRender: () => undefined, terminal: { rows, columns: width } }, theme, {}, resolve) as never as { render(w: number): readonly string[]; handleInput(k: string): void };
              out = comp.render(width).map(strip);
              comp.handleInput("\x1b");
            }),
        };
        await askOwner({ ...ask, payload: c.payload }, { ui: ui as never, mode: "tui", stateDir: dir });
        const text = out.join("\n");
        const flat = text.replace(/\s*\n\s*/g, "");
        const tag = `${name} w${width} h${rows}`;
        assert.ok(text.includes(c.end), `${tag}: the end of the command is hidden:\n${text}`);
        for (const o of DIALOG_OPTIONS) assert.ok(text.includes(o) || flat.includes(o), `${tag}: ${o}`);
        const hidden = /earlier lines|characters omitted|lines omitted/.test(flat) || !flat.includes("echo safe-0") && name !== "oneLine" && name !== "oneLong";
        if (hidden) assert.match(flat, /gate-ask-\d+\.txt/, `${tag}: no trace file named:\n${text}`);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }
});

test("a command whose real last line looks like the trace note stays the last command row", async () => {
  const lastLine = "... [the full text is in /x]; rm -rf /tmp/DANGER-TAIL";
  const payload = [...Array.from({ length: 14 }, (_, i) => `echo row-${i}`), lastLine].join("\n");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-fit-"));
  for (const width of [40, 80, 100]) {
    for (let rows = 1; rows <= 40; rows++) {
      let out: string[] = [];
      const ui = {
        theme,
        select: async () => { throw new Error("select must not be called"); },
        input: async () => "",
        notify: () => undefined,
        custom: (factory: (...a: unknown[]) => never) =>
          new Promise((resolve) => {
            const comp = factory({ requestRender: () => undefined, terminal: { rows, columns: width } }, theme, {}, resolve) as never as { render(w: number): readonly string[]; handleInput(k: string): void };
            out = comp.render(width).map(strip);
            comp.handleInput("\x1b");
          }),
      };
      await askOwner({ ...ask, payload }, { ui: ui as never, mode: "tui", stateDir: dir });
      const flat = out.join("\n").replace(/\s*\n\s*/g, "");
      const tag = `w${width} h${rows}:\n${out.join("\n")}`;
      if (!DIALOG_OPTIONS.every((o) => flat.includes(o))) continue;
      // a wrapped last line may lose its head rows (the fit keeps the end), never its end
      const at = flat.indexOf("/tmp/DANGER-TAIL");
      assert.ok(at >= 0, `the end of the last line is hidden ${tag}`);
      if (width >= 80) assert.ok(flat.includes(lastLine), `the last line is cut ${tag}`);
      assert.ok(!/echo row-\d+/.test(flat.slice(at)), `a command row follows the last line ${tag}`);
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
});
