// Parity exception 2 (raw-byte metrics dir): the metrics line is written into a directory whose name holds a raw non-UTF-8 byte, like Python's `_metric` does on POSIX.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { main as guardMain } from "../ledger-guard-write.ts";
import { guardedIo } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

test("a metrics dir named with a raw byte gets its metrics line", { skip: process.platform === "win32" && "POSIX: Windows has no raw-byte names" }, async (t) => {
  const base = fs.realpathSync.native(mkTestTmp("metraw-"));
  try {
    try {
      fs.mkdirSync(Buffer.concat([Buffer.from(path.join(base, "probe")), Buffer.from([0xff])]));
    } catch {
      t.skip("this file system refuses a name that is not valid UTF-8 (macOS)");
      return;
    }
    fs.mkdirSync(path.join(base, "tmp"));
    const stdin = JSON.stringify({ session_id: "s1", tool_name: "Write", tool_input: { file_path: ".workflow/LEDGER-a.md", content: `- [ ] 1. ${"x".repeat(1100)}\n` } });
    const env = { TMPDIR: path.join(base, "tmp"), FABLE_ORCH_METRICS_DIR: path.join(base, "m\udcff") };
    const r = await guardMain([], { ...guardedIo(base), stdin, env, cwd: base });
    assert.match(r.stdout, /permissionDecision/);
    const rawFile = Buffer.concat([Buffer.from(path.join(base, "m")), Buffer.from([0xff]), Buffer.from("/metrics.jsonl")]);
    const line = fs.readFileSync(rawFile);
    assert.match(line.toString("utf8"), /"event": "/);
  } finally {
    rmTestTmp(base);
  }
});
