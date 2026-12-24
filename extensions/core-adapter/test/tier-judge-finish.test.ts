// Tier judge (ledger item 9): the finish gating of the trivial check (index.ts trivialFinishCheck) and the readers of `s.work.edits` after the counting was removed.
// Real adapter over a temp world; a real git repo where the diff is read, the world's empty `.git` (no work tree: `unmeasured`) where it is not.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tick, world } from "./_r46world.ts";
import { prNote, REMINDER, setup } from "./_hsrig.ts";

type W = ReturnType<typeof world>;
type A = Awaited<ReturnType<W["adapter"]>>;
const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" }).trim();

function repo(w: W): void {
  fs.rmSync(path.join(w.project, ".git"), { recursive: true });
  git(w.project, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(w.project, ".gitignore"), ".workflow/\n");
  fs.writeFileSync(path.join(w.project, "a.txt"), "a\n");
  git(w.project, "add", "-A");
  git(w.project, "commit", "-q", "-m", "seed");
}
const triage = async (a: A, params: Record<string, unknown>) => a.tool("foreman_triage")!.execute("tr", { reason: "test", ...params }, undefined, undefined, a.ctx);
const settle = (a: A) => a.fire("agent_before_settle", { outcome: "completed", entries: [] }) as Promise<{ entries?: { content?: string }[] } | undefined>;
const tierOf = (w: W) => (w.ceremonyEntries().at(-1)!.data as { tier: string }).tier;
const escalated = async (w: W) => (await w.traceEvents()).filter((e) => e.event === "triage_escalated").map((e) => e.reason);
const SCHEMA = "db/schema.sql";
const put = (w: W, rel: string, text = "x\n") => {
  fs.mkdirSync(path.dirname(path.join(w.project, rel)), { recursive: true });
  fs.writeFileSync(path.join(w.project, rel), text);
};
/** A builder launch that ended. */
async function builderRan(a: A): Promise<void> {
  const l = await a.agentLaunch("builder", "build the widget");
  assert.equal(l.blocked, null, String(l.blocked));
  await a.endRunAs(l.id, "builder", "done");
  await tick(50);
}
/** The foreman's own project edit through its write tool (bounded edit mode). */
async function ownEdit(w: W, a: A, rel: string, text = "x\n"): Promise<void> {
  put(w, rel, text);
  const r = await a.call("write", { path: path.join(w.project, rel), content: text });
  assert.equal(r.block, undefined, JSON.stringify(r.block));
}
const BOUNDED = { default: "trivial", foremanEdits: "bounded" };

test("a trivial session with no work is not checked: a schema file it did not touch raises nothing", async (t) => {
  const w = world(t, { git: "real", ceremony: { default: "trivial" } });
  repo(w);
  const a = await w.adapter("startup");
  await triage(a, { tier: "trivial" });
  put(w, SCHEMA);
  await settle(a);
  assert.equal(tierOf(w), "trivial");
  assert.deepEqual(await escalated(w), []);
});

test("a schema file raises a trivial session after a builder ran", async (t) => {
  const w = world(t, { git: "real", ceremony: { default: "trivial" } });
  repo(w);
  const a = await w.adapter("startup");
  await triage(a, { tier: "trivial" });
  await builderRan(a);
  put(w, SCHEMA);
  await settle(a);
  assert.equal(tierOf(w), "standard");
  assert.deepEqual(await escalated(w), ["schema"]);
});

test("a schema file still raises after a foreman lowering to trivial", async (t) => {
  const w = world(t, { git: "real", ceremony: { default: "standard" } });
  repo(w);
  const a = await w.adapter("startup");
  await triage(a, { tier: "standard" });
  await a.writeLedger("# Ledger: x\nTier: standard\n\n- [ ] 1. item\n- [ ] V. fresh-eyes verification passed\n");
  await builderRan(a);
  assert.equal(((await triage(a, { tier: "trivial", risk: [] })) as { details: { decision: string } }).details.decision, "lowered");
  put(w, SCHEMA);
  await a.writeLedger("# Ledger: x\nTier: trivial\n\n- [x] 1. item\n"); // the item is done: the stop guard has nothing open
  await settle(a);
  assert.equal(tierOf(w), "standard");
  assert.deepEqual(await escalated(w), ["schema"]);
});

test("a schema file raises after the foreman's own edits in bounded mode (no builder ran)", async (t) => {
  const w = world(t, { git: "real", ceremony: BOUNDED });
  repo(w);
  const a = await w.adapter("startup");
  await triage(a, { tier: "trivial" });
  await ownEdit(w, a, SCHEMA);
  await settle(a);
  assert.equal(tierOf(w), "standard");
  assert.deepEqual(await escalated(w), ["schema"]);
});

test("without a git work tree `unmeasured` raises only when a builder ran, not for the foreman's own edits", async (t) => {
  const own = world(t, { ceremony: BOUNDED });
  const a = await own.adapter("startup");
  await triage(a, { tier: "trivial" });
  await ownEdit(own, a, "src/a.ts");
  await settle(a);
  assert.equal(tierOf(own), "trivial");
  assert.deepEqual(await escalated(own), []);

  const built = world(t, { ceremony: { default: "trivial" } });
  const b = await built.adapter("startup");
  await triage(b, { tier: "trivial" });
  await builderRan(b);
  await settle(b);
  assert.equal(tierOf(built), "standard");
  assert.deepEqual(await escalated(built), ["unmeasured"]);
});

test("the no-change finish reads s.work.edits: an edit that left the tree clean is still work", async (t) => {
  const run = async (edit: boolean) => {
    const w = world(t, { git: "real", ceremony: BOUNDED });
    repo(w);
    const a = await w.adapter("startup");
    await triage(a, { tier: "trivial" }); // the foreman edits only at trivial; the task then turns out to be standard
    if (edit) await ownEdit(w, a, "a.txt", "a\n"); // same content as HEAD: the tree stays clean
    await triage(a, { tier: "standard" });
    await a.writeLedger("# Ledger: x\nTier: standard\n\n- [x] 1. item\n- [x] V. fresh-eyes verification passed\n");
    await settle(a);
    return (await w.traceEvents()).some((e) => e.event === "ceremony_gate" && e.reason === "no_change");
  };
  assert.equal(await run(false), true, "no work: the no-change valve lets it finish");
  assert.equal(await run(true), false, "one project edit: the valve does not apply");
});

test("the high-stakes heavy reason reads s.work.edits: a heavy session with only the foreman's own edit owes the review", async (t) => {
  const { w, a } = await setup(t, { tier: "heavy", noOwner: true, ceremony: { foremanEdits: "bounded" } });
  await triage(a, { tier: "trivial" }); // the foreman edits only at trivial; the task is then judged heavy
  await ownEdit(w, a, "src/own.ts");
  assert.equal(await prNote(a), "", "trivial: the heavy reason does not apply");
  await triage(a, { tier: "heavy" });
  assert.match(await prNote(a), REMINDER);
});
