import { test } from "node:test";
import assert from "node:assert/strict";
import { capSentSummary } from "../summaryshrink.ts";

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

test("capSentSummary: seeded summaries obey the cap, structural, and protected-section invariants", () => {
  let state = SEED;
  const pick = (n: number): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % n;
  };
  for (let trial = 0; trial < CASES; trial++) {
    const tables = new Map<string, string[]>();
    const scale = pick(100) < 30 ? 1 + pick(50) : 1 + pick(3800);
    const payload = (max: number): string => "🙂x".repeat(pick(Math.max(1, Math.floor(max / 3))));
    const blocks = (max: number): string => {
      switch (pick(7)) {
        case 0: return `- ${payload(max)}\n\n  continuation 🙂`;
        case 1: return `\n  ${payload(max)}\n\n    indented note`;
        case 2: {
          const id = tables.size;
          const header = `| H${id} ${payload(max)} | value |`;
          const rows = [header, "| :--- | ---: |", ...Array.from({ length: pick(8) }, (_, i) =>
            `| ${i} | ${payload(Math.floor(max / 3))} |`)];
          tables.set(header, rows);
          const before = ["", "  note\n\n", "- bullet before the table\n"][pick(3)];
          return `${before}${rows.join("\n")}\n\n  after the table`;
        }
        case 3:
        case 4: {
          const fence = (pick(2) ? "`" : "~").repeat(3 + pick(3));
          return [fence + "md", "### Heading inside code", TAIL_START, "| not a table |", payload(max), fence].join("\n");
        }
        case 5: return payload(max);
        default: return `\n\t\n- 🙂 ${payload(max)}`;
      }
    };
    const body = (max: number): string => Array.from({ length: 1 + pick(4) }, () => blocks(max)).join("\n");
    const main: string[] = pick(3) ? [] : [body(scale)];
    const protectedInputs = new Map<string, string>();
    const count = pick(20) ? pick(24) : 100 + pick(350);
    const width = count > 100 ? Math.min(scale, 150) : scale;
    for (let i = 0; i < count; i++) {
      const heading = pick(5) ? HEADINGS[pick(HEADINGS.length)] : `## Note ${i}${pick(10) ? "" : payload(width)}`;
      const section = `${heading}\n${body(width)}${pick(3) ? "" : "\n"}`;
      main.push(section);
      if (PROTECTED.has(heading) && !protectedInputs.has(heading)) protectedInputs.set(heading, section);
    }
    const tail = pick(3) ? "" : [TAIL_START + "\n", ...TAIL_HEADINGS.map((h) => `${h}\n${body(scale)}`),
      ...Array.from({ length: pick(4) }, (_, i) => `### Tail extra ${i}\n${body(scale)}`)].join("\n");
    const input = [...main, ...(tail ? [tail] : [])].join("\n");
    const label = `seed=0x${SEED.toString(16)}, case=${trial}, input size=${input.length}`;
    const out = capSentSummary(input);
    assert.ok(out.length <= 36_000, `${label}: output size=${out.length}`);
    assert.ok(capSentSummary(out) === out, `${label}: not idempotent`);
    assert.ok(!/[\uD800-\uDFFF]/u.test(out), `${label}: lone surrogate`);

    const lines = out.split("\n");
    const firstProtected = new Map<string, number>();
    let fence = "";
    let tailAt = -1;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (fence) {
        if (marker && marker[1].startsWith(fence) && marker[2].trim() === "") fence = "";
      } else if (marker) {
        fence = marker[1];
      } else if (line.startsWith("|")) {
        const table = tables.get(line);
        assert.ok(table && table.every((row, j) => lines[i + j] === row), `${label}: partial table`);
        i += table.length - 1;
      } else if (line === "---" && lines[i + 2] === TAIL_LABEL) {
        tailAt = i;
      } else if (tailAt === -1 && PROTECTED.has(line) && !firstProtected.has(line)) {
        firstProtected.set(line, i);
      }
    }
    assert.equal(fence, "", `${label}: unclosed fence`);
    for (const [heading, section] of protectedInputs) {
      const expected = capSentSummary(section);
      const start = firstProtected.get(heading);
      assert.ok(start !== undefined, `${label}: missing ${heading}`);
      // Checking the exact section-capped prefix also detects shortening that a marker could mask.
      assert.ok(lines.slice(start, start + expected.split("\n").length).join("\n") === expected,
        `${label}: shortened ${heading}`);
    }
    assert.ok((tailAt < 0 ? "" : lines.slice(tailAt).join("\n")) === capSentSummary(tail), `${label}: changed tail`);
  }
});
