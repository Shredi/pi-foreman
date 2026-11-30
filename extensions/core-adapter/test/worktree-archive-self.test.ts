// The closing session's own registry entry does not make its worktree "in use"; another live session still does.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { writeRegistry } from "../session.ts";
import { worktreeArchivePlan } from "../worktreearchive.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

function fixture() {
  const tmp = fs.realpathSync(mkTestTmp("pf-wt-self-"));
  const agent = path.join(tmp, "agent");
  const wt = path.join(tmp, "wts", "child");
  fs.mkdirSync(wt, { recursive: true });
  fs.mkdirSync(agent, { recursive: true });
  const entry = (o: Record<string, unknown>) => ({ label: "demo", child: "c-x", cwd: wt, status: "open", ...o });
  return { tmp, agent, wt, entry };
}

test("the own open entry is not counted", () => {
  const f = fixture();
  try {
    writeRegistry(f.agent, { version: 1, sessions: [f.entry({ child: "me" })] });
    assert.equal(worktreeArchivePlan(f.agent, f.wt, ["me"]).kind, "archive");
    assert.equal(worktreeArchivePlan(f.agent, f.wt, ["other", "me"]).kind, "archive");
  } finally {
    rmTestTmp(f.tmp);
  }
});

test("without a self id the same entry still refuses", () => {
  const f = fixture();
  try {
    writeRegistry(f.agent, { version: 1, sessions: [f.entry({ child: "me" })] });
    assert.equal(worktreeArchivePlan(f.agent, f.wt).kind, "in_use");
    assert.equal(worktreeArchivePlan(f.agent, f.wt, ["not-me"]).kind, "in_use");
  } finally {
    rmTestTmp(f.tmp);
  }
});

test("another live session still counts next to the own entry", () => {
  const f = fixture();
  try {
    writeRegistry(f.agent, { version: 1, sessions: [f.entry({ child: "me" }), f.entry({ child: "them", label: "other" })] });
    const p = worktreeArchivePlan(f.agent, f.wt, ["me"]);
    assert.deepEqual(p, { kind: "in_use", label: "other" });
  } finally {
    rmTestTmp(f.tmp);
  }
});

test("a prune-closed entry of another session still counts; the own one does not", () => {
  const f = fixture();
  try {
    writeRegistry(f.agent, { version: 1, sessions: [f.entry({ child: "me", status: "closed", closedBy: "prune", handoff: path.join(f.tmp, "h") }), f.entry({ child: "them", label: "other", status: "closed", closedBy: "prune", handoff: path.join(f.tmp, "h2") })] });
    assert.equal(worktreeArchivePlan(f.agent, f.wt, ["me"]).kind, "in_use");
    writeRegistry(f.agent, { version: 1, sessions: [f.entry({ child: "me", status: "closed", closedBy: "prune", handoff: path.join(f.tmp, "h") })] });
    assert.equal(worktreeArchivePlan(f.agent, f.wt, ["me"]).kind, "archive");
  } finally {
    rmTestTmp(f.tmp);
  }
});

test("an own id on an entry of another machine changes nothing", () => {
  const f = fixture();
  try {
    writeRegistry(f.agent, { version: 1, sessions: [f.entry({ child: "me", machine: "m1" }), f.entry({ child: "them", label: "other" })] });
    assert.deepEqual(worktreeArchivePlan(f.agent, f.wt, ["me"]), { kind: "in_use", label: "other" });
  } finally {
    rmTestTmp(f.tmp);
  }
});
