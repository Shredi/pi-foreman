// The share store (sharestore.ts, plan-sharing D8, D9): ids, PINs, record and log files, rebuild from the log, the 7-day sweep.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { newPin, newShareId, ShareStore, SHARE_KEEP_MS } from "../sharestore.ts";
import type { ShareRecord } from "../sharestore.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";
import { posixOnly } from "./_platform.ts";

let tmp: string;
beforeEach(() => (tmp = mkTestTmp("pf-sharestore-")));
afterEach(() => rmTestTmp(tmp));

const rec = (id: string): ShareRecord => ({ v: 1, shareId: id, sessionId: "s1", planFile: "/x/pages/plan.html", pagesIndex: "/x/pages/pages.json", title: "T", pin: "012345", pinFails: 0, createdAt: 1000, expiresAt: 9e12, commentsOpen: true, master: "M", host: "h", port: 1 });

test("share ids are 26 base32 chars, pins six digits", () => {
  const ids = new Set(Array.from({ length: 50 }, newShareId));
  assert.equal(ids.size, 50);
  for (const id of ids) assert.match(id, /^[a-z2-7]{26}$/);
  for (let i = 0; i < 200; i++) assert.match(newPin(), /^\d{6}$/);
});

test("record is 0600, events carry seq 1..n and at, in the log file", { skip: posixOnly }, () => {
  let now = 5000;
  const st = new ShareStore(tmp, () => now++);
  const id = newShareId();
  const s = st.create(rec(id));
  assert.equal(fs.statSync(st.recordFile(id)).mode & 0o777, 0o600);
  st.append(s, "comment", { id: "c1", name: "Ana", authorKind: "human", anchor: null, text: "hi", planVersion: 1 });
  st.append(s, "delivered", { ids: ["c1"] });
  st.append(s, "reply", { id: "c1", outcome: "accepted", text: "ok", planVersion: 1 });
  const lines = fs.readFileSync(st.eventsFile(id), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { seq: number; at: number; kind: string });
  assert.deepEqual(lines.map((l) => l.seq), [1, 2, 3]);
  assert.deepEqual(lines.map((l) => l.kind), ["comment", "delivered", "reply"]);
  assert.ok(lines.every((l) => typeof l.at === "number"));
  assert.equal(fs.statSync(st.eventsFile(id)).mode & 0o777, 0o600);
});

test("a new store rebuilds comments, delivery, reply, closed comments and close from the log", () => {
  const a = new ShareStore(tmp, () => 7000);
  const id = newShareId();
  const s = a.create(rec(id));
  a.append(s, "comment", { id: "c1", name: "Ana", authorKind: "agent", agent: "Bot", anchor: { quote: "q", occurrence: 1 }, text: "t1", planVersion: 2 });
  a.append(s, "comment", { id: "c2", name: "Bo", authorKind: "human", anchor: null, text: "t2", planVersion: 2 });
  a.append(s, "delivered", { ids: ["c1"] });
  a.append(s, "reply", { id: "c1", outcome: "declined", text: "no", planVersion: 3 });
  a.append(s, "comments-closed");
  a.append(s, "closed", { reason: "closed" });
  const b = new ShareStore(tmp, () => 7000);
  assert.equal(b.load(), 1);
  const r = b.get(id)!;
  assert.equal(r.lastSeq, 6);
  assert.equal(r.commentsOpen, false);
  assert.deepEqual(r.closed, { at: 7000, reason: "closed" });
  const c1 = r.comments.get("c1")!;
  assert.equal(c1.kind, "agent");
  assert.equal(c1.agent, "Bot");
  assert.equal(c1.deliveredAt, 7000);
  assert.deepEqual(c1.reply, { outcome: "declined", text: "no", planVersion: 3, at: 7000 });
  assert.deepEqual(r.undelivered().map((c) => c.id), ["c2"]);
  // appending after the rebuild continues the numbering
  assert.equal(b.append(r, "pin-changed").seq, 7);
});

test("a torn last line and a foreign file are skipped", () => {
  const st = new ShareStore(tmp);
  const id = newShareId();
  const s = st.create(rec(id));
  st.append(s, "comment", { id: "c1", name: "A", authorKind: "human", anchor: null, text: "t", planVersion: 1 });
  fs.appendFileSync(st.eventsFile(id), '{"seq":2,"at":1,"kind":"comm');
  fs.writeFileSync(`${st.sharesDir()}/notes.json`, "{}");
  const b = new ShareStore(tmp);
  assert.equal(b.load(), 1);
  assert.equal(b.get(id)!.comments.size, 1);
});

test("sweep deletes the files of a share closed 7 days ago, not younger ones and not open ones", () => {
  let now = 1_000_000;
  const st = new ShareStore(tmp, () => now);
  const old = st.create(rec(newShareId()));
  const young = st.create(rec(newShareId()));
  const open = st.create(rec(newShareId()));
  st.append(old, "closed");
  now += SHARE_KEEP_MS - 10;
  st.append(young, "closed");
  now += 9;
  assert.equal(st.sweep(), 0);
  now += 1;
  assert.equal(st.sweep(), 1);
  assert.equal(fs.existsSync(st.recordFile(old.rec.shareId)), false);
  assert.equal(fs.existsSync(st.shareDir(old.rec.shareId)), false);
  assert.equal(fs.existsSync(st.recordFile(young.rec.shareId)), true);
  assert.equal(fs.existsSync(st.recordFile(open.rec.shareId)), true);
});

test("wrong-PIN count after a PIN change survives a reload (D11)", () => {
  const st = new ShareStore(tmp);
  const s = st.create(rec(newShareId()));
  s.rec.pin = newPin();
  st.append(s, "pin-changed");
  st.saveRecord(s);
  s.rec.pinFails = 20;
  st.saveRecord(s);
  const st2 = new ShareStore(tmp);
  st2.load();
  assert.equal(st2.get(s.rec.shareId)!.rec.pinFails, 20);
});
