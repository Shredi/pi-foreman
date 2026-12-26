// D247: foreman_worktree_remove asks the session registry first: a worktree an open or prune-closed session uses is refused before
// any safe op runs; else the request carries `workflowArchive` (the closed entry's `<handoff>/workflow`, else a fixed state-dir folder).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { registerSafeOps } from "../safeops.ts";
import type { Spawner } from "../spawn.ts";
import { writeRegistry } from "../session.ts";
import { worktreeArchivePlan } from "../worktreearchive.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

type Tool = { name: string; execute: (...a: unknown[]) => Promise<{ content: { text: string }[]; details: Record<string, unknown>; isError?: boolean }> };

function rig(agentDir: string, cwd: string, archiveExtra: Record<string, unknown> = {}) {
  const tools = new Map<string, Tool>();
  const inputs: Record<string, unknown>[] = [];
  const spawner: Spawner = async (_c, _a, o) => {
    inputs.push(JSON.parse(o.input ?? "{}"));
    return { code: 0, stdout: JSON.stringify({ ok: true, action: "worktree_remove", workflowArchive: { dir: "/x", files: 2, ...archiveExtra } }) + "\n", stderr: "", timedOut: false };
  };
  registerSafeOps({ registerTool: (t: unknown) => void tools.set((t as Tool).name, t as Tool) } as never, {
    isChild: false,
    session: async () => ({ python: "/py", isChild: false, opsConfig: {}, trace: () => {} }),
    script: "/safe_ops.py",
    spawner,
    env: () => ({}),
    workflowArchive: (ctx, raw) => worktreeArchivePlan(agentDir, path.resolve((ctx as { cwd: string }).cwd, raw)),
  });
  const call = (params: Record<string, unknown>) => tools.get("foreman_worktree_remove")!.execute("id1", params, undefined, undefined, { cwd });
  return { call, inputs };
}

function fixture() {
  const tmp = fs.realpathSync(mkTestTmp("pf-wt-archive-"));
  const agent = path.join(tmp, "agent");
  const wt = path.join(tmp, "wts", "child");
  fs.mkdirSync(wt, { recursive: true });
  fs.mkdirSync(agent, { recursive: true });
  const entry = (o: Record<string, unknown>) => ({ label: "demo", child: `c-${Math.random()}`, cwd: wt, ...o });
  return { tmp, agent, wt, entry };
}

test("a closed entry's handoff gives the archive folder", async () => {
  const f = fixture();
  try {
    writeRegistry(f.agent, { version: 1, sessions: [f.entry({ status: "closed", handoff: path.join(f.tmp, "h1") })] });
    const h = rig(f.agent, f.tmp);
    const r = await h.call({ path: f.wt });
    assert.equal(r.isError, undefined);
    assert.equal(h.inputs[0].workflowArchive, path.join(f.tmp, "h1", "workflow"));
    assert.match(r.content[0].text, /workflowArchive=\/x \(2 files\)/);
  } finally {
    rmTestTmp(f.tmp);
  }
});

test("remove reports disposable omissions with a count and at most three clean paths", async () => {
  const f = fixture();
  try {
    const text = async (archiveExtra?: Record<string, unknown>) => (await rig(f.agent, f.tmp, archiveExtra).call({ path: f.wt })).content[0].text;
    const baseline = await text();
    assert.equal(await text({ leftOutDisposable: [] }), baseline);
    assert.equal(await text({ leftOutDisposable: [".workflow/cache/a\nb"] }), `${baseline}; 1 disposable paths not archived; go with the worktree: .workflow/cache/a?b`);
    assert.equal(await text({ leftOutDisposable: ["a", "b", "c", "d"], leftOutDisposableMore: 14 }), `${baseline}; 18 disposable paths not archived; go with the worktree: a, b, c`);
  } finally {
    rmTestTmp(f.tmp);
  }
});

test("with no entry the archive is a fixed state-dir folder with the path hash", async () => {
  const f = fixture();
  try {
    const h = rig(f.agent, f.tmp);
    await h.call({ path: f.wt });
    const hash = createHash("sha256").update(f.wt).digest("hex").slice(0, 8);
    assert.equal(h.inputs[0].workflowArchive, path.join(f.agent, "pi-foreman", "state", "workflow-archive", `child-${hash}`));
  } finally {
    rmTestTmp(f.tmp);
  }
});

test("an open, pending or prune-closed entry refuses before any safe op runs", async () => {
  for (const e of [{ status: "open" }, { status: "pending" }, { status: "closing" }, { status: "closed", closedBy: "prune", handoff: "/h" }]) {
    const f = fixture();
    try {
      writeRegistry(f.agent, { version: 1, sessions: [f.entry(e)] });
      const h = rig(f.agent, f.tmp);
      const r = await h.call({ path: f.wt });
      assert.equal(r.isError, true);
      assert.equal(r.details.precondition, "worktree_in_use");
      assert.match(r.content[0].text, /session demo uses the worktree/);
      assert.equal(h.inputs.length, 0);
    } finally {
      rmTestTmp(f.tmp);
    }
  }
});

test("an entry on another machine is ignored and the newest closed handoff wins", async () => {
  const f = fixture();
  try {
    writeRegistry(f.agent, {
      version: 1,
      sessions: [
        f.entry({ status: "open", machine: "beta" }),
        f.entry({ status: "closed", handoff: path.join(f.tmp, "old"), opened: "2026-01-01T00:00:00" }),
        f.entry({ status: "closed", handoff: path.join(f.tmp, "new"), opened: "2026-02-01T00:00:00" }),
      ],
    });
    const h = rig(f.agent, f.tmp);
    await h.call({ path: f.wt });
    assert.equal(h.inputs[0].workflowArchive, path.join(f.tmp, "new", "workflow"));
  } finally {
    rmTestTmp(f.tmp);
  }
});

test("model args cannot set the archive key", async () => {
  const f = fixture();
  try {
    writeRegistry(f.agent, { version: 1, sessions: [f.entry({ status: "closed", handoff: path.join(f.tmp, "h1") })] });
    const h = rig(f.agent, f.tmp);
    await h.call({ path: f.wt, workflowArchive: "/etc/evil" });
    assert.equal(h.inputs[0].workflowArchive, path.join(f.tmp, "h1", "workflow"));
  } finally {
    rmTestTmp(f.tmp);
  }
});

test("a session cwd outside the worktree does not count", async () => {
  const f = fixture();
  try {
    writeRegistry(f.agent, { version: 1, sessions: [f.entry({ status: "open", cwd: path.join(f.tmp, "wts", "child-other") })] });
    const h = rig(f.agent, f.tmp);
    const r = await h.call({ path: f.wt });
    assert.equal(r.isError, undefined);
    assert.equal(h.inputs.length, 1);
  } finally {
    rmTestTmp(f.tmp);
  }
});

test("an existing but unparsable registry refuses with registry_unreadable; a missing one means no entries", async () => {
  const f = fixture();
  try {
    const h = rig(f.agent, f.tmp);
    assert.equal((await h.call({ path: f.wt })).isError, undefined);
    fs.mkdirSync(path.join(f.agent, "pi-foreman", "state"), { recursive: true });
    fs.writeFileSync(path.join(f.agent, "pi-foreman", "state", "sessions.json"), "{ not json", "utf8");
    const before = h.inputs.length;
    const r = await h.call({ path: f.wt });
    assert.equal(r.isError, true);
    assert.equal(r.details.precondition, "registry_unreadable");
    assert.equal(h.inputs.length, before);
  } finally {
    rmTestTmp(f.tmp);
  }
});

test("an agent dir behind a symlink gives a fully resolved archive path (state dir not yet there)", async () => {
  const f = fixture();
  try {
    const link = path.join(f.tmp, "agent-link");
    fs.symlinkSync(f.agent, link);
    const plan = worktreeArchivePlan(link, f.wt);
    const hash = createHash("sha256").update(f.wt).digest("hex").slice(0, 8);
    assert.deepEqual(plan, { kind: "archive", dir: path.join(f.agent, "pi-foreman", "state", "workflow-archive", `child-${hash}`) });
  } finally {
    rmTestTmp(f.tmp);
  }
});

test("a closed entry whose handoff dir is gone, below a symlink, gives a resolved path", async () => {
  const f = fixture();
  try {
    const realBase = path.join(f.tmp, "realbase");
    fs.mkdirSync(realBase);
    const link = path.join(f.tmp, "baselink");
    fs.symlinkSync(realBase, link);
    writeRegistry(f.agent, { version: 1, sessions: [f.entry({ status: "closed", handoff: path.join(link, "gone", "h") })] });
    assert.deepEqual(worktreeArchivePlan(f.agent, f.wt), { kind: "archive", dir: path.join(realBase, "gone", "h", "workflow") });
  } finally {
    rmTestTmp(f.tmp);
  }
});
