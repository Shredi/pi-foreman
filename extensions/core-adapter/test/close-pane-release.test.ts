// The close sequence ends the child's kept hc pane (D290): `hc keep <t> --off` runs before the shutdown; nothing else does.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { CloseFlow, closePrompt } from "../close.ts";
import type { CloseDeps } from "../close.ts";
import { releasePane } from "../closepane.ts";
import { trackedTmp } from "./_tmpbase.ts";
import { posixOnly } from "./_platform.ts";

const dir = fs.realpathSync.native(trackedTmp("pf-closepane-"));
const rec = path.join(dir, "calls.txt");
// releasePane spawns HC_BIN without a shell (as every hc call does; the real hc is an .exe), so a script fake runs on posix only.
const fake = path.join(dir, "hc");
fs.writeFileSync(fake, `#!/bin/sh\necho "$@" >> "${rec}"\n`, { mode: 0o755 });
const calls = (): string[] => (fs.existsSync(rec) ? fs.readFileSync(rec, "utf8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : []);

function rig(env: Record<string, string>) {
  const log: string[] = [];
  const deps: CloseDeps = {
    activeWaits: () => [],
    activeRuns: () => 0,
    sendUserMessage: () => undefined,
    runSync: async () => ({ text: "sync", ok: true }),
    retro: async () => "",
    reply: () => undefined,
    notify: () => undefined,
    trace: () => undefined,
    markCause: () => undefined,
    writeStub: () => undefined,
    exists: () => true,
    setTimer: () => () => undefined,
    releasePane: () => releasePane(env),
  };
  const ctx = { isIdle: () => true, shutdown: () => void log.push(`shutdown after ${calls().length} hc call(s)`) };
  return { log, flow: new CloseFlow(deps), ctx };
}

async function runClose(r: ReturnType<typeof rig>): Promise<void> {
  const file = "/x/.workflow/r.md";
  await r.flow.request({ source: "intercom-parent", file, replyTo: "parent-1" }, r.ctx, true);
  await new Promise((res) => setImmediate(res));
  r.flow.onInput(closePrompt(file), "extension");
  r.flow.onModelReply("toolUse");
  await r.flow.onSettled(r.ctx);
}

test("close sequence: hc keep <t> --off runs before the shutdown", { skip: posixOnly }, async () => {
  fs.rmSync(rec, { force: true });
  const r = rig({ HC_BIN: fake, HC_TERMINAL_ID: "t9z" });
  await runClose(r);
  assert.deepEqual(calls(), ["keep t9z --off"]);
  assert.deepEqual(r.log, ["shutdown after 1 hc call(s)"]);
});

test("close sequence: no terminal id, no hc call, the close still ends", async () => {
  fs.rmSync(rec, { force: true });
  const r = rig({ HC_BIN: fake });
  await runClose(r);
  assert.deepEqual(calls(), []);
  assert.deepEqual(r.log, ["shutdown after 0 hc call(s)"]);
});

test("close sequence: a failing hc does not stop the close", async () => {
  fs.rmSync(rec, { force: true });
  const r = rig({ HC_BIN: path.join(dir, "missing-hc"), HC_TERMINAL_ID: "t9z" });
  await runClose(r);
  assert.equal(r.log.length, 1);
});

test("a shutdown that did not come from the close sequence makes no hc call", () => {
  fs.rmSync(rec, { force: true });
  const r = rig({ HC_BIN: fake, HC_TERMINAL_ID: "t9z" });
  r.ctx.shutdown(); // owner /quit: nothing in the flow runs
  assert.deepEqual(calls(), []);
});

test("a herdr pane id means no hc terminal: no call", async () => {
  assert.equal(await releasePane({ HC_BIN: fake, HC_TERMINAL_ID: "t9z", HERDR_PANE_ID: "p1" }), false);
});
