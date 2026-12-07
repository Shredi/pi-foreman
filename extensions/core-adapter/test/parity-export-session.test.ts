// N4 revision: the export's rewrite finds user, host and repository names inside Pi's session folder form, in URL spellings and, for a
// Windows record, in any letter case. Synthetic names only.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { emptyRecord, type ParityRecord } from "../paritykit.ts";
import { pseudonym, rewriteRecord } from "../parityexport.ts";

const KEY = Buffer.alloc(32, 7);
const ctx = { key: KEY, hostname: "wonderbox.local" };

function posix(): ParityRecord {
  const r = emptyRecord();
  r.os = "darwin";
  r.roots = { home: "/Users/alicia", agentDir: "/Users/alicia/.pi/agent", cwd: "/Users/alicia/Documents/git/hushproj", repoTop: "/Users/alicia/Documents/git/hushproj", tmp: "/tmp" };
  r.cwd = r.roots.cwd;
  return r;
}
function win(): ParityRecord {
  const r = emptyRecord();
  r.os = "win32";
  r.roots = { home: "C:\\Users\\Alicia", agentDir: "C:\\Users\\Alicia\\.pi\\agent", cwd: "C:\\src\\HushProj", repoTop: "C:\\src\\HushProj", tmp: "C:\\Temp" };
  r.cwd = r.roots.cwd;
  return r;
}
const leaks = (r: ParityRecord, re: RegExp): string[] => JSON.stringify(r).match(re) ?? [];
const run = (r: ParityRecord): ParityRecord => {
  const w = rewriteRecord(r, ctx);
  assert.equal(w.ok, true, JSON.stringify(w));
  return (w as { ok: true; record: ParityRecord }).record;
};

describe("session folder names", () => {
  test("POSIX session folder: user and repository are replaced", () => {
    const r = posix();
    const session = "/Users/alicia/.pi/agent/sessions/--Users-alicia-Documents-git-hushproj--/2026-12-07T09-00-00.jsonl";
    r.argv = ["--session", session];
    r.reads = [{ path: session, blob: "{}\n" }];
    const w = run(r);
    assert.deepEqual(leaks(w, /alicia|hushproj/gi), []);
    assert.match(w.argv[1]!, /^\/AGENT\/sessions\/--Users-user-[0-9a-f]{6}-Documents-git-repo-[0-9a-f]{6}--\//);
  });
  test("Linux and Windows session folder forms", () => {
    const r = posix();
    r.roots = { home: "/home/alicia", agentDir: "/home/alicia/.pi/agent", cwd: "/home/alicia/code/hushproj", repoTop: "/home/alicia/code/hushproj", tmp: "/tmp" };
    r.stdout = "see --home-alicia-code-hushproj-- and C--Users-alicia-src-hushproj--\n";
    const w = run(r);
    assert.deepEqual(leaks(w, /alicia|hushproj/g), []);
  });
  test("a name inside a longer word stays, also next to the folder form", () => {
    const r = posix();
    r.stdout = "malicia aliciax hushprojx --Users-alicia-x--\n";
    const w = run(r);
    assert.ok((w.stdout as string).startsWith("malicia aliciax hushprojx "), w.stdout as string);
    assert.ok(!/--Users-alicia-/.test(w.stdout as string));
    assert.ok((w.stdout as string).includes(pseudonym(KEY, "user", "alicia")));
  });
  test("a hyphen outside the folder form still continues a name (alicia-x is one word)", () => {
    const r = posix();
    r.stdout = "alicia-x\n";
    assert.equal(run(r).stdout, "alicia-x\n");
  });
  test("a short user name inside a session folder refuses", () => {
    const r = posix();
    r.roots = { home: "/home/al", agentDir: "/home/al/.pi/agent", cwd: "/home/al/code/hushproj", repoTop: "/home/al/code/hushproj", tmp: "/tmp" };
    r.stdout = "--home-al-code-hushproj--\n";
    const w = rewriteRecord(r, ctx);
    assert.equal(w.ok, false);
  });
});

describe("URL spellings and case", () => {
  test("file:// and percent-encoded roots", () => {
    const r = posix();
    r.stdout = "file:///Users/alicia/Documents/git/hushproj/a.txt %2FUsers%2Falicia%2F.pi%2Fagent%2Fx %2fUsers%2falicia%2fq\n";
    const w = run(r);
    assert.deepEqual(leaks(w, /alicia|hushproj/gi), [], w.stdout as string);
    assert.match(w.stdout as string, /^file:\/\/\/REPO\/a\.txt /);
  });
  test("percent-encoded name", () => {
    const r = posix();
    r.roots.home = "/Users/alicia smith";
    r.roots.agentDir = "/Users/alicia smith/.pi/agent";
    r.stdout = "name=alicia%20smith other=alicia smith\n";
    const w = run(r);
    assert.deepEqual(leaks(w, /alicia|smith/gi), [], w.stdout as string);
  });
  test("Windows record: names and roots in any letter case, file:// form", () => {
    const r = win();
    r.stdout = "alicia ALICIA HUSHPROJ hushproj c:\\users\\ALICIA\\x file:///c:/Users/alicia/y --Users-ALICIA-src-HushProj--\n";
    const w = run(r);
    assert.deepEqual(leaks(w, /alicia|hushproj/gi), [], w.stdout as string);
    // the same name in two cases gets the same made-up name
    const m = /^(user-[0-9a-f]{6}) (user-[0-9a-f]{6})/.exec(w.stdout as string);
    assert.ok(m && m[1] === m[2], w.stdout as string);
  });
  test("POSIX record stays case-exact", () => {
    const r = posix();
    r.stdout = "ALICIA alicia\n";
    assert.match(run(r).stdout as string, /^ALICIA user-[0-9a-f]{6}\n$/);
  });
});
