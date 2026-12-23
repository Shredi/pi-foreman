import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { world } from "./_r46world.ts";

const ceremony = readFileSync(new URL("../../../docs/ceremony.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const architecture = readFileSync(new URL("../../../design/architecture.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const development = readFileSync(new URL("../../../docs/development.md", import.meta.url), "utf8");
const sessions = readFileSync(new URL("../../../docs/sessions.md", import.meta.url), "utf8");

type Adapter = Awaited<ReturnType<ReturnType<typeof world>["adapter"]>>;
async function instructions(a: Adapter): Promise<string> {
  const event = { prompt: "go", systemPrompt: "", systemPromptOptions: { sections: {} as Record<string, string> } };
  await a.fire("before_agent_start", event);
  return event.systemPromptOptions.sections["pi-foreman"] ?? "";
}

const trivial = /easy to oversee and undo[^.]*small consequences/i;
const factors = /reach, sensitivity, (how binding the result is|bindingness)[^.]*effects on function and control mechanisms/;
const standardFloor = /standard at least[^.]*function or control mechanisms[^.]*sensitive or binding[^.]*wide reach/i;
const plan = /a short plan[^.]*when the change holds a choice/;

function tierCriterion(text: string): void {
  assert.match(text, trivial);
  assert.match(text, factors);
  assert.match(text, /file type and size alone decide nothing/i);
}

for (const variant of ["builder", "off"] as const) {
  test(`A.2: rendered tier rules and retained steps (${variant})`, async (t) => {
    const w = world(t, variant === "off" ? { ceremony: { required: { trivial: [] } } } : {});
    const text = await instructions(await w.adapter("startup"));
    const triage = text.slice(text.indexOf("### Triage"), text.indexOf("### What each tier requires"));
    tierCriterion(triage);
    assert.match(triage, standardFloor);
    assert.match(triage, /shipped text[^.]*rule, procedure or check[^.]*wording[^.]*trivial condition/i);
    assert.match(triage, /version or hash bump[^.]*CI is green[^.]*meets the trivial condition/);
    assert.match(triage, /back-port round[^.]*applies cleanly[^.]*meets the trivial condition/);
    assert.match(triage, /PR[^.]*needs a reviewer PASS on its current head/);
    assert.match(triage, /item PASS[^.]*`pr_create`/);
    if (variant === "builder") {
      assert.match(text, /`Tier: trivial`[^.]*no V item/);
      assert.match(text, /one `builder` on its default model/);
    } else {
      assert.match(text, /- trivial: no ledger\. At most one short `explorer` launch; scratch notes only\./);
      assert.doesNotMatch(text, /one `builder` on its default model/);
    }
    const standard = text.split("\n").find((line) => line.startsWith("- standard:")) ?? "";
    assert.match(standard, plan);
    assert.match(standard, /then `explorer`, `builder`, `reviewer`/);
    assert.match(standard, /instructions[/\\]plan-skeleton\.html/);
    assert.ok(!text.includes("{{planSkeleton}}"));
  });
}

test("A.3: triage tool description and recorded answer explain the tier criterion", async (t) => {
  const a = await world(t).adapter("startup");
  const tool = a.tool("foreman_triage") as NonNullable<ReturnType<Adapter["tool"]>> & { description: string };
  assert.ok(tool);
  const result = await tool.execute("triage", { tier: "trivial", reason: "Small consequences and easy to undo" }, undefined, undefined, a.ctx) as { details: { decision: string }; content: { text: string }[] };
  assert.equal(result.details.decision, "recorded");
  for (const text of [tool.description, result.content[0].text]) {
    tierCriterion(text);
    assert.match(text, /guard, permission, security, parser and concurrency keep/);
    assert.match(text, /format, migration and delete (keep|at) heavy/);
  }
  assert.match(result.content[0].text, /a version or hash bump is trivial when CI is green on the commit it bumps[^.]*meets the trivial condition/);
});

test("A.4: tier docs describe the criterion and standard plans only when there is a choice", () => {
  for (const text of [ceremony, architecture]) tierCriterion(text);
  assert.match(ceremony, standardFloor);
  assert.match(ceremony, /Standard writes its own short plan[^.]*when the change holds a choice/);
  const trivialRow = architecture.split("\n").find((line) => line.startsWith("| trivial |")) ?? "";
  const standardRow = architecture.split("\n").find((line) => line.startsWith("| standard |")) ?? "";
  assert.match(trivialRow.split("|")[2], trivial);
  assert.match(standardRow.split("|")[2], /function or control mechanisms[^|]*sensitive or binding[^|]*wide reach/i);
  assert.doesNotMatch(standardRow.split("|")[2], /several files in one area/i);
  assert.match(standardRow, /when the change holds a choice/);
  assert.match(architecture, /At standard the foreman writes its own plan[^.]*when the change holds a choice/);
  assert.match(ceremony, /version or hash bump[^.]*meets the trivial condition/);
  assert.match(development, /back-port round[^.]*meets the trivial condition/);
});

const planFirstException = /no planning is needed, even for a new topic/;
const planFirstCases = /small fix already diagnosed[^.]*step from an already reviewed procedure/;
const stillPlans = /still plans as its tier asks/;

test("B.1: session-open tool and planFirst field explain the exception", async (t) => {
  const a = await world(t).adapter("startup");
  const tool = a.tool("foreman_session_open") as { description?: string; parameters?: { properties: { planFirst: { description: string } } } } | undefined;
  assert.ok(tool?.description && tool.parameters);
  for (const text of [tool.description, tool.parameters.properties.planFirst.description]) {
    assert.match(text, planFirstException);
    assert.match(text, planFirstCases);
    assert.match(text, stillPlans);
  }
});

test("B.2: rendered session-open guidance and docs distinguish plan-first from planning", async (t) => {
  const text = await instructions(await world(t).adapter("startup"));
  const line = text.split("\n").find((row) => row.includes("Open sessions with the `foreman_session_open` tool")) ?? "";
  const workingAhead = ceremony.split("\n").find((row) => row.includes("a session for a new topic opens plan-first")) ?? "";
  for (const guidance of [line, sessions, workingAhead]) {
    assert.match(guidance, planFirstException);
    assert.match(guidance, planFirstCases);
    assert.match(guidance, stillPlans);
    assert.match(guidance, /ordered plan review still stands/);
  }
});

test("C.1: both D4 cases share a proof condition and exclude unclear ownership", async (t) => {
  const text = await instructions(await world(t).adapter("startup"));
  const riskLine = text.split("\n").find((line) => line.includes("`risk` lists the risk kinds")) ?? "";
  const floors = ceremony.split("\n").find((line) => line.includes("**Risk kinds and floors.**")) ?? "";
  const exception = /own uncommitted attempt[^.]*own temporary worktree[^.]*not `delete`[^.]*only when it is proven that no changes of others or still-needed changes are lost[^.]*unclear ownership[^.]*no exception/;
  assert.match(riskLine, exception);
  assert.match(floors, exception);
});
