// judge-go D2: the judge reads the whole task, brief or owner message by a virtual name; the harness serves it from its own texts.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MAX_READ_BUDGET, judgeReadScope, readLogPaths, readPaths, readsUnchanged, virtualName } from "../judgereads.ts";
import type { JudgeReadScope } from "../judgereads.ts";

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "judge-virt-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const home = path.join(tmp, "home");
const agent = path.join(home, ".pi", "agent");
const wt = path.join(home, "proj");
for (const d of [agent, wt]) fs.mkdirSync(d, { recursive: true });
const base = judgeReadScope({ cwd: wt, worktree: wt, agentDir: agent, home, platform: process.platform, config: {} }) as JudgeReadScope;
const withTexts = (texts: JudgeReadScope["texts"]): JudgeReadScope => ({ ...base, texts });
const read = (name: string, s: JudgeReadScope, budget = { left: MAX_READ_BUDGET }) => {
  const r = readPaths([name], s, budget);
  return { rec: r.records[0], block: r.blocks[0] };
};

test("virtualName: exact names (with an optional window) only", () => {
  assert.equal(virtualName("pi-foreman:task")?.field, "task");
  assert.equal(virtualName("pi-foreman:brief")?.field, "brief");
  assert.equal(virtualName("pi-foreman:owner-message")?.field, "owner");
  assert.deepEqual(virtualName("pi-foreman:task#L2-5")?.window, { from: 2, to: 5 });
  for (const n of ["./pi-foreman:task", "pi-foreman:taskx", "xpi-foreman:task", "pi-foreman:task/", "pi-foreman:"]) assert.equal(virtualName(n), null, n);
});

test("a virtual name serves the whole text, masked, capped and windowed; absent text is not found", () => {
  const middle = "the owner's go: deploy to production now";
  const task = `${"a".repeat(6000)}\n${middle}\n${"b".repeat(100)}`;
  const s = withTexts({ task });
  const r = read("pi-foreman:task", s);
  assert.equal(r.rec.outcome, "ok");
  assert.match(r.block.body, /deploy to production now/);
  const win = read("pi-foreman:task#L2-2", withTexts({ task: "l1\nl2 go\nl3" }));
  assert.match(win.block.body, /l2 go/);
  assert.doesNotMatch(win.block.body, /l3/);
  const secret = read("pi-foreman:task", withTexts({ task: "key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 end" }));
  assert.doesNotMatch(secret.block.body, /abcdefghijklmnopqrstuvwxyz0123456789/);
  const big = read("pi-foreman:task", withTexts({ task: "z".repeat(40000) }));
  assert.ok(big.block.body.length < 20000, "capped at the file cap");
  assert.equal(read("pi-foreman:brief", s).rec.outcome, "not-found");
  assert.equal(read("pi-foreman:task", base).rec.outcome, "not-found");
  assert.equal(read("pi-foreman:task", s, { left: 0 }).rec.outcome, "budget");
  const b = { left: MAX_READ_BUDGET };
  read("pi-foreman:task", s, b);
  assert.ok(b.left < MAX_READ_BUDGET, "counts in the budget");
});

test("virtual windows retain 400 lines and 16384 UTF-16 units", () => {
  const lines = Array.from({ length: 401 }, (_, i) => `line ${i + 1}`).join("\n");
  const short = read("pi-foreman:task", withTexts({ task: lines })).block.body;
  assert.match(short, /^lines 1-400\n/);
  assert.match(short, /#L401-800\]/);
  assert.doesNotMatch(short, /\nline 401(?:\n|$)/);
  const wide = read("pi-foreman:task", withTexts({ task: "z".repeat(20000) })).block.body;
  assert.match(wide, /\[cut at 16384 characters\]/);
});

test("a withheld call has no read scope at all; ./pi-foreman:task and pi-foreman:taskx go to the filesystem", () => {
  fs.writeFileSync(path.join(wt, "pi-foreman:taskx"), "file text\n");
  const s = withTexts({ task: "virtual text" });
  const x = read("pi-foreman:taskx", s);
  assert.match(x.block.body, /file text/);
  assert.doesNotMatch(x.block.body, /virtual text/);
  assert.doesNotMatch(read("./pi-foreman:task", s).block.body, /virtual text/);
});

test("readsUnchanged skips only exact virtual names; the log names a virtual read by name", () => {
  const s = withTexts({ task: "t" });
  const recs = readPaths(["pi-foreman:task", "pi-foreman:task#L1-1"], s, { left: MAX_READ_BUDGET }).records;
  assert.equal(readsUnchanged(recs, s), true);
  assert.deepEqual(readLogPaths(recs, s), ["pi-foreman:task", "pi-foreman:task"]);
  const fs1 = readPaths(["./pi-foreman:task"], s, { left: MAX_READ_BUDGET }).records;
  assert.notEqual(readLogPaths(fs1, s)[0], "pi-foreman:task");
  fs.writeFileSync(path.join(wt, "pi-foreman:taskx"), "a");
  const fr = readPaths(["pi-foreman:taskx"], s, { left: MAX_READ_BUDGET }).records;
  fs.writeFileSync(path.join(wt, "pi-foreman:taskx"), "longer text");
  assert.equal(readsUnchanged(fr, s), false, "a file named like a virtual name is statted");
});
