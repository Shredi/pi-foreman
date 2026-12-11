// Stricter-than-Python cases of the write guard that reach the file root through hookio.gatePath: a lone surrogate on Windows, and a raw-byte temp dir name.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import { gatePath } from "../hookio.ts";
import { main as guardMain } from "../ledger-guard-write.ts";
import { PyUncaught } from "../pytext.ts";
import { guardedIo } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const SID = "sess-1";
const LED = ".workflow/LEDGER-a.md";
const BASE = "- [ ] 1. first\n- [ ] V. verify\n";
const payload = (file_path: string): string => JSON.stringify({ session_id: SID, tool_name: "Write", tool_input: { file_path, content: "y" } });

describe("hookio.gatePath by platform", () => {
  test("win32: every lone surrogate answers raw (the kit refuses it), a pair is fine", () => {
    for (const p of ["a\ud800", "a\udc7f", "a\udc80", "a\udcff", "a\udfff", "\ud83dx"]) assert.equal(gatePath(p, "win32"), "raw", JSON.stringify(p));
    assert.equal(gatePath("a😀b", "win32"), "ok");
    assert.equal(gatePath("plain", "win32"), "ok");
  });
  test("POSIX: U+DC80..U+DCFF answers raw, any other lone surrogate throws like os.fsencode", () => {
    assert.equal(gatePath("a\udc80", "linux"), "raw");
    assert.equal(gatePath("a\udcff", "linux"), "raw");
    for (const p of ["a\ud800", "a\udc7f", "a\udfff"]) assert.throws(() => gatePath(p, "linux"), (e: unknown) => e instanceof PyUncaught, JSON.stringify(p));
    assert.equal(gatePath("a😀b", "linux"), "ok");
  });
});

describe("stricter than Python: a lone surrogate in a Write path on Windows is denied (the file root cannot address it)", { skip: process.platform !== "win32" && "win32-only: needs the Windows path rules" }, () => {
  const dirs: string[] = [];
  after(() => dirs.forEach(rmTestTmp));
  for (const file of [".workflow/LEDGER-a\ud800.md", "notes\udc80.txt", "sub/\udfffx.md"])
    test(`${JSON.stringify(file)} is denied with the plain file-name reason`, async () => {
      const base = fs.realpathSync.native(mkTestTmp("strict-ws-"));
      dirs.push(base);
      const r = await guardMain([], { ...guardedIo(base), stdin: payload(file), env: { FABLE_ORCH_METRICS: "0" }, cwd: base });
      assert.equal(r.exit, 0);
      assert.match(r.stdout, /"permissionDecision": "deny".*the file name is not valid UTF-8; the harness cannot read it/);
    });
});

describe("stricter than Python: a raw-byte temp dir name denies a Write to an existing live ledger, with its own reason", () => {
  const dirs: string[] = [];
  after(() => dirs.forEach(rmTestTmp));
  test("the reason names the temp dir name, not another drive", async () => {
    const base = fs.realpathSync.native(mkTestTmp("strict-tmp-"));
    dirs.push(base);
    fs.mkdirSync(path.join(base, ".workflow"));
    fs.writeFileSync(path.join(base, LED), BASE);
    const r = await guardMain([], { ...guardedIo(base), stdin: payload(LED), env: { TMPDIR: path.join(base, "t\udc80"), FABLE_ORCH_METRICS: "0" }, cwd: base });
    assert.equal(r.exit, 0);
    assert.match(r.stdout, /"permissionDecision": "deny".*the name of this session's temp directory is not valid UTF-8, which the harness cannot read/);
    assert.doesNotMatch(r.stdout, /another drive/);
  });
  test("a temp dir that lies outside the root keeps the another-drive reason", async () => {
    const base = fs.realpathSync.native(mkTestTmp("strict-tmp2-"));
    const outside = fs.realpathSync.native(mkTestTmp("strict-tmp2o-"));
    dirs.push(base, outside);
    fs.mkdirSync(path.join(base, ".workflow"));
    fs.writeFileSync(path.join(base, LED), BASE);
    const r = await guardMain([], { ...guardedIo(base), stdin: payload(LED), env: { TMPDIR: outside, FABLE_ORCH_METRICS: "0" }, cwd: base });
    assert.match(r.stdout, /session marker lies outside the root the harness can read \(for example on another drive\)/);
  });
});
