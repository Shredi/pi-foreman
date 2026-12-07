// The export net compares normalised text (JSON escapes, percent escapes, NFC/NFKC, case, separator runs) and the Windows 8.3 short names of private folders.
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
/** Either dropped or written without the name: the rewrite may handle a spelling itself, the net must catch what it misses. */
const clean = (r: ParityRecord, re: RegExp): void => {
  const rw = rewriteRecord(r, ctx());
  if (rw.ok) assert.doesNotMatch(JSON.stringify(rw.record), re);
};
const win = (user: string) => {
  const home = `C:\\Users\\${user}`;
  return rec(home, `${home}\\git\\hushproj`, "win32", "\\");
};

test("JSON \\u escapes of a non-ASCII name are residue", () => {
  const r = rec("/Users/josé", "/Users/josé/git/hushproj");
  r.stdout = '{"path": "/Users/jos\\u00e9/git/hushproj/a.txt", "who": "jos\\u00e9-laptop"}\n';
  dropped(r);
});

test("surrogate-pair escapes and doubled backslashes are decoded", () => {
  const r = rec("/Users/zoe😀", "/Users/zoe😀/git/hushproj");
  r.stdout = '{"p": "zoe\\ud83d\\ude00"}\n';
  clean(r, /zoe/i);
  const w = win("alicia");
  w.stdout = "C:\\\\Users\\\\alicia\\\\x\n";
  clean(w, /alicia/i);
});

test("a decomposed (NFD) spelling of a name is residue", () => {
  const r = rec("/Users/josé", "/Users/josé/git/hushproj");
  r.stdout = "from /Users/jose\u0301/notes\n";
  dropped(r);
});

test("percent-encoded, upper-case and separator-changed spellings are residue", () => {
  const a = rec("/Users/josé", "/Users/josé/git/hushproj");
  a.stdout = "x jos%C3%A9 y\n";
  clean(a, /jos|%C3/i);
  const b = rec("/Users/alicia", "/Users/alicia/git/hushproj");
  b.stdout = "HUSHPROJ\n";
  clean(b, /alicia|hushproj/i);
  const c = rec("/Users/alicia", "/Users/alicia/git/hush-proj");
  c.stdout = "hush_proj and hush.proj\n";
  clean(c, /hush[._]proj/i);
});

test("8.3 short names follow the Windows rule", () => {
  const a = win("john.smith");
  a.stderr = "File C:\\Users\\JOHN~1.SMI\\AppData\\x\n";
  dropped(a);
  const b = win("jo.smith");
  b.stderr = "C:\\Users\\JO~1.SMI\\AppData\n";
  dropped(b);
  const c = win("alicia.smith");
  c.stderr = "C:\\Users\\ALICIA~1.SMI\\pip\n";
  dropped(c);
});

test("8.3 short name of the worktree parent folder is residue", () => {
  const r = rec("/Users/alicia", "/Users/alicia/git/hushproject.worktrees/feat");
  r.stdout = "HUSHPR~1\n";
  dropped(r);
});

test("a generic word that is part of another name is accepted (documented: home-nas with host home)", () => {
  const r = rec("/Users/alicia", "/Users/alicia/git/hushproj");
  r.stdout = "home-nas online\n";
  assert.equal(rewriteRecord(r, ctx("home")).ok, true);
});
