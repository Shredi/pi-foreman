import { test } from "node:test";
import assert from "node:assert/strict";
import { capSentSummary, checkCappedSummary } from "../summaryshrink.ts";
import { r11Rig } from "./_r11rig.ts";

const SEED = 0xc0ffee;
const CASES = 2_500;
const PROTECTED = new Set(["### In Progress", "### Blocked", "## Next Steps"]);
const HEADINGS = [
  "## Goal", "## Constraints & Preferences", "## Progress", "### Done", ...PROTECTED,
  "## Key Decisions", "## Critical Context", "## Notes", "### Details",
];
const TAIL_HEADINGS = ["## Original Request", "## Progress So Far", "## Context Needed to Continue"];
const TAIL_LABEL = "**Turn Context (split turn):**";
const TAIL_START = `---\n\n${TAIL_LABEL}`;
const MARKER = /^- \(pi-foreman\) \d+ (?:older|further) entries hidden here to keep the context small; the session file holds the full summary\.$/;

// Reference partition of the generated text. Match output sections in order (headings can repeat),
// and match exact units within each section, including blanks and continuations.
function sectionsOf(text: string): { heading: string; units: string[] }[] {
  const sections = [{ heading: "", units: [] as string[] }];
  const lines = text.split("\n");
  let fence = "";
  let table = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const { units } = sections[sections.length - 1];
    if (fence) {
      units[units.length - 1] += `\n${line}`;
      const close = line.match(/^ {0,3}(`+|~+)[ \t]*$/)?.[1];
      if (close?.startsWith(fence)) fence = "";
      continue;
    }
    if (MARKER.test(line)) continue;
    if (line === "---" && lines[i + 2] === TAIL_LABEL) {
      sections.push({ heading: TAIL_START, units: [] });
      i += 2;
      table = false;
    } else if (/^#{2,3} /.test(line)) {
      sections.push({ heading: line, units: [] });
    } else if (units.length && (table && line.startsWith("|") || !/^\S/.test(line))) {
      units[units.length - 1] += `\n${line}`;
    } else {
      units.push(line);
    }
    fence = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1] ?? "";
    table = line.startsWith("|");
  }
  for (const { units } of sections) {
    if (units.length > 1 && !units[0].trim()) units.splice(0, 2, `${units[0]}\n${units[1]}`);
  }
  return sections;
}

function assertWholeUnits(input: string, out: string, label: string): void {
  const source = sectionsOf(input);
  let from = 0;
  for (const { heading, units } of sectionsOf(out)) {
    const match = source.findIndex((section, i) => {
      if (i < from) return false;
      if (heading !== section.heading) {
        const level = section.heading.split(" ")[0];
        const marker = `- (pi-foreman) ${Math.max(1, section.units.length)} further entries hidden here to keep the context small; the session file holds the full summary.`;
        if (heading !== `${level} (pi-foreman) oversized heading hidden` || units.length ||
          section.heading.length + 1 + marker.length <= 1500) return false;
      }
      let j = 0;
      for (const unit of section.units) if (unit === units[j]) j++;
      return j === units.length;
    });
    assert.ok(match >= 0, `${label}: partial unit or heading in ${heading.slice(0, 60)} (from section ${from})`);
    from = match + 1;
  }
}

test("capSentSummary: seeded summaries obey the cap, structural, and protected-section invariants", async (t) => {
  const rig = await r11Rig(t, {}, { child: true });
  let state = SEED;
  const pick = (n: number): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % n;
  };
  const stats = { realistic: { cases: 0, fallbacks: 0 }, fenceHeavy: { cases: 0, fallbacks: 0 } };
  for (let trial = 0; trial < CASES; trial++) {
    const realistic = trial % 4 === 0;
    let fenceHeavy = false;
    const tables = new Map<string, string[]>();
    const scale = pick(100) < 30 ? 1 + pick(50) : 1 + pick(3800);
    const payload = (max: number): string => "🙂x".repeat(pick(Math.max(1, Math.floor(max / 3))));
    const bullets = (max: number): string => Array.from({ length: 10 + pick(20) }, (_, i) =>
      `- list item ${i} ${payload(Math.min(max, 180))}`).join("\n");
    const fenceWhitespace = ["", " ", "\t", " \t "];
    const blocks = (max: number): string => {
      switch (pick(10)) {
        case 0: return `- ${payload(max)}\n\n  continuation 🙂`;
        case 1: return `\n  ${payload(max)}\n\n    indented note`;
        case 2:
        case 7:
        case 8: {
          const id = tables.size;
          const kind = pick(3);
          const indent = kind === 1 ? "  " : "";
          const header = `${indent}| H${id} ${payload(max)} | value |`;
          const rows = [header, `${indent}| :--- | ---: |`, ...Array.from({ length: pick(8) }, (_, i) =>
            `${indent}| ${i} | ${payload(Math.floor(max / 3))} |`)];
          tables.set(header, rows);
          const before = kind === 1 ? "- bullet with table\n\n" : ["", "  note\n\n", "- bullet before the table\n"][pick(3)];
          const table = `${before}${rows.join("\n")}\n\n  after the table`;
          return kind === 2 ? `${bullets(max)}\n${table}\n${bullets(max)}` : table;
        }
        case 3:
        case 4:
        case 9: {
          const fence = (pick(2) ? "`" : "~").repeat(3 + pick(3));
          const indent = pick(4);
          fenceHeavy ||= !realistic;
          const lines = [" ".repeat(indent) + fence + "md" + fenceWhitespace[pick(4)],
            ...(realistic ? ["// column-0 code"] : ["### Heading inside code", TAIL_START]),
            "| not a table |", payload(max), " ".repeat(pick(4)) + fence + fence[0].repeat(pick(3)) + fenceWhitespace[pick(4)]];
          return pick(2) ? [bullets(max), ...lines, bullets(max)].join("\n") : lines.join("\n");
        }
        case 5: return payload(max);
        default: return `\n\t\n- 🙂 ${payload(max)}`;
      }
    };
    const body = (max: number, protectedSection = false): string => {
      const generated = Array.from({ length: 1 + pick(4) }, () => blocks(max)).join("\n");
      // In the realistic subset a protected section starts with prose, not a fenced unit.
      return realistic && protectedSection ? `- first item\n- second item\n${generated}` : generated;
    };
    const main: string[] = pick(3) ? [] : [body(scale)];
    const protectedInputs = new Map<string, string>();
    const count = pick(20) ? pick(24) : 100 + pick(350);
    const width = count > 100 ? Math.min(scale, 150) : scale;
    for (let i = 0; i < count; i++) {
      const heading = pick(5) ? HEADINGS[pick(HEADINGS.length)] : `## Note ${i}${pick(10) ? "" : payload(width)}`;
      const section = `${heading}\n${body(width, PROTECTED.has(heading))}${pick(3) ? "" : "\n"}`;
      main.push(section);
      if (PROTECTED.has(heading) && !protectedInputs.has(heading)) protectedInputs.set(heading, section);
      if (pick(30) === 0) {
        const level = PROTECTED.has(heading) ? heading.split(" ")[0] : "##";
        main.push(`${level} ${"🙂".repeat(pick(2) ? 746 : 1000)}\n- oversized heading body`);
      }
    }
    let tail = pick(3) ? "" : [TAIL_START + (pick(4) ? "\n" : `\n  ${"🙂".repeat(800 + pick(500))}`),
      ...TAIL_HEADINGS.map((h) => `${h}\n${body(scale, true)}`),
      ...Array.from({ length: pick(4) }, (_, i) => `### Tail extra ${i}\n${body(scale)}`)].join("\n");
    let unclosedProtected: string | undefined;
    if (pick(4) === 0 && !realistic) {
      fenceHeavy = true;
      unclosedProtected = tail ? undefined : [...PROTECTED].find((h) => !protectedInputs.has(h));
      const unclosed = [unclosedProtected ?? (tail ? "### Tail unclosed" : "## Goal"), "- before fence", "",
        " ".repeat(pick(4)) + "~~~txt", "## Not a heading", payload(scale)].join("\n");
      if (tail) tail += `\n${unclosed}`;
      else main.push(unclosed);
    }
    const normalized = [...main, ...(tail ? [tail] : [])].join("\n");
    const input = pick(2) ? normalized.replaceAll("\n", "\r\n") : normalized;
    const label = `seed=0x${SEED.toString(16)}, case=${trial}, input size=${input.length}`;
    const out = capSentSummary(input);
    assert.ok(out.length <= 36_000, `${label}: output size=${out.length}`);
    const subset = stats[fenceHeavy ? "fenceHeavy" : "realistic"];
    subset.cases++;
    const failed = checkCappedSummary(input, out);
    if (failed) {
      subset.fallbacks++;
      assert.ok(fenceHeavy && failed === "protected_headings", `${label}: unexpected checker fallback: ${failed}`);
      const messages = [{ role: "compactionSummary", summary: input, tokensBefore: 0, timestamp: 0 }];
      const result = await rig.fire("context_with_system", { messages }) as { messages?: typeof messages } | undefined;
      assert.equal((result?.messages ?? messages)[0].summary, input, `${label}: hook did not fall back to the original`);
    }
    assert.ok(capSentSummary(out) === out, `${label}: not idempotent`);
    assert.ok(!/[\uD800-\uDFFF]/u.test(out), `${label}: lone surrogate`);
    assert.ok(!out.includes("\r"), `${label}: CRLF not normalized`);
    assertWholeUnits(normalized, out, label);

    const lines = out.split("\n");
    const firstProtected = new Map<string, number>();
    let fence = "";
    let tailAt = -1;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (fence) {
        if (marker && marker[1].startsWith(fence) && /^[ \t]*$/.test(marker[2])) fence = "";
      } else if (marker) {
        fence = marker[1];
      } else if (line.trimStart().startsWith("|")) {
        const table = tables.get(line);
        assert.ok(table && table.every((row, j) => lines[i + j] === row), `${label}: partial table`);
        i += table.length - 1;
      } else if (line === "---" && lines[i + 2] === TAIL_LABEL) {
        tailAt = i;
      } else if (tailAt === -1 && PROTECTED.has(line) && !firstProtected.has(line)) {
        firstProtected.set(line, i);
      }
    }
    assert.ok(!fence, `${label}: unclosed fence survived`);
    for (const [heading, section] of protectedInputs) {
      const expected = capSentSummary(section);
      const start = firstProtected.get(heading);
      assert.ok(start !== undefined, `${label}: missing ${heading}`);
      // Checking the exact section-capped prefix also detects shortening that a marker could mask.
      assert.ok(lines.slice(start, start + expected.split("\n").length).join("\n") === expected,
        `${label}: shortened ${heading}`);
    }
    if (unclosedProtected) {
      const start = firstProtected.get(unclosedProtected);
      assert.ok(start !== undefined, `${label}: missing ${unclosedProtected}`);
      const section = sectionsOf(normalized).find((s) => s.heading === unclosedProtected)!;
      const prefix = [unclosedProtected, ...section.units.slice(0, -1)].join("\n");
      assert.equal(lines.slice(start, start + prefix.split("\n").length).join("\n"), prefix,
        `${label}: content before the unclosed unit was cut`);
      assert.match(lines[start + prefix.split("\n").length], MARKER, `${label}: missing unclosed-unit marker`);
    }
    assert.ok((tailAt < 0 ? "" : lines.slice(tailAt).join("\n")) === capSentSummary(tail), `${label}: changed tail`);
  }
  t.diagnostic(`checker fallbacks: ${stats.realistic.fallbacks}/${stats.realistic.cases} realistic, ${stats.fenceHeavy.fallbacks}/${stats.fenceHeavy.cases} fence-heavy`);
});
