// The states of a worktree and the request flags that decide about its removal, drawn so that every pair of values of two different rows of the tables occurs at least
// once (a seeded covering array), and the case for _safeops.ts of each draw. A sweep of more draws calls them with other seeds.
import * as fs from "node:fs";
import * as path from "node:path";
import { mulberry32 } from "./_prng.ts";
import { git, initRepo, type OpCase, write } from "./_safeops.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

/** The first value of each state lets a removal pass. */
export const MATRIX = {
  dirty: ["clean", "changed", "untracked", "litter"],
  ignored: ["none", "litter", "kept"],
  nested: ["none", "untracked litter", "ignored litter", "notes"],
  locked: ["no", "yes"],
  stash: ["none", "feat", "main"],
  merged: ["same", "ahead", "merged"],
  upstream: ["none", "holds", "behind"],
  notes: ["none", "untracked", "ignored", "tracked", "empty"],
  head: ["branch", "detached"],
  // of the request
  archive: ["yes", "no"],
  contain: ["none", "holds", "others"],
  verified: ["none", "right", "stale", "other branch"],
  base: ["none", "unknown", "feat"],
  settings: ["none", "valid", "near miss"],
  disposableNotes: ["none", "small", "over cap"],
  notesLink: ["none", "plain", "below disposable"],
  leftovers: ["none", "empty folders", "file", "link"],
} as const;
export type Row = { [K in keyof typeof MATRIX]: (typeof MATRIX)[K][number] };

const KEYS = Object.keys(MATRIX) as (keyof Row)[];
export const pairsOf = (row: Row): string[] => KEYS.flatMap((a, i) => KEYS.slice(i + 1).map((b) => `${a}=${row[a]} ${b}=${row[b]}`));
export const ALL_PAIRS: readonly string[] = KEYS.flatMap((a, i) => KEYS.slice(i + 1).flatMap((b) => MATRIX[a].flatMap((x) => MATRIX[b].map((y) => `${a}=${x} ${b}=${y}`))));

export function randomRow(rnd: () => number): Row {
  return Object.fromEntries(KEYS.map((k) => [k, MATRIX[k][Math.floor(rnd() * MATRIX[k].length)]])) as Row;
}

/** `n` rows without a lock or a file in the way (only litter, and notes that go to the archive): an early refusal hides what the later states decide. */
export function lateRows(seed: number, n: number): Row[] {
  const rnd = mulberry32(seed);
  const some = <T>(...of: T[]): T => of[Math.floor(rnd() * of.length)]!;
  return Array.from({ length: n }, () => ({
    ...randomRow(rnd), locked: "no", dirty: some("clean", "litter"), ignored: some("none", "litter"), nested: some("none", "ignored litter"), archive: "yes",
    stash: some("none", "none", "feat", "main"), base: some("none", "none", "feat"),
    settings: some("none", "valid"), notesLink: some("none", "below disposable"),
  }));
}

/** Rows that hold every pair: of 80 draws the one with the most pairs that are still missing. */
export function coveringRows(seed: number): Row[] {
  const rnd = mulberry32(seed);
  const missing = new Set(ALL_PAIRS);
  const rows: Row[] = [];
  while (missing.size > 0) {
    const [first] = missing;
    const want = Object.fromEntries(first!.split(/ (?=[a-z]+=)/).map((x) => x.split("=")));
    const draws = Array.from({ length: 80 }, () => ({ ...randomRow(rnd), ...want }) as Row);
    const gain = draws.map((row) => pairsOf(row).filter((p) => missing.has(p)).length);
    const best = draws[gain.indexOf(Math.max(...gain))]!;
    for (const p of pairsOf(best)) missing.delete(p);
    rows.push(best);
  }
  return rows;
}

function build(cwd: string, row: Row): void {
  const wt = path.join(path.dirname(cwd), "wt");
  const commit = (dir: string, rel: string): void => {
    write(dir, rel, `${rel}\n`);
    git(dir, "add", "-f", "--", rel);
    git(dir, "commit", "-q", "-m", rel);
  };
  const nested = (rel: string): void => {
    write(wt, `${rel}/a`, "x\n");
    git(path.join(wt, rel), "init", "-q");
  };
  initRepo(cwd);
  write(cwd, ".gitignore", `*.log\nnode_modules/\njunk/\n.pi/\n${row.notes === "ignored" ? ".workflow/\n" : ""}`);
  git(cwd, "commit", "-q", "-a", "-m", "ignore");
  if (row.notes === "tracked") commit(cwd, ".workflow/t.md");
  git(cwd, "worktree", "add", "-q", ...(row.head === "branch" ? ["-b", "feat"] : ["--detach"]), wt);
  if (row.merged !== "same") commit(wt, "f.txt");
  if (row.merged === "merged") git(cwd, "merge", "-q", "--no-ff", "-m", "m", git(wt, "rev-parse", "HEAD").trim());
  if (row.upstream !== "none") {
    git(cwd, "init", "-q", "--bare", "../remote.git");
    git(cwd, "remote", "add", "origin", "../remote.git");
    git(wt, "push", "-q", path.join(cwd, "..", "remote.git"), `${row.upstream === "holds" ? "HEAD" : "HEAD~1"}:refs/heads/feat`);
    git(cwd, "fetch", "-q", "origin");
    if (row.head === "branch") git(wt, "branch", "-q", "--set-upstream-to=origin/feat");
  }
  if (row.contain === "holds") git(wt, "update-ref", "refs/remotes/o/pushed", "HEAD");
  if (row.stash !== "none") {
    const at = row.stash === "feat" ? wt : cwd;
    write(at, "tracked.txt", "two\n");
    git(at, "stash", "push", "-q");
  }
  if (row.dirty === "changed") write(wt, "tracked.txt", "three\n");
  if (row.dirty === "untracked") write(wt, "new.txt", "x\n");
  if (row.dirty === "litter") write(wt, "build/x", "x\n");
  if (row.ignored === "litter") write(wt, "node_modules/x", "x\n");
  if (row.ignored === "kept") for (const rel of ["results.log", "junk/a"]) write(wt, rel, "x\n");
  if (row.nested !== "none") nested({ "untracked litter": "dist", "ignored litter": "node_modules/p", notes: ".workflow/r" }[row.nested]);
  if (row.notes === "untracked" || row.notes === "ignored") write(wt, ".workflow/LEDGER.md", "l\n");
  if (row.notes === "empty") fs.mkdirSync(path.join(wt, ".workflow"), { recursive: true });
  if (row.locked === "yes") git(cwd, "worktree", "lock", wt);
}

/** The id of `rev` in the worktree of a row: names and dates are fixed, so a trial repository has the ids of both sides. */
function idOf(row: Row, rev: string): string {
  const top = mkTestTmp("pf-matrix-");
  try {
    const cwd = path.join(top, "cwd");
    fs.mkdirSync(cwd);
    build(cwd, row);
    return git(path.join(top, "wt"), "rev-parse", rev).trim();
  } finally {
    rmTestTmp(top);
  }
}

export function matrixCase(row: Row): OpCase {
  return {
    index: true,
    setup: (cwd) => {
      build(cwd, row);
      const wt = path.join(path.dirname(cwd), "wt");
      if (row.settings !== "none") write(wt, ".pi/settings.json", row.settings === "valid" ? '{"packages":[".."]}' : '{"packages":[".."],"extra":true}');
      if (row.disposableNotes !== "none") {
        const rel = ".workflow/node_modules/cache";
        write(wt, rel, "cache\n");
        if (row.disposableNotes === "over cap") fs.truncateSync(path.join(wt, rel), 16 * 1024 * 1024 + 1);
      }
      if (row.notesLink !== "none") {
        const folder = row.notesLink === "plain" ? ".workflow" : ".workflow/node_modules";
        fs.mkdirSync(path.join(wt, folder), { recursive: true });
        const link = path.join(wt, folder, "note-link");
        if (process.platform === "win32") {
          const other = path.join(cwd, "../other");
          write(other, "data", "not part of the archive\n");
          fs.symlinkSync(other, link, "junction");
        } else fs.symlinkSync(row.notesLink === "plain" ? "../tracked.txt" : "../../tracked.txt", link, "file");
      }
    },
    ...(row.leftovers === "none" ? {} : {
      patch: { port: () => ({}), python: `
inner = subprocess.run
kind = ${JSON.stringify(row.leftovers)}
def create_leftovers(args, **kw):
    out = inner(args, **kw)
    if args[7:9] == ["worktree", "remove"] and out.returncode == 0:
        left = os.path.join(top, "wt", "left")
        try:
            if kind == "empty folders":
                os.makedirs(os.path.join(left, "empty"))
                os.mkdir(os.path.join(left, "other"))
            elif kind == "file":
                os.makedirs(left)
                with open(os.path.join(left, "keep"), "wb") as f: f.write(b"keep")
            else:
                os.makedirs(left)
                os.symlink("missing", os.path.join(left, "link"))
        except Exception as e:
            note({"hookError": f"Python after worktree remove: {type(e).__name__}: {e}"})
            raise
    return out
subprocess.run = create_leftovers` },
      afterGit: (args: readonly string[], top: string) => {
        if (args[6] !== "worktree" || args[7] !== "remove") return;
        const left = path.join(top, "wt", "left");
        if (row.leftovers === "empty folders") {
          fs.mkdirSync(path.join(left, "empty"), { recursive: true });
          fs.mkdirSync(path.join(left, "other"));
        } else if (row.leftovers === "file") write(left, "keep", "keep");
        else {
          fs.mkdirSync(left, { recursive: true });
          fs.symlinkSync("missing", path.join(left, "link"), "file");
        }
      },
    }),
    request: {
      op: "worktree_remove", cwd: ".", args: { path: "../wt" },
      ...(row.archive === "yes" ? { workflowArchive: "{cwd}/../arch/w" } : {}),
      ...(row.contain === "none" ? {} : { containRefs: row.contain === "holds" ? ["refs/remotes/o/pushed"] : ["refs/heads/feat", "refs/remotes/o/none", "refs/remotes/origin/feat"] }),
      ...(row.verified === "none" ? {} : { verifiedMerged: idOf(row, row.verified === "stale" ? "HEAD~1" : "HEAD"), verifiedBranch: row.verified === "other branch" ? "other" : "feat" }),
      ...(row.base === "none" ? {} : { config: { baseBranch: row.base === "feat" ? "feat" : "no-such" } }),
    },
  };
}

export const rowName = (row: Row): string => KEYS.filter((k) => row[k] !== MATRIX[k][0]).map((k) => `${k} ${row[k]}`).join(", ") || "nothing in the way";
