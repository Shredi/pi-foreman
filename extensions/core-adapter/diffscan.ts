// Facts about a builder's diff for the reviewer's launch task (frugal-roles D5). A reviewer that
// reads the builder's own summary has passed a changed exported signature and a loosened test as a
// "justified adaptation"; this scan computes those facts from `git diff` so the reviewer must rule on
// them. It is a LINE-BASED heuristic (no parsers): it reads the first line of a declaration, it does
// not follow multi-line signatures, and it is a floor, not a proof. Languages: Go, Rust, TypeScript
// and JavaScript, Python.
import { execFile } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { headOf } from "./reviews.ts";
import { REVIEW_ROLES } from "./rounds.ts";

export type Lang = "go" | "rust" | "ts" | "py";
export interface DiffFact {
  kind: "signature" | "removed" | "test-modified" | "test-deleted" | "assertion" | "skip";
  text: string;
}

const MAX_FACTS = 20;
/** Facts files kept per checkout in `.workflow/facts/`. */
const KEEP_FACTS_FILES = 20;
const MAX_LINE = 170;
const MAX_NAMES = 12;

export function langOf(file: string): Lang | null {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".go") return "go";
  if (ext === ".rs") return "rust";
  if ([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].includes(ext)) return "ts";
  if (ext === ".py") return "py";
  return null;
}

/** A test file by name or directory (`_test.go`, `tests/`, `*.test.ts`, `test_*.py`, `conftest.py`). */
export function isTestPath(file: string): boolean {
  const p = file.replace(/\\/g, "/");
  const base = p.slice(p.lastIndexOf("/") + 1);
  return (
    base.endsWith("_test.go") ||
    /(^|[._-])(test|spec)s?\.[a-z]+$/i.test(base) ||
    /^test_.*\.py$/.test(base) ||
    /_tests?\.(py|rs)$/.test(base) ||
    base === "conftest.py" ||
    /(^|\/)(tests?|__tests__|spec)\//.test(p)
  );
}

interface Decl {
  key: string;
  name: string;
  exported: boolean;
  sig: string;
}

const norm = (s: string): string => s.replace(/\/\/.*$/, "").replace(/\s+/g, " ").replace(/\s*\{\s*$/, "").replace(/:\s*$/, "").trim();

/** The function declaration on one source line, or null. Only `func`/`fn`/`def`/`function` forms. */
export function declOf(lang: Lang, line: string): Decl | null {
  let m: RegExpExecArray | null;
  if (lang === "go") {
    m = /^func\s+(?:\(\s*(?:\w+\s+)?\*?\s*(\w+)(?:\[[^\]]*\])?\s*\)\s*)?(\w+)\s*(\(.*)$/.exec(line);
    if (!m) return null;
    const [, recv, name, rest] = m;
    return { key: `${recv ? `${recv}.` : ""}${name}`, name, exported: /^[A-Z]/.test(name), sig: norm(rest) };
  }
  if (lang === "rust") {
    m = /^\s*(pub(?:\([^)]*\))?\s+)?(?:(?:async|const|unsafe|extern\s+"[^"]*")\s+)*fn\s+(\w+)\s*(.*)$/.exec(line);
    if (!m) return null;
    return { key: m[2], name: m[2], exported: !!m[1], sig: norm(m[3]) };
  }
  if (lang === "ts") {
    m = /^\s*(export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*(\w+)\s*(.*)$/.exec(line);
    if (m) return { key: m[2], name: m[2], exported: !!m[1], sig: norm(m[3]) };
    m = /^\s*export\s+const\s+(\w+)\s*(?::[^=]+)?=\s*(?:async\s*)?(\(.*)$/.exec(line);
    if (m) return { key: m[1], name: m[1], exported: true, sig: norm(m[2]) };
    return null;
  }
  m = /^(\s*)(?:async\s+)?def\s+(\w+)\s*(\(.*)$/.exec(line);
  if (!m) return null;
  return { key: m[2], name: m[2], exported: m[1] === "" && !m[2].startsWith("_"), sig: norm(m[3]) };
}

const ASSERT = /^\s*(?:require\.|assert\.|assert!|assert_eq!|assert_ne!|debug_assert|assert\s|assert\(|expect\(|expect!|self\.assert|assertThat|t\.(?:Fatal|Error)f?\()/;
const SKIP = /\bt\.Skip(?:f|Now)?\(|#\[ignore|\b(?:it|test|describe)\.skip\b|\b(?:xit|xtest|xdescribe)\(|@unittest\.skip|@pytest\.mark\.skip|pytest\.mark\.skip|pytest\.skip\(|self\.skipTest\(|\bunittest\.skip/;

const clip = (s: string, n = MAX_LINE): string => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

interface Hunk {
  file: string;
  removed: string[];
  added: string[];
}

/**
 * Facts from a unified diff (`git diff`, any context size). `referencedByTest(name, lang)` returns the
 * path of a test file that mentions the function, or null; it decides whether a changed non-exported
 * function counts (a Go `broadcast` called from the package's test file).
 */
export function scanDiff(diff: string, referencedByTest: (name: string, lang: Lang, file: string) => string | null = () => null): DiffFact[] {
  return scanInner(diff, referencedByTest);
}

/** What `scanInner` asks of a removed declaration: `seen` collects (file, lang, key); `keep` false drops its signature and removed facts. */
interface DeclFilter {
  seen?: (file: string, lang: Lang, key: string) => void;
  keep?: (file: string, lang: Lang, key: string) => boolean;
}

function scanInner(diff: string, referencedByTest: (name: string, lang: Lang, file: string) => string | null, filter: DeclFilter = {}): DiffFact[] {
  const facts: DiffFact[] = [];
  const hunks: Hunk[] = [];
  let file = "";
  let oldFile = "";
  let isNew = false;
  let isDeleted = false;
  let cur: Hunk | null = null;
  const touched = new Set<string>();
  const flushFile = (): void => {
    if (file && isTestPath(file) && !isNew) {
      if (isDeleted) facts.push({ kind: "test-deleted", text: `test file deleted: ${oldFile || file} (counts as removed tests)` });
      else if (touched.has(file)) facts.push({ kind: "test-modified", text: `test file modified: ${file}${oldFile && oldFile !== file ? ` (renamed from ${oldFile})` : ""} (check for lost coverage)` });
      else if (oldFile && oldFile !== file) facts.push({ kind: "test-modified", text: `test file renamed: ${oldFile} -> ${file}` });
    }
  };
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      flushFile();
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(raw);
      file = m ? m[2] : "";
      oldFile = m ? m[1] : "";
      isNew = false;
      isDeleted = false;
      cur = null;
      continue;
    }
    if (raw.startsWith("new file mode")) isNew = true;
    else if (raw.startsWith("deleted file mode")) isDeleted = true;
    else if (raw.startsWith("@@")) {
      cur = { file, removed: [], added: [] };
      hunks.push(cur);
      touched.add(file);
    } else if (cur && raw.startsWith("-") && !raw.startsWith("---")) cur.removed.push(raw.slice(1));
    else if (cur && raw.startsWith("+") && !raw.startsWith("+++")) cur.added.push(raw.slice(1));
  }
  flushFile();

  // Signatures: removed vs added declarations by key, per language, over the whole diff.
  const removed = new Map<string, Decl & { file: string; lang: Lang }>();
  const added = new Map<string, Decl & { file: string; lang: Lang }>();
  for (const h of hunks) {
    const lang = langOf(h.file);
    if (!lang || isTestPath(h.file)) continue;
    for (const l of h.removed) {
      const d = declOf(lang, l);
      if (d) removed.set(`${lang}:${d.key}`, { ...d, file: h.file, lang });
    }
    for (const l of h.added) {
      const d = declOf(lang, l);
      if (d) added.set(`${lang}:${d.key}`, { ...d, file: h.file, lang });
    }
  }
  let named = 0;
  for (const [k, r] of removed) {
    const a = added.get(k);
    if (a && a.sig === r.sig) continue;
    filter.seen?.(r.file, r.lang, r.key);
    if (filter.keep && !filter.keep(r.file, r.lang, r.key)) continue;
    const testFile = r.exported ? null : named < MAX_NAMES ? referencedByTest(r.name, r.lang, r.file) : null;
    if (!r.exported && !testFile) continue;
    named++;
    const what = r.exported ? "exported" : `not exported, but referenced by test file ${testFile}`;
    const label = r.lang === "go" ? "func" : r.lang === "rust" ? "fn" : r.lang === "py" ? "def" : "function";
    if (a) facts.push({ kind: "signature", text: `signature changed (${what}): ${r.file}: ${label} ${r.key.split(".").pop()}${clip(r.sig, 70)} -> ${clip(a.sig, 70)}` });
    else facts.push({ kind: "removed", text: `declaration removed or renamed (${what}): ${r.file}: ${label} ${r.key}` });
  }

  // Assertions removed and skip markers added, in test files.
  for (const h of hunks) {
    if (!isTestPath(h.file)) continue;
    const gone = h.removed.filter((l) => ASSERT.test(l));
    if (gone.length > 0) {
      const now = h.added.filter((l) => ASSERT.test(l));
      const shown = gone.slice(0, 3).map((l) => `- ${clip(l, 80)}`).join(" | ");
      const repl = now.length > 0 ? ` replaced by ${now.slice(0, 3).map((l) => `+ ${clip(l, 80)}`).join(" | ")}` : " (no assertion added back in that hunk)";
      facts.push({ kind: "assertion", text: `assertion removed or changed in ${h.file}: ${shown}${repl}; check equivalent coverage or removed behaviour` });
    }
    for (const l of h.added) if (SKIP.test(l)) facts.push({ kind: "skip", text: `skip marker added in ${h.file}: ${clip(l, 100)}` });
  }
  return facts;
}

/** The bounded block appended to a reviewer's task; empty string without facts. */
export function factsBlock(facts: readonly DiffFact[], base = "HEAD", allFile: string | null = null): string {
  if (facts.length === 0) return "";
  const uniq = uniqFacts(facts);
  const shown = uniq.slice(0, MAX_FACTS);
  const lines = [
    "",
    "## Facts to rule on",
    `A line-based scan of the builder's diff against ${base.slice(0, 12)} found the points below (not exhaustive). Rule on every one in your report and grep the callers of every changed signature. Apply the hard rules: for a signature change or removed or loosened test, cite and check the reason in the task, a ledger item, or the commit message; a ruling alone is not evidence.`,
    ...shown.map((f, i) => `${i + 1}. ${f.text}`),
  ];
  if (uniq.length > shown.length) lines.push(`(+${uniq.length - shown.length} more not shown${allFile ? `; all ${uniq.length} in ${allFile}` : ""})`);
  return lines.join("\n");
}

function uniqFacts(facts: readonly DiffFact[]): DiffFact[] {
  const seen = new Set<string>();
  return facts.filter((f) => (seen.has(f.text) ? false : (seen.add(f.text), true)));
}

/**
 * The full facts list (the block's line format) in `<cwd>/.workflow/facts/facts-<sha256-12>.md` when there are more than MAX_FACTS; its path, else null
 * (also null when the file cannot be written). Older `facts-*.md` beyond the newest KEEP_FACTS_FILES are removed.
 */
export function writeFactsFile(cwd: string, facts: readonly DiffFact[]): string | null {
  const uniq = uniqFacts(facts);
  if (uniq.length <= MAX_FACTS) return null;
  try {
    const text = `${uniq.map((f, i) => `${i + 1}. ${f.text}`).join("\n")}\n`;
    const dir = path.join(cwd, ".workflow", "facts");
    const file = path.join(dir, `facts-${crypto.createHash("sha256").update(text).digest("hex").slice(0, 12)}.md`);
    fs.mkdirSync(dir, { recursive: true });
    try {
      fs.writeFileSync(path.join(dir, ".gitignore"), "*\n", { flag: "wx" }); // a repository that does not ignore `.workflow/` never commits the list
    } catch {
      // already there
    }
    fs.writeFileSync(file, text);
    const old = fs
      .readdirSync(dir)
      .filter((n) => /^facts-.*\.md$/.test(n))
      .map((n) => ({ n, t: fs.statSync(path.join(dir, n)).mtimeMs }))
      .sort((a, b) => b.t - a.t || (a.n < b.n ? -1 : 1));
    for (const o of old.slice(KEEP_FACTS_FILES)) if (path.join(dir, o.n) !== file) fs.rmSync(path.join(dir, o.n), { force: true });
    return file;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ git side

const GIT_TIMEOUT_MS = 8000;
const MAX_DIFF = 12 * 1024 * 1024;

/** A reviewer launch's `diffBase`: the full sha of a commit that is an ancestor of (or equal to) HEAD in `dir`, else the reason it is not. */
export async function resolveDiffBase(dir: string, ref: unknown): Promise<{ sha: string } | { error: string }> {
  if (typeof ref !== "string" || !ref.trim() || ref.startsWith("-")) return { error: "diffBase is a commit (sha, branch or tag), one line" };
  const sha = ((await git(dir, ["rev-parse", "--verify", "--quiet", `${ref.trim()}^{commit}`])) ?? "").trim();
  if (!sha) return { error: `diffBase ${JSON.stringify(ref)} is not a commit in this checkout` };
  if ((await git(dir, ["merge-base", "--is-ancestor", sha, "HEAD"])) === null) return { error: `diffBase ${JSON.stringify(ref)} is not an ancestor of HEAD` };
  return { sha };
}

/** `git <args>` in `cwd`: stdout, or null on any error. */
export function git(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", ["-c", "core.quotepath=off", ...args], { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_DIFF, windowsHide: true, encoding: "utf8" }, (err, stdout) => resolve(err ? null : String(stdout)));
  });
}

/** Facts for `cwd` against `base` (a commit; default HEAD): working tree and index changes included. */
export async function collectFacts(cwd: string, base: string | null): Promise<{ block: string; base: string; count: number }> {
  return factsSummary(await diffWithFacts(cwd, base), cwd);
}

/** The facts block and count of a diffWithFacts result. */
function factsSummary(r: { facts: DiffFact[]; base: string }, cwd: string): { block: string; base: string; count: number } {
  const count = Math.min(new Set(r.facts.map((f) => f.text)).size, MAX_FACTS);
  return { block: factsBlock(r.facts, r.base, writeFactsFile(cwd, r.facts)), base: r.base, count };
}

const dirOf = (f: string): string => {
  const p = f.replace(/\\/g, "/");
  return p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
};
const sharedDirDepth = (a: string, b: string): number => {
  const x = dirOf(a).split("/").filter(Boolean);
  const y = dirOf(b).split("/").filter(Boolean);
  let i = 0;
  while (i < x.length && i < y.length && x[i] === y[i]) i++;
  return i;
};

/**
 * The test file that calls `name` (call-shaped `name(`, also `.name(`), nearest to `changed` first. An
 * unexported Go symbol is only reachable from its own package, so only test files in the same directory count.
 */
async function callerTest(cwd: string, hits: string[], name: string, goPackageOnly: boolean, changed: string): Promise<string | null> {
  const call = new RegExp(`\\b${name}\\s*\\(`);
  const ok: string[] = [];
  for (const f of hits) {
    if (goPackageOnly && dirOf(f) !== dirOf(changed)) continue;
    try {
      if (call.test(await fs.promises.readFile(path.join(cwd, f), "utf8"))) ok.push(f);
    } catch {
      /* unreadable: no call evidence */
    }
  }
  const rank = (f: string): number => (dirOf(f) === dirOf(changed) ? 1000 : 0) + sharedDirDepth(f, changed);
  ok.sort((a, b) => rank(b) - rank(a));
  return ok[0] ?? null;
}

/** `diff` without the per-file blocks (`diff --git` boundaries, file = the rename target) whose file `drop` returns true for. */
export function dropDiffBlocks(diff: string, drop: (file: string) => boolean): string {
  const out: string[] = [];
  let keep = true;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(raw);
      keep = !(m && drop(m[2]));
    }
    if (keep) out.push(raw);
  }
  return out.join("\n");
}

let factMergeBase: ((cwd: string) => Promise<string | null>) | null = null;
/** The host sets how the merge base with the default branch is found (highstakes.ts mergeBaseOf, honours safety.ops.baseBranch); unset or null: facts are not filtered. */
export function setFactMergeBase(fn: ((cwd: string) => Promise<string | null>) | null): void {
  factMergeBase = fn;
}

/** The declaration keys per new path that existed at `mb`, for the files in `files`; a file renamed on the branch is read at its old path. A file new on the branch has no entry. */
async function keysAtMergeBase(cwd: string, mb: string, files: string[]): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  const oldOf = new Map<string, string>();
  const status = await git(cwd, ["diff", "--no-color", "--no-ext-diff", "-M", "--name-status", "-z", mb, "--"]);
  const parts = (status ?? "").split("\0");
  for (let i = 0; i < parts.length; ) {
    const code = parts[i++];
    if (!code) continue;
    if (code[0] === "R" || code[0] === "C") {
      oldOf.set(parts[i + 1], parts[i]);
      i += 2;
    } else i += 1;
  }
  await Promise.all(
    files.map(async (f) => {
      const lang = langOf(f);
      if (!lang) return;
      const body = await git(cwd, ["show", `${mb}:${oldOf.get(f) ?? f}`]);
      if (body === null) return;
      const keys = new Set<string>();
      for (const l of body.split("\n")) {
        const d = declOf(lang, l);
        if (d) keys.add(`${lang}:${d.key}`);
      }
      out.set(f, keys);
    }),
  );
  return out;
}

/**
 * The work diff of `cwd` against `base` (null when git fails) and its facts; the trivial check (trivial.ts) reads both.
 * `drop` removes the blocks of files it returns true for before the scan, so they neither yield facts nor spend the name budget.
 */
export async function diffWithFacts(cwd: string, base: string | null, drop?: (file: string) => boolean): Promise<{ diff: string | null; facts: DiffFact[]; base: string }> {
  const ref = base && /^[0-9a-f]{7,64}$/.test(base) ? base : "HEAD";
  let diff = await git(cwd, ["diff", "--no-color", "--no-ext-diff", "--unified=0", "-M", ref, "--"]);
  if (diff !== null && drop) diff = dropDiffBlocks(diff, drop);
  if (diff === null || !diff.trim()) return { diff, facts: [], base: ref };
  // Non-exported functions count only when a test file mentions them: one `git grep` per candidate.
  const cache = new Map<string, string | null>();
  const names = new Set<string>();
  scanDiff(diff, (name, lang, file) => (names.add(`${lang}\u0000${name}\u0000${file}`), null));
  await Promise.all(
    [...names].slice(0, MAX_NAMES * 2).map(async (n) => {
      const [lang, name, file] = n.split("\u0000");
      if (!/^\w+$/.test(name)) return;
      const out = await git(cwd, ["grep", "--untracked", "-l", "-w", "-F", "-e", name]);
      const hits = (out?.split("\n") ?? []).filter((f) => f && isTestPath(f));
      cache.set(n, await callerTest(cwd, hits, name, lang === "go" && /^[a-z_]/.test(name), file));
    }),
  );
  const byTest = (name: string, lang: Lang, file: string): string | null => cache.get(`${lang}\u0000${name}\u0000${file}`) ?? null;
  // A signature or removed fact covers only a declaration that existed at the merge base: a helper first added on this branch is not an interface anyone depended on.
  const mb = factMergeBase ? await factMergeBase(cwd).catch(() => null) : null;
  if (!mb || !/^[0-9a-f]{7,64}$/.test(mb)) return { diff, facts: scanInner(diff, byTest), base: ref };
  const files = new Set<string>();
  scanInner(diff, () => null, { seen: (f) => files.add(f) });
  const existed = await keysAtMergeBase(cwd, mb, [...files]);
  return { diff, facts: scanInner(diff, byTest, { keep: (f, lang, key) => existed.get(f)?.has(`${lang}:${key}`) ?? false }), base: ref };
}

// ------------------------------------------------------------------ security scan (ladder.reviewerClimb)

const MAX_UNTRACKED_BYTES = 256 * 1024;

/** Untracked, non-ignored new files as a synthetic diff (whole content as added lines) for the security scan. Skips files over 256 KB and binary files. */
export async function untrackedDiff(cwd: string): Promise<string> {
  const list = await git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (!list) return "";
  let out = "";
  for (const f of list.split("\0").filter(Boolean).slice(0, 200)) {
    try {
      const full = path.join(cwd, f);
      const st = fs.statSync(full);
      if (!st.isFile() || st.size > MAX_UNTRACKED_BYTES) continue;
      const buf = fs.readFileSync(full);
      if (buf.includes(0)) continue;
      const rel = f.replace(/\\/g, "/");
      out += `diff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n` + buf.toString("utf8").split(/\r?\n/).map((l) => `+${l}`).join("\n") + "\n";
    } catch {
      // unreadable: skip
    }
  }
  return out;
}

// Path words (a path segment or a `-`/`_`/`.` separated part of one) that make a change security-shaped.
const SECURITY_PATH = /^(?:o?auth\w*|crypto\w*|crypt|cipher\w*|security|secur\w*|secrets?|exec\w*|shell\w*|net|network\w*|listen\w*|sockets?|sandbox\w*|permissions?)$/i;
// Call shapes on added lines: [label, pattern]. A floor, line-based like the facts scan.
const SECURITY_CALLS: [string, RegExp][] = [
  ["exec(", /(?<![.\w])exec(?:Sync|File(?:Sync)?|vp?e?|lp?e?)?\s*\(|\bos\.exec\w*\s*\(|\bexec\.Command\w*\s*\(/],
  ["spawn(", /\bspawn(?:Sync)?\s*\(/],
  ["child_process", /\bchild_process\b/],
  ["subprocess.", /\bsubprocess\./],
  ["os.system(", /\bos\.system\s*\(/],
  ["Command::new(", /\bCommand::new\s*\(/],
  ["net.Listen(", /\bnet\.Listen\w*\s*\(/],
  ["ListenAndServe(", /\bListenAndServe\w*\s*\(/],
  [".listen(", /\.listen\s*\(/],
  ["bind(", /(?<![.\w])bind\s*\(|\.bind\s*\(\s*[("'[]/],
  ["os.Remove(", /\bos\.Remove(?:All)?\s*\(/],
  ["unlink(", /\bunlink(?:Sync)?\s*\(/],
  ["fs.rm", /\bfs(?:\.promises)?\.(?:rm|rmdir)(?:Sync)?\s*\(/],
  ["remove_file(", /\bremove_(?:file|dir_all)\s*\(/],
  ["rmtree(", /\brmtree\s*\(/],
  ["crypto import", /^\s*(?:import\b|from\s+\S+\s+import\b|use\s|(?:const|let|var)\s.*\brequire\s*\(|"crypto\/|\w+\s+"crypto\/).*?\b(?:crypto\w*|hashlib|hmac|cipher\w*|bcrypt|openssl|nacl|ring)\b/i],
];

/**
 * Why a work diff is security-shaped (ladder.reviewerClimb): labels like `path:auth` for a changed
 * path part and the call labels above for added lines, in order, without repeats; [] when none.
 * Labels only, never a path or a line (they go to the trace).
 */
export function securityScan(diff: string | null): string[] {
  const hits = new Set<string>();
  if (!diff) return [];
  for (const line of diff.split(/\r?\n/)) {
    const head = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
    if (head) {
      for (const f of new Set([head[1], head[2]])) for (const part of f.split(/[\\/._-]+/)) if (SECURITY_PATH.test(part)) hits.add(`path:${part.toLowerCase()}`);
      continue;
    }
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    const text = line.slice(1);
    for (const [label, re] of SECURITY_CALLS) if (re.test(text)) hits.add(label);
  }
  return [...hits];
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

/** Visit every launch step of a subagent call: the call itself, tasks, chain and chain parallel entries. */
function steps(input: Json): Json[] {
  const out: Json[] = [input];
  const visit = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const s of list) {
      if (!isObj(s)) continue;
      out.push(s);
      visit(s.parallel);
    }
  };
  visit(input.tasks);
  visit(input.chain);
  return out;
}

/**
 * Foreman-side state for the facts: the HEAD at the first builder launch per directory is the base of
 * the later review diff (a builder that commits would otherwise leave `git diff HEAD` empty); without
 * one the base is HEAD. A reviewer launch gets the block appended to its task when the diff yields facts.
 */
export class ReviewFacts {
  private readonly bases = new Map<string, string>();
  /** Diffs taken early for a reviewer step (before its model is picked); augment reuses them. */
  private readonly early = new WeakMap<Json, Promise<{ diff: string | null; facts: DiffFact[]; base: string; untracked: string }>>();
  /** Reviewer steps that review against a base of their own (the `[high-stakes]` entry: the merge-base of the whole change). */
  private readonly stepBases = new WeakMap<Json, string>();
  /** Pin `step`'s diff and facts to `base`; a diff already taken for it is dropped. Call before the first diffOf of the step. */
  setStepBase(step: Json, base: string): void {
    this.stepBases.set(step, base);
    this.early.delete(step);
  }

  /** The merge-base of HEAD in a directory with the PR base branch (highstakes.ts reviewBaseOf without a recorded base); null when none resolves. Set by the host. */
  mergeBase: ((dir: string) => Promise<string | null>) | null = null;

  /**
   * The base of a normal review of `dir`: the recorded builder base while it is an ancestor of HEAD and the merge-base (when one resolves) is an ancestor-or-equal of it.
   * Otherwise the merge-base replaces it (the branch was squash-merged or rebased and a new head cut, or main was merged in). With no merge-base a record that is not an
   * ancestor of HEAD is dropped: null base, only uncommitted edits are diffed (D176).
   */
  async baseFor(dir: string): Promise<string | null> {
    const rec = this.bases.get(dir) ?? null;
    if (!rec) return null;
    const mb = this.mergeBase ? await this.mergeBase(dir).catch(() => null) : null;
    if (mb === rec) return rec;
    if ((await git(dir, ["merge-base", "--is-ancestor", rec, "HEAD"])) === null) return mb;
    if (!mb) return rec;
    return (await git(dir, ["merge-base", "--is-ancestor", mb, rec])) !== null ? rec : mb;
  }

  /** A new user prompt starts a new piece of work: the next builder launch records a new base. */
  reset(): void {
    this.bases.clear();
  }

  private cwdOf(step: Json, input: Json, fallback: string): string {
    const c = typeof step.cwd === "string" && step.cwd ? step.cwd : typeof input.cwd === "string" && input.cwd ? input.cwd : fallback;
    return path.resolve(fallback, c);
  }

  /** The directory of each builder step of a launch (the same resolution as the base record). */
  builderDirs(input: Json, cwd: string): string[] {
    return steps(input).filter((s) => s.agent === "builder").map((s) => this.cwdOf(s, input, cwd));
  }

  /** Directories with a recorded builder base, and the base (the trivial check reads them at finish). */
  recorded(): [string, string][] {
    return [...this.bases];
  }

  /** Call before a launch: records the base for each builder step. */
  async noteBuilders(input: Json, cwd: string): Promise<void> {
    for (const s of steps(input)) {
      if (s.agent !== "builder") continue;
      const dir = this.cwdOf(s, input, cwd);
      if (this.bases.has(dir)) continue;
      const head = await headOf(dir);
      if (head) this.bases.set(dir, head);
    }
  }

  /** The work diff of one reviewer step, taken once per launch: augment reuses it (ladder.reviewerClimb security scan). */
  diffOf(step: Json, input: Json, cwd: string): Promise<{ diff: string | null; facts: DiffFact[]; base: string; untracked: string }> {
    let p = this.early.get(step);
    if (!p) {
      const dir = this.cwdOf(step, input, cwd);
      p = (async () => diffWithFacts(dir, this.stepBases.get(step) ?? (await this.baseFor(dir))))().then(async (r) => ({ ...r, untracked: await untrackedDiff(dir) }));
      this.early.set(step, p);
    }
    return p;
  }

  /**
   * Call before a launch: appends the facts block to each reviewer step's task; returns the number of facts added (summed over the steps changed).
   * `planFacts` returns the block of a plan-review step (plan path and ledger items instead of a diff), null for any other step; it gets the step object too (the recorded occasion is keyed by it).
   */
  async augment(input: Json, cwd: string, planFacts?: (task: string, step: Json) => string | null): Promise<number> {
    let n = 0;
    for (const s of steps(input)) {
      if (typeof s.agent !== "string" || !REVIEW_ROLES.includes(s.agent) || typeof s.task !== "string") continue;
      const dir = this.cwdOf(s, input, cwd);
      const early = this.early.get(s);
      this.early.delete(s);
      const plan = planFacts?.(s.task, s) ?? null;
      if (plan !== null) {
        s.task = `${s.task}\n${plan}\n`;
        continue;
      }
      const { block, count } = early ? factsSummary(await early, dir) : await collectFacts(dir, this.stepBases.get(s) ?? (await this.baseFor(dir)));
      if (!block) continue;
      s.task = `${s.task}\n${block}\n`;
      n += count;
    }
    return n;
  }
}
