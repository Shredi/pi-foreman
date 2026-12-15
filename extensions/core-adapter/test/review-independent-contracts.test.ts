// Independent contracts kept after the loop launch stops were removed: reset events, permitted launches, finding keys and ask answers.
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { askAnsweredSome } from "../askhooks.ts";
import { findingKey } from "../reviewloop.ts";
import { execFileSync } from "node:child_process";
import { tick, untilComparisonIdle, world, type WorldOpts } from "./_r46world.ts";
import { FAIL_REPORT, codeReview, type Adapter } from "./_loopstop.ts";

const standard = { ceremony: { default: "standard" } };
const parented = { ceremony: { default: "standard" }, handoff: true, parent: true };
const prePr = async (a: Adapter, cwd: string, text: string): Promise<void> => {
  const r = await a.reviewLaunch("[pre-pr] review the change", { cwd });
  assert.equal(r.blocked, null);
  const before = await a.recordedReviews();
  assert.ok(a.record(r.id, { verdict: "fail", findings: [{ kind: "defect", file: "a.ts", class: "race", text, line: 1 }] }));
  await untilComparisonIdle(a, async () => { // the comparison runs on its own chain after the record
    a.endEvent({ runId: `run-${r.id}`, status: "completed", success: true, results: [{ agent: "reviewer", status: "completed", success: true, cwd, output: "x" }] });
    const end = Date.now() + 10_000;
    while ((await a.recordedReviews()) <= before) {
      assert.ok(Date.now() < end, "the review round was not recorded within 10 s");
      await tick(25);
    }
  }, `run-${r.id}`);
};
const custom = (customType: string, content = "update") => ({ role: "custom", customType, content, details: {} });

test("findingKey keys on file, line // 5 and class", () => {
  assert.equal(findingKey({ file: "x.ts", line: 4, class: "c" }), "at:x.ts:0:c");
  assert.equal(findingKey({ file: "x.ts", line: 5, class: "c" }), "at:x.ts:1:c");
  assert.equal(findingKey({ file: "src/a.ts", line: null, class: "" }), "at:src/a.ts:-:");
});

test("askAnsweredSome needs a non-error, non-cancelled result with at least one answer", () => {
  const answered = { answers: [{ questionIndex: 0, question: "How to go on?", kind: "option", answer: "retry" }], cancelled: false };
  assert.equal(askAnsweredSome(answered, false), true);
  assert.equal(askAnsweredSome(answered, true), false);
  assert.equal(askAnsweredSome({ answers: [], cancelled: false }, false), false);
  assert.equal(askAnsweredSome({ cancelled: false }, false), false);
  assert.equal(askAnsweredSome({ answers: [], cancelled: true, error: "no_ui" }, false), false);
  assert.equal(askAnsweredSome({ ...answered, cancelled: true }, false), false);
  assert.equal(askAnsweredSome(undefined, false), false);
});

test("an intercom message resets nothing; a parent brief emits one cap_reset by brief and launches stay permitted", async (t) => {
  const sent: NonNullable<WorldOpts["sent"]> = [];
  const w = world(t, { ...parented, sent });
  for (const args of [["init", "-q", "-b", "main"], ["commit", "-q", "--allow-empty", "-m", "seed"]]) execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: w.project });
  const hints = () => sent.filter(({ message }) => message.customType === "pi-foreman-review-comparison");
  const a = await w.adapter("startup");
  assert.equal(await a.launch("builder"), undefined);
  await prePr(a, w.project, "seed");
  assert.equal(hints().length, 0, "the seed alone compares nothing");
  const input = { action: "send", to: "parent-session", message: "Question: how do we go on?" };
  await a.checkCall("intercom", input);
  await a.fire("tool_result", { toolName: "intercom", toolCallId: "s1", input, details: { delivered: true }, content: [{ type: "text", text: "Message sent to parent-session" }], isError: false });
  await a.fire("message_end", { message: { role: "custom", customType: "intercom_message", details: { from: { id: "parent-session", name: "main" }, bodyText: "Answer: try again", message: { content: { text: "**From main**\n\nAnswer: try again" } } }, content: "Answer: try again" } });
  assert.equal((await w.traceEvents()).filter((r) => r.event === "cap_reset").length, 0);
  await prePr(a, w.project, "again");
  assert.equal(hints().length, 1, "the intercom exchange kept the seeded comparison");
  fs.writeFileSync(path.join(w.handoff, "brief-1.md"), "go on differently\n");
  assert.equal(await a.launch("builder"), undefined);
  assert.equal((await w.traceEvents()).filter((r) => r.event === "cap_reset" && r.by === "brief").length, 1);
  await prePr(a, w.project, "after brief");
  assert.equal(hints().length, 1, "the brief reset the comparison: the next FAIL is a new seed");
});

test("a subagent-notify custom run resets nothing and keeps launches permitted", async (t) => {
  const w = world(t, standard);
  const a = await w.adapter("startup");
  const msg = custom("subagent-notify", "Background task completed: **builder**");
  await a.fire("before_agent_start", { messageType: "custom", message: msg, systemPrompt: "", systemPromptOptions: { sections: {} } });
  await a.fire("message_end", { message: msg });
  await a.fire("agent_start", {});
  await a.fire("agent_end", {});
  assert.equal(await a.launch("builder"), undefined);
  assert.equal((await w.traceEvents()).filter((e) => e.event === "chain_clear" || e.event === "cap_reset").length, 0);
});

test("repeated FAILs, a PASS between and an owner prompt refuse no launch; second opinion and explorer run", async (t) => {
  const w = world(t, standard);
  const a = await w.adapter("startup");
  assert.equal(await codeReview(a, FAIL_REPORT, 1), null);
  assert.equal(await a.launch("builder"), undefined);
  assert.equal(await codeReview(a, FAIL_REPORT, 2), null);
  assert.equal(await a.launch("builder"), undefined);
  assert.equal((await a.reviewLaunch("[second-opinion] is the approach sound?")).blocked, null);
  assert.equal(await a.launch("explorer"), undefined);
  assert.equal(await codeReview(a, "Overall verdict: PASS", 3), null);
  await a.ownerPrompt();
  assert.equal(await a.launch("builder"), undefined);
  assert.equal((await w.traceEvents()).filter((r) => r.event === "launch_refused").length, 0);
});

test("a builder launched right after a FAIL run end is permitted and the round is still recorded", async (t) => {
  const w = world(t, standard);
  const a = await w.adapter("startup");
  const r = await a.reviewLaunch("review items 1 of the diff");
  assert.equal(r.blocked, null);
  a.endRun(r.id, FAIL_REPORT);
  assert.equal(await a.launch("builder"), undefined);
  const end = Date.now() + 10_000;
  while ((await a.recordedReviews()) < 1) {
    assert.ok(Date.now() < end, "the FAIL round was not recorded within 10 s");
    await tick(25);
  }
  assert.equal(await a.recordedReviews(), 1);
});
