// Plan-sharing round 2 security fix: the plan text that goes to every logged-in outsider is read with the guarded reads of show
// (no symlink, one hard link); a refused read sends nothing, keeps the share and tells the owner by notify. Plus the open dialog's
// cleaned plan title.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { ShareSession } from "../sharesession.ts";
import type { ShareDeps, ShareIo } from "../sharesession.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const SECRET_TEXT = "TOP-SECRET-CONTENT";
const NOW = 1_800_000_000_000;

interface Rig {
  root: string;
  pages: string;
  calls: { cmd: string; body: Record<string, unknown> }[];
  notes: string[];
  confirms: { title: string; message: string }[];
  mk(over?: Partial<ShareDeps>): ShareSession;
  ctx: never;
}

function rig(t: { after(fn: () => void): void }, planTitle = "My plan"): Rig {
  const root = fs.realpathSync(mkTestTmp("pf-plansafe-"));
  t.after(() => rmTestTmp(root));
  const pages = path.join(root, "show", "pages");
  fs.mkdirSync(pages, { recursive: true });
  fs.writeFileSync(path.join(pages, "plan.html"), "<html><body><h1>Page plan</h1><ul><li>Step one</li></ul></body></html>");
  fs.writeFileSync(path.join(pages, "pages.json"), JSON.stringify({ v: 1, pages: [{ id: "plan", kind: "plan", title: planTitle, state: "draft", version: 1, at: "2026-01-01T00:00:00Z", file: "plan.html" }], events: [] }));
  const calls: Rig["calls"] = [];
  const notes: string[] = [];
  const confirms: Rig["confirms"] = [];
  const rec = { v: 1 as const, pid: 1, controlPort: 1234, controlKey: "k", publicPort: 47318, version: "1", startedAt: 1 };
  const io: ShareIo = {
    now: () => NOW,
    readServer: () => rec,
    openShare: () => false,
    health: async () => ({ pid: 1, version: "1", controlPort: 1234 }),
    control: async (_r, cmd, body) => {
      calls.push({ cmd, body });
      if (cmd === "open") return { status: 200, json: { ok: true, shareId: "abcdefghijklmnopqrstuvwxyz", pin: "482913", expiresAt: NOW + 3_600_000, fingerprint256: "AA", url: "https://box.example:47318/s/abcdefghijklmnopqrstuvwxyz/" } };
      if (cmd === "pending") return { status: 200, json: { ok: true, seq: 0, comments: [] } };
      return { status: 200, json: { ok: true } };
    },
    spawn: () => undefined,
    readCert: () => null,
    hostname: () => "thishost",
    sleep: async () => undefined,
  };
  const ctx = { hasUI: true, ui: { notify: (text: string) => void notes.push(text), confirm: async (title: string, message: string) => (confirms.push({ title, message }), true) }, isIdle: () => true } as never;
  return {
    root, pages, calls, notes, confirms, ctx,
    mk: (over = {}) => new ShareSession({ io, isChild: false, sessionId: "sid", showDir: () => path.join(root, "show"), planSource: () => path.join(root, "plan-x.md"), config: async () => ({}), send: () => undefined, every: () => () => undefined, ...over }),
  };
}

function hardLinkOrSkip(t: { skip(m: string): void }, target: string, link: string): boolean {
  try {
    fs.linkSync(target, link);
    return true;
  } catch {
    t.skip("hard links cannot be made here");
    return false;
  }
}

function symlinkOrSkip(t: { skip(m: string): void }, target: string, link: string): boolean {
  try {
    fs.symlinkSync(target, link);
    return true;
  } catch {
    t.skip("symlinks cannot be made here");
    return false;
  }
}

const planCalls = (r: Rig) => r.calls.filter((c) => c.cmd === "plan");

test("a symlinked plan source gives no text; the share opens, nothing is sent, the owner is told without a path", async (t) => {
  const r = rig(t);
  const outside = path.join(r.root, "outside-secret.txt");
  fs.writeFileSync(outside, `${SECRET_TEXT}\n`);
  if (!symlinkOrSkip(t, outside, path.join(r.root, "plan-x.md"))) return;
  const s = r.mk();
  assert.equal(s.planText(), "");
  const res = await s.run({ action: "open" }, r.ctx);
  assert.equal(res.details.ok, true);
  assert.equal(planCalls(r).length, 0);
  assert.ok(r.notes.some((n) => /plan text was not sent/.test(n)));
  assert.ok(!JSON.stringify(res).includes(r.root));
  assert.ok(!JSON.stringify(res).includes(SECRET_TEXT));
});

test("a hard-linked plan source gives no text", async (t) => {
  const r = rig(t);
  const outside = path.join(r.root, "outside-secret.txt");
  fs.writeFileSync(outside, `${SECRET_TEXT}\n`);
  if (!hardLinkOrSkip(t, outside, path.join(r.root, "plan-x.md"))) return;
  const s = r.mk();
  assert.equal(s.planText(), "");
  await s.run({ action: "open" }, r.ctx);
  assert.equal(planCalls(r).length, 0);
  assert.ok(r.notes.some((n) => /plan text was not sent/.test(n)));
});

test("a symlinked plan.html fallback gives no text", (t) => {
  const r = rig(t);
  const outside = path.join(r.root, "outside.html");
  fs.writeFileSync(outside, `<html><body><h1>${SECRET_TEXT}</h1></body></html>`);
  fs.rmSync(path.join(r.pages, "plan.html"));
  if (!symlinkOrSkip(t, outside, path.join(r.pages, "plan.html"))) return;
  assert.equal(r.mk({ planSource: () => null }).planText(), "");
});

test("a hard-linked plan.html fallback gives no text", (t) => {
  const r = rig(t);
  const outside = path.join(r.root, "outside.html");
  fs.writeFileSync(outside, `<html><body><h1>${SECRET_TEXT}</h1></body></html>`);
  fs.rmSync(path.join(r.pages, "plan.html"));
  if (!hardLinkOrSkip(t, outside, path.join(r.pages, "plan.html"))) return;
  assert.equal(r.mk({ planSource: () => null }).planText(), "");
});

test("a regular plan source and the plain plan.html fallback still give their text", (t) => {
  const r = rig(t);
  fs.writeFileSync(path.join(r.root, "plan-x.md"), "# Mine\n");
  assert.equal(r.mk().planText(), "# Mine\n");
  assert.match(r.mk({ planSource: () => null }).planText(), /Step one/);
});

test("the open dialog shows the plan title cleaned of escape and bidi characters", async (t) => {
  const r = rig(t, "Evil\u001b[31m red ‮ gnp\u0007");
  fs.writeFileSync(path.join(r.root, "plan-x.md"), "# x\n");
  await r.mk().run({ action: "open" }, r.ctx);
  const m = r.confirms[0].message;
  assert.match(m, /Evil/);
  assert.ok(!/[\u001b\u0007‮]/.test(m), JSON.stringify(m));
});
