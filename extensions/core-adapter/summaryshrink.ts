// Cleanup of the previous compaction summary before Pi's summarizer reads it (Fix 2 of compact-size).
// Pure text transform on the heading format of Pi's summarization prompt; it reads no meaning from the text.
//   1. Pi appends the cumulative <read-files>/<modified-files> lists to every summary and the model copies the
//      old ones into the new text, so the lists pile up: they are removed here (Pi appends one fresh list).
//   2. Above SUMMARY_BUDGET the time-ordered sections (Done, Key Decisions, Constraints & Preferences) fold
//      their oldest blocks into one line, down to a fixed cap each. Everything else stays byte-identical.

export const SUMMARY_BUDGET = 40_000;

/** Heading line -> cap in characters (the whole section, heading included). Time-ordered sections only. */
export const FOLD_CAPS: Readonly<Record<string, number>> = {
  "### Done": 12_000,
  "## Key Decisions": 8_000,
  "## Constraints & Preferences": 8_000,
};

export interface ShrinkResult {
  text: string;
  /** Number of file-list blocks removed. */
  fileListBlocksRemoved: number;
  /** Blocks dropped per folded section (heading line -> count). */
  folded: Record<string, number>;
  /** True when the result is still above the budget. */
  overBudget: boolean;
}

const FILE_TAGS = ["read-files", "modified-files"] as const;
const FOLD_DONE_RE = /^- \[x\] \(pi-foreman\) (\d+) older entries folded to keep the summary small; the ledger and git history hold the work\.$/;
const FOLD_OTHER_RE = /^- \(pi-foreman\) (\d+) older entries folded to keep the summary small\.$/;
const TAIL_RE = /\n---[ \t]*\n(?:[ \t]*\n)*\*\*Turn Context \(split turn\):\*\*/;
const TAIL_START_RE = /^---[ \t]*\n(?:[ \t]*\n)*\*\*Turn Context \(split turn\):\*\*/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HIDE_END_RE = /^- \(pi-foreman\) (\d+) older entries hidden here to keep the context small; the session file holds the full summary\.$/;
const HIDE_START_RE = /^- \(pi-foreman\) (\d+) further entries hidden here to keep the context small; the session file holds the full summary\.$/;

export function sessionFileLine(capped: string, file: string | undefined): string | null {
  if (!file || /[\r\n\u2028\u2029]/.test(file)) return null;
  if (!capped.split("\n").some((line) => HIDE_END_RE.test(line) || HIDE_START_RE.test(line))) return null;
  return `- (pi-foreman) Session file: ${file}. It holds the full summary (its last entry of type "compaction") and the earlier messages word for word, with the task or brief this session read.`;
}

const SENT_TOTAL_CAP = 36_000;
const SENT_TAIL_CAP = 6_000;
const SENT_TAIL_SECTION_CAP = 1_800;
const SENT_DEFAULT_CAP = 1_500;
const SENT_KEEP_END_CAPS: Readonly<Record<string, number>> = {
  "## Goal": 3_000,
  "## Constraints & Preferences": 4_000,
  "### Done": 3_000,
  "## Key Decisions": 4_000,
  "## Critical Context": 6_000,
};
const SENT_KEEP_START_CAPS: Readonly<Record<string, number>> = {
  "### In Progress": 7_000,
  "### Blocked": 2_000,
  "## Next Steps": 3_000,
  "## Progress": 1_500,
};
const SENT_PROTECTED = new Set(["### In Progress", "## Next Steps", "### Blocked"]);
const SENT_TAIL_PROTECTED = new Set(["## Original Request", "## Progress So Far", "## Context Needed to Continue"]);
const TABLE_ROW_RE = /^[ \t]*\|/;
const TABLE_DELIMITER_RE = /^[ \t]*\|(?:[ \t]*:?-+:?[ \t]*\|)*[ \t]*:?-+:?[ \t]*\|?[ \t]*$/;

function stripFileLists(text: string): { text: string; removed: number } {
  let out = text;
  let removed = 0;
  for (const tag of FILE_TAGS) {
    const open = `<${tag}>`;
    const close = `</${tag}>`;
    let from = 0;
    for (;;) {
      let start = out.indexOf(open, from);
      while (start > 0 && out[start - 1] !== "\n") start = out.indexOf(open, start + 1);
      if (start < 0) break;
      const end = out.indexOf(close, start + open.length);
      if (end < 0) break;
      const before = out.slice(0, start).replace(/\s+$/, "");
      const after = out.slice(end + close.length).replace(/^(?:[ \t]*\r?\n)+/, "").replace(/^[ \t]+/, "");
      out = before === "" ? after : after === "" ? before : `${before}\n\n${after}`;
      removed++;
      from = Math.max(0, before.length);
    }
  }
  return { text: out, removed };
}

/** Lines of one section body into blocks (arrays of lines); lines before the first block start join the first block. */
function cutBlocks(lines: string[]): string[][] {
  const blocks: string[][] = [];
  const pre: string[] = [];
  let fence: { ch: string; len: number } | null = null;
  let prev = "";
  for (const line of lines) {
    let starts = false;
    const m = FENCE_RE.exec(line);
    if (fence) {
      if (m && m[1][0] === fence.ch && m[1].length >= fence.len && m[2].trim() === "") fence = null;
    } else {
      starts = line !== "" && !/^\s/.test(line);
      if (starts && line.startsWith("|") && prev.startsWith("|")) starts = false;
      if (m) fence = { ch: m[1][0], len: m[1].length };
    }
    if (starts) blocks.push([...(blocks.length === 0 ? pre : []), line]);
    else if (blocks.length === 0) pre.push(line);
    else blocks[blocks.length - 1].push(line);
    prev = line;
  }
  if (blocks.length === 0) blocks.push(pre);
  return blocks;
}

function foldSection(heading: string, body: string[], cap: number): { lines: string[]; dropped: number } | null {
  const done = heading === "### Done";
  const foldRe = done ? FOLD_DONE_RE : FOLD_OTHER_RE;
  const foldLine = (n: number): string =>
    done
      ? `- [x] (pi-foreman) ${n} older entries folded to keep the summary small; the ledger and git history hold the work.`
      : `- (pi-foreman) ${n} older entries folded to keep the summary small.`;
  const size = (ls: string[]): number => ls.join("\n").length;
  if (size([heading, ...body]) <= cap) return null;
  let blocks = cutBlocks(body);
  let merged = 0;
  // An existing fold line sits alone at the top (after blank lines): count it in and replace it.
  const lead = blocks[0]?.findIndex((l) => l !== "");
  if (lead !== undefined && lead >= 0 && blocks[0].slice(lead).every((l) => l === "" || foldRe.test(l)) && foldRe.test(blocks[0][lead])) {
    merged = Number(foldRe.exec(blocks[0][lead])?.[1] ?? 0);
    blocks = blocks.slice(1);
  }
  // Running size: join("\n") length = sum of line lengths + (line count - 1); no rejoin per drop (linear).
  const lineCount = (b: string[]): number => b.length;
  const chars = (b: string[]): number => b.reduce((a, l) => a + l.length, 0);
  const sizes = blocks.map(chars);
  const counts = blocks.map(lineCount);
  let keptChars = sizes.reduce((a, n) => a + n, 0);
  let keptLines = counts.reduce((a, n) => a + n, 0);
  let first = 0;
  let dropped = 0;
  while (blocks.length - first > 1) {
    dropped++;
    keptChars -= sizes[first];
    keptLines -= counts[first];
    first++;
    const total = heading.length + foldLine(merged + dropped).length + keptChars + (keptLines + 2 - 1);
    if (total <= cap) break;
  }
  blocks = blocks.slice(first);
  if (dropped === 0) return null;
  return { lines: [heading, foldLine(merged + dropped), ...blocks.flat()], dropped };
}

export function shrinkPreviousSummary(text: string, opts: { keepFileLists: boolean }): ShrinkResult {
  let out = text;
  let removed = 0;
  if (!opts.keepFileLists) ({ text: out, removed } = stripFileLists(text));
  const result: ShrinkResult = { text: out, fileListBlocksRemoved: removed, folded: {}, overBudget: out.length > SUMMARY_BUDGET };
  if (out.length <= SUMMARY_BUDGET) return result;

  const tailAt = out.search(TAIL_RE);
  const headText = tailAt < 0 ? out : out.slice(0, tailAt);
  const tail = tailAt < 0 ? "" : out.slice(tailAt);
  const lines = headText.split("\n");
  // Cut into sections at `## ` / `### ` headings outside fenced code blocks.
  const sections: { heading: string | null; body: string[] }[] = [{ heading: null, body: [] }];
  let fence: { ch: string; len: number } | null = null;
  for (const line of lines) {
    const m = FENCE_RE.exec(line);
    let isHeading = false;
    if (fence) {
      if (m && m[1][0] === fence.ch && m[1].length >= fence.len && m[2].trim() === "") fence = null;
    } else if (m) {
      fence = { ch: m[1][0], len: m[1].length };
    } else {
      isHeading = /^#{2,3} /.test(line);
    }
    if (isHeading) sections.push({ heading: line, body: [] });
    else sections[sections.length - 1].body.push(line);
  }
  const outLines: string[] = [];
  for (const sec of sections) {
    if (sec.heading === null) {
      outLines.push(...sec.body);
      continue;
    }
    const key = sec.heading.trimEnd();
    const cap = FOLD_CAPS[key];
    const f = cap === undefined ? null : foldSection(key, sec.body, cap);
    if (f) {
      outLines.push(...f.lines);
      result.folded[key] = f.dropped;
    } else outLines.push(sec.heading, ...sec.body);
  }
  result.text = outLines.join("\n") + tail;
  result.overBudget = result.text.length > SUMMARY_BUDGET;
  return result;
}

export function capSentSummary(text: string): string {
  const { text: stripped } = stripFileLists(text.replaceAll("\r\n", "\n"));
  if (stripped === "") return "";

  const tailAt = findSentTail(stripped);
  const headText = tailAt < 0 ? stripped : stripped.slice(0, Math.max(0, tailAt - 1));
  const tailText = tailAt < 0 ? "" : stripped.slice(tailAt);

  const seen = new Set<string>();
  const mainSections: SentSection[] = headText === ""
    ? []
    : splitSections(headText).map((sec) => {
        if (sec.heading === null) {
          const lines = capSectionLines(null, sec.body, SENT_DEFAULT_CAP, "keep-start");
          return { heading: null, lines, key: null, isRepeated: false, mode: "keep-start" as const };
        }
        const key = sec.heading.trimEnd();
        const isRepeated = seen.has(key);
        seen.add(key);
        const mode: HideMode = key in SENT_KEEP_END_CAPS ? "keep-end" : "keep-start";
        const baseCap = SENT_KEEP_END_CAPS[key] ?? SENT_KEEP_START_CAPS[key] ?? SENT_DEFAULT_CAP;
        const cap = isRepeated ? SENT_DEFAULT_CAP : baseCap;
        const lines = capSectionLines(sec.heading, sec.body, cap, mode);
        return { heading: lines[0], lines, key, isRepeated, mode };
      });

  const outTail = tailText === "" ? "" : capTail(tailText, seen);

  const renderAll = (): string => {
    const main = mainSections.map((s) => s.lines.join("\n")).join("\n");
    if (main === "") return outTail;
    if (outTail === "") return main;
    return `${main}\n${outTail}`;
  };

  const rendered = renderAll();
  if (rendered.length <= SENT_TOTAL_CAP) return rendered;

  const buckets = Array.from({ length: 8 }, (): SentSection[] => []);
  for (const sec of mainSections) {
    if (sec.isRepeated) {
      buckets[1].push(sec);
      continue;
    }
    if (sec.key !== null && SENT_PROTECTED.has(sec.key)) continue;
    switch (sec.key) {
      case "### Done": buckets[0].push(sec); break;
      case "## Key Decisions": buckets[2].push(sec); break;
      case "## Constraints & Preferences": buckets[3].push(sec); break;
      case null:
      case "## Progress": buckets[5].push(sec); break;
      case "## Critical Context": buckets[6].push(sec); break;
      case "## Goal": buckets[7].push(sec); break;
      default: buckets[4].push(sec);
    }
  }
  const byPriority = buckets.flat();
  let excess = rendered.length - SENT_TOTAL_CAP;
  for (const sec of byPriority) {
    const curLen = sec.lines.join("\n").length;
    const shrunk = shrinkSentSection(sec, curLen - excess);
    const saved = curLen - shrunk.join("\n").length;
    if (saved <= 0) continue;
    sec.lines = shrunk;
    excess -= saved;
    if (excess <= 0) return renderAll();
  }

  // Arbitrarily many extra headings can exhaust the total budget even with only markers.
  // In that case drop whole unprotected sections in the same order, with one notice at the front.
  const dropped = new Set<SentSection>();
  for (const sec of byPriority) {
    dropped.add(sec);
    excess -= sec.lines.join("\n").length + 1;
    if (excess + hideLine("keep-start", dropped.size).length + 1 <= 0) break;
  }
  return [hideLine("keep-start", dropped.size), ...mainSections.filter((s) => !dropped.has(s)).map((s) => s.lines.join("\n")), ...(outTail ? [outTail] : [])].join("\n");
}

type HideMode = "keep-end" | "keep-start";

interface SentSection {
  heading: string | null;
  lines: string[];
  key: string | null;
  isRepeated: boolean;
  mode: HideMode;
}

type SentFence = { ch: string; len: number };

function nextSentFence(line: string, fence: SentFence | null): SentFence | null {
  // Unicode separators are ordinary characters in an LF-delimited CommonMark line.
  const m = /^ {0,3}(`{3,}|~{3,})(.*)$/s.exec(line);
  if (!m) return fence;
  if (!fence) return m[1][0] === "`" && m[2].includes("`") ? null : { ch: m[1][0], len: m[1].length };
  return m[1][0] === fence.ch && m[1].length >= fence.len && /^[ \t]*$/.test(m[2]) ? null : fence;
}

function findSentTail(text: string): number {
  let fence: SentFence | null = null;
  let offset = 0;
  for (const line of text.split("\n")) {
    if (!fence && line.startsWith("---") && TAIL_START_RE.test(text.slice(offset))) return offset;
    fence = nextSentFence(line, fence);
    offset += line.length + 1;
  }
  return -1;
}

/** Return the first failed send invariant, or null when the capped summary is safe to send. */
export function checkCappedSummary(input: string, output: string): "size_limit" | "protected_headings" | "fences_balanced" | "table_delimiter" | null {
  if (output.length > SENT_TOTAL_CAP) return "size_limit";
  const { text: stripped } = stripFileLists(input.replaceAll("\r\n", "\n"));
  const required = plainProtectedBodies(stripped);
  const present = plainProtectedBodies(output);
  for (const [heading, before] of required) {
    const after = present.get(heading);
    if (!after || !keepsProtectedBody(heading, before, after)) return "protected_headings";
  }

  const lines = output.split("\n");
  let fence: SentFence | null = null;
  let inTable = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const next = nextSentFence(line, fence);
    const row = !fence && !next && TABLE_ROW_RE.test(line);
    if (row && !inTable && (lines[i + 1] === undefined || !TABLE_DELIMITER_RE.test(lines[i + 1]))) return "table_delimiter";
    inTable = row;
    fence = next;
  }
  return fence ? "fences_balanced" : null;
}

// Use a plain-line view independent of the fence scanner so a misread cannot hide a lost heading.
function plainProtectedBodies(text: string): Map<string, string[]> {
  const bodies = new Map<string, string[]>();
  let body: string[] | undefined;
  let inTail = false;
  let offset = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("---") && TAIL_START_RE.test(text.slice(offset))) {
      body = undefined;
      inTail = true;
    }
    offset += line.length + 1;
    if (/^#{2,3} /.test(line)) {
      const key = line.trimEnd();
      body = undefined;
      if ((SENT_PROTECTED.has(key) || SENT_TAIL_PROTECTED.has(key)) && !bodies.has(line)) {
        body = [];
        bodies.set(line, body);
      }
    } else {
      body?.push(line);
    }
  }
  // Cutting whole tail sections can append a second marker after a section's own cut marker.
  if (inTail && body && HIDE_START_RE.test(body.at(-1) ?? "") && HIDE_START_RE.test(body.at(-2) ?? "")) body.pop();
  return bodies;
}

function keepsProtectedBody(heading: string, before: string[], after: string[]): boolean {
  if (before.length === after.length && before.every((line, i) => line === after[i])) return true;
  const marker = HIDE_START_RE.exec(after.at(-1) ?? "");
  if (!marker) return false;
  let kept = 0;
  for (const line of before) {
    if (kept + 1 < after.length && line === after[kept]) kept++;
  }
  if (kept + 1 !== after.length) return false;
  if (after.slice(0, -1).some((line) => line.trim() !== "")) return true;

  const cap = SENT_KEEP_START_CAPS[heading.trimEnd()] ?? SENT_TAIL_SECTION_CAP;
  // A kept first unit must fit alongside the heading and the required cut marker.
  let size = heading.length + 1 + hideLine("keep-start", Math.max(1, Number(marker[1]) - 1)).length;
  let seen = false;
  let table = false;
  for (const line of before) {
    const row = line.startsWith("|");
    if (seen && /^\S/.test(line) && !(row && table)) break;
    size += line.length + 1;
    if (size > cap) return true;
    seen ||= line.trim() !== "";
    table = row;
  }
  return false;
}

function shrinkSentSection(sec: SentSection, room: number): string[] {
  const head = sec.heading === null ? [] : [sec.heading];
  const { blocks, merged, mergedStart } = parseHideBlocks(cutSentUnits(sec.lines.slice(head.length)).blocks, sec.mode);
  const hidden = merged + mergedStart + blocks.length;
  const markerOnly = [...head, hideLine(sec.mode, Math.max(1, hidden))];
  if (markerOnly.join("\n").length >= room || hidden <= 1) return markerOnly;
  const marker = hideLine(sec.mode, hidden - 1);
  const candidates = sec.mode === "keep-end" ? blocks.reverse() : blocks;
  for (const block of candidates) {
    const lines = sec.mode === "keep-end" ? [...head, marker, ...block] : [...head, ...block, marker];
    if (lines.join("\n").length <= room) return lines;
  }
  return markerOnly;
}

function splitSections(text: string): { heading: string | null; body: string[] }[] {
  const lines = text.split("\n");
  const sections: { heading: string | null; body: string[] }[] = [{ heading: null, body: [] }];
  let fence: SentFence | null = null;
  for (const line of lines) {
    if (!fence && /^#{2,3} /.test(line)) sections.push({ heading: line, body: [] });
    else sections[sections.length - 1].body.push(line);
    fence = nextSentFence(line, fence);
  }
  if (sections[0].body.length === 0) sections.shift();
  return sections;
}

function hideLine(mode: HideMode, n: number): string {
  return mode === "keep-end"
    ? `- (pi-foreman) ${n} older entries hidden here to keep the context small; the session file holds the full summary.`
    : `- (pi-foreman) ${n} further entries hidden here to keep the context small; the session file holds the full summary.`;
}

/** Leading blank lines join the first unit; leading indented content can be its own unit. */
function cutSentUnits(body: string[]): { blocks: string[][]; unclosed: boolean } {
  const units: string[][] = [];
  let fence: SentFence | null = null;
  let previousTableRow = false;
  let hasContent = false;
  for (const line of body) {
    const tableRow = line.startsWith("|");
    if (!units.length || (hasContent && !fence && /^\S/.test(line) && !(tableRow && previousTableRow))) units.push([]);
    units[units.length - 1].push(line);
    fence = nextSentFence(line, fence);
    previousTableRow = tableRow;
    if (line.trim() !== "") hasContent = true;
  }
  return { blocks: units, unclosed: fence !== null };
}

function parseHideBlocks(units: string[][], mode: HideMode): { blocks: string[][]; merged: number; mergedStart: number } {
  let blocks = units;
  let merged = 0;
  let mergedStart = 0;
  if (mode === "keep-end" && blocks.length > 0) {
    const lead = blocks[0].findIndex((l) => l !== "");
    if (lead >= 0 && blocks[0].slice(lead).every((l) => l === "" || HIDE_END_RE.test(l)) && HIDE_END_RE.test(blocks[0][lead])) {
      merged = Number(HIDE_END_RE.exec(blocks[0][lead])?.[1] ?? 0);
      blocks = blocks.slice(1);
    }
  }
  if (blocks.length > 0) {
    const last = blocks[blocks.length - 1];
    const nonEmpty = last.filter((l) => l !== "");
    if (nonEmpty.length === 1 && HIDE_START_RE.test(nonEmpty[0])) {
      const n = Number(HIDE_START_RE.exec(nonEmpty[0])?.[1] ?? 0);
      if (mode === "keep-start") merged = n;
      else mergedStart = n;
      blocks = blocks.slice(0, -1);
    }
  }
  return { blocks, merged, mergedStart };
}

function capSectionLines(heading: string | null, body: string[], cap: number, mode: HideMode): string[] {
  const head = heading === null ? [] : [heading];
  const units = cutSentUnits(body);
  if (units.unclosed) units.blocks[units.blocks.length - 1] = [hideLine("keep-start", 1)];
  const lines = [...head, ...(units.unclosed ? units.blocks.flat() : body)];
  if (lines.join("\n").length <= cap) return lines;

  const { blocks, merged, mergedStart } = parseHideBlocks(units.blocks, mode);
  const hidden = merged + mergedStart + blocks.length;
  const marker = hideLine(mode, Math.max(1, hidden));
  if (heading !== null && heading.length + 1 + marker.length > cap) {
    // Keep a section boundary without cutting the original heading line.
    const level = heading.startsWith("### ") ? "###" : "##";
    return [`${level} (pi-foreman) oversized heading hidden`, marker];
  }

  const keepEnd = mode === "keep-end";
  let len = heading === null ? 0 : heading.length + 1;
  let kept = 0;
  while (kept < blocks.length) {
    const unit = blocks[keepEnd ? blocks.length - 1 - kept : kept];
    const nextLen = len + unit.reduce((sum, line) => sum + line.length + 1, 0);
    if (nextLen + hideLine(mode, Math.max(1, hidden - kept - 1)).length > cap) break;
    len = nextLen;
    kept++;
  }
  const notice = hideLine(mode, Math.max(1, hidden - kept));
  return keepEnd
    ? [...head, notice, ...blocks.slice(blocks.length - kept).flat()]
    : [...head, ...blocks.slice(0, kept).flat(), notice];
}

function capTail(tailText: string, seen: Set<string>): string {
  const sections = splitSections(tailText);
  // If a prior pass appended a tail-level dropped-sections marker after the last tail section, strip it first so idempotence holds.
  let trailingMarkerCount = 0;
  if (sections.length > 1) {
    const lastSec = sections[sections.length - 1];
    const lastLine = lastSec.body[lastSec.body.length - 1];
    if (lastLine !== undefined && HIDE_START_RE.test(lastLine)) {
      const withoutLast = [lastSec.heading!, ...lastSec.body.slice(0, -1)].join("\n");
      const key = lastSec.heading!.trimEnd();
      const cap = seen.has(key) ? SENT_DEFAULT_CAP : SENT_TAIL_SECTION_CAP;
      if (withoutLast.length <= cap) {
        trailingMarkerCount = Number(HIDE_START_RE.exec(lastLine)?.[1] ?? 0);
        lastSec.body.pop();
      }
    }
  }

  // Keep the framing recognizable on the next pass, even if the tail starts with an oversized indented unit.
  const framingLines = TAIL_START_RE.exec(tailText)![0].split("\n").length;
  const framing = sections[0].body.slice(0, framingLines).join("\n");
  const leadBody = sections[0].body.slice(framingLines);
  const capLead = (frame: string): string =>
    [frame, ...capSectionLines(null, leadBody, SENT_DEFAULT_CAP - frame.length - 1, "keep-start")].join("\n");
  let lead = capLead(framing);
  if (lead.length > SENT_DEFAULT_CAP) lead = capLead("---\n\n**Turn Context (split turn):**");
  const parts = [lead];
  for (let i = 1; i < sections.length; i++) {
    const sec = sections[i];
    const key = sec.heading!.trimEnd();
    const cap = seen.has(key) ? SENT_DEFAULT_CAP : SENT_TAIL_SECTION_CAP;
    seen.add(key);
    parts.push(capSectionLines(sec.heading, sec.body, cap, "keep-start").join("\n"));
  }

  let len = parts.join("\n").length;
  let droppedWhole = trailingMarkerCount;
  let marker = droppedWhole > 0 ? hideLine("keep-start", droppedWhole) : "";
  while (len + (marker ? marker.length + 1 : 0) > SENT_TAIL_CAP) {
    len -= parts.pop()!.length + 1;
    marker = hideLine("keep-start", ++droppedWhole);
  }
  if (marker) parts.push(marker);
  return parts.join("\n");
}
