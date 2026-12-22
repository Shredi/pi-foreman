import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import { boundLedger } from "../marker.ts";
import { probeSpawner } from "./_probe-memo.ts";
import { world, type World } from "./_r46world.ts";
import { codeReview, FAIL_REPORT, type Adapter } from "./_loopstop.ts";

const body = "# Ledger\n\n- [ ] 1. Complete the work\n";
const header = (tier: string) => `# Ledger\nTier: ${tier}\n\n- [ ] 1. Complete the work\n`;
const tierOf = (w: World) => (w.ceremonyEntries().at(-1)?.data as { tier: string; tierSource: string });
const fileOf = (w: World) => path.join(w.project, ".workflow", "LEDGER-new.md");
const invoke = async (a: Adapter, name: string, input: Record<string, unknown>) =>
  await a.tool(name)!.execute("op", input, undefined, undefined, a.ctx) as { content: { text: string }[]; details: { decision: string } };
const pre = (a: Adapter, toolName: string, input: Record<string, unknown>) =>
  a.fire("tool_call", { toolName, toolCallId: "op", input }) as ReturnType<Adapter["checkCall"]>;
const post = (a: Adapter, toolName: string, input: Record<string, unknown>) =>
  a.fire("tool_result", { toolName, toolCallId: "op", input, details: {}, content: [{ type: "text", text: "ok" }], isError: false }) as Promise<{ content: { text: string }[] } | undefined>;
const bound = (w: World, a: Adapter) => boundLedger(path.resolve(w.project, "..", "agent", "pi-foreman", "state"), a.ctx.sessionManager.getSessionId());

test("a ledger write binds when native realpath expands the workspace spelling", async (t) => {
  const w = world(t, { ceremony: { planReview: false } });
  const a = await w.adapter("startup");
  const file = fileOf(w);
  const content = header("standard").replaceAll("\n", "\r\n");
  const expanded = path.join(path.dirname(w.project), "expanded-project-name");
  const native = fs.realpathSync.native;
  const spelling = t.mock.method(fs.realpathSync, "native", (p: Parameters<typeof native>[0], opts?: Parameters<typeof native>[1]) => {
    if (p === w.project || (typeof p === "string" && p.startsWith(w.project + path.sep))) return expanded + p.slice(w.project.length);
    return native(p, opts);
  });
  try {
    assert.equal((await pre(a, "write", { path: file, content }))?.block, undefined);
    fs.writeFileSync(file, content);
    await post(a, "write", { path: file, content });
  } finally {
    spelling.mock.restore();
  }
  assert.equal(bound(w, a), native(file));
  assert.equal(tierOf(w).tier, "standard");
});

for (const kind of ["symlink", "dangling symlink", "directory", "redirected workflow"] as const) {
  test(`init rejects ${kind} before reading ledger bytes`, async (t) => {
    const w = world(t);
    const a = await w.adapter("startup");
    const file = fileOf(w);
    const other = path.resolve(w.project, "..", "other.txt");
    if (kind === "directory") fs.mkdirSync(file);
    else {
      const redirected = kind === "redirected workflow";
      const target = redirected ? path.join(w.project, "redirected") : other;
      const link = redirected ? path.dirname(file) : file;
      if (redirected) fs.renameSync(link, target);
      if (kind === "symlink") fs.writeFileSync(target, header("standard"));
      try {
        fs.symlinkSync(target, link, redirected ? "dir" : "file");
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EPERM" && code !== "EACCES") throw err;
        t.skip(`cannot create symlink: ${code}`);
        return;
      }
      if (redirected) fs.writeFileSync(file, header("standard"));
    }
    const original = fs.readFileSync;
    const reads: unknown[] = [];
    const watch = t.mock.method(fs, "readFileSync", (p: Parameters<typeof original>[0], opts: Parameters<typeof original>[1]) => {
      if (p === file || p === other) reads.push(p);
      return original(p, opts);
    });
    syncBuiltinESMExports();
    try {
      const reply = await invoke(a, "foreman_ledger", { action: "init", topic: "new" });
      assert.deepEqual(reads, []);
      assert.notEqual(reply.details.decision, "done", reply.content[0].text);
      assert.equal(bound(w, a), null);
    } finally {
      watch.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

for (const method of ["init", "edit", "write"] as const) {
  test(`${method}: a concurrent save during binding cannot change the tier`, async (t) => {
    let file = "";
    let saved = false;
    const base = probeSpawner();
    const w = world(t, { ceremony: { planReview: false }, spawner: async (cmd, args, opts) => {
      if (args.some((arg) => arg.endsWith("ledger_bind.py"))) {
        assert.equal(fs.readFileSync(file, "utf8"), header("heavy"));
        fs.writeFileSync(file, body);
        saved = true;
      }
      return base(cmd, args, opts);
    } });
    file = fileOf(w);
    const a = await w.adapter("startup");
    w.state.answer = undefined;
    assert.equal((await a.checkpoint()).decision, "pending");
    const input = method === "edit" ? { path: file, edits: [{ oldText: body, newText: header("heavy") }] } : { path: file, content: header("heavy") };
    if (method === "edit") fs.writeFileSync(file, body);
    if (method !== "init") assert.equal((await pre(a, method, input))?.block, undefined);
    fs.writeFileSync(file, header("heavy"));
    if (method === "init") await invoke(a, "foreman_ledger", { action: "init", topic: "new" });
    else await post(a, method, input);
    assert.equal(saved, true);
    assert.equal(bound(w, a), file);
    assert.equal(tierOf(w).tier, "heavy");
    assert.equal(tierOf(w).tierSource, "default");
    assert.equal((await a.launch("builder"))?.block, true);
    await a.down();
    await w.adapter("reload");
    assert.equal(tierOf(w).tier, "heavy");
  });
}

for (const block of ["checkpoint_pending", "review_running", "review_failed"] as const) {
  test(`a lower ledger header cannot release ${block}`, async (t) => {
    const sent: NonNullable<NonNullable<Parameters<typeof world>[1]>["sent"]> = [];
    const w = world(t, { ceremony: { planReview: false }, sent });
    const a = await w.adapter("startup");
    if (block === "checkpoint_pending") {
      w.state.answer = undefined;
      assert.equal((await a.checkpoint()).decision, "pending");
    } else if (block === "review_running") {
      assert.equal((await a.reviewLaunch("review the change")).blocked, null);
    } else {
      assert.equal(await codeReview(a, FAIL_REPORT), null);
    }
    w.state.answer = "keep";
    const r = await invoke(a, "foreman_triage", { tier: "standard", reason: "Fewer steps", scope: { what: "Drop a change", why: "Only one part remains" } });
    assert.match(r.content[0].text, new RegExp(`${block}.*owner kept`));
    const input = { path: fileOf(w), content: header("standard") };
    assert.equal((await pre(a, "write", input))?.block, undefined);
    fs.writeFileSync(input.path, input.content);
    await post(a, "write", input);
    assert.equal(bound(w, a), input.path);
    assert.equal(tierOf(w).tier, "heavy");
    assert.equal(tierOf(w).tierSource, "ledger");
    await a.fileCall("edit", { path: input.path, edits: [{ oldText: input.content, newText: `${input.content}\n` }] }, () => fs.appendFileSync(input.path, "\n")); // refresh again without repeating the note
    const notes = sent.filter(({ message }) => message.customType === "pi-foreman-ledger-tier");
    assert.equal(notes.length, 1);
    assert.match(notes[0].message.content, new RegExp(`${block}.*foreman_triage.*scope`));
    assert.deepEqual(notes[0].options, { triggerTurn: false });
    if (block === "checkpoint_pending") assert.match((await a.launch("builder"))?.reason ?? "", /checkpoint_pending/);
    else if (block === "review_failed") {
      await a.down();
      await w.adapter("reload");
      assert.equal(tierOf(w).tier, "heavy");
    }
  });
}

for (const tool of ["foreman_copy", "foreman_move"]) {
  test(`${tool} hints only for a headerless file headed to a live ledger`, async (t) => {
    const w = world(t);
    const a = await w.adapter("startup");
    const src = path.join(w.project, ".workflow", "draft.md");
    const input = { src, dst: fileOf(w) };
    fs.writeFileSync(src, body);
    assert.match((await a.checkCall(tool, input))?.reason ?? "", /ledger_tier_required/);
    assert.equal((await a.checkCall(tool, { ...input, dst: input.dst.replace(".md", "-archive.md") }))?.block, undefined);
    fs.writeFileSync(src, header("heavy"));
    assert.equal((await pre(a, tool, input))?.block, undefined);
    assert.equal((await invoke(a, tool, input)).details.decision, "ran");
    await post(a, tool, input);
    assert.equal(bound(w, a), null);
  });
}

test("write hint follows Pi file URLs in bounded mode; dangling link and shell are harmless at binding", async (t) => {
  const w = world(t, { ceremony: { default: "trivial", foremanEdits: "bounded" } });
  const a = await w.adapter("startup");
  assert.equal((await invoke(a, "foreman_triage", { tier: "trivial", reason: "Small change" })).details.decision, "recorded");
  const file = fileOf(w);
  for (const raw of [pathToFileURL(file).href + "#section", ".workflow/LEDGER-new.md", ".workflow/scratch/../LeDgEr_2.MD", ".workflow/ledger.any.md"]) {
    assert.match((await a.checkCall("write", { path: raw, content: body }))?.reason ?? "", /ledger_tier_required/);
  }
  assert.equal((await a.checkCall("write", { path: "@.workflow/LEDGER-new.md", content: body }))?.block, undefined);
  await t.test("dangling-link write", async (t) => {
    const alias = path.join(path.dirname(file), "draft.md");
    try {
      fs.symlinkSync(file, alias, "file");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EACCES") throw err;
      t.skip(`cannot create symlink: ${code}`);
      return;
    }
    const input = { path: alias, content: body };
    assert.equal((await pre(a, "write", input))?.block, undefined);
    const controller = new AbortController();
    await createWriteToolDefinition(w.project).execute("op", input, controller.signal, undefined, a.ctx as never);
    assert.equal(fs.readFileSync(file, "utf8"), body);
    assert.match((await post(a, "write", input))?.content.at(-1)?.text ?? "", /ledger_tier_required/);
    assert.equal(bound(w, a), null);
  });
  for (const command of ["printf draft > .workflow/LEDGER-plain.md", 'pwd && printf draft > ".workflow/LEDGER-quoted.md"']) {
    assert.doesNotMatch((await a.checkCall("bash", { command }))?.reason ?? "", /ledger_tier_required/);
  }
  fs.writeFileSync(file, body); // bytes from an unchecked shell write
  const edit = { path: file, edits: [{ oldText: body, newText: `${body}\n` }] };
  assert.equal((await pre(a, "edit", edit))?.block, undefined);
  fs.appendFileSync(file, "\n");
  assert.match((await post(a, "edit", edit))?.content.at(-1)?.text ?? "", /ledger_tier_required/);
  assert.equal(bound(w, a), null);
  assert.equal(tierOf(w).tier, "trivial");
});

test("a valid file URL binds and records a lower default tier when nothing blocks it", async (t) => {
  const w = world(t);
  const a = await w.adapter("startup");
  const file = fileOf(w);
  const input = { path: pathToFileURL(file).href + "#section", content: header("standard") };
  assert.equal((await pre(a, "write", input))?.block, undefined);
  fs.writeFileSync(file, input.content);
  await post(a, "write", input);
  assert.equal(bound(w, a), file);
  assert.equal(tierOf(w).tier, "standard");
  assert.equal(tierOf(w).tierSource, "ledger");
});
