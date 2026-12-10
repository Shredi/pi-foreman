// Pins of the two accepted parity exceptions of the ledger guard ports (ledger-guard-spawn.ts, ledger-guard-stop.ts).
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, test } from "node:test";
import { buildGuardEnv } from "../env.ts";
import { Guard } from "../guardcommon.ts";
import { runSpawnGuard } from "../ledger-guard-spawn.ts";
import { runStopGuard } from "../ledger-guard-stop.ts";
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

describe("stricter than Python (ledger item 10): an unpaired surrogate in the payload cwd or a marker ledger path fails closed", () => {
  const LONG = "x".repeat(2000);
  const sandbox = (marker: Record<string, unknown> | null) => {
    const base = fs.realpathSync.native(mkTestTmp("guards-lone-"));
    const tmp = path.join(base, "tmp");
    fs.mkdirSync(tmp);
    fs.mkdirSync(path.join(base, ".workflow"));
    fs.writeFileSync(path.join(base, ".git"), "");
    fs.writeFileSync(path.join(base, ".workflow", "LEDGER-x.md"), "- [ ] 1. open\n");
    if (marker !== null) fs.writeFileSync(path.join(tmp, "fable-orch-model-s1.json"), JSON.stringify(marker));
    const ctx = { fs: createFileRoot(base, { cwd: base }), env: { TMPDIR: tmp, HOME: base, FABLE_ORCH_METRICS: "0", FABLE_ORCH_SWARM_CLEANUP: "0", FABLE_ORCH_TEAMMATE_STOP: "1" }, cwd: base, now: () => Date.now() };
    return { base, ctx, done: () => rmTestTmp(base) };
  };
  const spawn = (cwd: string | undefined) => JSON.stringify({ tool_name: "Agent", tool_input: { prompt: LONG }, session_id: "s1", cwd });
  const stop = (cwd: string | undefined) => JSON.stringify({ session_id: "s1", cwd });
  const bad = ["\udcff", "\ud800"];

  for (const lone of bad) {
    const code = lone.charCodeAt(0).toString(16);
    test(`spawn guard denies on a payload cwd holding a lone surrogate (u${code})`, () => {
      const s = sandbox(null);
      try {
        const r = runSpawnGuard(s.ctx, spawn(`${s.base}/a${lone}b`));
        assert.equal(r.exit, 0);
        const out = JSON.parse(r.stdout).hookSpecificOutput;
        assert.equal(out.permissionDecision, "deny");
        assert.match(out.permissionDecisionReason, /working folder path holds an unpaired surrogate; refusing/);
      } finally {
        s.done();
      }
    });
    test(`spawn guard denies on a marker ledger path holding a lone surrogate (u${code})`, () => {
      const s = sandbox({ ledger: `/tmp/LEDGER-${lone}.md` });
      try {
        const r = runSpawnGuard(s.ctx, spawn(s.base));
        const out = JSON.parse(r.stdout).hookSpecificOutput;
        assert.equal(out.permissionDecision, "deny");
        assert.match(out.permissionDecisionReason, /ledger path in the session marker holds an unpaired surrogate; refusing/);
      } finally {
        s.done();
      }
    });
    test(`stop guard blocks on a payload cwd holding a lone surrogate (u${code})`, () => {
      const s = sandbox(null);
      try {
        const r = runStopGuard(s.ctx, stop(`${s.base}/a${lone}b`));
        assert.equal(r.exit, 0);
        const out = JSON.parse(r.stdout);
        assert.equal(out.decision, "block");
        assert.match(out.reason, /working folder path holds an unpaired surrogate; refusing/);
      } finally {
        s.done();
      }
    });
    test(`stop guard blocks on a marker ledger path holding a lone surrogate (u${code})`, () => {
      const s = sandbox({ ledger: `/tmp/LEDGER-${lone}.md` });
      try {
        const out = JSON.parse(runStopGuard(s.ctx, stop(s.base)).stdout);
        assert.equal(out.decision, "block");
        assert.match(out.reason, /ledger path in the session marker holds an unpaired surrogate; refusing/);
      } finally {
        s.done();
      }
    });
  }

  test("a paired surrogate (an emoji) in the cwd stays allowed: no unpaired-surrogate reason from either guard", () => {
    const s = sandbox(null);
    try {
      const cwd = `${s.base}/\u{1F600}`;
      assert.doesNotMatch(runSpawnGuard(s.ctx, spawn(cwd)).stdout, /unpaired surrogate/);
      assert.doesNotMatch(runStopGuard(s.ctx, stop(cwd)).stdout, /unpaired surrogate/);
    } finally {
      s.done();
    }
  });

  test("a paired surrogate in the bound ledger path behaves as before: the spawn passes and the stop blocks on the open item", () => {
    const base = fs.realpathSync.native(mkTestTmp("guards-emoji-"));
    try {
      const tmp = path.join(base, "tmp");
      fs.mkdirSync(tmp);
      fs.mkdirSync(path.join(base, ".workflow"));
      const ledger = path.join(base, ".workflow", "LEDGER-\u{1F600}.md");
      fs.writeFileSync(ledger, "- [ ] 1. open\n");
      fs.writeFileSync(path.join(tmp, "fable-orch-model-s1.json"), JSON.stringify({ ledger }));
      const ctx = { fs: createFileRoot(base, { cwd: base }), env: { TMPDIR: tmp, HOME: base, FABLE_ORCH_METRICS: "0", FABLE_ORCH_SWARM_CLEANUP: "0", FABLE_ORCH_TEAMMATE_STOP: "1" }, cwd: base, now: () => Date.now() };
      assert.equal(runSpawnGuard(ctx, spawn(base)).stdout, "");
      assert.equal(JSON.parse(runStopGuard(ctx, stop(base)).stdout).decision, "block");
      assert.doesNotMatch(runStopGuard(ctx, stop(base)).stdout, /unpaired surrogate/);
    } finally {
      rmTestTmp(base);
    }
  });
});
