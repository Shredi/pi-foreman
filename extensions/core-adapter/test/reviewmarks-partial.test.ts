import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { markPassItems } from "../reviewmarks.ts";
import { donePathOf, logPathOf } from "../ledgerrules.ts";
import { checkVerdictCall, type VerdictItem } from "../verdict.ts";
import { resolvePython } from "../python.ts";
import { defaultSpawner } from "../spawn.ts";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

const py = await resolvePython({ envPath: process.env.PI_FOREMAN_PYTHON, platform: process.platform, spawner: defaultSpawner });
const skip = !py.ok ? "no Python >= 3.13" : false;

// An item the reviewer gives result `open` with a note is the old PARTIAL: it is never marked, and its note goes to the ledger (reviewer: <note>).
const withLedger = async (fn: (file: string) => Promise<void>) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rmp-"));
  try {
    const file = path.join(dir, "LEDGER.md");
    fs.writeFileSync(file, "- [ ] 1. a\n- [ ] 2. b\n- [ ] 3. c\n- [x] 4. d\n- [ ] V. v\n");
    await fn(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

test("markPassItems marks pass items and notes open items that carry a note, only while the item is open", async () => {
  await withLedger(async (file) => {
    const marked: string[] = [];
    const noted: string[][] = [];
    const items: VerdictItem[] = [
      { id: 1, result: "pass", note: "ok" },
      { id: 2, result: "open", note: "config part only" },
      { id: 3, result: "open", note: "deploy open" },
      { id: 4, result: "open", note: "closed meanwhile" },
    ];
    const r = await markPassItems(items, file, async (n) => (marked.push(n), true), async (n, t) => (noted.push([n, t]), true));
    assert.deepEqual(r, { items: ["1"], skipped: [], noted: ["2", "3"] });
    assert.deepEqual(marked, ["1"]);
    assert.deepEqual(noted, [["2", "config part only"], ["3", "deploy open"]]);
  });
});

test("an open item without a note is not noted; V is never noted", async () => {
  await withLedger(async (file) => {
    const noted: string[] = [];
    const r = await markPassItems([{ id: 2, result: "open" }, { id: "V", result: "open", note: "not yet" }], file, async () => true, async (n) => (noted.push(n), true));
    assert.equal(r, null);
    assert.deepEqual(noted, []);
  });
});

test("the verdict check bounds a note: one line, at most 200 characters", () => {
  const ok = checkVerdictCall({ verdict: "pass", items: [{ id: 2, result: "open", note: "x".repeat(200) }] }, [2]);
  assert.ok("call" in ok);
  assert.equal(ok.call.items[0].note?.length, 200);
  assert.ok("error" in checkVerdictCall({ verdict: "pass", items: [{ id: 2, result: "open", note: "x".repeat(201) }] }, [2]));
  assert.ok("error" in checkVerdictCall({ verdict: "pass", items: [{ id: 2, result: "open", note: "a\nb" }] }, [2]));
});

test("integration: markByReview writes partial reviewer: <note> to .log without touching live .md and moves pass items to .done.md", { skip }, async (t) => {
  const entries: unknown[] = [];
  const base = reviewAllowOpts();
  const sessionManager = { getSessionId: () => process.env.PI_INTERCOM_SESSION_ID ?? "", getSessionFile: () => undefined, getEntries: () => entries, getBranch: () => entries };
  const a = await r11Rig(t, { default: "standard" }, {
    ...base,
    ctx: { ...base.ctx, sessionManager },
    piExtra: { appendEntry: (customType: string, data: unknown) => { if (customType === "pi-foreman-ledger-route") entries.push({ type: "custom", customType, data: JSON.parse(JSON.stringify(data)) }); } },
  });
  const ledger = path.join(a.project, ".workflow", "LEDGER-part.md");
  await a.toolDoing("write", { path: ledger }, () => fs.writeFileSync(ledger, "# Partial\nTier: standard\n\n- [ ] 1. done item\n- [ ] 2. open item\n- [ ] V. verify\n"));
  const input: Record<string, unknown> = { agent: "reviewer", task: "review items 1 and 2", items: [1, 2] };
  const l = await a.launch(input);
  assert.equal(l.res, undefined, l.res?.reason);
  await a.started(l.id, input, "part-run-1");
  assert.ok(a.record("part-run-1", { verdict: "pass", items: [{ id: 1, result: "pass" }, { id: 2, result: "open", note: "config part only" }] }));
  a.end({ runId: "part-run-1", agent: "reviewer", status: "completed", success: true, results: [{ agent: "reviewer", status: "completed", success: true, output: "see the record" }] });
  const doneFile = donePathOf(ledger);
  const logFile = logPathOf(ledger);
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && (!fs.existsSync(logFile) || !fs.readFileSync(logFile, "utf8").includes("reviewer: config part only"))) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const liveText = fs.readFileSync(ledger, "utf8");
  const doneText = fs.existsSync(doneFile) ? fs.readFileSync(doneFile, "utf8") : "";
  const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
  assert.match(doneText, /- \[x\] 1\. done item/);
  assert.doesNotMatch(liveText, /1\. done item/);
  assert.match(liveText, /- \[ \] 2\. open item\n/);
  assert.doesNotMatch(liveText, /reviewer: config part only/);
  assert.match(logText, /\[2\] reviewer: config part only/);
  assert.match(logText, /\[1\] verified by reviewer PASS \(run part-run/);
});
