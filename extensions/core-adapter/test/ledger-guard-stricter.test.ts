// The guard's "Stricter than Python" cases that follow from one rule (step 05, revision round 3): the guard runs on EVERY Write, so a path io.fs cannot look at (it leaves the
// io root, whatever its name as written) or a file name with a raw non-UTF-8 byte is denied with a plain reason, where Python follows the link / the raw name. Python is the oracle.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { after, describe, test } from "node:test";
import { main as bindMain } from "../ledger-bind.ts";
import { main as guardMain } from "../ledger-guard-write.ts";
import { guardedIo, needPython } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const SCRIPTS = path.resolve(import.meta.dirname, "..", "..", "..", "core", "scripts");
const GUARD = path.join(SCRIPTS, "ledger_guard_write.py");
const BIND = path.join(SCRIPTS, "ledger_bind.py");
const BASE = "- [ ] 1. first\n";
const LONG = `- [ ] 1. ${"x".repeat(1100)}\n`;
const deny = (s: string): boolean => s.includes('"permissionDecision": "deny"');
const write = (sid: string, file_path: string, content = "y"): string => JSON.stringify({ session_id: sid, tool_name: "Write", tool_input: { file_path, content } });

interface World {
  base: string;
  out: string;
  env: Record<string, string>;
}
const dirs: string[] = [];
after(() => dirs.forEach(rmTestTmp));
function world(): World {
  const base = fs.realpathSync.native(mkTestTmp("strict-base-"));
  const out = fs.realpathSync.native(mkTestTmp("strict-out-"));
  dirs.push(base, out);
  fs.mkdirSync(path.join(base, "tmp"));
  fs.mkdirSync(path.join(out, ".workflow"));
  fs.writeFileSync(path.join(out, ".workflow", "LEDGER-o.md"), BASE);
  return { base, out, env: { TMPDIR: path.join(base, "tmp"), FABLE_ORCH_METRICS: "0" } };
}
const ts = (w: World, stdin: string) => guardMain([], { ...guardedIo(w.base), stdin, env: w.env, cwd: w.base });
const py = async (t: Parameters<typeof needPython>[0], w: World, stdin: string): Promise<string | null> => {
  const info = await needPython(t);
  if (!info) return null;
  return spawnSync(info.executable, ["-I", GUARD], { input: stdin, cwd: w.base, env: { ...w.env, PATH: process.env.PATH ?? "" }, encoding: "utf8" }).stdout;
};
const marker = (w: World, sid: string, ledger: string): void => fs.writeFileSync(path.join(w.base, "tmp", `fable-orch-model-${sid}.json`), JSON.stringify({ started: 1, ledger }));

describe("stricter than Python: any Write whose realpath io.fs refuses is denied, whatever the path is named", () => {
  test("a link named notes.md (no ledger name) to a foreign ledger outside the root: denied, as written and absolute (Python denies it too)", async (t) => {
    const w = world();
    fs.symlinkSync(path.join(w.out, ".workflow", "LEDGER-o.md"), path.join(w.base, "notes.md"));
    marker(w, "s1", "other.md");
    for (const fp of ["notes.md", path.join(w.base, "notes.md")]) {
      const r = await ts(w, write("s1", fp));
      assert.equal(r.exit, 0);
      assert.equal(deny(r.stdout), true, r.stdout);
      assert.match(r.stdout, /the path resolves outside the root the harness can read/);
      const p = await py(t, w, write("s1", fp));
      if (p !== null) assert.equal(deny(p), true, "Python denies a foreign ledger behind the link");
    }
  });
  test("a link named like a plain file to a plain file outside the root: denied (Python allows)", async (t) => {
    const w = world();
    fs.writeFileSync(path.join(w.out, "plain.txt"), BASE);
    fs.symlinkSync(path.join(w.out, "plain.txt"), path.join(w.base, "plain.md"));
    const r = await ts(w, write("s1", "plain.md"));
    assert.equal(deny(r.stdout), true, r.stdout);
    const p = await py(t, w, write("s1", "plain.md"));
    if (p !== null) assert.equal(p, "");
  });
  test("an absolute path outside the root: denied", async () => {
    const w = world();
    const r = await ts(w, write("s1", path.join(w.out, "x.txt")));
    assert.equal(deny(r.stdout), true, r.stdout);
  });
  test("own ledger behind a .workflow link out of the root: denied (Python allows the bound ledger)", async (t) => {
    const w = world();
    fs.symlinkSync(path.join(w.out, ".workflow"), path.join(w.base, ".workflow"));
    marker(w, "s1", path.join(w.out, ".workflow", "LEDGER-o.md"));
    const r = await ts(w, write("s1", ".workflow/LEDGER-o.md"));
    assert.equal(deny(r.stdout), true, r.stdout);
    const p = await py(t, w, write("s1", ".workflow/LEDGER-o.md"));
    if (p !== null) assert.equal(p, "");
  });
  test("a brand-new ledger behind a .workflow link out of the root: denied (Python allows a new file)", async (t) => {
    const w = world();
    fs.symlinkSync(path.join(w.out, ".workflow"), path.join(w.base, ".workflow"));
    const r = await ts(w, write("s1", ".workflow/LEDGER-new.md"));
    assert.equal(deny(r.stdout), true, r.stdout);
    const p = await py(t, w, write("s1", ".workflow/LEDGER-new.md"));
    if (p !== null) assert.equal(p, "");
  });
  test("an existing ledger behind the link, no session id: denied (Python allows)", async (t) => {
    const w = world();
    fs.symlinkSync(path.join(w.out, ".workflow"), path.join(w.base, ".workflow"));
    const r = await ts(w, write("", ".workflow/LEDGER-o.md"));
    assert.equal(deny(r.stdout), true, r.stdout);
    const p = await py(t, w, write("", ".workflow/LEDGER-o.md"));
    if (p !== null) assert.equal(p, "");
  });
  test("an existing ledger behind the link, the session has no marker: denied (Python allows)", async (t) => {
    const w = world();
    fs.symlinkSync(path.join(w.out, ".workflow"), path.join(w.base, ".workflow"));
    const r = await ts(w, write("s9", ".workflow/LEDGER-o.md"));
    assert.equal(deny(r.stdout), true, r.stdout);
    const p = await py(t, w, write("s9", ".workflow/LEDGER-o.md"));
    if (p !== null) assert.equal(p, "");
  });
  test("a path inside the root is untouched: a plain file and a new ledger are allowed", async () => {
    const w = world();
    fs.mkdirSync(path.join(w.base, ".workflow"));
    assert.equal((await ts(w, write("s1", "notes.md"))).stdout, "");
    assert.equal((await ts(w, write("s1", ".workflow/LEDGER-new.md"))).stdout, "");
  });
  test("bind: a ledger behind a link out of the root is not bound, a non-ledger name is none of its business", async () => {
    const w = world();
    fs.symlinkSync(path.join(w.out, ".workflow"), path.join(w.base, ".workflow"));
    fs.symlinkSync(path.join(w.out, ".workflow", "LEDGER-o.md"), path.join(w.base, "notes.md"));
    marker(w, "s1", "other.md");
    const markerPath = path.join(w.base, "tmp", "fable-orch-model-s1.json");
    const before = fs.readFileSync(markerPath, "utf8");
    for (const fp of [".workflow/LEDGER-o.md", "notes.md"]) {
      const stdin = JSON.stringify({ session_id: "s1", tool_name: "Write", tool_input: { file_path: fp } });
      const r = await bindMain([], { ...guardedIo(w.base), stdin, env: { ...w.env, FABLE_ORCH_SESSION_BINDING: "1" }, cwd: w.base });
      assert.deepEqual(r, { exit: 0, stdout: "", stderr: "" });
      assert.equal(fs.readFileSync(markerPath, "utf8"), before);
    }
  });
});

// A name with a raw 0x80 byte: Python's fsencode finds that file, io.fs (strings, UTF-8) cannot address it.
const rawSupported = ((): boolean => {
  if (process.platform === "win32") return false;
  const probe = fs.mkdtempSync(path.join(mkTestTmp("rawprobe-"), "p-"));
  try {
    fs.writeFileSync(Buffer.concat([Buffer.from(probe + "/x"), Buffer.from([0x80])]), "1");
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(path.dirname(probe), { recursive: true, force: true });
  }
})();
const RAW = "the file name is not valid UTF-8; the harness cannot read it";

describe("stricter than Python: a raw non-UTF-8 byte in a file name is denied by the guard and never bound", () => {
  const rawLedger = (w: World): void => {
    fs.mkdirSync(path.join(w.base, ".workflow"));
    fs.writeFileSync(Buffer.concat([Buffer.from(path.join(w.base, ".workflow") + "/LEDGER-"), Buffer.from([0x80]), Buffer.from(".md")]), BASE);
  };
  test("guard: a foreign raw-byte ledger is denied with the plain reason (Python denies it too); the existing file is not needed for the port", async (t) => {
    if (!rawSupported) return t.skip("this file system refuses a non-UTF-8 name");
    const w = world();
    rawLedger(w);
    marker(w, "s1", "other.md");
    const stdin = write("s1", ".workflow/LEDGER-\udc80.md");
    const r = await ts(w, stdin);
    assert.equal(r.exit, 0);
    assert.equal(deny(r.stdout), true, r.stdout);
    assert.ok(r.stdout.includes(RAW), r.stdout);
    const p = await py(t, w, stdin);
    if (p !== null) assert.equal(deny(p), true, "Python denies the foreign raw-byte ledger");
  });
  test("guard: the session's own raw-byte ledger is denied too (Python allows it)", async (t) => {
    if (!rawSupported) return t.skip("this file system refuses a non-UTF-8 name");
    const w = world();
    rawLedger(w);
    marker(w, "s1", path.join(w.base, ".workflow", "LEDGER-\udc80.md"));
    const stdin = write("s1", ".workflow/LEDGER-\udc80.md");
    const r = await ts(w, stdin);
    assert.ok(r.stdout.includes(RAW), r.stdout);
    const p = await py(t, w, stdin);
    if (p !== null) assert.equal(p, "");
  });
  test("guard: a raw-byte name that is no live ledger name is denied as well (Python allows a plain file)", async (t) => {
    if (!rawSupported) return t.skip("this file system refuses a non-UTF-8 name");
    const w = world();
    fs.writeFileSync(Buffer.concat([Buffer.from(w.base + "/notes-"), Buffer.from([0x80]), Buffer.from(".md")]), "x");
    const stdin = write("s1", "notes-\udc80.md");
    const r = await ts(w, stdin);
    assert.ok(r.stdout.includes(RAW), r.stdout);
    const p = await py(t, w, stdin);
    if (p !== null) assert.equal(p, "");
  });
  test("guard: the denial needs no file system support (a lone U+DC80 in the path, no such file): denied; a lone U+D800 still fails open like Python", async (t) => {
    if (process.platform === "win32") return t.skip("the wide-character API takes any name");
    const w = world();
    assert.ok((await ts(w, write("s1", "a\udc80.md"))).stdout.includes(RAW));
    assert.equal((await ts(w, write("s1", "a\ud800.md"))).stdout, "");
    assert.equal((await ts(w, write("s1", "a𐂀.md"))).stdout, "");
  });
  test("bind: a raw-byte ledger is not bound (Python binds it)", async (t) => {
    if (!rawSupported) return t.skip("this file system refuses a non-UTF-8 name");
    const info = await needPython(t);
    if (!info) return;
    const w = world();
    rawLedger(w);
    marker(w, "s1", "other.md");
    const markerPath = path.join(w.base, "tmp", "fable-orch-model-s1.json");
    const before = fs.readFileSync(markerPath, "utf8");
    const stdin = JSON.stringify({ session_id: "s1", tool_name: "Write", tool_input: { file_path: ".workflow/LEDGER-\udc80.md" } });
    const env = { ...w.env, FABLE_ORCH_SESSION_BINDING: "1" };
    const r = await bindMain([], { ...guardedIo(w.base), stdin, env, cwd: w.base });
    assert.deepEqual(r, { exit: 0, stdout: "", stderr: "" });
    assert.equal(fs.readFileSync(markerPath, "utf8"), before);
    spawnSync(info.executable, ["-I", BIND], { input: stdin, cwd: w.base, env: { ...env, PATH: process.env.PATH ?? "" }, encoding: "utf8" });
    assert.notEqual(fs.readFileSync(markerPath, "utf8"), before, "Python binds it");
  });
});

describe("the item-limit check keeps Python's place", () => {
  test("a long item line into an existing in-root ledger is refused for the limit, before any marker question", async () => {
    const w = world();
    fs.mkdirSync(path.join(w.base, ".workflow"));
    fs.writeFileSync(path.join(w.base, ".workflow", "LEDGER-a.md"), BASE);
    const r = await ts(w, write("s1", ".workflow/LEDGER-a.md", LONG));
    assert.match(r.stdout, /item 1 would be \d+ characters/);
  });
});

describe("stricter than Python: a link whose target name has a raw non-UTF-8 byte (review round 4)", () => {
  const rawName = Buffer.concat([Buffer.from("LEDGER-"), Buffer.from([0xff]), Buffer.from(".md")]);
  const mk = (w: World, linkRel: string, linkParent: string, target: Buffer | string): boolean => {
    try {
      fs.writeFileSync(Buffer.concat([Buffer.from(path.join(w.base, ".workflow") + path.sep), rawName]), BASE);
      fs.symlinkSync(target, path.join(w.base, linkParent, linkRel));
      return true;
    } catch {
      return false; // this file system refuses non-UTF-8 names
    }
  };
  for (const [name, linkRel, parent, target, wr] of [
    [".workflow/LEDGER-a.md -> LEDGER-<0xFF>.md", "LEDGER-a.md", ".workflow", rawName, ".workflow/LEDGER-a.md"],
    ["notes.md -> .workflow/LEDGER-<0xFF>.md", "notes.md", ".", Buffer.concat([Buffer.from(".workflow/"), rawName]), "notes.md"],
  ] as const)
    test(`${name}: denied (Python denies too), no bind`, async (t) => {
      const w = world();
      fs.mkdirSync(path.join(w.base, ".workflow"));
      if (!mk(w, linkRel, parent, target)) return t.skip("this file system refuses non-UTF-8 names");
      marker(w, "s1", "other.md");
      const r = await ts(w, write("s1", wr));
      assert.equal(r.exit, 0);
      assert.equal(deny(r.stdout), true, r.stdout);
      const p = await py(t, w, write("s1", wr));
      if (p !== null) assert.equal(deny(p), true, "Python denies a foreign ledger behind the link");
      const b = await bindMain(["-f", wr], { ...guardedIo(w.base), stdin: JSON.stringify({ session_id: "s2" }), env: w.env, cwd: w.base });
      assert.equal(fs.existsSync(path.join(w.base, "tmp", "fable-orch-model-s2.json")), false, `no bind: ${JSON.stringify(b)}`);
    });
});
