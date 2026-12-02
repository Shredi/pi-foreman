import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { pollWatch, watchFile } from "../watch-cli.ts";
import type { WatchDeps } from "../watch-cli.ts";
import type { StatusRunResult, StatusSpawner } from "../extstatus.ts";
import type { MergedConfig } from "../config.ts";
import { NOTE_MAX, parseWatchOutput, readWatchDoc, watchConfigOf } from "../watch-model.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const win = process.platform === "win32";
const parse = (v: unknown) => parseWatchOutput(JSON.stringify(v));

test("parse: the note is kept, cleaned and cut to 80 characters; a missing or empty one is left out", () => {
  const got = parse([{ id: "a", title: "t", note: "updated, 3 comments" }, { id: "b", title: "t", note: "x".repeat(200) }, { id: "c", title: "t", note: "  " }, { id: "d", title: "t", note: 5 }]);
  assert.equal(got?.[0].note, "updated, 3 comments");
  assert.equal(got?.[1].note?.length, NOTE_MAX);
  assert.deepEqual([got?.[2].note, got?.[3].note], [undefined, undefined]);
});

test("config: kind is jobs by default, issues when set; any other value skips the source", () => {
  const cfg = (kind?: unknown) => watchConfigOf({ sidebar: { watch: { sources: { a: { command: "x", ...(kind === undefined ? {} : { kind }) } } } } });
  assert.equal(cfg().sources[0].kind, "jobs");
  assert.equal(cfg("jobs").sources[0].kind, "jobs");
  assert.equal(cfg("issues").sources[0].kind, "issues");
  const bad = cfg("tickets");
  assert.equal(bad.sources.length, 0);
  assert.match(bad.errors[0], /kind/);
});

test("readWatchDoc keeps kind issues and drops other values", () => {
  const src = (kind: unknown) => ({ lastRun: 1, ok: true, items: [], kind });
  const doc = readWatchDoc({ v: 1, at: 1, sources: { a: src("issues"), b: src("jobs"), c: src("x") } });
  assert.equal(doc.sources.a.kind, "issues");
  assert.equal(doc.sources.b.kind, undefined);
  assert.equal(doc.sources.c.kind, undefined);
});

function rig(sources: Record<string, unknown>) {
  const root = mkTestTmp("pf-watch-issues-");
  const agentDir = path.join(root, "agent");
  const ws = path.join(root, "ws");
  const bin = path.join(root, "bin");
  for (const d of [agentDir, ws, bin]) fs.mkdirSync(d, { recursive: true });
  const tool = path.join(bin, "tool");
  fs.writeFileSync(tool, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const clock = { t: Date.now() };
  const spawner: StatusSpawner = async () => ({ code: 0, stdout: JSON.stringify([{ id: "i#1", title: "#1 x", state: "info", note: "opened" }]), stderr: "", overflow: false, timedOut: false } as StatusRunResult);
  const mapped = Object.fromEntries(Object.entries(sources).map(([k, v]) => [k, { command: `${tool} ${k}`, ...(v as object) }]));
  const cfg = (s: Record<string, unknown>): MergedConfig => ({ config: { sidebar: { watch: { sources: s } } }, warnings: [], errors: [], safetyFallback: false, roles: {}, source: "cli" });
  const deps = (s: Record<string, unknown> = mapped): WatchDeps => ({ agentDir, workspace: ws, env: { PATH: bin }, platform: process.platform, now: () => clock.t, spawner, loadConfig: async () => cfg(s) });
  const read = () => readWatchDoc(JSON.parse(fs.readFileSync(watchFile(agentDir), "utf8")));
  return { root, clock, deps, read, mapped, cleanup: () => rmTestTmp(root) };
}

test("watch.json: kind issues is written for an issues source, also onto the kept entry of a source that is not due; a jobs source has none", { skip: win }, async () => {
  const r = rig({ iss: { kind: "issues", seconds: 300 }, ci: { seconds: 300 } });
  try {
    await pollWatch(r.deps());
    assert.equal(r.read().sources.iss.kind, "issues");
    assert.equal(r.read().sources.iss.items[0].note, "opened");
    assert.equal(r.read().sources.ci.kind, undefined);
    // not due (60 s later): the kept entry follows the changed config
    r.clock.t += 60_000;
    const flipped = { iss: { ...r.mapped.iss, kind: "jobs" }, ci: { ...r.mapped.ci, kind: "issues" } };
    const res = await pollWatch(r.deps(flipped));
    assert.equal(res.ran, 0);
    assert.equal(r.read().sources.iss.kind, undefined);
    assert.equal(r.read().sources.ci.kind, "issues");
  } finally {
    r.cleanup();
  }
});
