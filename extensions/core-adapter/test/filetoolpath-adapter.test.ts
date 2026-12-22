import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import { boundLedger } from "../marker.ts";
import { git, setup } from "./_hsrig.ts";
import { r11Rig, type Block } from "./_r11rig.ts";
import { PLAN, world } from "./_r46world.ts";

for (const name of ["edit", "write"] as const) {
  test(`plan re-review sees a same-batch file URL ${name} preflighted after the launch`, async (t) => {
    const w = world(t);
    const a = await w.adapter("startup");
    assert.equal(await a.review("FAIL"), null);
    const task = "[plan-review] review .workflow/scratch/plan-widget.md";
    assert.equal(await a.claimCheck(task), undefined);
    const launch = { agent: "reviewer", task };
    const url = pathToFileURL(w.planFile).href;
    const input = name === "write" ? { path: url, content: PLAN.replace("Ship it.", "Ship it better.") }
      : { path: url, edits: [{ oldText: "Ship it.", newText: "Ship it better." }] };
    await a.fire("message_end", { message: { role: "assistant", content: [
      { type: "toolCall", id: "launch", name: "subagent", arguments: launch },
      { type: "toolCall", id: "plan-change", name, arguments: input },
    ] } });
    assert.equal(await a.fire("tool_call", { toolName: "subagent", toolCallId: "launch", input: launch }), undefined);
    const call = { toolName: name, toolCallId: "plan-change", input };
    const block = await a.fire("tool_call", call) as Block;
    assert.equal(block?.block, undefined, block?.reason);
    const tool = (name === "write" ? createWriteToolDefinition : createEditToolDefinition)(w.project);
    const result = await tool.execute(call.toolCallId, input as never, undefined, undefined, a.ctx as never);
    await a.fire("tool_result", { ...call, ...result, isError: false });
    assert.match(fs.readFileSync(w.planFile, "utf8"), /Ship it better/);
    assert.doesNotMatch(launch.task, /no difference to the last reviewed version/);
    assert.match(launch.task, /the plan is written in the same tool batch/);
  });
}

for (const form of ["file URL edit", "NBSP fallback edit", "file URL write"] as const) {
  test(`the first own ${form} baselines its actual nested checkout before the change`, async (t) => {
    const { w, a, root } = await setup(t, {
      ceremony: { requireTriage: false, foremanEdits: "bounded" },
      before(p) {
        fs.appendFileSync(path.join(p, ".gitignore"), "inner tree/\n");
        git(p, "commit", "-qam", "ignore worktree");
      },
    });
    const inner = path.join(w.project, "inner tree");
    git(w.project, "worktree", "add", "-q", "-b", "inner", inner);
    const file = path.join(inner, "own.ts");
    fs.writeFileSync(file, "export const n = 1;\n");
    git(inner, "add", "own.ts");
    git(inner, "commit", "-qm", "own");
    w.state.answer = "allow once";
    const arg = form.startsWith("file URL") ? pathToFileURL(file).href : file.replace("inner tree", "inner\u00a0tree");
    const write = form.endsWith("write");
    const input = write ? { path: arg, content: "export const n = 2;\n" } : { path: arg, edits: [{ oldText: "n = 1", newText: "n = 2" }] };
    const call = { toolName: write ? "write" : "edit", toolCallId: "first-own-change", input };
    const block = await a.fire("tool_call", call) as Block;
    assert.equal(block?.block, undefined, block?.reason);
    const dir = path.join(root, "agent", "pi-foreman", "state", "sessions", a.ctx.sessionManager.getSessionId());
    const baseline = JSON.parse(fs.readFileSync(path.join(dir, "baseline.json"), "utf8")) as { roots: { repo: string }[] };
    assert.ok(baseline.roots.some(({ repo }) => path.relative(inner, repo) === ""), "record the nested checkout before editing");
    const tool = (write ? createWriteToolDefinition : createEditToolDefinition)(w.project);
    const result = await tool.execute(call.toolCallId, input as never, undefined, undefined, a.ctx as never);
    await a.fire("tool_result", { ...call, ...result, isError: false });
    assert.match(fs.readFileSync(file, "utf8"), /n = 2/);
    assert.equal(git(w.project, "status", "--porcelain"), "");
    assert.match(git(inner, "status", "--porcelain"), /M own.ts/);
  });
}

const body = "# Ledger\nTier: standard\n\n- [ ] 1. Literal item\n";
for (const name of ["edit", "read"] as const) {
  test(`a stable literal ledger ${name} earns credit even with an existing fallback`, async (t) => {
    const a = await r11Rig(t);
    const file = path.join(a.project, ".workflow", "LEDGER-round\u00a0notes.md");
    const other = file.replace("round\u00a0notes", "round notes");
    const alternate = body.replace("Literal", "Alternate");
    fs.writeFileSync(other, alternate);
    if (name === "read") {
      assert.equal(await a.toolDoing("write", { path: file, content: body }, () => fs.writeFileSync(file, body)), undefined);
      fs.appendFileSync(file, "- [ ] 2. External change\n");
    } else fs.writeFileSync(file, body);
    const input = name === "edit" ? { path: file, edits: [{ oldText: "Literal", newText: "Edited literal" }] } : { path: file };
    const call = { toolName: name, toolCallId: "stable-literal", input };
    const block = await a.fire("tool_call", call) as Block;
    assert.equal(block?.block, undefined, block?.reason);
    const tool = (name === "read" ? createReadToolDefinition : createEditToolDefinition)(a.project);
    const result = await tool.execute(call.toolCallId, input as never, undefined, undefined, a.ctx as never);
    await a.fire("tool_result", { ...call, ...result, isError: false });
    assert.equal(fs.readFileSync(other, "utf8"), alternate);
    if (name === "edit") {
      assert.match(fs.readFileSync(file, "utf8"), /Edited literal/);
      assert.equal(boundLedger(path.join(a.agentDir, "pi-foreman", "state"), a.sessionId), file);
    } else {
      assert.ok(result.content.some((c) => c.type === "text" && c.text.includes("External change")));
      const check = await a.call("write", { path: file, content: fs.readFileSync(file, "utf8") });
      assert.equal(check?.block, undefined, check?.reason);
    }
  });
}

test("writeLedger fixture refuses a tierless write without creating its file", async (t) => {
  const w = world(t);
  const a = await w.adapter("startup");
  await assert.rejects(a.writeLedger("# Ledger\n\n- [ ] 1. No tier\n"), /ledger_tier_required/);
  assert.equal(fs.existsSync(path.join(w.project, ".workflow", "LEDGER-x.md")), false);
});
