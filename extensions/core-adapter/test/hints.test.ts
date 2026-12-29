import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { addHints, citedItems, formatLogLine, hintTargets, hintText, HINT_LEN, ledgerHint, LOG_LINE_LEN, writeHint, HintLog } from "../hints.ts";
import { RetroState } from "../retro.ts";
import { buildDigest, countersLine, extractRetro, lastAssistantText, retroEntry, knownLimitsArg, modelRetroPrompt, MODEL_RETRO_PROMPT, KNOWN_LIMITS_MAX_CHARS, DIGEST_MAX_LINES } from "../retrodigest.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const LEDGER = "# L\n\n- [ ] 1. a\n- [x] 2. b\n```\n- [ ] 1. fenced\n```\n- [ ] V. verify\n";

test("hints: at most 3 per item, oldest dropped, other items untouched", () => {
  let f = LEDGER;
  for (let i = 1; i <= 5; i++) f = addHints(f, ["1"], hintText("2026-10-09", `h${i}`)).file;
  assert.equal(f, "# L\n\n- [ ] 1. a\n  > 2026-10-09 h3\n  > 2026-10-09 h4\n  > 2026-10-09 h5\n- [x] 2. b\n```\n- [ ] 1. fenced\n```\n- [ ] V. verify\n");
  const r = addHints(f, ["9", "V"], hintText("2026-10-09", "x"));
  assert.deepEqual(r.added, ["V"]);
  assert.ok(r.file.endsWith("- [ ] V. verify\n  > 2026-10-09 x\n"));
  assert.equal(addHints("- [ ] 1. a\r\n- [ ] V. v\r\n", ["1"], "> d t").file, "- [ ] 1. a\r\n  > d t\r\n- [ ] V. v\r\n");
});

test("hints: one line, bounded; targets fall back to V", () => {
  const h = hintText("2026-10-09", `a\nb ${"z".repeat(300)}`);
  assert.equal(h.length, HINT_LEN);
  assert.ok(h.startsWith("> 2026-10-09 a b z"));
  assert.deepEqual(citedItems("fix items 1, 3 and V; see #4\n2. quoted line"), ["1", "3", "V", "4", "2"]);
  assert.deepEqual(hintTargets(["1", "7"], LEDGER), ["1"]);
  assert.deepEqual(hintTargets([], LEDGER), ["V"]);
  assert.deepEqual(hintTargets([], "- [ ] 1. a\n"), []);
  assert.equal(ledgerHint("status", "", "", undefined), null);
  assert.deepEqual(ledgerHint("add", "", "added 5: - [ ] 5. e", "e"), { ids: ["5"], text: "ledger add: e" });
  assert.deepEqual(ledgerHint("mark", "1,V", "", undefined), { ids: ["1", "V"], text: "ledger mark" });
});

test("digest: open items, closed since last, last 8 hints, bounded", () => {
  const hints = Array.from({ length: 12 }, (_, i) => `1: 2026-10-09 h${i}`);
  const d = buildDigest({ ledgerPath: "/w/.workflow/LEDGER-x.md", ledger: LEDGER, closedBefore: new Set(), hints });
  assert.match(d.text, /LEDGER-x\.md is the source of truth/);
  assert.match(d.text, /Open items: 2\n- \[ \] 1\. a\n- \[ \] V\. verify/);
  assert.match(d.text, /Closed since the last compaction: 2/);
  assert.ok(!d.text.includes("h3\n") && d.text.includes("h4") && d.text.includes("h11"));
  assert.match(buildDigest({ ledgerPath: "/l", ledger: LEDGER, closedBefore: d.closed, hints: [] }).text, /Closed since the last compaction: none/);
  const big = Array.from({ length: 80 }, (_, i) => `- [ ] ${i + 1}. item`).join("\n");
  const b = buildDigest({ ledgerPath: "/l", ledger: big, closedBefore: new Set(), hints }).text.split("\n");
  assert.equal(b.length, DIGEST_MAX_LINES);
  assert.ok(b.some((l) => /more open item\(s\)/.test(l)));
});

test("retro: extract the section, counters line, entry, assistant text", () => {
  const s = "## Goal\nx\n\n## Retro\n- missing: allow rule for make\n- enhance: brief\n\n## Next\ny";
  assert.equal(extractRetro(s), "- missing: allow rule for make\n- enhance: brief");
  assert.equal(extractRetro("no section"), null);
  assert.equal(extractRetro(`## Retro\n${"l\n".repeat(20)}`)?.split("\n").length, 10);
  assert.equal(countersLine(null), "counters: no data");
  assert.equal(countersLine({ trace: { guard_blocks: { g: 2 }, overlay_blocks: 1, rereviews: 1, budget_hits: 2, rung_up: 1, child_read_budget: 0, review_defer_headless: 3, turns: 7 }, review: { human_denied: 1 } }), "counters: denies=4 rereviews=1 budget_hits=2 rung_up=1 child_read_budget=0 review_defer_headless=3 turns=7");
  assert.match(retroEntry({ when: new Date("2026-10-09T10:00:00.123Z"), reason: "threshold", counters: "counters: x", retro: null }), /^## 2026-10-09T10:00:00Z compaction \(threshold\)\n\ncounters: x\n\n\(the compaction summary has no Retro section\)/);
  assert.equal(lastAssistantText([{ role: "assistant", content: [{ type: "text", text: "a" }] }, { role: "user", content: "u" }]), "a");
});

test("D16: retro digest distinguishes foreman picks from harness picks without labelling old traces", () => {
  const legacy = { rung_up: 2 };
  assert.doesNotMatch(countersLine({ trace: legacy }), /builder picks/);
  assert.match(countersLine({ trace: { ...legacy, builder_model_picks: { foreman: 2, harness: 3 } } }), /builder picks \(foreman\/harness\)=2\/3/);
});

test("known limits: the flag is parsed and the block is capped; empty adds nothing", () => {
  assert.equal(knownLimitsArg("--model --known-limits /opt/k.md"), "/opt/k.md");
  assert.equal(knownLimitsArg("--model"), null);
  assert.equal(modelRetroPrompt(null), MODEL_RETRO_PROMPT);
  assert.equal(modelRetroPrompt("  "), MODEL_RETRO_PROMPT);
  const p = modelRetroPrompt("x".repeat(KNOWN_LIMITS_MAX_CHARS + 50));
  assert.match(p, /rig facts, not harness gaps; do not list them under Missing:/);
  assert.equal(p.split("x").length - 1, KNOWN_LIMITS_MAX_CHARS);
});

test("log-file hints: LOG_LINE_LEN=260, formatLogLine preserves 200-char reviewer notes, writeHint appends .log and skips live .md", () => {
  assert.equal(LOG_LINE_LEN, 260);
  const note200 = `reviewer: ${"a".repeat(190)}`;
  assert.equal(note200.length, 200);
  const full = formatLogLine("2026-12-18", ["1"], `  ${note200}\n\t\x07  `);
  assert.equal(full, `2026-12-18 [1] ${note200}`);
  assert.ok(full.length < LOG_LINE_LEN);
  assert.equal(formatLogLine("2026-12-18", [], "hi"), "2026-12-18 [-] hi");
  const clipped = formatLogLine("2026-12-18", ["1"], "z".repeat(300));
  assert.equal(clipped.length, LOG_LINE_LEN);
  assert.ok(clipped.endsWith("…"));

  const dir = mkTestTmp("hints-log-");
  try {
    const ledger = path.join(dir, "LEDGER-demo.md");
    const logFile = path.join(dir, "LEDGER-demo.log");
    fs.writeFileSync(ledger, LEDGER, "utf8");
    const hlog = new HintLog();
    const res = writeHint(ledger, ["1", "1", "v"], "reviewer: PASS", hlog, { now: new Date("2026-12-18T10:00:00Z") });
    assert.deepEqual(res, ["1", "V"]);
    assert.equal(fs.readFileSync(ledger, "utf8"), LEDGER);
    assert.equal(fs.readFileSync(logFile, "utf8"), "2026-12-18 [1,V] reviewer: PASS\n");
    assert.deepEqual(hlog.last(2), ["1: 2026-12-18 reviewer: PASS", "V: 2026-12-18 reviewer: PASS"]);
    assert.deepEqual(writeHint(path.join(dir, "LEDGER-missing.md"), ["1"], "x"), []);
    assert.deepEqual(writeHint(null, ["1"], "x"), []);
  } finally {
    rmTestTmp(dir);
  }
});

test("log-file hints: symlink or directory .log is refused via onFail", () => {
  const dir = mkTestTmp("hints-symlink-");
  try {
    const ledger = path.join(dir, "LEDGER-sym.md");
    const logFile = path.join(dir, "LEDGER-sym.log");
    fs.writeFileSync(ledger, LEDGER, "utf8");
    fs.mkdirSync(logFile);
    const fails: unknown[] = [];
    assert.deepEqual(writeHint(ledger, [], "msg", undefined, { onFail: (f) => fails.push(f) }), []);
    assert.deepEqual(fails, [{ code: "EISDIR", attempts: 0 }]);

    fs.rmSync(logFile, { recursive: true });
    const target = path.join(dir, "outside.txt");
    fs.writeFileSync(target, "keep", "utf8");
    fs.symlinkSync(target, logFile);
    const symFails: unknown[] = [];
    assert.deepEqual(writeHint(ledger, ["1"], "msg", undefined, { onFail: (f) => symFails.push(f) }), []);
    assert.deepEqual(symFails, [{ code: "ELOOP", attempts: 0 }]);
    assert.equal(fs.readFileSync(target, "utf8"), "keep");
  } finally {
    rmTestTmp(dir);
  }
});

test("RetroState.prepare reads .done.md via readLedgerPair even when live has an unclosed fence", () => {
  const dir = mkTestTmp("retro-done-");
  try {
    const ledger = path.join(dir, "LEDGER-x.md");
    const done = path.join(dir, "LEDGER-x.done.md");
    fs.writeFileSync(ledger, "# L\n\n- [ ] 1. open\n```\nunclosed fence\n", "utf8");
    fs.writeFileSync(done, "- [x] 2. finished\n- [x] V. verified\n", "utf8");
    const retro = new RetroState();
    retro.prepare(ledger);
    retro.commit();
    assert.match(retro.digest, /Open items: 1/);
    assert.match(retro.digest, /Closed since the last compaction: 2, V/);
  } finally {
    rmTestTmp(dir);
  }
});
