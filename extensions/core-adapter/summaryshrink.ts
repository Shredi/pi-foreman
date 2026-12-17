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
  const { text: stripped } = stripFileLists(text);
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
  const m = FENCE_RE.exec(line);
  if (!m) return fence;
  if (!fence) return { ch: m[1][0], len: m[1].length };
  return m[1][0] === fence.ch && m[1].length >= fence.len && m[2].trim() === "" ? null : fence;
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

function shrinkSentSection(sec: SentSection, room: number): string[] {
  const head = sec.heading === null ? [] : [sec.heading];
  const { blocks, merged, mergedStart } = parseHideBlocks(sec.lines.slice(head.length), sec.mode);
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

function parseHideBlocks(body: string[], mode: HideMode): { blocks: string[][]; merged: number; mergedStart: number } {
  let blocks = cutBlocks(body);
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

function parseTableBlock(block: string[]): { leadBlanks: string[]; rows: string[] } | null {
  let start = 0;
  while (start < block.length && block[start].trim() === "") start++;
  let end = start;
  while (end < block.length && block[end].startsWith("|")) end++;
  const rows = block.slice(start, end);
  if (rows.length < 2) return null;
  if (!/^\|[\s:|-]+$/.test(rows[1]) || !rows[1].includes("-")) return null;
  return { leadBlanks: block.slice(0, start), rows };
}

function sliceAtCodePoint(text: string, end: number): string {
  const before = text.charCodeAt(end - 1);
  const after = text.charCodeAt(end);
  if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end--;
  return text.slice(0, end);
}

function cutSingleBlock(prefixLines: string[], block: string[], cap: number, bottomCount: number): string[] {
  const bottomMarker = hideLine("keep-start", bottomCount);
  const table = parseTableBlock(block);
  if (table && [...prefixLines, ...table.leadBlanks, ...table.rows, bottomMarker].join("\n").length > cap) {
    const withBlanks = [...prefixLines, ...table.leadBlanks, table.rows[0], table.rows[1], bottomMarker].join("\n").length <= cap;
    const blanks = withBlanks ? table.leadBlanks : [];
    if ([...prefixLines, ...blanks, table.rows[0], table.rows[1], bottomMarker].join("\n").length > cap) {
      return [...prefixLines, bottomMarker];
    }
    let keepRows = 2;
    while (keepRows < table.rows.length) {
      const nextLen = [...prefixLines, ...blanks, ...table.rows.slice(0, keepRows + 1), bottomMarker].join("\n").length;
      if (nextLen > cap) break;
      keepRows++;
    }
    return [...prefixLines, ...blanks, ...table.rows.slice(0, keepRows), bottomMarker];
  }

  let fence: SentFence | null = null;
  let lastFit = -1;
  let closingAtFit: string | null = null;
  for (let i = 0; i < block.length; i++) {
    fence = nextSentFence(block[i], fence);
    const closing = fence ? fence.ch.repeat(fence.len) : null;
    const len = [...prefixLines, ...block.slice(0, i + 1), ...(closing ? [closing] : []), bottomMarker].join("\n").length;
    if (len <= cap) {
      lastFit = i;
      closingAtFit = closing;
    } else {
      break;
    }
  }
  const firstContent = block.findIndex((line) => line.trim() !== "");
  if (lastFit >= 0 && lastFit >= firstContent) {
    return [...prefixLines, ...block.slice(0, lastFit + 1), ...(closingAtFit ? [closingAtFit] : []), bottomMarker];
  }
  if (firstContent < 0) return [...prefixLines, bottomMarker];
  const first = block[firstContent];
  const leadBlanks = block.slice(0, firstContent);
  const opener = FENCE_RE.exec(first);
  const closing = opener ? [opener[1][0].repeat(opener[1].length)] : [];
  const avail = cap - [...prefixLines, "", ...closing, bottomMarker].join("\n").length;
  if (avail <= 0) return [...prefixLines, bottomMarker];
  const blankSize = leadBlanks.reduce((len, line) => len + line.length + 1, 0);
  const withBlanks = avail > blankSize ? sliceAtCodePoint(first, avail - blankSize) : "";
  const cut = withBlanks || sliceAtCodePoint(first, avail);
  if (cut === "") return [...prefixLines, bottomMarker];
  return [...prefixLines, ...(withBlanks ? leadBlanks : []), cut, ...(FENCE_RE.test(cut) ? closing : []), bottomMarker];
}

function capSectionLines(heading: string | null, body: string[], cap: number, mode: HideMode): string[] {
  const origLines = heading === null ? body : [heading, ...body];
  if (origLines.join("\n").length <= cap) return origLines;

  const { blocks, merged, mergedStart } = parseHideBlocks(body, mode);
  const allHidden = hideLine(mode, Math.max(1, merged + mergedStart + blocks.length));
  if (heading !== null && heading.length + 1 + allHidden.length > cap) {
    return [sliceAtCodePoint(heading, cap - 1 - allHidden.length), allHidden];
  }
  if (blocks.length === 0) {
    const marker = hideLine(mode, Math.max(1, merged || mergedStart));
    return heading === null ? [marker] : [heading, marker];
  }

  const headPrefix = heading === null ? [] : [heading];
  if (mode === "keep-end") {
    if (blocks.length === 1 && merged === 0) {
      return cutSingleBlock(headPrefix, blocks[0], cap, Math.max(1, mergedStart || 1));
    }
    const baseDrops = merged + blocks.length - 1;
    const lastBlock = blocks[blocks.length - 1];
    const singleLines = [...headPrefix, hideLine("keep-end", baseDrops), ...lastBlock];
    if (singleLines.join("\n").length > cap) {
      const topMarker = hideLine("keep-end", baseDrops);
      return cutSingleBlock([...headPrefix, topMarker], lastBlock, cap, Math.max(1, mergedStart || 1));
    }
    const headBaseLen = heading === null ? 0 : heading.length + 1;
    let first = blocks.length - 1;
    let keptChars = lastBlock.reduce((a, l) => a + l.length, 0);
    let keptLines = lastBlock.length;
    for (let idx = blocks.length - 2; idx >= 0; idx--) {
      const dropped = merged + idx;
      if (dropped === 0) break;
      const b = blocks[idx];
      const nextChars = keptChars + b.reduce((a, l) => a + l.length, 0);
      const nextLines = keptLines + b.length;
      const markerLen = hideLine("keep-end", dropped).length;
      const total = headBaseLen + markerLen + 1 + nextChars + (nextLines - 1);
      if (total > cap) break;
      keptChars = nextChars;
      keptLines = nextLines;
      first = idx;
    }
    const marker = hideLine("keep-end", merged + first);
    return [...headPrefix, marker, ...blocks.slice(first).flat()];
  }

  // keep-start
  if (blocks.length === 1 && merged === 0) {
    return cutSingleBlock(headPrefix, blocks[0], cap, 1);
  }
  const firstBlock = blocks[0];
  const singleDrops = merged + blocks.length - 1;
  const singleLines = [...headPrefix, ...firstBlock, hideLine("keep-start", singleDrops)];
  if (singleLines.join("\n").length > cap) {
    return cutSingleBlock(headPrefix, firstBlock, cap, merged + blocks.length);
  }
  const headBaseLen = heading === null ? 0 : heading.length + 1;
  let bestCount = 1;
  let keptChars = firstBlock.reduce((a, l) => a + l.length, 0);
  let keptLines = firstBlock.length;
  for (let count = 2; count <= blocks.length; count++) {
    const dropped = merged + (blocks.length - count);
    if (dropped === 0) break;
    const b = blocks[count - 1];
    const nextChars = keptChars + b.reduce((a, l) => a + l.length, 0);
    const nextLines = keptLines + b.length;
    const markerLen = hideLine("keep-start", dropped).length;
    const total = headBaseLen + nextChars + keptLines + (nextLines - keptLines) + markerLen;
    if (total > cap) break;
    keptChars = nextChars;
    keptLines = nextLines;
    bestCount = count;
  }
  return [...headPrefix, ...blocks.slice(0, bestCount).flat(), hideLine("keep-start", merged + blocks.length - bestCount)];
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

  const lead = capSectionLines(null, sections[0]?.body ?? [], SENT_DEFAULT_CAP, "keep-start");
  const parts: string[] = [lead.join("\n")];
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
