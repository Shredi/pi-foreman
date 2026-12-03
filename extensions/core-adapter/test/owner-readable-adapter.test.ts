// Owner-readable wiring in the adapter: the checkpoint dialog shows the owner section first (warning when missing),
// the plan-review launch carries the owner facts, ask_user_question gets a project prefix (idempotent, label only in a child session)
// and a jargon hint on its result, foreman_show hints at a missing opening summary.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { world } from "./_r46world.ts";

const WITH = "# Widget\n\n## For the owner\nWe ship the widget.\nIt takes one builder.\n\n## Goal\nShip it.\n\n## Where this belongs\nThe harness.\n";

test("checkpoint dialog: the owner section comes before the plan summary", async (t) => {
  const w = world(t);
  fs.writeFileSync(w.planFile, WITH);
  const a = await w.adapter("startup");
  assert.equal(await a.review("PASS"), null);
  await a.checkpoint();
  const n = w.notes.find((m) => /Plan: Widget/.test(m))!;
  assert.ok(n, "the summary note exists");
  assert.ok(n.startsWith("Summary\n  We ship the widget."), n);
  assert.ok(n.indexOf("Summary") < n.indexOf("Plan: Widget"));
});

test("checkpoint dialog: a plan without the section gets the warning line first and is not refused", async (t) => {
  // D7: a verdict counts only for the plan text the reviewer read, and a [plan-review] launch is refused for a plan without the section (plan_form), so a plan
  // without it can never carry a plan-review verdict. The plan-review gate is off here (planReview.heavy false); the warning and the approval are what is pinned.
  const w = world(t, { ceremony: { planReview: { heavy: false } } });
  const a = await w.adapter("startup");
  fs.writeFileSync(w.planFile, "# Widget\n\n## Goal\nShip it.\n");
  const r = await a.checkpoint();
  assert.equal(r.decision, "approve");
  const n = w.notes.find((m) => /Plan: Widget/.test(m))!;
  assert.ok(n.startsWith('⚠ No "Summary" section'), n);
});

test("ask_user_question: project prefix once, hint on a jargon result, main session has no label", async (t) => {
  const w = world(t);
  const a = await w.adapter("startup");
  const input = { questions: [{ question: "Change `index.ts`?", header: "Q", options: [{ label: "Yes", description: "ok" }, { label: "No", description: "no" }] }] };
  const first = await a.call("ask_user_question", input);
  assert.match(input.questions[0].question, /^\[[^\]·]+\] Change/);
  assert.ok(!input.questions[0].question.includes("·"), "no session label in a main session");
  assert.match(first.note, /reads like jargon/);
  const before = input.questions[0].question;
  await a.call("ask_user_question", input);
  assert.equal(input.questions[0].question, before, "idempotent");
  const plain = { questions: [{ question: "Should the page load faster?", header: "Q", options: [{ label: "Yes", description: "faster" }, { label: "No", description: "slower" }] }] };
  assert.equal((await a.call("ask_user_question", plain)).note, "");
});

test("ask_user_question in an opened session carries the session label", async (t) => {
  const w = world(t, { handoff: true });
  const labelled = path.join(path.dirname(w.handoff), "20260101-120000-widget-ship-abc123");
  fs.mkdirSync(labelled, { recursive: true });
  fs.copyFileSync(path.join(w.handoff, "child"), path.join(labelled, "child"));
  process.env.PI_FOREMAN_HANDOFF_DIR = labelled;
  const a = await w.adapter("startup");
  const input = { questions: [{ question: "Which way?", header: "Q", options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] }] };
  await a.call("ask_user_question", input);
  assert.match(input.questions[0].question, /^\[[^\]·]+ · widget-ship\] Which way\?$/);
});

test("foreman_show: the reply carries no opening hint, for a table or a plain opening", async (t) => {
  const w = world(t);
  const a = await w.adapter("startup");
  const show = a.tool("foreman_show");
  assert.ok(show, "the panel tool is registered in this rig");
  const run = async (markdown: string) => ((await show.execute("s", { title: "T", markdown }, undefined, undefined, a.ctx)) as { content: { text: string }[] }).content[0].text;
  assert.doesNotMatch(await run("| a | b |\n|---|---|\n"), /pi-foreman hint|plain 2-3 sentence/);
  assert.doesNotMatch(await run("This is about caching. It keeps pages fast.\n\n| a |\n"), /plain 2-3 sentence/);
});
