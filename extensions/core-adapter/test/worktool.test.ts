// Part reports (worktool.ts): the launch value, the call check, the run-end check against parts.json and work.json, and the child tool's refusals.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { BINDINGS_ENV, BINDING_NS } from "../usage.ts";
import { checkParts, checkWorkCall, partCountOf, partsLine, writePartsFile, writeWork } from "../worktool.ts";
import { r11Rig } from "./_r11rig.ts";

process.env.PI_OFFLINE = "1";

const tmp = (t: { after: (f: () => void) => void }): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "pf-work-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const all = (n: number, status = "done") => Array.from({ length: n }, (_, i) => ({ n: i + 1, status: status as "done" | "not-done" }));

test("partCountOf: an integer from 1 to 20 only", () => {
  assert.equal(partCountOf(1), 1);
  assert.equal(partCountOf(20), 20);
  for (const v of [0, 21, 1.5, "3", null, undefined, -1]) assert.equal(partCountOf(v), null, String(v));
});

test("checkWorkCall: valid, out of range, duplicate, bad status, multi-line note", () => {
  assert.ok("call" in checkWorkCall({ parts: all(3) }, 3));
  assert.ok("error" in checkWorkCall({ parts: [{ n: 4, status: "done" }] }, 3));
  assert.ok("error" in checkWorkCall({ parts: [{ n: 1, status: "done" }, { n: 1, status: "done" }] }, 3));
  assert.ok("error" in checkWorkCall({ parts: [{ n: 1, status: "partly" }] }, 3));
  assert.ok("error" in checkWorkCall({ parts: [{ n: 1, status: "done", note: "a\nb" }] }, 3));
  assert.ok("error" in checkWorkCall({}, 3));
});

test("checkParts: all done is ok", (t) => {
  const d = tmp(t);
  writePartsFile(d, "l1", 3);
  writeWork(d, "l1", { parts: all(3) });
  assert.deepEqual(checkParts(d, "l1", 3, "r1"), { ok: true });
});

test("checkParts: a missing part and a not-done part are named", (t) => {
  const d = tmp(t);
  writePartsFile(d, "l1", 4);
  writeWork(d, "l1", { parts: [{ n: 1, status: "done" }, { n: 2, status: "not-done" }, { n: 4, status: "done" }] });
  assert.deepEqual(checkParts(d, "l1", 4, "r1"), { open: "2, 3" });
  assert.equal(partsLine("2, 3"), "parts not done: 2, 3");
});

test("checkParts: no work.json is 'no part report'; a repeated read of the same run keeps its answer; a resumed run reports again", (t) => {
  const d = tmp(t);
  writePartsFile(d, "l1", 2);
  assert.deepEqual(checkParts(d, "l1", 2, "r1"), { open: "no part report" });
  writeWork(d, "l1", { parts: all(2) });
  assert.deepEqual(checkParts(d, "l1", 2, "r1"), { ok: true });
  assert.deepEqual(checkParts(d, "l1", 2, "r1"), { ok: true }, "same run, same answer");
  assert.deepEqual(checkParts(d, "l1", 2, "r2"), { open: "no part report" }, "a resumed run needs its own report");
});

test("checkParts: unreadable folder, missing or wrong parts.json is 'part check lost'; a garbled work.json is 'no part report'", (t) => {
  const d = tmp(t);
  assert.deepEqual(checkParts(path.join(d, "gone"), "l1", 2, "r1"), { open: "part check lost" });
  assert.deepEqual(checkParts(d, "l1", 2, "r1"), { open: "part check lost" }, "no parts.json");
  writePartsFile(d, "l1", 3);
  assert.deepEqual(checkParts(d, "l1", 2, "r1"), { open: "part check lost" }, "count differs");
  assert.deepEqual(checkParts(d, "other", 3, "r1"), { open: "part check lost" }, "other launch");
  fs.writeFileSync(path.join(d, "work.json"), "{not json");
  assert.deepEqual(checkParts(d, "l1", 3, "r1"), { open: "no part report" });
});

async function toolCall(t: Parameters<typeof r11Rig>[0], binding: Record<string, unknown> | null, params: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
  const saved = process.env[BINDINGS_ENV];
  t.after(() => {
    if (saved === undefined) delete process.env[BINDINGS_ENV];
    else process.env[BINDINGS_ENV] = saved;
  });
  if (binding) process.env[BINDINGS_ENV] = JSON.stringify({ [BINDING_NS]: { foremanSession: "parent-session", launchId: "l1", kind: "first", workspace: "", ...binding } });
  else delete process.env[BINDINGS_ENV];
  const tools = new Map<string, { execute: (...a: unknown[]) => Promise<{ content: { text: string }[]; isError?: boolean }> }>();
  const r = await r11Rig(t, { ledgerHelper: "tool" }, { child: true, config: { presence: { enabled: false }, providers: { fake: { review: { model: "m" }, roles: { reviewer: { model: "fake/reviewer" } } } } }, piExtra: { registerTool: (d: { name: string; execute: never }) => void tools.set(d.name, d as never), registerCommand: () => undefined } })
  const res = await tools.get("work_report")!.execute("id", params, undefined, undefined, r.ctx);
  return { text: res.content.map((c) => c.text).join("\n"), isError: res.isError };
}

test("work_report: writes work.json for a builder launch with parts and replaces an earlier report", async (t) => {
  const d = tmp(t);
  const b = { role: "builder", workDir: d, parts: 3 };
  const first = await toolCall(t, b, { parts: [{ n: 1, status: "done" }] });
  assert.notEqual(first.isError, true, first.text);
  assert.match(first.text, /1 of 3/);
  const second = await toolCall(t, b, { parts: all(3) });
  assert.match(second.text, /replaced/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(d, "work.json"), "utf8")).parts.length, 3);
});

test("work_report: refused outside a builder launch with parts, and for a bad call", async (t) => {
  const d = tmp(t);
  const noParts = await toolCall(t, { role: "builder", workDir: d }, { parts: all(1) });
  assert.equal(noParts.isError, true);
  assert.match(noParts.text, /no part report channel/);
  const reviewer = await toolCall(t, { role: "reviewer", workDir: d, parts: 2 }, { parts: all(2) });
  assert.equal(reviewer.isError, true);
  const noBinding = await toolCall(t, null, { parts: all(1) });
  assert.equal(noBinding.isError, true);
  const bad = await toolCall(t, { role: "builder", workDir: d, parts: 2 }, { parts: [{ n: 3, status: "done" }] });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /1 to 2/);
  assert.equal(fs.existsSync(path.join(d, "work.json")), false);
});

test("work_report: without parts the refusal says the launch asked for no part report and the builder goes on", async (t) => {
  const d = tmp(t);
  const r = await toolCall(t, { role: "builder", workDir: d }, { parts: all(1) });
  assert.equal(r.isError, true);
  assert.match(r.text, /asked for no part report/);
  assert.match(r.text, /Go on without it/);
  assert.doesNotMatch(r.text, /tell your parent/);
});
