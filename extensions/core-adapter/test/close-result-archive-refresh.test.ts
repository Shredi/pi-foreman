// Item 9: the close's own result file is appended to after the `.workflow/` archive was taken; the archive is refreshed so it holds the final bytes.
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CloseFlow } from "../close.ts";
import type { CloseDeps } from "../close.ts";
import { refreshArchive } from "../selffinish.ts";

function tmp(t: { after: (f: () => void) => void }): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "close-refresh-")));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

test("refreshArchive copies the appended result over its archive copy; other files and links are left alone", (t) => {
  const d = tmp(t);
  const wt = path.join(d, "wt");
  const archive = path.join(d, "handoff", "workflow");
  fs.mkdirSync(path.join(wt, ".workflow"), { recursive: true });
  fs.mkdirSync(archive, { recursive: true });
  const res = path.join(wt, ".workflow", "result-1-abcd1234.md");
  fs.writeFileSync(res, "a\n");
  fs.copyFileSync(res, path.join(archive, "result-1-abcd1234.md"));
  fs.appendFileSync(res, "## Merge cleanup\n");
  refreshArchive(res, wt, archive);
  assert.equal(fs.readFileSync(path.join(archive, "result-1-abcd1234.md"), "utf8"), "a\n## Merge cleanup\n");
  const other = path.join(wt, "other.md");
  fs.writeFileSync(other, "x");
  refreshArchive(other, wt, archive);
  assert.equal(fs.existsSync(path.join(archive, "other.md")), false, "a file outside .workflow/ is not archived");
  const victim = path.join(d, "victim");
  fs.writeFileSync(victim, "keep");
  fs.rmSync(path.join(archive, "result-1-abcd1234.md"));
  fs.symlinkSync(victim, path.join(archive, "result-1-abcd1234.md"));
  refreshArchive(res, wt, archive);
  assert.equal(fs.readFileSync(victim, "utf8"), "keep", "a link at the destination is never written through");
});

test("refreshArchive never follows a linked ancestor of a result's archive copy", (t) => {
  const d = tmp(t);
  const wt = path.join(d, "wt");
  const archive = path.join(d, "handoff", "workflow");
  const result = path.join(wt, ".workflow", "nested", "result.md");
  const outside = path.join(d, "outside");
  fs.mkdirSync(path.dirname(result), { recursive: true });
  fs.mkdirSync(archive, { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(result, "## Merge cleanup\n");
  const victim = path.join(outside, "result.md");
  fs.writeFileSync(victim, "untouched\n");
  try { fs.symlinkSync(outside, path.join(archive, "nested"), process.platform === "win32" ? "junction" : "dir"); }
  catch { t.skip("directory links unavailable"); return; }
  refreshArchive(result, wt, archive);
  assert.equal(fs.readFileSync(victim, "utf8"), "untouched\n");
});

test("the close flow refreshes the archive after the merge-cleanup append", async (t) => {
  const d = tmp(t);
  const file = path.join(d, "wt", ".workflow", "result.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "result\n");
  const refreshed: string[] = [];
  const deps: CloseDeps = {
    activeWaits: () => [], activeRuns: () => 0, sendUserMessage: () => undefined,
    runSync: async () => ({ text: "sync ok", ok: true }), retro: async () => "", reply: () => undefined, notify: () => undefined, trace: () => undefined, markCause: () => undefined,
    writeStub: () => undefined, exists: () => true, setTimer: () => () => undefined, markClosed: () => undefined,
    report: async () => null, mergedPr: () => 7,
    appendResult: (f, text) => fs.appendFileSync(f, text),
    selfFinish: async () => ({ lines: ["cleanup: ok"], spawn: () => undefined, refreshArchive: (f) => void refreshed.push(fs.readFileSync(f, "utf8")) }),
  };
  const flow = new CloseFlow(deps);
  const ctx = { isIdle: () => true, shutdown: () => undefined };
  void flow.request({ source: "intercom-parent", file, shown: file, replyTo: "parent-1" }, ctx);
  flow.onInput(flow.closeText(), "extension");
  flow.onModelReply("stop");
  await flow.onSettled(ctx);
  assert.equal(refreshed.length, 1);
  assert.match(refreshed[0], /## Merge cleanup/, "the refresh sees the appended text");
});
