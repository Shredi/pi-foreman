// D307: a real close (Pi reason "quit") removes the open-dialog file; a reload-type shutdown keeps it and the next start re-asks.
// The real adapter over the r11 rig.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { r11Rig } from "./_r11rig.ts";
import { liveDir } from "../livestate.ts";
import { openDialogFile, readOpenDialogs, reAskText } from "../opendialog.ts";
import { childAskDir, writeChildAsk } from "../childask.ts";

type T = Parameters<typeof r11Rig>[0];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<X>(f: () => X | undefined | false, ms = 4000): Promise<X> {
  for (let i = 0; i < ms / 10; i++) {
    const v = f();
    if (v) return v;
    await sleep(10);
  }
  throw new Error("timed out");
}
const ESCALATE = JSON.stringify({ verdict: "owner", class: "data-loss", reason: "cannot tell" });
const registry = (reply: string) => ({ find: () => ({ id: "m" }), getProviderAuthStatus: () => ({ configured: false }), complete: async () => ({ content: [{ type: "text", text: reply }], stopReason: "stop", usage: { input: 1, output: 1 } }) });
const config = { presence: { enabled: false }, providers: { fake: { review: { model: "m" }, roles: { builder: { model: "fake/builder" } } } } };
/** A select that never answers: it ends only through the abort signal (`undefined`, a dismissal). */
const hanging = (opened: string[]) => (title: string, _o: string[], opts?: { signal?: AbortSignal }) => {
  opened.push(title);
  return new Promise<string | undefined>((res) => opts?.signal?.addEventListener("abort", () => res(undefined), { once: true }));
};
const ui = (select: unknown) => ({ notify: () => undefined, confirm: async () => false, select, input: async () => undefined, setStatus: () => undefined, setWidget: () => undefined });
const stored = (agentDir: string, id: string) => readOpenDialogs(agentDir, id);
const lastAnswer = (agentDir: string): { kind?: string; outcome?: string } | undefined => {
  const dir = liveDir(agentDir);
  const f = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
  return (JSON.parse(fs.readFileSync(path.join(dir, f[0]), "utf8")) as { lastAnswer?: { kind?: string; outcome?: string } }).lastAnswer;
};


async function openChildDialog(t: T) {
  const opened: string[] = [];
  const r = await r11Rig(t, {}, { ctx: { ui: ui(hanging(opened)), modelRegistry: registry(ESCALATE) }, config });
  const input: Record<string, unknown> = { agent: "builder", task: "go" };
  await r.launch(input);
  const bindings = input.extensionBindings as Record<string, { askDir?: string; launchId?: string }>;
  const askDir = Object.values(bindings).find((b) => b?.askDir)?.askDir ?? childAskDir(r.agentDir, r.sessionId, "L9");
  writeChildAsk(askDir, { tool: "bash", payload: "pip install requests", cwd: "/w", session: "child-s", cause: "ask", reason: "r", role: "builder", run: "L9" });
  await until(() => stored(r.agentDir, r.sessionId)[0]);
  return r;
}

test("D307: a quit shutdown removes the open-dialog file; the next start has nothing to re-ask", async (t: T) => {
  const r = await openChildDialog(t);
  await r.fire("session_shutdown", { reason: "quit" });
  await sleep(50);
  assert.equal(fs.existsSync(openDialogFile(r.agentDir, r.sessionId)), false);
  assert.deepEqual(stored(r.agentDir, r.sessionId), []);
});

for (const reason of ["reload", "resume", "new", "fork"]) {
  test(`D307: a ${reason} shutdown keeps the open-dialog file for the restart`, async (t: T) => {
    const r = await openChildDialog(t);
    await r.fire("session_shutdown", { reason });
    await sleep(50);
    assert.equal(stored(r.agentDir, r.sessionId).length, 1);
  });
}

test("D307: no shutdown at all (a crash) leaves the file in place", async (t: T) => {
  const r = await openChildDialog(t);
  assert.equal(fs.existsSync(openDialogFile(r.agentDir, r.sessionId)), true);
  assert.equal(stored(r.agentDir, r.sessionId).length, 1);
});

// signal-driven quit: Pi sends reason "quit" on SIGTERM and SIGHUP too; that is an interruption and keeps the file
test("D307: a quit shutdown that follows a signal keeps the open-dialog file", async (t: T) => {
  const r = await openChildDialog(t);
  const slot = (globalThis as unknown as Record<symbol, { signalled: boolean }>)[Symbol.for("pi-foreman.paneresume")];
  const before = slot.signalled;
  slot.signalled = true;
  try {
    await r.fire("session_shutdown", { reason: "quit" });
    await sleep(50);
  } finally {
    slot.signalled = before;
  }
  assert.equal(stored(r.agentDir, r.sessionId).length, 1);
});

// an active close flow alone is no real close: a reload (or signal) during it keeps the file
test("D307: a reload shutdown during an active close flow keeps the open-dialog file", async (t: T) => {
  const r = await openChildDialog(t);
  const prev = process.env.PI_FOREMAN_PARENT_INTERCOM;
  process.env.PI_FOREMAN_PARENT_INTERCOM = "parent-1";
  t.after(() => { if (prev === undefined) delete process.env.PI_FOREMAN_PARENT_INTERCOM; else (process.env.PI_FOREMAN_PARENT_INTERCOM = prev); });
  const msg = { role: "custom", customType: "intercom_message", details: { from: { id: "parent-1", name: "mom" }, message: { id: "m1", content: { text: "foreman:close .workflow/r.md" } } } };
  const out = (await r.fire("before_agent_start", { messageType: "custom", message: msg, systemPrompt: "", systemPromptOptions: { sections: {} } })) as { message?: { customType?: string } } | undefined;
  assert.equal(out?.message?.customType, "foreman_close", "the close flow is active");
  await r.fire("session_shutdown", { reason: "reload" });
  await sleep(50);
  assert.equal(stored(r.agentDir, r.sessionId).length, 1);
});
