// Step N4 export privacy: Pi session folder names keep every character of the path (spaces, `+`, `@`), and the worktree layout names are private.
import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyRecord, type ParityRecord } from "../paritykit.ts";
import { rewriteRecord } from "../parityexport.ts";

const ctx = { key: Buffer.alloc(32, 7), hostname: "wonderbox.local" };
const piDir = (cwd: string): string => `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;

function rec(home: string, cwd: string, os = "darwin", sep = "/"): ParityRecord {
  const r = emptyRecord();
  r.os = os;
  r.roots = { home, agentDir: `${home}${sep}.pi${sep}agent`, cwd, repoTop: cwd, tmp: os === "win32" ? "C:\\Temp" : "/tmp" };
  r.cwd = cwd;
  return r;
}

const cases: [string, string, string][] = [
  ["space", "/Users/alicia", "/Users/alicia/My Projects/hushproj"],
  ["plus", "/Users/alicia", "/Users/alicia/a+b/hushproj"],
  ["at", "/Users/alicia", "/Users/alicia/@work/hushproj"],
  ["dotted worktree", "/Users/alicia", "/Users/alicia/git/hushproj.worktrees/feat"],
  ["space in home", "/Users/Alicia Hush", "/Users/Alicia Hush/git/hushproj"],
];
for (const [label, home, cwd] of cases) {
  test(`session folder: ${label}`, () => {
    const r = rec(home, cwd);
    const session = `${home}/.pi/agent/sessions/${piDir(cwd)}/x.jsonl`;
    r.argv = ["--session", session];
    r.reads = [{ path: session, blob: "{}\n" }];
    const rw = rewriteRecord(r, ctx);
    assert.equal(rw.ok, true);
    if (!rw.ok) return;
    const text = JSON.stringify(rw.record);
    assert.ok(!/alicia|hush|work|My Projects/i.test(text), text);
  });
}

test("session folder: windows home with a space", () => {
  const home = "C:\\Users\\Alicia Hush";
  const cwd = `${home}\\git\\hushproj`;
  const r = rec(home, cwd, "win32", "\\");
  const session = `${home}\\.pi\\agent\\sessions\\${piDir(cwd)}\\x.jsonl`;
  r.argv = ["--session", session.toLowerCase()];
  r.reads = [{ path: session, blob: "{}\n" }];
  const rw = rewriteRecord(r, ctx);
  assert.equal(rw.ok, true);
  if (!rw.ok) return;
  assert.ok(!/alicia|hush/i.test(JSON.stringify(rw.record)), JSON.stringify(rw.record));
});

test("worktree layout: the parent folder and the main checkout name are private", () => {
  const r = rec("/Users/alicia", "/Users/alicia/git/zebraquux.worktrees/feat-x");
  r.argv = ["note", "zebraquux.worktrees", "zebraquux"];
  const rw = rewriteRecord(r, ctx);
  assert.equal(rw.ok, true);
  if (!rw.ok) return;
  assert.ok(!/zebraquux/.test(JSON.stringify(rw.record)), JSON.stringify(rw.record));
});

test("worktree layout: git common dir names the main checkout", () => {
  const r = rec("/Users/alicia", "/Users/alicia/git/wt/feat-x");
  r.children = [{ argv: ["git", "rev-parse", "--git-common-dir"], stdout: "/elsewhere/mainquux/.git\n", stderr: "" } as never];
  r.argv = ["mainquux"];
  const rw = rewriteRecord(r, ctx);
  assert.equal(rw.ok, true);
  if (!rw.ok) return;
  assert.ok(!/mainquux/.test(JSON.stringify(rw.record)), JSON.stringify(rw.record));
});
