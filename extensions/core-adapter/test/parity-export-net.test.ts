// The export's safety net (parityexport.ts): it checks every private name the rewrite knows (3 characters and up), strips only the exact placeholder
// roots, and knows the 8.3, `+`, `%20` and backslash-escaped spellings of a home name with a space. A record that still holds a name is dropped.
import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyRecord, type ParityRecord } from "../paritykit.ts";
import { rewriteRecord } from "../parityexport.ts";

const ctx = (hostname = "wonderbox.local") => ({ key: Buffer.alloc(32, 7), hostname });

function rec(home: string, repoTop: string, os = "darwin", sep = "/"): ParityRecord {
  const r = emptyRecord();
  r.os = os;
  r.roots = { home, agentDir: `${home}${sep}.pi${sep}agent`, cwd: repoTop, repoTop, tmp: os === "win32" ? "C:\\Temp" : "/tmp" };
  r.cwd = repoTop;
  return r;
}
const dropped = (r: ParityRecord, c = ctx()): void => {
  const rw = rewriteRecord(r, c);
  assert.equal(rw.ok, false, rw.ok ? JSON.stringify(rw.record).slice(0, 400) : "");
  assert.equal((rw as { reason: string }).reason, "private-residue");
};
const git = (r: ParityRecord, argv: string[], stdout: string) => {
  r.children = [{ argv, cwd: r.cwd, stdin: "", stdout, stderr: "", exit: 0 }] as unknown as ParityRecord["children"];
};

test("three-letter user, repo and host names reach the net", () => {
  const a = rec("/Users/max", "/Users/max/git/hushproj");
  a.stdout = "backup of max-old done\n";
  dropped(a);
  const b = rec("/Users/alicia", "/Users/alicia/git/zed");
  b.stdout = "zed-fork\n";
  dropped(b);
  const c = rec("/Users/alicia", "/Users/alicia/git/hushproj");
  c.stdout = "box-01 online\n";
  dropped(c, ctx("box.local"));
});

test("remote owner, branch and outside-cwd folder reach the net", () => {
  const a = rec("/Users/alicia", "/Users/alicia/git/hushproj");
  git(a, ["git", "remote", "-v"], "origin\tgit@github.com:hushowner/hushproj.git (fetch)\n");
  a.stdout = "hushowner-bot commented\n";
  dropped(a);
  const b = rec("/Users/alicia", "/Users/alicia/git/hushproj");
  git(b, ["git", "branch", "--show-current"], "secretfeature\n");
  b.stdout = "secretfeature-v2\n";
  dropped(b);
  const c = rec("/Users/alicia", "/Users/alicia/git/hushproj");
  c.cwd = "/Volumes/hushdisk/work";
  c.roots.cwd = c.cwd;
  c.stdout = "hushdisk-backup\n";
  dropped(c);
});

test("a private name containing a placeholder word is still seen", () => {
  const a = rec("/Users/alicia", "/Users/alicia/git/hushproj");
  a.stdout = "HOME-PC-backup\n";
  dropped(a, ctx("HOME-PC"));
  const b = rec("/Users/alicia", "/Users/alicia/git/REPO-tools");
  b.stdout = "REPO-toolsx\n";
  dropped(b);
});

test("placeholder roots and generic words are not residue", () => {
  const r = rec("/Users/alicia", "/Users/alicia/git/hushproj");
  r.stdout = "see /Users/alicia/git/hushproj/src/main.py and /tmp/x in /Users/alicia\n";
  const rw = rewriteRecord(r, ctx());
  assert.equal(rw.ok, true);
  assert.match(JSON.stringify((rw as { record: ParityRecord }).record), /\/REPO\/src\/main\.py/);
});

test("a JSON-escaped session folder is replaced as a whole", () => {
  const home = "C:\\Users\\Alicia Hush";
  const r = rec(home, `${home}\\git\\hushproj`, "win32", "\\");
  r.stdout = JSON.stringify({ file: `${home}\\.pi\\agent\\sessions\\--C--Users-Alicia Hush-git-hushproj--\\x.jsonl` }) + "\n";
  const rw = rewriteRecord(r, ctx());
  assert.equal(rw.ok, true);
  assert.doesNotMatch(JSON.stringify((rw as { record: ParityRecord }).record), /alicia|hushproj/i);
});

test("8.3 short form and space spellings of the home name are residue", () => {
  const win = "C:\\Users\\Alicia Hush";
  const a = rec(win, `${win}\\git\\hushproj`, "win32", "\\");
  a.stdout = "C:\\Users\\ALICIA~1\\Documents\\notes.txt\n";
  dropped(a);
  const b = rec("/Users/Alicia Hush", "/Users/Alicia Hush/git/hushproj");
  b.stdout = "/Users/Alicia+Hush/x\n";
  dropped(b);
  const c = rec("/Users/Alicia Hush", "/Users/Alicia Hush/git/hushproj");
  c.stdout = "/Users/Alicia\\ Hush/y\n";
  dropped(c);
});
