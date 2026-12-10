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
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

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
