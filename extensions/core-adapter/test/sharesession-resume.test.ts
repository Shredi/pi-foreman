// Resume after a share server crash (plan-sharing failure paths): on session start or reload, no answering server but an unclosed,
// unexpired share of this session in the state folder starts a server, waits for its verified health, and resumes (status, then the
// plan text again). No such record: no spawn. The fake IO covers the session side; findOpenShare runs on real files.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { ShareSession } from "../sharesession.ts";
import type { ShareDeps, ShareIo } from "../sharesession.ts";
import { ShareStore, findOpenShare } from "../sharestore.ts";
import type { ShareRecord } from "../sharestore.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const SHARE_ID = "abcdefghijklmnopqrstuvwxyz";
const SECRET = { key: "CONTROL-KEY-SECRET-xyz", url: "https://box.example:47318/s/abcdefghijklmnopqrstuvwxyz/", fp: "AA:BB:CC:DD:EE:FF:00:11", pin: "482913" };

interface Fx {
  root: string;
  up: { value: boolean };
  spawned: { n: number };
  calls: { cmd: string; body: Record<string, unknown> }[];
  notes: { text: string; level: string }[];
  timers: { n: number };
  recordFor: Set<string>;
  io: ShareIo;
  deps(over?: Partial<ShareDeps>): ShareDeps;
}

function fixture(t: { after(fn: () => void): void }, opts: { spawnStarts?: boolean } = {}): Fx {
  const root = fs.realpathSync(mkTestTmp("pf-share-resume-"));
  t.after(() => rmTestTmp(root));
  const showDir = path.join(root, "show", "sid");
  fs.mkdirSync(path.join(showDir, "pages"), { recursive: true });
  fs.writeFileSync(path.join(showDir, "pages", "plan.html"), "<html><body><h1>My plan</h1></body></html>");
  fs.writeFileSync(path.join(showDir, "pages", "pages.json"), JSON.stringify({ v: 1, pages: [{ id: "plan", kind: "plan", title: "My plan", state: "draft", version: 3, at: "2026-01-01T00:00:00Z", file: "plan.html" }], events: [] }));
  fs.writeFileSync(path.join(root, "plan.md"), "# My plan\n");
  const up = { value: false };
  const spawned = { n: 0 };
  const calls: Fx["calls"] = [];
  const notes: Fx["notes"] = [];
  const timers = { n: 0 };
  const recordFor = new Set<string>();
  const rec = { v: 1 as const, pid: 1, controlPort: 1234, controlKey: SECRET.key, publicPort: 47318, version: "1", startedAt: 1 };
  const status = {
    shareId: SHARE_ID, pin: SECRET.pin, expiresAt: NOW + 3 * HOUR, fingerprint256: SECRET.fp, url: SECRET.url, commentsOpen: true, locked: false, comments: 0,
  };
  const io: ShareIo = {
    now: () => NOW,
    readServer: () => (up.value ? rec : null),
    openShare: (sid) => recordFor.has(sid),
    health: async () => (up.value ? { pid: 1, version: "1", controlPort: 1234 } : null),
    control: async (_r, cmd, body) => {
      calls.push({ cmd, body });
      if (cmd === "status") return { status: 200, json: { ok: true, share: body.sessionId === "sid" ? status : null } };
      if (cmd === "plan") return { status: 200, json: { ok: true } };
      return { status: 400, json: { ok: false, error: "unknown-command" } };
    },
    spawn: () => {
      spawned.n += 1;
      if (opts.spawnStarts !== false) up.value = true;
    },
    readCert: () => null,
    hostname: () => "thishost",
    sleep: async () => undefined,
  };
  return {
    root, up, spawned, calls, notes, timers, recordFor, io,
    deps: (over = {}) => ({
      io,
      isChild: false,
      sessionId: "sid",
      showDir: () => showDir,
      planSource: () => path.join(root, "plan.md"),
      config: async () => ({}),
      send: () => undefined,
      every: () => {
        timers.n += 1;
        return () => undefined;
      },
      spawnWait: { tries: 3, pauseMs: 0 },
      ...over,
    }),
  };
}

const ctx = (fx: Fx) => ({ hasUI: true, ui: { notify: (text: string, level: string) => void fx.notes.push({ text, level }), confirm: async () => true }, isIdle: () => true }) as never;

test("resume after a server crash: an open share record of this session starts the server, then resumes with the plan text again", async (t) => {
  const fx = fixture(t);
  fx.recordFor.add("sid");
  const s = new ShareSession(fx.deps());
  await s.resume(ctx(fx));
  assert.equal(fx.spawned.n, 1, "one spawn");
  assert.equal(s.isOpen, true, "the share is resumed");
  assert.equal(fx.timers.n, 1, "polling restarts");
  assert.equal(fx.calls.find((c) => c.cmd === "status")!.body.sessionId, "sid");
  const plan = fx.calls.find((c) => c.cmd === "plan")!.body;
  assert.equal(plan.shareId, SHARE_ID);
  assert.equal(plan.version, 3);
  assert.equal(plan.text, "# My plan\n");
  assert.ok(fx.notes.some((n) => n.level === "warning" && /restarted after the session restart/.test(n.text)), "the owner is told the server restarted");
  for (const n of fx.notes) for (const v of [SHARE_ID, SECRET.pin, SECRET.key, SECRET.url, SECRET.fp]) assert.ok(!n.text.includes(v), "no secret in a notify line");
});

test("no open share record for this session: no spawn, no listener, nothing resumes", async (t) => {
  const fx = fixture(t);
  fx.recordFor.add("some-other-session");
  const s = new ShareSession(fx.deps());
  await s.resume(ctx(fx));
  assert.equal(fx.spawned.n, 0, "a feature that is unused starts nothing");
  assert.equal(s.isOpen, false);
  assert.equal(fx.calls.length, 0);
});

test("a record whose server does not come up after the spawn: the owner is told, no share is taken over", async (t) => {
  const fx = fixture(t, { spawnStarts: false });
  fx.recordFor.add("sid");
  const s = new ShareSession(fx.deps());
  await s.resume(ctx(fx));
  assert.equal(fx.spawned.n, 1);
  assert.equal(s.isOpen, false);
  assert.equal(fx.timers.n, 0);
  assert.ok(fx.notes.some((n) => n.level === "warning" && /does not answer/.test(n.text)));
});

test("a running server that already answers is resumed without a spawn", async (t) => {
  const fx = fixture(t);
  fx.up.value = true;
  fx.recordFor.add("sid");
  const s = new ShareSession(fx.deps());
  await s.resume(ctx(fx));
  assert.equal(fx.spawned.n, 0);
  assert.equal(s.isOpen, true);
});

test("findOpenShare on real files: unclosed and unexpired shares of the session only; no folder is created", (t) => {
  const root = fs.realpathSync(mkTestTmp("pf-share-find-"));
  t.after(() => rmTestTmp(root));
  const stateDir = path.join(root, "state", "share");
  assert.equal(findOpenShare(stateDir, "sid", NOW), null, "no folder: null");
  assert.equal(fs.existsSync(stateDir), false, "nothing is created by the lookup");
  const store = new ShareStore(stateDir, () => NOW);
  const rec = (id: string, sessionId: string, expiresAt: number): ShareRecord => ({
    v: 1, shareId: id, sessionId, planFile: path.join(root, "pages", "plan.html"), pagesIndex: path.join(root, "pages", "pages.json"), title: "Plan",
    pin: "000001", pinFails: 0, createdAt: NOW, expiresAt, commentsOpen: true, master: "Picard", host: "box.example", port: 47318,
  });
  store.create(rec(SHARE_ID, "sid", NOW + HOUR));
  assert.equal(findOpenShare(stateDir, "sid", NOW)?.shareId, SHARE_ID, "open and unexpired: found");
  assert.equal(findOpenShare(stateDir, "other", NOW), null, "another session's share is not this session's");
  assert.equal(findOpenShare(stateDir, "sid", NOW + 2 * HOUR), null, "expired: not resumed");
  store.append(store.get(SHARE_ID)!, "closed", { reason: "closed" });
  assert.equal(findOpenShare(stateDir, "sid", NOW), null, "closed: not resumed");
});
