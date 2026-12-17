// Send-side cap of compaction summaries (D2 of context-slim): strips file lists, splits sections including the
// split-turn tail, caps keep-end and keep-start sections, handles oversized blocks/lines/tables/fences, enforces the
// 36,000 total cap in priority order, and stays idempotent. Synthetic text only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { capSentSummary } from "../summaryshrink.ts";

const LISTS = "<read-files>\na.ts\nb.ts\n</read-files>\n\n<modified-files>\nc.ts\n</modified-files>";
const HIDE_OLD = /^- \(pi-foreman\) (\d+) older entries hidden here to keep the context small; the session file holds the full summary\.$/m;
const HIDE_FURTHER = /^- \(pi-foreman\) (\d+) further entries hidden here to keep the context small; the session file holds the full summary\.$/m;

function section(text: string, heading: string, nth = 0): string {
  const re = new RegExp(`^${heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*$`, "gm");
  let m: RegExpExecArray | null = null;
  for (let i = 0; i <= nth; i++) {
    m = re.exec(text);
    if (!m) assert.fail(`missing heading ${heading} (#${nth})`);
  }
  const rest = text.slice(m!.index);
  const next = /\n(?:#{2,3} |---(?=\n+(?:\*\*Turn Context \(split turn\):\*\*)))/.exec(rest.slice(heading.length));
  return (next ? rest.slice(0, heading.length + next.index) : rest).trimEnd();
}

function assertIdempotent(out: string, label: string): void {
  assert.equal(capSentSummary(out), out, `idempotence failed: ${label}`);
}

test("capSentSummary: strips file lists and leaves unclosed tag alone", () => {
  const body = `## Goal\nG\n\n## Critical Context\n- x\n\n${LISTS}\n\n## Next Steps\n- n\n\n${LISTS}`;
  const out = capSentSummary(body);
  assert.doesNotMatch(out, /<(read|modified)-files>/);
  assert.equal(out, "## Goal\nG\n\n## Critical Context\n- x\n\n## Next Steps\n- n");
  assertIdempotent(out, "file lists");
  const unclosed = "x\n<read-files>\na";
  assert.equal(capSentSummary(unclosed), unclosed);
  assertIdempotent(unclosed, "unclosed file tag");
});

test("capSentSummary: keep-end caps (Goal 3k, Constraints 4k, Done 3k, Key Decisions 4k, Critical Context 6k)", () => {
  const specs: [string, number, string][] = [
    ["## Goal", 3000, "goal"],
    ["## Constraints & Preferences", 4000, "rule"],
    ["### Done", 3000, "done"],
    ["## Key Decisions", 4000, "decision"],
    ["## Critical Context", 6000, "context"],
  ];
  for (const [heading, cap, tag] of specs) {
    const entries = Array.from({ length: 120 }, (_, i) => `- ${tag} ${String(i).padStart(3, "0")} ${"x".repeat(80)}`);
    const input = `${heading}\n${entries.join("\n")}`;
    const out = capSentSummary(input);
    assert.ok(out.length <= cap, `${heading} length ${out.length} > ${cap}`);
    assert.match(out, HIDE_OLD, `${heading} keeps older marker`);
    assert.ok(out.includes(`${tag} 119`), `${heading} keeps newest entry`);
    assert.ok(!out.includes(`${tag} 000`), `${heading} drops oldest entry`);
    assertIdempotent(out, heading);
  }
});

test("capSentSummary: Fix 2 fold lines are not merged with hidden-here markers", () => {
  const fix2 = "- [x] (pi-foreman) 9 older entries folded to keep the summary small; the ledger and git history hold the work.";
  const entries = Array.from({ length: 80 }, (_, i) => `- [x] item ${String(i).padStart(3, "0")} ${"d".repeat(80)}`);
  const out = capSentSummary(`### Done\n${fix2}\n${entries.join("\n")}`);
  assert.ok(out.length <= 3000);
  const m = HIDE_OLD.exec(out);
  assert.ok(m);
  // The cap retains 30 checklist items and hides 50 items plus the one Fix 2 line.
  assert.equal(Number(m[1]), 51);
  assertIdempotent(out, "fix2 unmerged");
});

test("capSentSummary: keep-start caps (In Progress 7k, Blocked 2k, Next Steps 3k, Progress 1.5k)", () => {
  const specs: [string, number, string][] = [
    ["### In Progress", 7000, "wip"],
    ["### Blocked", 2000, "blk"],
    ["## Next Steps", 3000, "step"],
    ["## Progress", 1500, "prog"],
  ];
  for (const [heading, cap, tag] of specs) {
    const entries = Array.from({ length: 140 }, (_, i) => `- ${tag} ${String(i).padStart(3, "0")} ${"y".repeat(80)}`);
    const input = `${heading}\n${entries.join("\n")}`;
    const out = capSentSummary(input);
    assert.ok(out.length <= cap, `${heading} length ${out.length} > ${cap}`);
    assert.match(out, HIDE_FURTHER, `${heading} keeps further marker`);
    assert.ok(out.includes(`${tag} 000`), `${heading} keeps first entry`);
    assert.ok(!out.includes(`${tag} 139`), `${heading} drops trailing entry`);
    assertIdempotent(out, heading);
  }
});

test("capSentSummary: split-turn tail keeps all three Pi sections of 1800 and cuts 4th+ sections at 6000", () => {
  const makeBlocks = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, i) => `- ${prefix} ${String(i).padStart(3, "0")} ${"t".repeat(70)}`).join("\n");
  const threeTail = [
    "## Goal\nshort goal",
    "---",
    "",
    "**Turn Context (split turn):**",
    "",
    `## Original Request\n${makeBlocks("req", 40)}`,
    "",
    `## Progress So Far\n${makeBlocks("prog", 40)}`,
    "",
    `## Context Needed to Continue\n${makeBlocks("ctx", 40)}`,
  ].join("\n");
  const out3 = capSentSummary(threeTail);
  const tailIdx = out3.indexOf("---");
  assert.ok(tailIdx >= 0);
  const tail3 = out3.slice(tailIdx);
  assert.ok(tail3.length <= 6000, `tail3 ${tail3.length}`);
  for (const h of ["## Original Request", "## Progress So Far", "## Context Needed to Continue"]) {
    const s = section(tail3, h);
    assert.ok(s.length <= 1800, `${h} ${s.length}`);
  }
  assert.ok(tail3.includes("ctx 000"), "Context Needed to Continue kept");
  assertIdempotent(out3, "three tail sections");

  const fiveTail = `${threeTail}\n\n## Extra Tail Four\n${makeBlocks("ex4", 30)}\n\n## Extra Tail Five\n${makeBlocks("ex5", 30)}`;
  const out5 = capSentSummary(fiveTail);
  const tail5 = out5.slice(out5.indexOf("---"));
  assert.ok(tail5.length <= 6000, `tail5 ${tail5.length}`);
  assert.ok(tail5.includes("## Context Needed to Continue"));
  assert.ok(!tail5.includes("## Extra Tail Five"));
  assert.match(tail5, HIDE_FURTHER);
  assertIdempotent(out5, "five tail sections");
});

test("capSentSummary: every tail section fits when the rendered total is 5976", () => {
  const tail = [
    "---\n\n**Turn Context (split turn):**\n",
    ...["Original Request", "Progress So Far", "Context Needed to Continue", "Notes", "End"].map(
      (heading, i) => `## ${heading}\n`.padEnd([1800, 1800, 1800, 500, 35][i], "x"),
    ),
  ].join("\n");
  assert.equal(tail.length, 5976);
  assert.equal(capSentSummary(tail), tail);
});

test("capSentSummary: unheaded lead text, unknown headings, and repeated headings get 1500", () => {
  const lead = Array.from({ length: 40 }, (_, i) => `lead line ${i} ${"l".repeat(60)}`).join("\n");
  const outLead = capSentSummary(`${lead}\n\n## Goal\nshort`);
  const beforeGoal = outLead.slice(0, outLead.indexOf("## Goal")).trimEnd();
  assert.ok(beforeGoal.length <= 1500, `lead ${beforeGoal.length}`);
  assert.ok(beforeGoal.includes("lead line 0"));
  assert.match(beforeGoal, HIDE_FURTHER);
  assertIdempotent(outLead, "lead text");

  const unknown = `## Custom One\n${Array.from({ length: 30 }, (_, i) => `- u1 ${i} ${"a".repeat(70)}`).join("\n")}\n\n### Custom Two\n${Array.from({ length: 30 }, (_, i) => `- u2 ${i} ${"b".repeat(70)}`).join("\n")}`;
  const outUnknown = capSentSummary(unknown);
  assert.ok(section(outUnknown, "## Custom One").length <= 1500);
  assert.ok(section(outUnknown, "### Custom Two").length <= 1500);
  assertIdempotent(outUnknown, "no known heading");

  const repeated = [
    `## Key Decisions\n${Array.from({ length: 80 }, (_, i) => `- d1-${String(i).padStart(2, "0")} ${"d".repeat(70)}`).join("\n")}`,
    `## Key Decisions\n${Array.from({ length: 80 }, (_, i) => `- d2-${String(i).padStart(2, "0")} ${"e".repeat(70)}`).join("\n")}`,
  ].join("\n\n");
  const outRep = capSentSummary(repeated);
  const firstKd = section(outRep, "## Key Decisions", 0);
  const secondKd = section(outRep, "## Key Decisions", 1);
  assert.ok(firstKd.length <= 4000 && firstKd.length > 1500, `first occurrence uses 4000 cap (${firstKd.length})`);
  assert.ok(secondKd.length <= 1500, `second occurrence uses 1500 cap (${secondKd.length})`);
  assertIdempotent(outRep, "repeated heading");
});

test("capSentSummary: oversized single block and single line cut cleanly within cap", () => {
  const multiLineBlock = `## Goal\n${Array.from({ length: 120 }, (_, i) => `  line-${String(i).padStart(3, "0")} ${"w".repeat(45)}`).join("\n")}`;
  const outBlock = capSentSummary(multiLineBlock);
  assert.ok(outBlock.length <= 3000, `oversized block ${outBlock.length}`);
  assert.ok(outBlock.includes("line-000"));
  assert.ok(!outBlock.includes("line-119"));
  assert.match(outBlock, HIDE_FURTHER);
  // cut happens on a line boundary (no truncated `line-NNN` prefix)
  const lines = outBlock.split("\n");
  assert.ok(lines.slice(1, -1).every((l) => /^  line-\d{3} w{45}$/.test(l)));
  assertIdempotent(outBlock, "oversized block");

  const singleLine = `## Goal\n- ${"z".repeat(6000)}`;
  const outLine = capSentSummary(singleLine);
  assert.ok(outLine.length <= 3000, `oversized line ${outLine.length}`);
  assert.match(outLine, HIDE_FURTHER);
  assertIdempotent(outLine, "oversized single line");
});

test("capSentSummary: a blank line does not displace an oversized bullet", () => {
  const out = capSentSummary(`## Goal\n\n- ${"x".repeat(4000)}`);
  assert.equal(out.length, 3000);
  assert.match(out, /^## Goal\n\n- x+\n- \(pi-foreman\) 1 further entries/);
  assertIdempotent(out, "oversized bullet after blank line");
});

test("capSentSummary: a character cut never splits an emoji", () => {
  for (const prefix of ["", "- "]) {
    const out = capSentSummary(`## Goal\n${prefix}${"😀".repeat(2000)}`);
    assert.ok(out.length >= 2999 && out.length <= 3000);
    assert.doesNotMatch(out, /[\uD800-\uDFFF]/u, "cut must not leave a lone surrogate");
    assertIdempotent(out, "emoji at cut");
  }
  const heading = capSentSummary(`## x${"😀".repeat(2000)}\n- item`);
  assert.doesNotMatch(heading, /[\uD800-\uDFFF]/u, "heading cut must not leave a lone surrogate");
  assert.ok(heading.length >= 1499 && heading.length <= 1500);
  assertIdempotent(heading, "emoji at heading cut");
});

test("capSentSummary: cut inside an open code fence closes the fence before the marker and stays idempotent", () => {
  const fencedBacktick = `## Goal\n\`\`\`ts\n${Array.from({ length: 120 }, (_, i) => `const x${i} = "${"a".repeat(40)}";`).join("\n")}\n\`\`\``;
  const outBt = capSentSummary(fencedBacktick);
  assert.ok(outBt.length <= 3000, `fenced backtick ${outBt.length}`);
  assert.match(outBt, /\n```\n- \(pi-foreman\) \d+ further entries hidden here/);
  assertIdempotent(outBt, "open backtick fence");

  const fencedTilde = `### Blocked\n~~~~bash\n${Array.from({ length: 90 }, (_, i) => `echo row_${i}_${"b".repeat(40)}`).join("\n")}\n~~~~`;
  const outTilde = capSentSummary(fencedTilde);
  assert.ok(outTilde.length <= 2000, `fenced tilde ${outTilde.length}`);
  assert.match(outTilde, /\n~~~~\n- \(pi-foreman\) \d+ further entries hidden here/);
  assertIdempotent(outTilde, "open tilde fence");
});

test("capSentSummary: tables stay whole when fitting and become one marker when oversized", () => {
  const smallTable = "| col1 | col2 |\n| --- | --- |\n| r1 | v1 |\n| r2 | v2 |";
  const oldEntries = Array.from({ length: 100 }, (_, i) => `- done ${i} ${"x".repeat(70)}`).join("\n");
  const keepTable = `### Done\n${oldEntries}\n\n${smallTable}`;
  const outKeep = capSentSummary(keepTable);
  assert.ok(outKeep.length <= 3000);
  assert.ok(outKeep.includes(smallTable), "fitting table kept whole");
  assertIdempotent(outKeep, "fitting table");

  const bigTableRows = Array.from({ length: 100 }, (_, i) => `| r${String(i).padStart(3, "0")} | ${"v".repeat(50)} |`).join("\n");
  const bigTable = `### Blocked\n\n| key | val |\n| --- | --- |\n${bigTableRows}\n`;
  const outBig = capSentSummary(bigTable);
  assert.ok(outBig.length <= 2000, `oversized table ${outBig.length}`);
  assert.doesNotMatch(outBig, /^\|/m);
  assert.equal(outBig.split("\n").length, 2);
  assert.match(outBig, HIDE_FURTHER);
  assertIdempotent(outBig, "oversized table");

  const hugeHeaderTable = `### Blocked\n| ${"h".repeat(2100)} | b |\n| --- | - |\n| 1 | 2 |`;
  const outHuge = capSentSummary(hugeHeaderTable);
  assert.ok(outHuge.length <= 2000, `huge header table ${outHuge.length}`);
  assert.ok(!outHuge.includes("| h"));
  assert.match(outHuge, HIDE_FURTHER);
  assertIdempotent(outHuge, "unfitting table header");
});

test("capSentSummary: an indented note does not break table detection", () => {
  const heading = "### Blocked";
  const note = "\n\n  note";
  const outHuge = capSentSummary(`${heading}\n| ${"h".repeat(2200)} |\n| --- |\n| a |${note}`);
  assert.equal(outHuge.split("\n").length, 2);
  assert.match(outHuge, HIDE_FURTHER);
  assertIdempotent(outHuge, "unfitting table with note");

  const table = "| h |\n| --- |\n| a |";
  const outRows = capSentSummary(`${heading}\n${table}\n| ${"b".repeat(2200)} |${note}`);
  const marker = HIDE_FURTHER.exec(outRows)?.[0];
  assert.ok(marker);
  assert.equal(outRows, `${heading}\n${marker}`);
  assertIdempotent(outRows, "oversized table with trailing note");
});

test("capSentSummary: tables after an indented lead note stay whole or become one marker", () => {
  const prefix = "### Blocked\n  note\n\n";
  const header = `| ${"h".repeat(1850)} |`;
  const delimiter = `| ${"-".repeat(40)} |`;
  const out = capSentSummary(`${prefix}${header}\n${delimiter}\n| ${"b".repeat(200)} |`);
  const marker = HIDE_FURTHER.exec(out)?.[0];
  assert.ok(marker);
  assert.equal(out, `${prefix}${marker}`, "no header or delimiter from the oversized table");
  assertIdempotent(out, "oversized table after note");

  const table = "| h |\n| --- |\n| a |";
  const fitting = capSentSummary(`${prefix}${table}\n  ${"x".repeat(2200)}`);
  const fittingMarker = HIDE_FURTHER.exec(fitting)?.[0];
  assert.ok(fittingMarker);
  assert.equal(fitting, `${prefix}${table}\n${fittingMarker}`);
  assertIdempotent(fitting, "fitting table after note");
});

test("capSentSummary: total cap 36,000 follows priority order and preserves protected sections", () => {
  const mk = (prefix: string, n: number, pad = 70) => Array.from({ length: n }, (_, i) => `- ${prefix} ${String(i).padStart(3, "0")} ${"p".repeat(pad)}`).join("\n");
  const lead = mk("lead", 22, 60);
  const goal = `## Goal\n${mk("goal", 45)}`;
  const constraints = `## Constraints & Preferences\n${mk("rule", 60)}`;
  const progress = `## Progress\n${mk("prog", 22, 60)}`;
  const done = `### Done\n${mk("done", 60)}`;
  const wip = `### In Progress\n${mk("wip", 95)}`;
  const blocked = `### Blocked\n${mk("blk", 35)}`;
  const decisions = `## Key Decisions\n${mk("dec", 60)}`;
  const decisionsRep = `## Key Decisions\n${mk("decrep", 30)}`;
  const other = `## Extra Notes\n${mk("oth", 30)}`;
  const next = `## Next Steps\n${mk("nxt", 45)}`;
  const crit = `## Critical Context\n${mk("crit", 85)}`;
  const tail = [
    "---",
    "",
    "**Turn Context (split turn):**",
    "",
    `## Original Request\n${mk("treq", 30)}`,
    "",
    `## Progress So Far\n${mk("tprog", 30)}`,
    "",
    `## Context Needed to Continue\n${mk("tctx", 30)}`,
  ].join("\n");

  const full = [lead, goal, constraints, progress, done, wip, blocked, decisions, decisionsRep, other, next, crit, tail].join("\n\n");
  const out = capSentSummary(full);
  assert.ok(out.length <= 36_000, `total ${out.length} > 36,000`);
  assertIdempotent(out, "total cap");

  // Protected sections match their individual section-capped output byte for byte
  assert.equal(section(out, "### In Progress"), capSentSummary(wip));
  assert.equal(section(out, "### Blocked"), capSentSummary(blocked));
  assert.equal(section(out, "## Next Steps"), capSentSummary(next));
  assert.equal(out.slice(out.indexOf("---")), capSentSummary(tail));

  // Small excess case: only Done shrinks; Key Decisions and Goal keep their section caps
  const smallOver = [
    `## Goal\n${mk("goal", 45)}`,
    `## Constraints & Preferences\n${mk("rule", 60)}`,
    `### Done\n${mk("done", 60)}`,
    `### In Progress\n${mk("wip", 95)}`,
    `### Blocked\n${mk("blk", 35)}`,
    `## Key Decisions\n${mk("dec", 60)}`,
    `## Next Steps\n${mk("nxt", 45)}`,
    `## Critical Context\n${mk("crit", 85)}`,
    tail,
  ].join("\n\n");
  const outSmall = capSentSummary(smallOver);
  assert.ok(outSmall.length <= 36_000, `smallOver ${outSmall.length}`);
  const smallDone = section(outSmall, "### Done");
  assert.match(smallDone, HIDE_OLD, "Done shrunk first");
  assert.equal(smallDone.split("\n").filter((line) => line.startsWith("- done ")).length, 1);
  assert.match(smallDone, /- done 059 /, "Done keeps its newest fitting block");
  assert.equal(section(outSmall, "## Key Decisions"), capSentSummary(decisions), "Key Decisions untouched when Done suffices");
  assert.equal(section(outSmall, "## Goal"), capSentSummary(goal), "Goal untouched");
  assertIdempotent(outSmall, "small over total cap");

  // Under more pressure, exhaust Done's savings before touching repeated Key Decisions.
  const withoutGoalShrink = [goal, constraints, progress, done, wip, blocked, decisions, decisionsRep, other, next, crit, tail].join("\n\n");
  const outMid = capSentSummary(withoutGoalShrink);
  assert.ok(outMid.length <= 36_000);
  assert.ok(section(outMid, "### Done").length < capSentSummary(done).length);
  const cappedRepeat = section(capSentSummary(`${decisions}\n${decisionsRep}`), "## Key Decisions", 1);
  assert.ok(section(outMid, "## Key Decisions", 1).length < cappedRepeat.length);
  assert.equal(section(outMid, "## Critical Context"), capSentSummary(crit));
  assert.equal(section(outMid, "## Goal"), capSentSummary(goal));
  assertIdempotent(outMid, "mid priority");
});

test("capSentSummary: each increment in budget pressure shrinks only the next priority", () => {
  // One block per section, so shrinking replaces exactly that block with a marker.
  const priority: [heading: string, direction: "older" | "further"][] = [
    ["### Done", "older"],
    ["## Key Decisions", "older"], // repeated occurrence, below the first one
    ["## Key Decisions", "older"],
    ["## Constraints & Preferences", "older"],
    ["## Extra Notes", "further"],
    ["", "further"], // lead shares the Progress bucket and comes first in document order
    ["## Progress", "further"],
    ["## Critical Context", "older"],
    ["## Goal", "older"],
  ];
  const order = [5, 8, 7, 6, 4, 3, 2, 1, 0];
  const makeSections = (shrinkThrough: number) => {
    const slots = priority.map(([heading, direction], i) => [
      ...(heading ? [heading] : []),
      i <= shrinkThrough
        ? `- (pi-foreman) 1 ${direction} entries hidden here to keep the context small; the session file holds the full summary.`
        : `- entry ${i} ${"x".repeat(400)}`,
    ].join("\n"));
    return order.map((i) => slots[i]).join("\n");
  };
  const full = makeSections(-1);
  for (let step = 0; step < priority.length; step++) {
    // Add non-shrinkable headings until the preceding step's result is one character over budget.
    const pad = 36_001 - makeSections(step - 1).length;
    const filler = Array.from({ length: Math.floor(pad / 80) }, (_, i) => `\n## Filler ${i}`.padEnd(80, "x")).join("");
    const suffix = filler + "x".repeat(pad % 80);
    const out = capSentSummary(full + suffix);
    assert.equal(out, makeSections(step) + suffix, `priority step ${step}: ${priority[step][0] || "lead"}`);
    assertIdempotent(out, `priority step ${step}`);
  }
});

test("capSentSummary: dropping whole sections counts each priority section only once", () => {
  const headings = ["### Done", "## Key Decisions", "## Constraints & Preferences", ...Array.from({ length: 400 }, (_, i) => `## Note ${i}`)];
  const out = capSentSummary(headings.map((heading) => `${heading}\n- ${"x".repeat(150)}`).join("\n"));
  assert.ok(out.length <= 36_000, `total ${out.length} > 36,000`);
  assertIdempotent(out, "whole sections");
});

test("capSentSummary: split-turn markers inside code fences are not section boundaries", () => {
  const input = ["## Goal", "```md", "---", "", "**Turn Context (split turn):**", "", "## Original Request", "```", "## Next Steps", "- act"].join("\n");
  assert.equal(capSentSummary(input), input);
  const long = input.replace("## Original Request", `## Original Request\n${"x".repeat(4000)}`);
  const out = capSentSummary(long);
  assert.match(out, /## Original Request\n```\n- \(pi-foreman\)/);
  assert.match(out, /## Next Steps\n- act$/);
  assertIdempotent(out, "fenced split-turn separator");
});

test("capSentSummary: oversized headings and many repeated protected headings cannot defeat the caps", () => {
  const longHeading = `## ${"h".repeat(40_000)}\n- item`;
  const cappedHeading = capSentSummary(longHeading);
  assert.ok(cappedHeading.length <= 1500);
  assert.match(cappedHeading, HIDE_FURTHER);
  assertIdempotent(cappedHeading, "oversized heading");

  const first = "### In Progress\n- first protected entry";
  const repeated = `### In Progress\n- ${"x".repeat(1600)}`;
  const manyHeadings = [first, ...Array<string>(400).fill(repeated)].join("\n");
  const out = capSentSummary(manyHeadings);
  assert.ok(out.length <= 36_000);
  assert.equal(section(out, "### In Progress"), first);
  assertIdempotent(out, "many repeated headings");
});

test("capSentSummary: 148k real-shaped summary ends <= 36,000 and is idempotent", () => {
  const mk = (prefix: string, n: number, pad = 90) => Array.from({ length: n }, (_, i) => `- ${prefix} ${String(i).padStart(4, "0")} ${"m".repeat(pad)}`).join("\n");
  const large = [
    `## Goal\n${mk("goal", 60)}`,
    `## Constraints & Preferences\n${mk("rule", 120)}`,
    "## Progress",
    `### Done\n${mk("done", 500)}`,
    `### In Progress\n${mk("wip", 120)}`,
    `### Blocked\n${mk("blk", 50)}`,
    `## Key Decisions\n${mk("dec", 200)}`,
    `## Next Steps\n${mk("nxt", 60)}`,
    `## Critical Context\n${mk("crit", 200)}`,
    LISTS,
    LISTS,
    "---",
    "",
    "**Turn Context (split turn):**",
    "",
    `## Original Request\n${mk("req", 40)}`,
    "",
    `## Progress So Far\n${mk("tprog", 40)}`,
    "",
    `## Context Needed to Continue\n${mk("tctx", 40)}`,
  ].join("\n\n");
  assert.ok(large.length >= 140_000, `input ${large.length}`);
  const out = capSentSummary(large);
  assert.ok(out.length <= 36_000, `148k summary shrunk to ${out.length}`);
  assert.doesNotMatch(out, /<(read|modified)-files>/);
  assert.ok(out.includes("## Context Needed to Continue"));
  assertIdempotent(out, "148k summary");
});
