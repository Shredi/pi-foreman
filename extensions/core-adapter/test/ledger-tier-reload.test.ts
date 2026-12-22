import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import { boundLedger, markerPath } from "../marker.ts";
import { probeSpawner } from "./_probe-memo.ts";
import { world } from "./_r46world.ts";

type World = ReturnType<typeof world>;
type Adapter = Awaited<ReturnType<World["adapter"]>>;
const header = (tier: string) => `# Ledger\nTier: ${tier}\n\n- [ ] 1. Complete the work\n`;
const fileOf = (w: World) => path.join(w.project, ".workflow", "LEDGER-new.md");
const stateDir = (w: World) => path.resolve(w.project, "..", "agent", "pi-foreman", "state");
const bound = (w: World, a: Adapter) => boundLedger(stateDir(w), a.ctx.sessionManager.getSessionId());
const state = (w: World) => w.ceremonyEntries().at(-1)?.data as { tier: string; tierSource: string; risks?: string[] };
const invoke = async (a: Adapter, name: string, input: Record<string, unknown>) =>
  await a.tool(name)!.execute("op", input, undefined, undefined, a.ctx) as { content: { text: string }[]; details: { decision: string } };
const pre = (a: Adapter, toolName: string, input: Record<string, unknown>) =>
  a.fire("tool_call", { toolName, toolCallId: "op", input }) as ReturnType<Adapter["checkCall"]>;
const post = (a: Adapter, toolName: string, input: Record<string, unknown>) =>
  a.fire("tool_result", { toolName, toolCallId: "op", input, details: {}, content: [], isError: false });

for (const method of ["init", "write", "edit"]) for (const savedTier of ["unknown", "standard"]) {
  test(`${method}: a concurrent save of ${savedTier} at first binding cannot lower the tier, including after reload`, async (t) => {
    let file = "";
    let raced = false;
    const base = probeSpawner();
    const w = world(t, { ceremony: { planReview: false }, spawner: async (cmd, args, opts) => {
      if (args.some((arg) => arg.endsWith("ledger_bind.py"))) {
        assert.match(fs.readFileSync(file, "utf8"), /\nTier: heavy\n/);
        fs.writeFileSync(file, header(savedTier));
        raced = true;
      }
      return base(cmd, args, opts);
    } });
    const a = await w.adapter("startup");
    file = fileOf(w);
    if (method === "init") {
      assert.equal((await invoke(a, "foreman_ledger", { action: "init", topic: "new", texts: ["Complete the work"] })).details.decision, "done");
    } else {
      const input = method === "edit" ? { path: file, edits: [{ oldText: "Revise", newText: "Complete" }] } : { path: file, content: header("heavy") };
      if (method === "edit") fs.writeFileSync(file, header("heavy").replace("Complete", "Revise"));
      assert.equal((await pre(a, method, input))?.block, undefined);
      fs.writeFileSync(file, header("heavy"));
      await post(a, method, input);
    }
    assert.equal(raced, true);
    assert.equal(bound(w, a), file);
    assert.equal(state(w).tier, "heavy");
    assert.equal((await a.launch("builder"))?.block, true);
    await a.down("reload");
    const b = await w.adapter("reload");
    assert.equal(state(w).tier, "heavy");
    assert.equal((await b.launch("builder"))?.block, true);
  });
}

const scope = { what: "Drop the second part", why: "Only one part remains" };
const write = async (w: World, a: Adapter, tier: string, file = fileOf(w)) => {
  const input = { path: file, content: header(tier) };
  assert.equal((await pre(a, "write", input))?.block, undefined);
  fs.writeFileSync(file, input.content);
  await post(a, "write", input);
  assert.equal(bound(w, a), file);
};

test("owner keep with a detached reviewer survives reload without a run-end event", async (t) => {
  const w = world(t, { ceremony: { planReview: false, launchWait: "detach" } });
  const a = await w.adapter("startup");
  const reviewer = await a.reviewLaunch("Review the change");
  assert.equal(reviewer.blocked, null);
  assert.equal(a.inputOf(reviewer.id)?.async, true);
  w.state.answer = "keep";
  const triage = await invoke(a, "foreman_triage", { tier: "standard", reason: "Smaller task", risk: [], scope });
  assert.match(triage.content[0].text, /review_running.*owner kept/);
  await write(w, a, "standard");
  assert.equal(state(w).tier, "heavy");
  await a.down("reload");
  const b = await w.adapter("reload");
  assert.equal(state(w).tier, "heavy");
  assert.equal((await b.launch("builder"))?.block, true);
});

test("a ledger header cannot undercut a recorded risk floor when the owner kept it", async (t) => {
  const sent: NonNullable<NonNullable<Parameters<typeof world>[1]>["sent"]> = [];
  const w = world(t, { ceremony: { planReview: false }, config: { ladder: { sizing: { enabled: true } } }, sent });
  const a = await w.adapter("startup");
  const first = await a.agentLaunch("builder", "Complete the work", { size: { files: ["one.ts"] }, risk: ["migration"] });
  assert.match(first.blocked ?? "", /plan_required/);
  assert.deepEqual(state(w).risks, ["migration"]);
  assert.equal(state(w).tierSource, "default");
  w.state.answer = "keep";
  const triage = await invoke(a, "foreman_triage", { tier: "standard", reason: "Smaller task", risk: [], scope: { ...scope, risks: ["migration"] } });
  assert.match(triage.content[0].text, /below_floor.*owner kept/);
  await write(w, a, "standard");
  assert.equal(state(w).tier, "heavy");
  assert.match(sent.find(({ message }) => message.customType === "pi-foreman-ledger-tier")?.message.content ?? "", /below_floor.*foreman_triage.*scope/);
  assert.equal((await a.launch("builder"))?.block, true);
});

for (const method of ["write", "URL", "symlink", "edit", "copy", "move", "init", "shell"]) {
  test(`a pending checkpoint survives a lower header via ${method}`, async (t) => {
    const w = world(t, { ceremony: { planReview: false } });
    const a = await w.adapter("startup");
    const file = fileOf(w);
    const content = header("standard");
    w.state.answer = undefined;
    assert.equal((await a.checkpoint()).decision, "pending");
    if (method === "copy" || method === "move") {
      const src = path.join(path.dirname(file), "draft.md");
      fs.writeFileSync(src, content);
      const tool = `foreman_${method}`;
      const input = { src, dst: file };
      assert.equal((await pre(a, tool, input))?.block, undefined);
      assert.equal((await invoke(a, tool, input)).details.decision, "ran");
      await post(a, tool, input);
      assert.equal(bound(w, a), null);
    } else if (method === "init") {
      fs.writeFileSync(file, content);
      assert.equal((await invoke(a, "foreman_ledger", { action: "init", topic: "new" })).details.decision, "done");
      assert.equal(bound(w, a), file);
    } else if (method === "shell") {
      const input = { command: 'pwd && printf draft > ".workflow/LEDGER-new.md"' };
      assert.doesNotMatch((await a.checkCall("bash", input))?.reason ?? "", /ledger_tier_required/);
      fs.writeFileSync(file, content);
      await post(a, "bash", input);
      assert.equal(bound(w, a), null);
    } else {
      const alias = path.join(path.dirname(file), "draft.md");
      if (method === "symlink") {
        try {
          fs.symlinkSync(file, alias, "file");
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== "EPERM" && code !== "EACCES") throw err;
          t.skip(`cannot create symlink: ${code}`);
          return;
        }
      }
      if (method === "edit") fs.writeFileSync(file, header("heavy"));
      const tool = method === "edit" ? "edit" : "write";
      const input = method === "edit"
        ? { path: file, edits: [{ oldText: "Tier: heavy", newText: "Tier: standard" }] }
        : { path: method === "URL" ? pathToFileURL(file).href + "#section" : method === "symlink" ? alias : file, content };
      const preflight = await pre(a, tool, input);
      if (preflight?.block) {
        assert.equal(method, "URL", preflight.reason);
        assert.match(preflight.reason ?? "", /foreman edits are scratchpad/);
        assert.equal(bound(w, a), null);
      } else {
        fs.writeFileSync(file, content);
        await post(a, tool, input);
        assert.equal(bound(w, a), file);
      }
    }
    assert.equal(state(w).tier, "heavy");
    assert.match((await a.launch("builder"))?.reason ?? "", /checkpoint_pending/);
  });
}

test("a prior binding consumes the first-binding decision even if the original ledger is deleted", async (t) => {
  const w = world(t, { ceremony: { planReview: false } });
  const a = await w.adapter("startup");
  w.state.answer = undefined;
  assert.equal((await a.checkpoint()).decision, "pending");
  await write(w, a, "standard");
  assert.equal(state(w).tier, "heavy");
  w.state.answer = "approve";
  assert.equal((await a.checkpoint()).decision, "approve");
  fs.unlinkSync(fileOf(w));
  await a.down("reload");
  const b = await w.adapter("reload");
  await write(w, b, "standard", path.join(w.project, ".workflow", "LEDGER-next.md"));
  assert.equal(state(w).tier, "heavy");
});

test("reload may raise a persisted ledger tier but never lower it", async (t) => {
  const w = world(t);
  const a = await w.adapter("startup");
  await write(w, a, "standard");
  assert.equal(state(w).tier, "standard");
  await a.down("reload");
  fs.writeFileSync(fileOf(w), header("trivial"));
  const b = await w.adapter("reload");
  assert.equal(state(w).tier, "standard");
  await b.down("reload");
  fs.writeFileSync(fileOf(w), header("heavy"));
  await w.adapter("reload");
  assert.equal(state(w).tier, "heavy");
});

test("a bound ledger with neither a header nor a ceremony entry cannot lower a heavy default", async (t) => {
  const w = world(t);
  const a = await w.adapter("startup");
  const file = fileOf(w);
  fs.writeFileSync(file, "# Ledger\n");
  const marker = markerPath(stateDir(w), a.ctx.sessionManager.getSessionId());
  const saved = JSON.parse(fs.readFileSync(marker, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(marker, JSON.stringify({ ...saved, ledger: file }));
  await a.down("reload");
  for (const entry of w.ceremonyEntries()) w.entries.splice(w.entries.indexOf(entry), 1);
  await w.adapter("reload");
  assert.equal(state(w).tier, "heavy");
});

test("Pi writes through a file URL protect unseen ledger additions and pass after a full read", async (t) => {
  const w = world(t, { ceremony: { default: "trivial", foremanEdits: "bounded" } });
  const a = await w.adapter("startup");
  assert.equal((await invoke(a, "foreman_triage", { tier: "trivial", reason: "Small change" })).details.decision, "recorded");
  const file = fileOf(w);
  const input = { path: pathToFileURL(file).href + "#section", content: header("trivial") };
  const tool = createWriteToolDefinition(w.project);
  const writePi = async (toolCallId: string) => {
    const check = await a.fire("tool_call", { toolName: "write", toolCallId, input }) as Awaited<ReturnType<typeof a.checkCall>>;
    if (check?.block) return check;
    const result = await tool.execute(toolCallId, input, new AbortController().signal, undefined, a.ctx as never);
    await a.fire("tool_result", { toolName: "write", toolCallId, input, ...result, isError: false });
    return undefined;
  };
  assert.equal(await writePi("first"), undefined);
  assert.equal(bound(w, a), file);
  fs.appendFileSync(file, "- [ ] 2. Unseen addition\n");
  assert.match((await a.checkCall("write", { ...input, path: file }))?.reason ?? "", /changed on disk/);
  assert.match((await writePi("stale"))?.reason ?? "", /changed on disk/);
  assert.match(fs.readFileSync(file, "utf8"), /Unseen addition/);
  const read = { path: input.path };
  assert.equal(await a.fire("tool_call", { toolName: "read", toolCallId: "fresh", input: read }), undefined);
  await a.fire("tool_result", { toolName: "read", toolCallId: "fresh", input: read, content: [], details: {}, isError: false });
  assert.equal(await writePi("fresh-write"), undefined);
  assert.equal(await writePi("fresh-again"), undefined);
});
