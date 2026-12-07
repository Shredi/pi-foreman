// N4 revision 4: session folders below `<agent dir>/sessions/` are replaced as a whole, and a final safety net drops a record that still holds a
// private string. Synthetic names only.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { emptyRecord, type ParityRecord } from "../paritykit.ts";
import { rewriteRecord } from "../parityexport.ts";

const ctx = { key: Buffer.alloc(32, 7), hostname: "wonderbox.local" };
const piDir = (cwd: string): string => `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
const BAD = /alicia|hushproj/i;

function rec(home: string, repoTop: string, os: "darwin" | "win32", sep: string): ParityRecord {
  const r = emptyRecord();
  r.os = os;
  r.roots = { home, agentDir: `${home}${sep}.pi${sep}agent`, cwd: repoTop, repoTop, tmp: os === "win32" ? "C:\\Temp" : "/tmp" };
  r.cwd = repoTop;
  return r;
}
function written(r: ParityRecord, sessionCwd: string, sep: string): string {
  const session = `${r.roots.agentDir}${sep}sessions${sep}${piDir(sessionCwd)}${sep}x.jsonl`;
  r.argv = ["--session", session];
  r.reads = [{ path: session, blob: "{}\n" }];
  const w = rewriteRecord(r, ctx);
  assert.equal(w.ok, true, JSON.stringify(w));
  return JSON.stringify((w as { ok: true; record: ParityRecord }).record);
}

describe("session folders wholesale", () => {
  test("Windows home with a space, worktree reading the main checkout's session", () => {
    const home = "C:\\Users\\Alicia Hush";
    const t = written(rec(home, `${home}\\git\\hushproj.worktrees\\feat`, "win32", "\\"), `${home}\\git\\hushproj`, "\\");
    assert.ok(!BAD.test(t), t);
    assert.match(t, /sessions\\\\--session-[0-9a-f]{12}--\\\\x\.jsonl/);
  });
  test("Mac folder with a space below the home", () => {
    const home = "/Users/alicia";
    const t = written(rec(home, `${home}/My Projects/hushproj.worktrees/feat`, "darwin", "/"), `${home}/My Projects/hushproj`, "/");
    assert.ok(!BAD.test(t), t);
  });
  test("repository folder with the repo name in parentheses", () => {
    const home = "/Users/alicia";
    const t = written(rec(home, `${home}/Projects (hushproj)/hushproj`, "darwin", "/"), `${home}/Projects (hushproj)/hushproj`, "/");
    assert.ok(!BAD.test(t), t);
  });
  test("equal folders map equally, different folders differ; URL and file:// spellings, win32 case", () => {
    const home = "C:\\Users\\Alicia Hush";
    const r = rec(home, `${home}\\git\\hushproj`, "win32", "\\");
    const f = piDir(`${home}\\git\\hushproj`);
    const enc = encodeURIComponent(f);
    r.argv = [`${r.roots.agentDir}\\sessions\\${f}\\a`, `${r.roots.agentDir.replace(/\\/g, "/")}/SESSIONS/${f.toUpperCase()}/b`, `file:///C:/Users/Alicia%20Hush/.pi/agent/sessions/${enc}/c`, `${r.roots.agentDir}\\sessions\\${piDir("C:\\other\\place")}\\d`];
    const w = rewriteRecord(r, ctx);
    assert.equal(w.ok, true);
    const a = (w as { ok: true; record: ParityRecord }).record.argv;
    const id = (s: string): string => /--session-([0-9a-f]{12})--/.exec(s)?.[1] ?? "none";
    assert.equal(id(a[0]!), id(a[1]!));
    assert.equal(id(a[0]!), id(a[2]!));
    assert.notEqual(id(a[0]!), id(a[3]!));
    assert.ok(!BAD.test(JSON.stringify(a)), JSON.stringify(a));
  });
});

describe("the safety net", () => {
  test("a record with a private string the rewrite cannot reach is dropped", () => {
    const r = rec("/Users/alicia", "/Users/alicia/git/hushproj", "darwin", "/");
    r.stdout = "xHUSHPROJy\n";
    assert.deepEqual(rewriteRecord(r, ctx), { ok: false, reason: "private-residue" });
  });
  test("the host name inside a longer word, any case", () => {
    const r = rec("/Users/alicia", "/Users/alicia/git/hushproj", "darwin", "/");
    r.stdout = "xWonderBoxy\n";
    assert.deepEqual(rewriteRecord(r, ctx), { ok: false, reason: "private-residue" });
  });
  test("a clean record passes", () => {
    const r = rec("/Users/alicia", "/Users/alicia/git/hushproj", "darwin", "/");
    r.stdout = "nothing private\n";
    assert.equal(rewriteRecord(r, ctx).ok, true);
  });
});
