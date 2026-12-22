import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import { readPlan } from "../checkpoint.ts";
import { boundLedger } from "../marker.ts";
import type { HsState } from "../highstakes.ts";
import { build, git, hsRun, persisted, setup, settle, tick } from "./_hsrig.ts";
import { r11Rig, type Block } from "./_r11rig.ts";
import { world } from "./_r46world.ts";

const body = "# Ledger\nTier: standard\n\n- [ ] 1. Keep this item\n";
type Notice = { content?: { text?: string }[] } | undefined;

for (const form of ["absolute", "file URL"] as const) {
  test(`HTML plan copy refresh on ${form}`, async (t) => {
    const a = await r11Rig(t);
    const scratch = path.join(a.project, ".workflow", "scratch");
    fs.mkdirSync(scratch, { recursive: true });
    const page = path.join(scratch, "plan-widget.html");
    const copy = path.join(scratch, "plan-widget.md");
    fs.writeFileSync(page, "<html><body><h1>Widget</h1><h2>Summary</h2><p>First version</p></body></html>");
    const r = readPlan(page, { cwd: a.project, home: path.dirname(a.project), platform: process.platform, scratchDir: ".workflow/scratch" });
    assert.ok("plan" in r, "error" in r ? r.error : undefined);
    const generated = fs.readFileSync(copy, "utf8");
    const input = { path: form === "file URL" ? pathToFileURL(copy).href : copy, content: `${generated}\nmanual edit\n` };
    const call = { toolName: "write", toolCallId: "write-copy", input };
    assert.equal((await a.fire("tool_call", call) as Block)?.block, undefined);
    const result = await createWriteToolDefinition(a.project).execute(call.toolCallId, input, undefined, undefined, a.ctx as never);
    const notice = await a.fire("tool_result", { ...call, ...result, isError: false }) as Notice;
    assert.equal(fs.readFileSync(copy, "utf8"), generated);
    assert.match(notice?.content?.map((c) => c.text).join("\n") ?? "", /The copy was written again from the page/);
  });
}

test("a file URL write to the own handoff's ask.md opens the parent blocked source", async (t) => {
  const w = world(t, { handoff: true, parent: true });
  const a = await w.adapter("startup");
  const file = path.join(w.handoff, "ask.md");
  const input = { path: pathToFileURL(file).href, content: "# Ask 1: Which one?\n\nA or B?\n" };
  const call = { toolName: "write", toolCallId: "write-ask", input };
  const block = await a.fire("tool_call", call) as Block;
  assert.equal(block?.block, undefined, block?.reason);
  const result = await createWriteToolDefinition(w.project).execute(call.toolCallId, input, undefined, undefined, a.ctx as never);
  await a.fire("tool_result", { ...call, ...result, isError: false });
  assert.ok((await w.traceEvents()).some((e) => e.event === "waiting_for_parent" && e.toolFamily === "ask" && e.decision === "set"));
});

test("a second spelling appearing during a fallback edit earns no ledger credit", async (t) => {
  const a = await r11Rig(t);
  const edited = path.join(a.project, ".workflow", "LEDGER-round notes.md");
  const later = edited.replace("round notes", "round\u00a0notes");
  fs.writeFileSync(edited, body);
  const input = { path: later, edits: [{ oldText: "Keep this item", newText: "Edited item" }] };
  const call = { toolName: "edit", toolCallId: "edit-fallback", input };
  assert.equal((await a.fire("tool_call", call) as Block)?.block, undefined);
  const result = await createEditToolDefinition(a.project).execute(call.toolCallId, input, undefined, undefined, a.ctx as never);
  fs.writeFileSync(later, body.replace("Keep this item", "New item"));
  await a.fire("tool_result", { ...call, ...result, isError: false });
  assert.match(fs.readFileSync(edited, "utf8"), /Edited item/);
  assert.equal(boundLedger(path.join(a.agentDir, "pi-foreman", "state"), a.sessionId), null);
  assert.match((await a.call("write", { path: later, content: body }))?.reason ?? "", /EXISTING live ledger/);
});

test("a second spelling appearing during a full read cannot renew the ledger stamp", async (t) => {
  const a = await r11Rig(t);
  const file = path.join(a.project, ".workflow", "LEDGER-round\u00a0notes.md");
  const other = file.replace("round\u00a0notes", "round notes");
  assert.equal(await a.toolDoing("write", { path: file, content: body }, () => fs.writeFileSync(file, body)), undefined);
  fs.appendFileSync(file, "- [ ] 2. Outside addition\n");
  const input = { path: file };
  const call = { toolName: "read", toolCallId: "read-literal", input };
  assert.equal((await a.fire("tool_call", call) as Block)?.block, undefined);
  const result = await createReadToolDefinition(a.project).execute(call.toolCallId, input, undefined, undefined, a.ctx as never);
  fs.writeFileSync(other, body);
  await a.fire("tool_result", { ...call, ...result, isError: false });
  assert.match((await a.call("write", { path: file, content: body }))?.reason ?? "", /changed on disk/);
});

test("a write result without its call does not bind or stamp an existing ledger", async (t) => {
  const a = await r11Rig(t);
  const file = path.join(a.project, ".workflow", "LEDGER-unsolicited.md");
  fs.writeFileSync(file, body);
  await a.fire("tool_result", { toolName: "write", toolCallId: "no-call", input: { path: file, content: body }, content: [], isError: false });
  assert.equal(boundLedger(path.join(a.agentDir, "pi-foreman", "state"), a.sessionId), null);
  assert.match((await a.call("write", { path: file, content: body }))?.reason ?? "", /EXISTING live ledger/);
});

function nestedCheckout(parent: string): { inner: string; file: string } {
  const inner = path.join(parent, "inner tree");
  git(parent, "worktree", "add", "-q", "-b", "inner", inner);
  const file = path.join(inner, "own.ts");
  fs.writeFileSync(file, "export const number = 1;\n");
  git(inner, "add", "-A");
  git(inner, "commit", "-q", "-m", "own");
  return { inner, file };
}

for (const form of ["absolute", "file URL", "NBSP fallback", "unknown"] as const) {
  test(`review checkout of a Pi edit: ${form}`, async (t) => {
    const { w, a } = await setup(t, { ceremony: { requireTriage: false, foremanEdits: "bounded" } });
    w.state.answer = "allow once";
    const { file } = nestedCheckout(w.project);
    await build(a, {}, w.project);
    await tick(300);
    assert.equal(await settle(a), "");
    const fallback = file.replace("inner tree", "inner\u00a0tree");
    const input = { path: form === "file URL" ? pathToFileURL(file).href : form === "absolute" ? file : fallback, edits: [{ oldText: "number = 1", newText: "number = 2" }] };
    const call = { toolName: "edit", toolCallId: "edit-inner", input };
    const block = await a.fire("tool_call", call) as Block;
    assert.equal(block?.block, undefined, block?.reason);
    const result = await createEditToolDefinition(w.project).execute(call.toolCallId, input, undefined, undefined, a.ctx as never);
    assert.match(fs.readFileSync(file, "utf8"), /number = 2/);
    if (form === "unknown") {
      fs.mkdirSync(path.dirname(fallback));
      fs.writeFileSync(fallback, "a different file\n");
    }
    await a.fire("tool_result", { ...call, ...result, isError: false });
    const message = await settle(a);
    if (form === "unknown") {
      assert.match(message, /revised after the last PASS/);
      assert.doesNotMatch(message, /inner tree: built, no review yet/);
    } else {
      assert.match(message, /inner tree: built, no review yet/);
      assert.doesNotMatch(message, /revised after the last PASS/);
    }
  });
}

for (const form of ["file URL", "NBSP fallback", "unknown"] as const) {
  test(`high-stakes revision follows the recorded edit target: ${form}`, async (t) => {
    const { w, a } = await setup(t, { ceremony: { requireTriage: false, foremanEdits: "bounded" } });
    w.state.answer = "allow once";
    const { inner, file } = nestedCheckout(w.project);
    await build(a, {}, inner);
    await hsRun(a, "FAIL", inner);
    const root = fs.realpathSync.native(inner);
    const failed = (hs: HsState | undefined) => hs?.runs.find((r) => r.cwd === root && r.verdict === "fail");
    await persisted(w, (hs: HsState | undefined) => failed(hs)?.verdict === "fail");
    const fallback = file.replace("inner tree", "inner\u00a0tree");
    const input = { path: form === "file URL" ? pathToFileURL(file).href : fallback, edits: [{ oldText: "number = 1", newText: "number = 2" }] };
    const call = { toolName: "edit", toolCallId: "edit-hs-inner", input };
    const block = await a.fire("tool_call", call) as Block;
    assert.equal(block?.block, undefined, block?.reason);
    const result = await createEditToolDefinition(w.project).execute(call.toolCallId, input, undefined, undefined, a.ctx as never);
    if (form === "unknown") {
      fs.mkdirSync(path.dirname(fallback));
      fs.writeFileSync(fallback, "a different file\n");
    }
    await a.fire("tool_result", { ...call, ...result, isError: false });
    const state = w.ceremonyEntries().at(-1)?.data as { highStakes?: HsState } | undefined;
    assert.equal(failed(state?.highStakes)?.revised === true, form !== "unknown");
  });
}

for (const prefix of ["", "@"]) {
  test(`plan facts follow the plan found for ${prefix}.workflow/scratch/plan-widget.md`, async (t) => {
    const w = world(t);
    const a = await w.adapter("startup");
    const r = await a.reviewLaunch(`[plan-review] review ${prefix}.workflow/scratch/plan-widget.md`);
    assert.equal(r.blocked, null);
    const fact = r.task.split("\n").find((line) => line.includes("Summary section ("));
    assert.match(fact ?? "", /present \(checked by the harness\)/);
  });
}
