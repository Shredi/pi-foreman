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
