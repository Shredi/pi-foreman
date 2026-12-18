import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { boundLedger, markerPath } from "../marker.ts";
import { world } from "./_r46world.ts";

type Reply = { content: { text: string }[]; details: { decision: string } };
const HEADERLESS = "# Ledger\n\n- [ ] 1. Complete the work\n";

test("write refuses a new ledger without a recognized tier before creating it", async (t) => {
  const w = world(t, { ceremony: { default: "heavy" } });
  const a = await w.adapter("startup");
  const ledger = path.join(w.project, ".workflow", "LEDGER-new.md");
  for (const content of [HEADERLESS, HEADERLESS.replace("# Ledger", "# Ledger\nTier: other"), HEADERLESS + "\n".repeat(40) + "Tier: standard\n"]) {
    const result = await a.checkCall("write", { path: ledger, content });
    assert.equal(result?.block, true);
    assert.match(result?.reason ?? "", /ledger_tier_required.*Tier: <tier>.*under the title.*trivial.*standard.*heavy/);
    assert.equal(fs.existsSync(ledger), false);
  }
  assert.equal((await a.checkCall("write", { path: ledger, content: HEADERLESS.replace("# Ledger", "# Ledger\n**Tier:** heavy") }))?.block, undefined);
  assert.equal((await a.checkCall("write", { path: ".workflow/LEDGER-new-archive.md", content: HEADERLESS }))?.block, undefined);
});

test("a successful edit does not newly bind a headerless ledger", async (t) => {
  const w = world(t, { ceremony: { default: "heavy" } });
  const a = await w.adapter("startup");
  const pathToLedger = path.join(w.project, ".workflow", "LEDGER-edited.md");
  fs.writeFileSync(pathToLedger, HEADERLESS);
  const result = await a.fire("tool_result", { toolName: "edit", toolCallId: "edit", input: { path: pathToLedger }, details: {}, content: [{ type: "text", text: "ok" }], isError: false });
  assert.match((result as Reply | undefined)?.content.at(-1)?.text ?? "", /ledger_tier_required.*Tier: <tier>/);
  const stateDir = path.resolve(w.project, "..", "agent", "pi-foreman", "state");
  assert.equal(boundLedger(stateDir, a.ctx.sessionManager.getSessionId()), null);
});

test("init refuses to bind an existing ledger without a tier", async (t) => {
  const w = world(t, { ceremony: { default: "heavy" } });
  const a = await w.adapter("startup");
  const file = path.join(w.project, ".workflow", "LEDGER-existing.md");
  fs.writeFileSync(file, HEADERLESS);
  const init = await a.tool("foreman_ledger")!.execute("init", { action: "init", topic: "existing" }, undefined, undefined, a.ctx) as Reply;
  assert.match(init.content[0].text, /ledger_tier_required.*Tier: <tier>/);
  assert.equal(fs.readFileSync(file, "utf8"), HEADERLESS);
  const stateDir = path.resolve(w.project, "..", "agent", "pi-foreman", "state");
  assert.equal(boundLedger(stateDir, a.ctx.sessionManager.getSessionId()), null);
});

test("the standard fallback raises a legacy binding with no persisted ceremony entry", async (t) => {
  const w = world(t, { ceremony: { default: "trivial" } });
  const a = await w.adapter("startup");
  const file = path.join(w.project, ".workflow", "LEDGER-legacy.md");
  const legacy = `${HEADERLESS}- [ ] V. fresh-eyes verification passed\n`;
  fs.writeFileSync(file, legacy);
  const stateDir = path.resolve(w.project, "..", "agent", "pi-foreman", "state");
  const sid = a.ctx.sessionManager.getSessionId();
  const marker = markerPath(stateDir, sid);
  const saved = JSON.parse(fs.readFileSync(marker, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(marker, JSON.stringify({ ...saved, ledger: file }));
  await a.down("reload");
  for (const entry of w.ceremonyEntries()) w.entries.splice(w.entries.indexOf(entry), 1);
  await w.adapter("reload");
  const state = w.ceremonyEntries().at(-1)?.data as { tier: string; tierSource: string };
  assert.equal(state.tier, "standard");
  assert.equal(state.tierSource, "ledger");
  assert.equal(boundLedger(stateDir, sid), file);
  assert.equal(fs.readFileSync(file, "utf8"), legacy);
});

test("init writes the current heavy tier and preserves a pending checkpoint after owner keep", async (t) => {
  const w = world(t, { ceremony: { default: "heavy", planReview: false } });
  const a = await w.adapter("startup");
  const invoke = async (name: string, args: Record<string, unknown>) => {
    assert.equal((await a.checkCall(name, args))?.block, undefined);
    return await a.tool(name)!.execute(name, args, undefined, undefined, a.ctx) as Reply;
  };
  w.state.answer = undefined;
  assert.equal((await invoke("foreman_checkpoint", { path: path.relative(w.project, w.planFile) })).details.decision, "pending");
  w.state.answer = "keep";
  const reply = await invoke("foreman_triage", { tier: "standard", reason: "Fewer steps", scope: { what: "Drop the second change", why: "Only one part remains" } });
  assert.match(reply.content[0].text, /checkpoint_pending.*owner kept/);
  const entry = () => w.ceremonyEntries().at(-1)?.data as { tier: string; plan: { status: string } };
  assert.equal(entry().tier, "heavy");
  const init = await invoke("foreman_ledger", { action: "init", topic: "work", texts: ["Finish the remaining step"] });
  assert.equal(init.details.decision, "done", init.content[0].text);
  const after = entry();
  const builder = await a.launch("builder");
  assert.deepEqual({ tier: after.tier, checkpoint: after.plan.status, builderBlocked: !!builder?.block }, { tier: "heavy", checkpoint: "pending", builderBlocked: true });
  assert.match(fs.readFileSync(path.join(w.project, ".workflow", "LEDGER-work.md"), "utf8"), /^# LEDGER work\nTier: heavy\n/);
});
