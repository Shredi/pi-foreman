// Live parity of what safe_ops.py knows about the content of a worktree (step 09 of the ts move): the disposable rules, the ignored paths that stop a removal, and the
// archive of `.workflow/`. The refusal texts of the archive are compared by the live cases of the operation (safe_ops.worktree.parity.test.ts).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import type { V } from "../configvalue.ts";
import { hostPathEnv, type PortIo } from "../paritykit.ts";
import { PyUncaught } from "../pytext.ts";
import { archiveBeforeRemove, archiveWorkflow, cleanPath, disposable, disposableLink, offendingIgnored, workflowArchivable, workflowCovered, workflowEntryExists, workflowHasGit, workflowTracked } from "../safeops-archive.ts";
import { type GitContext, opsConfig, Precondition, withGitContext } from "../safeops-core.ts";
import { type Call, sameCalls, type Table } from "./_pylib.ts";
import { git, realIo, write } from "./_safeops.ts";

const win = process.platform === "win32";
const noRights = win || process.getuid?.() === 0;
const s = (v: unknown): string => v as string;
const list = (v: unknown): string[] => (v ?? []) as string[];
const copies = (v: unknown): Map<string, string> | null => (v ?? null) as Map<string, string> | null;

const raising = async <T>(run: Promise<T>): Promise<T> => {
  try {
    return await run;
  } catch (e) {
    throw e instanceof Precondition ? new PyUncaught("Precondition", e.name) : e;
  }
};
const withGit = <T>(io: PortIo, fn: (ctx: GitContext) => Promise<T>): Promise<T> => raising(withGitContext(realIo(io), {}, fn));

/** Folders whose listing is made up, with the number of files it shows: to create that many takes minutes on Windows. */
const crowds = new Map<string, number>();
const crowdIo = (io: PortIo): PortIo => {
  const real = realIo(io);
  const scanNames: NonNullable<typeof real.fs.scanNames> = (p) => {
    const n = crowds.get(path.resolve(io.cwd, p));
    return n === undefined ? real.fs.scanNames!(p) : Array.from({ length: n }, (_, i) => ({ name: String(i), dir: false, file: true }));
  };
  return { ...real, fs: { ...real.fs, scanNames } };
};

const TABLE: Table = {
  "@crowd": (io, dir, n) => void crowds.set(path.resolve(io.cwd, s(dir)), Number(n)),
  disposable: (_io, p, patterns) => disposable(s(p), list(patterns)),
  clean_path: (_io, p) => cleanPath(s(p)),
  disposable_link: (io, root, rec, patterns) => disposableLink(realIo(io), s(root), s(rec), list(patterns)),
  workflow_covered: (io, root, p, copied) => workflowCovered(realIo(io), s(root), s(p), copies(copied)),
  offending_ignored: (io, root, rec, patterns, top, copied) => offendingIgnored(crowdIo(io), s(root), s(rec), list(patterns), list(top), copies(copied)),
  workflow_has_git: (io, root) => workflowHasGit(crowdIo(io), s(root)),
  workflow_tracked: (io, target) => withGit(io, (ctx) => workflowTracked(ctx, s(target))),
  workflow_archivable: (io, target) => withGit(io, (ctx) => workflowArchivable(ctx, s(target))),
  workflow_entry_exists: (io, target) => workflowEntryExists(realIo(io), s(target)),
  archive_workflow: async (io, ws, dest, since, ledger, budget) => {
    const left = budget ? { left: Number((budget as bigint[])[0]) } : undefined;
    const r = await archiveWorkflow(realIo(io), s(ws), s(dest), { ...(since == null ? {} : { since: Number(since) }), ...(ledger ? { ledger: s(ledger) } : {}), ...(left ? { budget: left } : {}) });
    return new Map<string, V>([["files", BigInt(r.files)], ["bytes", BigInt(r.bytes)], ["leftOut", r.leftOut], ["leftOutDisposable", r.leftOutDisposable], ["special", BigInt(r.special)], ["copied", r.copied]]);
  },
  archive_before_remove: (io, chk, dest) => withGit(io, async (ctx) => {
    const c = chk as Map<string, V>;
    const done = await archiveBeforeRemove(ctx, { target: s(c.get("target")), mainDir: ".", branch: null, head: "", untracked: [], withGit: [], workflowExempt: c.get("workflowExempt") === true }, s(dest));
    return done && new Map<string, V>([["dir", done.dir], ["files", BigInt(done.files)]]);
  }),
};
const env = hostPathEnv();
type Setup = (cwd: string) => void;
const values = async (t: Parameters<typeof sameCalls>[0], calls: Call[], setup: Setup = () => {}): Promise<unknown[] | undefined> =>
  (await sameCalls(t, "safe_ops", TABLE, calls, { env, setup: ({ cwd }) => setup(cwd) }))?.[0]!.answers.map((a) => a.value ?? a.exception ?? a.oserror ?? null);
const fifo = (p: string): void => void execFileSync("mkfifo", [p]);

test("disposable: folder, file, glob and anchored patterns", async (t) => {
  const paths = [
    "node_modules/", "node_modules", "a/node_modules/", "a/node_modules/b", "a/node_modules", "NODE_MODULES/", "x.egg-info/", "x.egg-info", "x.egg-info/a", ".coverage", ".coverage/", ".coverage.1", "a/.coverage", ".pi/tasks/",
    ".pi/tasks", ".pi/tasks/x", "a/.pi/tasks/x", ".pi/", ".pi/x", "", "/", "a", "a//b/", "Ü/x", "ü/x", "a.b", "a\nb", "docs/a.txt", "docs/A.txt", "docs/x/a.txt", "K/", "k/",
  ];
  const patterns = [[], ["node_modules/"], ["/node_modules/"], ["*.egg-info/"], [".coverage"], [".coverage.*"], [".pi/tasks/"], ["/", "", "//"], ["ü/"], ["docs/*.txt"], ["docs//*.txt"], ["a?b"], ["a"], ["*/x/"], ["[a-n]*/"], ["K/"]];
  const got = await values(t, [...patterns, opsConfig(null).worktreeDisposable].flatMap((pats) => paths.map((p): Call => ["disposable", p, pats])));
  if (got) assert.ok(got.includes(true) && got.includes(false));
});

test("clean_path: control and bidi characters, and the cut after 120 code points", async (t) => {
  const texts = ["a\nb\x7f\x85", "a\u202eb\u2066\u061c\u200e\u2028", "a\ufeffb\u200b", "a\udce9b", "ü\u{1f600}", "x".repeat(120), "x".repeat(121), "\u{1f600}".repeat(120), "\u{1f600}".repeat(121)];
  const got = await values(t, texts.map((p): Call => ["clean_path", p]));
  if (got) assert.equal(got[0], "a?b??");
});

const DISPOSABLE = ["node_modules/", ".coverage", "deep/cache/"];
test("only the exact ignored generated settings shape is exempt", async (t) => {
  const valid = '{"packages":[".."]}';
  const cases: Record<string, string | Buffer> = {
    valid, escaped: String.raw`{"pack\u0061ges":["\u002e."]}`,
    duplicate: String.raw`{"packages":[],"pack\u0061ges":[".."]}`,
    duplicateOverride: '{"packages":["..",{"source":"one","source":"two","themes":[],"extensions":[],"skills":[],"prompts":[]}]}',
    notParent: '{"packages":[true]}',
    extraKey: '{"packages":[".."],"source":null}',
    numberSource: '{"packages":["..",{"source":9007199254740993,"themes":[],"extensions":[],"skills":[],"prompts":[]}]}',
    infiniteSource: '{"packages":["..",{"source":NaN,"themes":[],"extensions":[],"skills":[],"prompts":[]}]}',
    bom: `\ufeff${valid}`, invalidUtf8: Buffer.from([0xff]),
    wrongShape: '{"packages":{"0":".."}}',
    tooLarge: valid.padEnd(64 * 1024 + 1, " "),
    deep: `{"packages":["..",${"[".repeat(10_000)}0${"]".repeat(10_000)}]}`,
  };
  const places = [...Object.keys(cases), "directory", "linked-folder", ...(!win ? ["linked-file"] : [])];
  const got = await values(t, places.map((n): Call => ["offending_ignored", n, ".pi/settings.json", [], []]), (cwd) => {
    for (const [n, data] of Object.entries(cases)) {
      const folder = path.join(cwd, n, ".pi");
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, "settings.json"), data);
    }
    fs.mkdirSync(path.join(cwd, "directory/.pi/settings.json"), { recursive: true });
    fs.mkdirSync(path.join(cwd, "linked-folder"));
    fs.symlinkSync(path.join(cwd, "valid/.pi"), path.join(cwd, "linked-folder/.pi"), win ? "junction" : "dir");
    if (!win) {
      fs.mkdirSync(path.join(cwd, "linked-file/.pi"), { recursive: true });
      fs.symlinkSync(path.join(cwd, "valid/.pi/settings.json"), path.join(cwd, "linked-file/.pi/settings.json"));
    }
  });
  if (got) assert.deepEqual(got, [[], [], ...places.slice(2).map(() => [".pi/settings.json"])]);
});

test("offending_ignored: what of an ignored folder is not disposable", async (t) => {
  const recs = ["out/", "out/a", "node_modules/", "node_modules", "deep/", "deep/cache/", "deep/cache/x", ".workflow/", ".workflow/a.md", ".workflow/sub/", "missing/", "missing", "empty/", ".coverage"];
  const copied = { ".workflow/a.md": "copy/a.md", ".workflow/sub/b.md": "copy/b.md", ".workflow/sub/c.md": "copy/none", ".workflow/sub/size": "copy/a.md", ".workflow/sub/dir": "copy/a.md" };
  const got = await values(t, [
    ...recs.flatMap((r) => [[], [".workflow"], ["out"]].flatMap((top): Call[] => [["offending_ignored", ".", r, DISPOSABLE, top], ["offending_ignored", ".", r, DISPOSABLE, top, copied]])),
    ...[...Object.keys(copied), "out/a", ".workflow", ".workflow/none"].flatMap((p): Call[] => [["workflow_covered", ".", p, copied], ["workflow_covered", ".", p, {}], ["workflow_covered", ".", p, null]]),
  ], (cwd) => {
    for (const p of ["out/a", "out/node_modules/x", "out/b/.coverage", "out/b/c", "node_modules/x", "deep/cache/x", "deep/y", ".workflow/a.md", ".workflow/sub/b.md", ".workflow/sub/c.md", ".coverage"]) write(cwd, p, `${path.basename(p)}\n`);
    write(cwd, ".workflow/sub/size", "longer than the copy\n");
    fs.mkdirSync(path.join(cwd, ".workflow/sub/dir"));
    fs.mkdirSync(path.join(cwd, "empty"));
    write(cwd, "copy/a.md", "a.md\n");
    write(cwd, "copy/b.md", "B.md\n"); // same size, other bytes
  });
  if (got) assert.deepEqual(got[0], ["out/a", "out/b/c"]);
});

test("links and pipes in ignored folders are leaves", { skip: win && "links need a privilege there, and it has no pipes in folders" }, async (t) => {
  const got = await values(t, [
    ...["out/", "node_modules", "node_modules/", "lnk", ".workflow/", ".workflow/pipe"].flatMap((r): Call[] => [["offending_ignored", ".", r, DISPOSABLE, []], ["offending_ignored", ".", r, DISPOSABLE, [], { ".workflow/lnk": "target/a" }]]),
    ...["node_modules", "node_modules/", "lnk", "out/node_modules", "target", "none"].map((r): Call => ["disposable_link", ".", r, DISPOSABLE]),
    ["workflow_covered", ".", ".workflow/pipe", null], ["workflow_covered", ".", ".workflow/lnk", { ".workflow/lnk": "target/a" }], ["workflow_has_git", ".workflow"],
  ], (cwd) => {
    write(cwd, "target/a", "a");
    write(cwd, "target/.git/HEAD", "x");
    fs.mkdirSync(path.join(cwd, "out"));
    fs.mkdirSync(path.join(cwd, ".workflow"));
    for (const p of ["node_modules", "lnk", "out/node_modules", "out/other", ".workflow/lnk"]) fs.symlinkSync(path.join(cwd, "target"), path.join(cwd, p));
    fifo(path.join(cwd, ".workflow", "pipe"));
    fifo(path.join(cwd, "out", "pipe"));
  });
  if (got) assert.deepEqual([[...got[0] as string[]].sort(), got.at(-3), got.at(-1)], [["out/other", "out/pipe"], true, null]); // the order is the file system's: the comparison with Python has it
});

test("workflow_has_git: a repository at any depth, a missing folder, more entries than the walk allows", async (t) => {
  const got = await values(t, [
    ["@crowd", "over/sub", 20_000], ...["clean", "deep", "file", "missing", "clean/a", "over/sub", "over"].map((p): Call => ["workflow_has_git", p]),
    ["offending_ignored", ".", "over/sub/", ["*"], []], ["offending_ignored", ".", "over/", ["*"], []],
  ], (cwd) => {
    for (const p of ["clean/a", "clean/b/c", "deep/x/y/.git/HEAD", "file/.git"]) write(cwd, p, "");
    fs.mkdirSync(path.join(cwd, "over/sub"), { recursive: true });
  });
  if (got) assert.deepEqual(got, [null, null, "nested", "nested", "unreadable", "unreadable", null, "too_large", [], ["over/"]]);
});

const repo = (cwd: string, name: string): void => {
  fs.mkdirSync(path.join(cwd, name));
  git(path.join(cwd, name), "init", "-q", "-b", "main");
};
test("workflow_tracked, workflow_archivable and workflow_entry_exists", async (t) => {
  const names = ["untracked", "tracked", "variant", "variant-tracked", "ignored", "file", "none", "plain", "missing", "sub"];
  const got = await values(t, names.flatMap((n): Call[] => [...(n === "missing" ? [] : [["workflow_tracked", n], ["workflow_archivable", n]] as Call[]), ["workflow_entry_exists", n]]), (cwd) => {
    for (const n of names) if (!["plain", "missing"].includes(n)) repo(cwd, n);
    for (const [p, add] of Object.entries({ "untracked/.workflow/a": 0, "tracked/.workflow/a": 1, "variant/.WorkFlow/a": 0, "variant-tracked/.WorkFlow/a": 1, "ignored/.workflow/a": 0, "ignored/.gitignore": 0, "file/.workflow": 1, "plain/.workflow/a": 0, "sub/x/.workflow/a": 1 })) {
      write(cwd, p, p.endsWith(".gitignore") ? ".workflow/\n" : "x");
      if (add) git(path.join(cwd, p.split("/")[0]!), "add", "-f", ".");
    }
  });
  if (got) assert.deepEqual(got.slice(0, 6), [false, true, true, true, false, true]);
});

const OLD = 1_000_000_000;
const notes: Setup = (cwd) => {
  for (const p of ["LEDGER-x.md", "LEDGER-x.done.md", "LEDGER-x.log", "sub/new.md", "sub/old.md", "Closed/a", "archive/b", "sub/closed/c", "B.md", "a.md", "ü.md", "ｚ", "😀"]) write(cwd, `.workflow/${p}`, `${p}\n`);
  for (const p of ["LEDGER-x.md", "LEDGER-x.log", "sub/old.md"]) fs.utimesSync(path.join(cwd, ".workflow", p), OLD, OLD);
  fs.mkdirSync(path.join(cwd, "none"));
  write(cwd, "as-file/.workflow", "x");
};
test("archive_workflow: which files are copied", async (t) => {
  const got = await values(t, [
    ["archive_workflow", ".", "d1"], ["archive_workflow", ".", "d1"], ["archive_workflow", ".", "d2", OLD + 1, ".workflow/LEDGER-x.md"], ["archive_workflow", ".", "d3", OLD, ".workflow/LEDGER-x.MD"], ["archive_workflow", ".", "d4", OLD + 1],
    ["archive_workflow", ".", "d5", OLD + 1, "none/x.md"], ["archive_workflow", ".", "d6", null, null, [20]], ["archive_workflow", ".", "d7", null, null, [0]], ["archive_workflow", "none", "d8"], ["archive_workflow", "as-file", "d9"],
    ["archive_workflow", ".", ".workflow/sub"], ["archive_workflow", ".", "."],
  ], notes);
  if (!got) return;
  const [first, , since] = got as [Record<string, any>, unknown, Record<string, any>];
  assert.deepEqual([first.files, first.leftOut.length, Object.keys(first.copied)[0]], [11, 2, ".workflow/B.md"]);
  assert.deepEqual([since.files, since.leftOut.at(-1)], [10, "1 files older than the session"]);
});

test("archive_workflow: the size limit counts exactly, and a kept file goes first", async (t) => {
  const MIB = 1024 * 1024;
  const got = await values(t, [["archive_workflow", ".", "d1", null, null, [16 * MIB]], ["archive_workflow", ".", "d2", null, ".workflow/z.md", [16 * MIB]], ["@tree", "."]], (cwd) => {
    for (const [name, size] of [["a", 10 * MIB], ["b", 6 * MIB], ["c", 1], ["d", 0], ["z.md", 7 * MIB]] as const) write(cwd, `.workflow/${name}`, "x".repeat(size));
  });
  if (got) assert.deepEqual((got as Record<string, any>[]).slice(0, 2).map((r) => [r.files, r.leftOut]), [[3, ["2 files over the 64 MiB cap: c, z.md"]], [4, ["1 files over the 64 MiB cap: a"]]]);
});

test("archive_workflow: bound ledger, required notes and disposable paths share the first 16 MiB", async (t) => {
  const MIB = 1024 * 1024;
  const ledger = ".workflow/node_modules/z.md";
  const got = await values(t, [
    ["archive_workflow", ".", "d1", OLD + 1, ledger, [48 * MIB + 5]],
    ["archive_workflow", ".", "d2", null, ledger, [48 * MIB + 5]],
    ["archive_workflow", ".", "d3", null, ledger, [48 * MIB + 4]],
  ], (cwd) => {
    for (const p of [ledger, ".workflow/node_modules/z.log", ".workflow/note", ".workflow/node_modules/a", ".workflow/node_modules/b", ".workflow/node_modules/old"]) write(cwd, p, "x");
    for (const p of [ledger, ".workflow/node_modules/z.log", ".workflow/node_modules/old"]) fs.utimesSync(path.join(cwd, p), OLD, OLD);
    fs.truncateSync(path.join(cwd, ".workflow/node_modules/a"), 10);
  });
  if (!got) return;
  const rows = got as Record<string, any>[];
  assert.deepEqual(rows.map((r) => [Object.keys(r.copied), r.leftOut, r.leftOutDisposable]), [
    [[".workflow/node_modules/z.log", ledger, ".workflow/note", ".workflow/node_modules/b"], [], [".workflow/node_modules/a", ".workflow/node_modules/old"]],
    [[".workflow/node_modules/z.log", ledger, ".workflow/note", ".workflow/node_modules/b", ".workflow/node_modules/old"], [], [".workflow/node_modules/a"]],
    [[".workflow/node_modules/z.log", ledger, ".workflow/note", ".workflow/node_modules/b"], [], [".workflow/node_modules/a", ".workflow/node_modules/old"]],
  ]);
});

test("archive_workflow: links, pipes and links in the archive folder", { skip: win && "links need a privilege there, and it has no pipes in folders" }, async (t) => {
  const got = await values(t, [
    ["archive_workflow", ".", "d1"], ["archive_workflow", ".", "d2"], ["archive_workflow", ".", "d3"], ["archive_workflow", "linked", "d4"], ["archive_workflow", ".", "d5", OLD * 3, ".workflow/L.md"], ["archive_workflow", ".", "d6"], ["@tree", "."],
  ], (cwd) => {
    for (const p of ["a.md", "sub/b.md", "L.md"]) write(cwd, `.workflow/${p}`, "x");
    write(cwd, "outside/keep", "x");
    fs.symlinkSync(path.join(cwd, "outside"), path.join(cwd, ".workflow", "lnk"));
    fs.symlinkSync(path.join(cwd, "outside/keep"), path.join(cwd, ".workflow", "L.log"));
    fifo(path.join(cwd, ".workflow", "pipe"));
    fs.mkdirSync(path.join(cwd, "d2"));
    fs.symlinkSync(path.join(cwd, "outside"), path.join(cwd, "d2", "sub"));
    fs.symlinkSync(path.join(cwd, "outside"), path.join(cwd, "d3"));
    fs.mkdirSync(path.join(cwd, "linked"));
    fs.symlinkSync(path.join(cwd, ".workflow"), path.join(cwd, "linked", ".workflow"));
    write(cwd, "d6/a.md", "a longer text that is replaced");
    fs.chmodSync(path.join(cwd, "d6/a.md"), 0o600);
  });
  if (got) assert.deepEqual((got as Record<string, any>[]).slice(0, 5).map((r) => [r.files, r.special, r.leftOut]), [[3, 1, ["2 links"]], [2, 1, ["2 links", "1 files whose archive path holds a link"]], [0, 1, ["2 links", "3 files whose archive path holds a link"]], [0, 0, ["1 links"]], [1, 1, ["2 links", "2 files older than the session"]]]);
});

test("archive_workflow: folders nobody may read, and modes", { skip: noRights && "permission bits stop nobody here" }, async (t) => {
  const modes = [["run.sh", 0o755], ["secret", 0o600], ["shut", 0], ["names", 0o444]] as const;
  const got = await values(t, [
    ...modes.map(([p, bits]): Call => ["@chmod", `.workflow/${p}`, bits]), ["archive_workflow", ".", "d1"], ["workflow_has_git", ".workflow"], ["offending_ignored", ".", ".workflow/shut/", [], []], ["@tree", "d1"], ["@chmod", ".workflow/shut", 0o755], ["@chmod", ".workflow/names", 0o755],
  ], (cwd) => ["a.md", "run.sh", "secret", "shut/a", "names/a", "names/b"].forEach((p) => write(cwd, `.workflow/${p}`, "x")));
  if (got) assert.deepEqual([(got[4] as any).files, (got[4] as any).leftOut, got[5], got[6]], [3, ["3 unreadable or special entries"], "unreadable", [".workflow/shut/"]]);
});

test("a folder that may be listed while its entries may not be looked at: names and kinds come from the listing", { skip: noRights && "permission bits stop nobody here" }, async (t) => {
  const [files, nested, deep] = [".workflow/files", ".workflow/nested", ".workflow/deep"];
  const got = await values(t, [
    ...[files, nested, deep].map((p): Call => ["@chmod", p, 0o444]),
    ...[files, nested, deep].map((p): Call => ["workflow_has_git", p]),
    ...[files, nested, deep].flatMap((p): Call[] => [["offending_ignored", ".", `${p}/`, ["a", "sub/"], []], ["offending_ignored", ".", `${p}/`, ["none"], []]]),
    ["archive_workflow", ".", "d"],
    ...[files, nested, deep].map((p): Call => ["@chmod", p, 0o755]),
  ], (cwd) => {
    for (const p of ["files/a", "files/b", "nested/.git/x", "deep/sub/a"]) write(cwd, `.workflow/${p}`, "x");
    fs.symlinkSync("sub", path.join(cwd, deep, "lnk"));
  });
  if (got) assert.deepEqual(got.slice(3, 11), [null, "nested", "unreadable", [".workflow/files/b"], got[7], [".workflow/nested/"], [".workflow/nested/"], [".workflow/deep/lnk"]]);
});

test("archive_before_remove: what it refuses, and the copy", async (t) => {
  // Its paths must be absolute for a copy, and those differ between the sides: the live cases of the operation have them.
  const names = ["w", "tracked", "none", "file"];
  const got = await values(t, names.flatMap((target) => [true, false].map((workflowExempt): Call => ["archive_before_remove", { target, workflowExempt }, "d1"])), (cwd) => {
    for (const n of names) repo(cwd, n);
    for (const p of ["w/.workflow/a", "tracked/.workflow/a", "file/.workflow"]) write(cwd, p, "x");
    git(path.join(cwd, "tracked"), "add", ".");
  });
  if (got) assert.deepEqual(got, ["Precondition", "Precondition", "Precondition", null, null, null, "Precondition", "Precondition"]);
});
