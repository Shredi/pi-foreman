// Carry-overs 2 and 3 of plan sharing: a session start does not wait for the share server; a reload during an open that later fails is reported as a failed open.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { ShareSession } from "../sharesession.ts";
import type { ShareIo } from "../sharesession.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";
import { r11Rig } from "./_r11rig.ts";

const S = { shareId: "zyxwvutsrqponmlkjihgfedcba", pin: "135790", key: "KEY-KEY-KEY", url: "https://h.example:47318/s/zyxwvutsrqponmlkjihgfedcba/", fp: "11:22:33" };
const rec = { v: 1 as const, pid: 1, controlPort: 1, controlKey: S.key, publicPort: 47318, version: "1", startedAt: 1 };
const share = { shareId: S.shareId, pin: S.pin, expiresAt: Date.now() + 3_600_000, fingerprint256: S.fp, url: S.url, commentsOpen: true, locked: false, comments: 0 };

function wiring(health: ShareIo["health"]) {
  const calls: string[] = [];
  const timers: (() => void)[] = [];
  const io: ShareIo = {
    now: () => Date.now(),
    readServer: () => rec,
    health,
    control: async (_r, cmd) => {
      calls.push(cmd);
      if (cmd === "status") return { status: 200, json: { ok: true, share } };
      return { status: 200, json: { ok: true, seq: 1, comments: [] } };
    },
    openShare: () => true,
    spawn: () => undefined,
    readCert: () => null,
    hostname: () => "h",
    sleep: async () => undefined,
  };
  const tools = new Map<string, { execute: (...a: unknown[]) => Promise<{ content: { text: string }[]; details: { ok: boolean } }> }>();
  const notes: string[] = [];
  return {
    io, calls, tools, notes,
    deps: { shareIo: io, shareEvery: (_ms: number, fn: () => void) => (timers.push(fn), () => undefined) },
    piExtra: { registerTool: (t: { name: string }) => void tools.set(t.name, t as never), registerCommand: () => undefined, sendMessage: () => undefined },
    ctx: { ui: { notify: (t: string) => void notes.push(t), confirm: async () => true, select: async () => "approve", setStatus: () => undefined, setWidget: () => undefined } },
  };
}

const within = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${what} did not finish in ${ms} ms`)), ms).unref())]);

test("session start is not delayed by a share server that never answers", async (t) => {
  const w = wiring(() => new Promise(() => undefined));
  await within(r11Rig(t, {}, { deps: w.deps, piExtra: w.piExtra, ctx: w.ctx }), 3000, "session_start");
});

test("a tool call during the resume waits for it and then sees the resumed share", async (t) => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => (release = r));
  const w = wiring(async () => {
    await gate;
    return { pid: 1, version: "1", controlPort: 1 };
  });
  const rig = await within(r11Rig(t, {}, { deps: w.deps, piExtra: w.piExtra, ctx: w.ctx }), 3000, "session_start");
  const call = w.tools.get("foreman_share")!.execute("id", { action: "status" }, undefined, undefined, rig.ctx);
  const early = await Promise.race([call.then(() => "answered"), new Promise((r) => setTimeout(() => r("waiting"), 100))]);
  assert.equal(early, "waiting", "the tool waits for the resume in flight");
  release();
  const r = await within(call, 3000, "tool call");
  assert.equal(r.details.ok, true);
  assert.match(r.content[0].text, /plan share is open/);
});

test("a reload during an open that later fails: the owner reads that the share did not open, not that it ended", async (t) => {
  const root = fs.realpathSync(mkTestTmp("pf-share-open-fail-"));
  t.after(() => rmTestTmp(root));
  fs.writeFileSync(path.join(root, "plan.md"), "# p\n");
  let phase: "opening" | "failed" = "opening";
  const notes: string[] = [];
  const io: ShareIo = {
    now: () => Date.now(),
    readServer: () => rec,
    health: async () => ({ pid: 1, version: "1", controlPort: 1 }),
    control: async (_r, cmd) => (cmd === "status" ? { status: 200, json: { ok: true, share: null, ...(phase === "opening" ? { opening: true } : {}) } } : { status: 200, json: { ok: true } }),
    openShare: () => false,
    spawn: () => undefined,
    readCert: () => null,
    hostname: () => "h",
    sleep: async () => undefined,
  };
  const ticks: (() => void)[] = [];
  const s = new ShareSession({ io, isChild: false, sessionId: "sid", showDir: () => null, planSource: () => null, config: async () => ({}), send: () => undefined, every: (_m, fn) => (ticks.push(fn), () => undefined) });
  await s.resume({ hasUI: true, ui: { notify: (x: string) => void notes.push(x) } } as never);
  assert.equal(s.isOpen, false);
  phase = "failed";
  await s.pollOnce();
  const all = notes.join("\n");
  assert.match(all, /started before the reload did not open/);
  assert.match(all, /open it again/);
  assert.doesNotMatch(all, /has ended/);
});
