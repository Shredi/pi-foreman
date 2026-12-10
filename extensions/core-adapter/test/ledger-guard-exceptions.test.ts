// Pins of the two accepted parity exceptions of the ledger guard ports (ledger-guard-spawn.ts, ledger-guard-stop.ts).
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, test } from "node:test";
import { buildGuardEnv } from "../env.ts";
import { Guard } from "../guardcommon.ts";
import { createFileRoot } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const mk = (env: Record<string, string>, root = os.tmpdir()): Guard => new Guard({ fs: createFileRoot(root), env, cwd: root, now: () => 0 });

describe("parity exception 1: equal mtime in legacy ledger discovery", () => {
  test("two live ledgers with the same mtime: the first in names sorted by UTF-16 code unit order wins (documented difference: Python takes the listdir order, which is not name-sorted)", () => {
    const dir = fs.realpathSync.native(mkTestTmp("guards-tie-"));
    try {
      const wf = path.join(dir, ".workflow");
      fs.mkdirSync(wf);
      const when = new Date(Date.now() - 50_000);
      // written in reverse name order, so a creation-order result would pick b
      for (const n of ["LEDGER-c.md", "LEDGER-b.md", "LEDGER-a.md"]) {
        fs.writeFileSync(path.join(wf, n), "- [ ] 1. x\n");
        fs.utimesSync(path.join(wf, n), when, when);
      }
      const found = mk({}, dir).activeLedgerIn(dir);
      assert.equal(found && path.basename(found), "LEDGER-a.md");
    } finally {
      rmTestTmp(dir);
    }
  });
});

describe("parity exception 1b: the tie order is code unit order, not case-insensitive", () => {
  test("LEDGER-B.md beats LEDGER-a.md at an equal mtime (code unit order, not the case-insensitive order of NTFS)", () => {
    const dir = fs.realpathSync.native(mkTestTmp("guards-tie-case-"));
    try {
      const wf = path.join(dir, ".workflow");
      fs.mkdirSync(wf);
      const when = new Date(Date.now() - 50_000);
      for (const n of ["LEDGER-a.md", "LEDGER-B.md"]) {
        fs.writeFileSync(path.join(wf, n), "- [ ] 1. x\n");
        fs.utimesSync(path.join(wf, n), when, when);
      }
      const found = mk({}, dir).activeLedgerIn(dir);
      assert.equal(found && path.basename(found), "LEDGER-B.md");
    } finally {
      rmTestTmp(dir);
    }
  });
});

describe("parity exception 2: expanduser", () => {
  test("expanduser of ~other/x stays ~other/x (no other-user lookup)", () => {
    assert.equal(mk({ HOME: "/h" }).expanduser("~other/x"), "~other/x");
  });

  test("expanduser of ~ and ~/x with HOME set expand to HOME", { skip: process.platform === "win32" }, () => {
    assert.equal(mk({ HOME: "/h" }).expanduser("~"), "/h");
    assert.equal(mk({ HOME: "/h" }).expanduser("~/x"), "/h/x");
  });
});

describe("parity exception precondition: the guard env", () => {
  for (const guard of ["ledger_guard_spawn", "ledger_guard_stop"] as const) {
    for (const userDir of ["~other/m", "rel/m"]) {
      test(`guard env precondition of parity exceptions: binding on and absolute metrics dir, not overridable (${guard}, user dir ${userDir})`, () => {
        const markerDir = path.join(os.tmpdir(), "pf-marker");
        const env = buildGuardEnv({ base: { FABLE_ORCH_SESSION_BINDING: "0", FABLE_ORCH_METRICS_DIR: userDir }, coreDir: "/pkg/core", sessionId: "pi-1", guard, markerDir });
        assert.equal(env.FABLE_ORCH_SESSION_BINDING, "1");
        assert.equal(env.CLAUDE_CODE_SESSION_ID, "pi-1");
        assert.equal(env.PI_SESSION_ID, "pi-1");
        assert.equal(env.FABLE_ORCH_METRICS_DIR, markerDir);
        assert.ok(path.isAbsolute(env.FABLE_ORCH_METRICS_DIR));
      });
    }
  }
});
