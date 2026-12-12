// Calm view (calmview.ts): off draws exactly as Pi does, on folds wait notes, wake notices (kinds only) and write/edit rows to one line,
// the never-fold list holds, the model context is untouched (only session_start and renderers are hooked), and the switch persists per session.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import ts from "typescript";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as calmview from "../calmview.ts";
import * as core from "../calmview-core.ts";

type Fn = (...args: unknown[]) => unknown;
const theme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t };
const msgOpts = (expanded: boolean) => ({ expanded, outputPad: 1, keyText: () => "", keyHint: () => "" });
const textOf = (c: unknown): string => ((c as { render(w: number): string[] }).render(200)).map((l) => l.trimEnd()).join("\n");

/** A Pi stand-in: records what the module registers, the entries it appends and the bus events it emits. */
function fakePi(opts: { flag?: boolean } = {}) {
  const hooks = new Map<string, Fn[]>();
  const msgRenderers = new Map<string, Fn>();
  const toolResolvers: Fn[] = [];
  const flags: string[] = [];
  const entries: { type: string; data: unknown }[] = [];
  const emitted: { channel: string; data: unknown }[] = [];
  const pi = {
    registerFlag(name: string) {
      flags.push(name);
    },
    getFlag: (name: string) => (name === "calm" ? opts.flag === true : undefined),
    on(event: string, h: Fn) {
      hooks.set(event, [...(hooks.get(event) ?? []), h]);
    },
    registerMessageRenderer(t: string, r: Fn) {
      msgRenderers.set(t, r);
    },
    registerToolRenderer(r: Fn) {
      toolResolvers.push(r);
    },
    appendEntry(type: string, data: unknown) {
      entries.push({ type, data });
    },
    events: {
      emit(channel: string, data: unknown) {
        emitted.push({ channel, data });
      },
      on: () => () => undefined,
    },
  };
  return { pi: pi as unknown as ExtensionAPI, hooks, msgRenderers, toolResolvers, flags, entries, emitted };
}

/** A session start with a branch of entries; returns the module handle. */
async function started(branch: unknown[] = [], flag = false) {
  const f = fakePi({ flag });
  const cv = calmview.register(f.pi);
  const ctx = { sessionManager: { getBranch: () => branch } };
  for (const h of f.hooks.get("session_start") ?? []) await h({ type: "session_start", reason: "startup" }, ctx);
  return { ...f, cv };
}

/** Built-in write/edit renderers as Pi has them: a call row and a result row, each a Text. */
const builtIn = {
  renderShell: "default" as const,
  renderCall: (args: { path?: string }) => new Text(`CALL ${args.path ?? ""}`, 0, 0),
  renderResult: () => new Text("RESULT", 0, 0),
};

function resolverFor(f: ReturnType<typeof fakePi>) {
  const r = f.toolResolvers[0]!;
  return (name: string, inner: unknown = builtIn) => r(name, () => inner);
}

const ctxRow = (expanded = false, isError = false) => ({ expanded, isError });

function deepFreeze<T>(v: T): T {
  if (v && typeof v === "object") {
    for (const k of Object.keys(v as object)) deepFreeze((v as Record<string, unknown>)[k]);
    Object.freeze(v);
  }
  return v;
}

const CORE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

test("off: the resolver returns the same renderers for every tool, and the message renderers draw Pi's box", async () => {
  const f = await started([], false);
  const resolve = resolverFor(f);
  for (const name of ["bash", "intercom", "foreman_wait"]) {
    const inner = { ...builtIn };
    assert.equal(f.toolResolvers[0]!(name, () => inner), inner, `${name} keeps Pi's object`);
  }
  // write and edit are wrapped by design: the wrapper keeps the inner shell and its other fields
  assert.equal((resolve("write") as { renderShell: string }).renderShell, "default");
  for (const t of core.FOLD_MESSAGES) {
    const r = f.msgRenderers.get(t)!;
    assert.equal(r({ customType: t, content: "x", display: true, details: { kinds: ["timer"] } } as never, msgOpts(false), theme as never), undefined, t);
  }
  // off: write renders what the built-in renders
  const row = resolve("write") as { renderCall: Fn; renderResult: Fn };
  assert.equal(textOf(row.renderCall({ path: "a.ts" }, theme, ctxRow())), "CALL a.ts");
  assert.equal(textOf(row.renderResult({}, {}, theme, ctxRow())), "RESULT");
});

test("off: a wrapper omits a function the inner renderer lacks", async () => {
  const f = await started([], false);
  const row = resolverFor(f)("edit", { renderShell: "default", renderCall: builtIn.renderCall }) as Record<string, unknown>;
  assert.equal("renderResult" in row, false);
  assert.equal(typeof row.renderCall, "function");
});

test("on: each folded message type draws one dim line; expanded draws Pi's box", async () => {
  const f = await started([], false);
  f.cv.command("on", { ui: { notify() {}, getToolsExpanded: () => false, setToolsExpanded() {} } } as never);
  const wait = f.msgRenderers.get("foreman_wait_note")!({ customType: "foreman_wait_note", content: "wait done\nmore", display: true } as never, msgOpts(false), theme as never) as { render(w: number): string[] };
  assert.deepEqual(wait.render(120), ["▸ wait · wait done"]);
  const wake = f.msgRenderers.get("foreman_wake")!({ customType: "foreman_wake", content: "timer 3 fired\nlong text", display: true, details: { kinds: ["timer"] } } as never, msgOpts(false), theme as never) as { render(w: number): string[] };
  assert.deepEqual(wake.render(120), ["▸ wake · timer 3 fired"]);
  // the line is clipped to the width it is drawn in
  assert.equal(visibleWidth(wake.render(10)[0]!) <= 10, true);
  assert.equal(f.msgRenderers.get("foreman_wait_note")!({ customType: "foreman_wait_note", content: "x", display: true } as never, msgOpts(true), theme as never), undefined);
});

test("on: write and edit rows draw one line; expanded or failed rows draw the built-in rows", async () => {
  const f = await started([], false);
  f.cv.command("on", { ui: { notify() {}, getToolsExpanded: () => false, setToolsExpanded() {} } } as never);
  const resolve = resolverFor(f);
  for (const name of ["write", "edit"]) {
    const row = resolve(name) as { renderCall: Fn; renderResult: Fn };
    assert.deepEqual((row.renderCall({ path: "src/a.ts" }, theme, ctxRow()) as { render(w: number): string[] }).render(120), [`· ${name} src/a.ts`]);
    assert.equal(textOf(row.renderResult({}, {}, theme, ctxRow())).trim(), "");
    assert.equal(textOf(row.renderCall({ path: "src/a.ts" }, theme, ctxRow(true))), "CALL src/a.ts", "expanded delegates");
    assert.equal(textOf(row.renderResult({}, {}, theme, ctxRow(false, true))), "RESULT", "failed result delegates");
    assert.equal(textOf(row.renderCall({ path: "src/a.ts" }, theme, ctxRow(false, true))), "CALL src/a.ts", "failed call delegates");
  }
});

test("never-fold: every listed tool and message renders as off while calm view is on", async () => {
  const f = await started([], false);
  f.cv.command("on", { ui: { notify() {}, getToolsExpanded: () => false, setToolsExpanded() {} } } as never);
  const resolve = resolverFor(f);
  for (const name of core.NEVER_FOLD_TOOLS) {
    const inner = { ...builtIn };
    assert.equal(f.toolResolvers[0]!(name, () => inner), inner, name);
  }
  for (const t of core.NEVER_FOLD_MESSAGES) {
    const r = f.msgRenderers.get(t);
    if (!r) continue; // only the message types with a renderer are checked here; the rest keep Pi's default by construction
    assert.equal(r({ customType: t, content: "x", display: true } as never, msgOpts(false), theme as never), undefined, t);
  }
  // wake forms that must not fold, while on
  const wake = f.msgRenderers.get("foreman_wake")!;
  for (const details of [{ kinds: ["ci"] }, { kinds: ["pressure"] }, { kinds: ["session_open"] }, { kinds: ["script"] }, { kinds: ["timer", "ci"] }, { lost: [] }, {}]) {
    assert.equal(wake({ customType: "foreman_wake", content: "x", display: true, details } as never, msgOpts(false), theme as never), undefined, JSON.stringify(details));
  }
  assert.equal(resolve("write") !== undefined, true);
});

test("lists are disjoint and the completeness scan finds exactly the listed message types", () => {
  const fold = new Set(core.FOLD_MESSAGES);
  for (const t of core.NEVER_FOLD_MESSAGES) assert.equal(fold.has(t), false, `${t} is on both lists`);
  for (const t of core.NEVER_FOLD_TOOLS) assert.equal(core.FOLD_TOOLS.includes(t), false, `${t} is a fold tool`);

  // Every non-test .ts of core-adapter: string consts by name, then each object literal with a customType and `display: true`.
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === "test" || e.name === "node_modules") continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".ts")) files.push(p);
    }
  };
  walk(CORE_DIR);
  const consts = new Map<string, string>();
  const literals: { file: string; line: number; customType: ts.Expression }[] = [];
  for (const file of files) {
    const sf = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.ES2023, true);
    for (const st of sf.statements) {
      if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          const init = d.initializer;
          if (ts.isIdentifier(d.name) && init && ts.isStringLiteral(init)) consts.set(d.name.text, init.text);
        }
      }
    }
    const visit = (n: ts.Node): void => {
      if (ts.isObjectLiteralExpression(n)) {
        const props = n.properties.filter(ts.isPropertyAssignment);
        const ct = props.find((p) => ts.isIdentifier(p.name) && p.name.text === "customType");
        const disp = props.find((p) => ts.isIdentifier(p.name) && p.name.text === "display");
        if (ct && disp && disp.initializer.getText(sf).startsWith("true")) {
          literals.push({ file, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, customType: ct.initializer });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  const found = new Set<string>();
  for (const l of literals) {
    const e = l.customType;
    const value = ts.isStringLiteral(e) ? e.text : ts.isIdentifier(e) ? consts.get(e.text) : undefined;
    assert.notEqual(value, undefined, `unresolved customType at ${path.basename(l.file)}:${l.line}`);
    found.add(value!);
  }
  const listed = new Set([...core.FOLD_MESSAGES, ...core.NEVER_FOLD_MESSAGES]);
  for (const t of found) assert.equal(listed.has(t), true, `${t} is in neither list (a display message in core-adapter)`);
  for (const t of listed) assert.equal(found.has(t), true, `${t} is listed but no display message of that type exists`);
});

test("switch: the last valid entry of the branch wins; the start option applies only without an entry", async () => {
  const branch = [
    { type: "custom", customType: core.CALM_ENTRY, data: { on: true } },
    { type: "message", customType: "other", data: { on: false } },
    { type: "custom", customType: core.CALM_ENTRY, data: { on: false } },
    { type: "custom", customType: core.CALM_ENTRY, data: { on: "yes" } },
  ];
  const a = await started(branch, true);
  assert.deepEqual(a.emitted, [{ channel: "intercom:calm-view", data: { on: false } }], "restored last valid entry, not the flag");
  const b = await started([], true);
  assert.deepEqual(b.emitted, [{ channel: "intercom:calm-view", data: { on: true } }], "flag with no entry");
  const c = await started([], false);
  assert.deepEqual(c.emitted, [{ channel: "intercom:calm-view", data: { on: false } }], "off by default");
  // the flag is registered
  assert.deepEqual(c.flags, ["calm"]);
});

test("switch: /foreman calm on|off|status persists, emits and redraws every row", async () => {
  const f = await started([], false);
  const calls: boolean[] = [];
  const notes: string[] = [];
  let expanded = false;
  const ui = {
    notify: (m: string) => notes.push(m),
    getToolsExpanded: () => expanded,
    setToolsExpanded: (x: boolean) => {
      calls.push(x);
      expanded = x;
    },
  };
  f.cv.command("status", { ui } as never);
  assert.match(notes.at(-1)!, /off/);
  f.cv.command("on", { ui } as never);
  assert.deepEqual(calls, [true, false], "flip and flip back around the current expansion");
  assert.deepEqual(f.entries.at(-1), { type: core.CALM_ENTRY, data: { on: true } });
  assert.deepEqual(f.emitted.at(-1), { channel: "intercom:calm-view", data: { on: true } });
  f.cv.command("status", { ui } as never);
  assert.match(notes.at(-1)!, /on/);
  f.cv.command("sideways", { ui } as never);
  assert.match(notes.at(-1)!, /Usage/);
  assert.equal(f.entries.length, 1, "a bad argument persists nothing");
});

test("prompt cache and thinking: only session_start is hooked, renderers do not mutate their inputs, no markdown or thinking calls", async () => {
  const f = await started([], true);
  assert.deepEqual([...f.hooks.keys()], ["session_start"], "no context, system, tool_result or before_agent_start hook");
  assert.equal(f.toolResolvers.length, 1);
  assert.deepEqual([...f.msgRenderers.keys()].sort(), [...core.FOLD_MESSAGES].sort());
  const src = fs.readFileSync(path.join(CORE_DIR, "calmview.ts"), "utf8");
  for (const word of ["registerMarkdownTransformer", "setHiddenThinkingLabel", "sendMessage", "appendUsage"]) {
    assert.equal(src.includes(word), false, `${word} is not used by calm view`);
  }
  f.cv.command("on", { ui: { notify() {}, getToolsExpanded: () => false, setToolsExpanded() {} } } as never);
  const msg = deepFreeze({ customType: "foreman_wake", content: "timer 1 fired", display: true, details: { kinds: ["timer"], ids: ["1"] } });
  f.msgRenderers.get("foreman_wake")!(msg as never, msgOpts(false), theme as never);
  const args = deepFreeze({ path: "a.ts", edits: [{ oldText: "a", newText: "b" }] });
  const row = resolverFor(f)("edit") as { renderCall: Fn; renderResult: Fn };
  row.renderCall(args, theme, ctxRow());
  row.renderResult(deepFreeze({ content: [{ type: "text", text: "ok" }], details: {} }), { expanded: false, isPartial: false }, theme, ctxRow());
});

test("foreman_wake: only the kinds timer, file, pid and child fold, and every kind of a non-empty list must be one of them", () => {
  const folds = (details: unknown) => core.foldsMessage("foreman_wake", details);
  assert.equal(folds({ kinds: ["timer"] }), true);
  assert.equal(folds({ kinds: ["file", "pid", "child"] }), true);
  assert.equal(folds({ kinds: ["timer", "pressure"] }), false, "a mixed list with pressure does not fold");
  assert.equal(folds({ kinds: ["ci"] }), false);
  assert.equal(folds({ kinds: ["session_open"] }), false);
  assert.equal(folds({ kinds: ["script"] }), false);
  assert.equal(folds({ kinds: [] }), false, "an empty list does not fold");
  assert.equal(folds({ lost: [], undelivered: [] }), false, "the lost-wait form does not fold");
  assert.equal(folds({ lost: [] }), false, "the unreadable timer file form does not fold");
  assert.equal(folds(undefined), false);
  assert.equal(core.foldsMessage("pi-foreman-pr", { kinds: ["timer"] }), false, "only allowlisted types fold");
});

test("latestCalm: no valid entry gives null", () => {
  assert.equal(core.latestCalm([]), null);
  assert.equal(core.latestCalm([{ type: "custom", customType: core.CALM_ENTRY, data: null }]), null);
});

test("on: the moved notice types fold to one line and expand to Pi's box", async () => {
  const f = await started([], false);
  f.cv.command("on", { ui: { notify() {}, getToolsExpanded: () => false, setToolsExpanded() {} } } as never);
  for (const t of ["pi-foreman-panel", "pi-foreman-steward", "pi-foreman-review-reminder", "pi-foreman-remote-notice", "pi-foreman-remote-receipt", "pi-foreman-restart", "pi-foreman-ask-answered", "pi-foreman-readonly-state", "pi-foreman-start-note", "foreman_close"]) {
    assert.equal(core.FOLD_MESSAGES.includes(t), true, `${t} folds`);
    assert.equal(core.NEVER_FOLD_MESSAGES.includes(t), false, `${t} is not never-fold`);
    const r = f.msgRenderers.get(t)!;
    const line = r({ customType: t, content: "first\nsecond", display: true } as never, msgOpts(false), theme as never) as { render(w: number): string[] };
    assert.equal(line.render(120)[0]!.startsWith("▸ "), true, t);
    assert.equal(line.render(120)[0]!.endsWith("· first"), true, t);
    assert.equal(r({ customType: t, content: "x", display: true } as never, msgOpts(true), theme as never), undefined, t);
  }
});

test("on: fold then expand never hands the folded component to Pi's real write and edit renderers", async () => {
  const root = path.resolve(CORE_DIR, "..", "..");
  const piDist = path.join(root, "node_modules/@earendil-works/pi-coding-agent/dist");
  const renderers = (await import(pathToFileURL(path.join(piDist, "core/tools/renderers/index.js")).href)) as { writeRenderers: unknown; editRenderers: unknown };
  const th = (await import(pathToFileURL(path.join(piDist, "modes/interactive/theme/theme.js")).href)) as { initTheme(n: string): void };
  th.initTheme("dark");
  const rtheme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t, italic: (t: string) => t };
  const f = await started([], false);
  f.cv.command("on", { ui: { notify() {}, getToolsExpanded: () => false, setToolsExpanded() {} } } as never);
  const cases = [
    ["write", renderers.writeRenderers, { path: "a.ts", content: "x\ny\n" }, { content: [{ type: "text", text: "Successfully wrote to a.ts" }], details: undefined }],
    ["edit", renderers.editRenderers, { path: "a.ts", edits: [{ oldText: "a", newText: "b" }] }, { content: [{ type: "text", text: "ok" }], details: { diff: "-1 a\n+1 b", firstChangedLine: 1 } }],
  ] as const;
  for (const [name, inner, args, result] of cases) {
    const row = f.toolResolvers[0]!(name, () => inner) as { renderCall: Fn; renderResult: Fn };
    const state: Record<string, unknown> = {};
    const ctx = (expanded: boolean, last: unknown) => ({ args, toolCallId: `t-${name}`, invalidate() {}, lastComponent: last, state, cwd: root, executionStarted: true, argsComplete: true, isPartial: false, expanded, showImages: false, isError: false, outputPad: 1, keyText: () => "", keyHint: () => "" });
    const foldedCall = row.renderCall(args, rtheme, ctx(false, undefined));
    const foldedRes = row.renderResult(result, { expanded: false, isPartial: false }, rtheme, ctx(false, undefined));
    // Ctrl+O: Pi passes the components it kept from the last draw, which are the folded ones.
    const call = row.renderCall(args, rtheme, ctx(true, foldedCall)) as { render(w: number): string[] };
    const res = row.renderResult(result, { expanded: true, isPartial: false }, rtheme, ctx(true, foldedRes)) as { render(w: number): string[] };
    assert.notEqual(call, foldedCall, `${name} call is a new component`);
    assert.equal(call.render(80).join("\n").includes("a.ts"), true, `${name} call draws the path`);
    assert.notEqual(res, foldedRes, `${name} result is a new component`);
    res.render(80);
    // A second expanded draw reuses the inner's own previous component.
    const call2 = row.renderCall(args, rtheme, ctx(true, call)) as { render(w: number): string[] };
    assert.equal(call2.render(80).join("\n").includes("a.ts"), true);
  }
});

test("off: the write and edit inner renderers get Pi's lastComponent as Pi passed it, after an inner throw and on a chat rebuild", async () => {
  const f = await started([], false);
  const seen: { lastComponent: unknown; args: unknown }[] = [];
  let throwNext = false;
  const inner = {
    renderShell: "default" as const,
    renderCall: (args: unknown, _t: unknown, ctx: { lastComponent?: unknown }) => {
      seen.push({ lastComponent: ctx.lastComponent, args });
      if (throwNext) {
        throwNext = false;
        throw new Error("inner boom");
      }
      return new Text("CALL", 0, 0);
    },
    renderResult: (_r: unknown, _o: unknown, _t: unknown, ctx: { lastComponent?: unknown }) => {
      seen.push({ lastComponent: ctx.lastComponent, args: undefined });
      return new Text("RESULT", 0, 0);
    },
  };
  const row = f.toolResolvers[0]!("write", () => inner) as { renderCall: Fn; renderResult: Fn };
  const args = { path: "a.ts" };
  const prev = new Text("PREVIOUS", 0, 0);
  row.renderCall(args, theme, { expanded: false, isError: false, toolCallId: "t1", lastComponent: prev });
  assert.equal(seen.at(-1)!.lastComponent, prev, "same lastComponent Pi passed");
  assert.equal(seen.at(-1)!.args, args, "same args");

  throwNext = true;
  const prev2 = new Text("PREVIOUS2", 0, 0);
  assert.throws(() => row.renderCall(args, theme, { expanded: false, isError: false, toolCallId: "t1", lastComponent: prev2 }), /inner boom/);
  row.renderCall(args, theme, { expanded: false, isError: false, toolCallId: "t1", lastComponent: prev2 });
  assert.equal(seen.at(-1)!.lastComponent, prev2, "still the lastComponent Pi passed after an inner throw");

  row.renderResult({}, {}, theme, { expanded: false, isError: false, toolCallId: "t1", lastComponent: prev });
  assert.equal(seen.at(-1)!.lastComponent, prev, "the result gets Pi's lastComponent too");

  row.renderCall(args, theme, { expanded: false, isError: false, toolCallId: "t1", lastComponent: undefined });
  assert.equal(seen.at(-1)!.lastComponent, undefined, "a chat rebuild (Pi passes undefined) reaches the inner as undefined");
});

test("a bare host without the optional pi APIs (registerFlag, renderers, events, entries) still loads, and status answers", () => {
  const notes: { msg: string; level: string }[] = [];
  const cv = calmview.register({} as unknown as ExtensionAPI);
  cv.command("status", { ui: { notify: (msg: string, level: string) => notes.push({ msg, level }) } } as never);
  assert.deepEqual(notes, [{ msg: "pi-foreman calm view: off", level: "info" }]);
});
