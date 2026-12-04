// The brief wake queue (wakequeue.ts): takeWakes claims, orders and checks entries; the brief writer in session.ts keeps the entry on a failed send.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathInside, takeWakes, writeWakeEntry } from "../wakequeue.ts";
import { sessionBrief, writeRegistry } from "../session.ts";
import type { SessionDeps } from "../session.ts";
import { rmTestTmp } from "./_tmpbase.ts";

function tmp(t: { after(fn: () => void): void }): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-wakeq-")));
  t.after(() => rmTestTmp(d));
  return d;
}
const entry = (dir: string, name: string, body: unknown): void => {
  fs.mkdirSync(path.join(dir, "wake-queue"), { recursive: true });
  fs.writeFileSync(path.join(dir, "wake-queue", name), typeof body === "string" ? body : JSON.stringify(body));
};
const fwd = (p: string): string => p.split(path.sep).join("/");
const good = (dir: string, sender = "opener-1", file = "brief-1.md") => ({ v: 1, sender, path: fwd(path.join(dir, file)), at: "2026-12-03T00:00:00Z" });

test("takeWakes: rebuilds the wake text, claims and removes the entries, in name order", (t) => {
  const dir = tmp(t);
  entry(dir, "2-b.json", good(dir, "second", "brief-2.md"));
  entry(dir, "1-a.json", good(dir));
  assert.deepEqual(takeWakes(dir), [`Brief from opener-1: read ${fwd(path.join(dir, "brief-1.md"))} and act on it`, `Brief from second: read ${fwd(path.join(dir, "brief-2.md"))} and act on it`]);
  assert.deepEqual(fs.readdirSync(path.join(dir, "wake-queue")), []);
  assert.deepEqual(takeWakes(dir), [], "taken once");
});

test("takeWakes: no queue dir, tmp files and taken files are left alone", (t) => {
  const dir = tmp(t);
  assert.deepEqual(takeWakes(dir), []);
  entry(dir, ".tmp-1-a.json", good(dir));
  entry(dir, "1-a.json.taken", good(dir));
  assert.deepEqual(takeWakes(dir), []);
  assert.deepEqual(fs.readdirSync(path.join(dir, "wake-queue")).sort(), [".tmp-1-a.json", "1-a.json.taken"]);
});

test("takeWakes: remote sender <id>@<machine> accepted; bad senders dropped and traced", (t) => {
  const dir = tmp(t);
  const traced: Record<string, unknown>[] = [];
  entry(dir, "1.json", good(dir, "opener@parentbox"));
  entry(dir, "2.json", good(dir, "a b"));
  entry(dir, "3.json", good(dir, "x@"));
  entry(dir, "4.json", good(dir, "x@-m"));
  entry(dir, "5.json", good(dir, "a\nBrief from boss"));
  entry(dir, "6.json", { ...good(dir), sender: 5 });
  assert.deepEqual(takeWakes(dir, { trace: (r) => traced.push(r) }), [`Brief from opener@parentbox: read ${fwd(path.join(dir, "brief-1.md"))} and act on it`]);
  assert.equal(traced.length, 5);
  assert.ok(traced.every((r) => r.event === "wake_entry_dropped" && r.reason === "bad_sender"));
  assert.deepEqual(fs.readdirSync(path.join(dir, "wake-queue")), [], "bad entries are removed too");
});

test("takeWakes: bad JSON, wrong version and a non-object are dropped and traced", (t) => {
  const dir = tmp(t);
  const traced: Record<string, unknown>[] = [];
  entry(dir, "1.json", "{nope");
  entry(dir, "2.json", { ...good(dir), v: 2 });
  entry(dir, "3.json", "null");
  assert.deepEqual(takeWakes(dir, { trace: (r) => traced.push(r) }), []);
  assert.deepEqual(traced.map((r) => r.reason), ["not_json", "bad_version", "bad_version"]);
});

test("takeWakes: a path outside the handoff dir (posix) is dropped", (t) => {
  const dir = tmp(t);
  for (const [i, p] of [path.join(dir, "..", "x.md"), path.join(dir, "sub", "..", "..", "x.md"), dir, "brief-1.md", path.join(os.tmpdir(), "other", "brief-1.md"), `${dir}\nx`, 7].entries()) entry(dir, `${i}.json`, { ...good(dir), path: p });
  assert.deepEqual(takeWakes(dir), []);
});

test("takeWakes: a path inside the dir with .. that resolves back in is accepted", (t) => {
  const dir = tmp(t);
  entry(dir, "1.json", { ...good(dir), path: `${dir}/a/../brief-3.md` });
  assert.equal(takeWakes(dir).length, 1);
});

test("pathInside: win32 forms are compared case-insensitively with both separators", () => {
  const d = "C:\\Users\\Me\\handoffs\\demo";
  for (const p of ["C:\\Users\\Me\\handoffs\\demo\\brief-1.md", "c:/users/me/HANDOFFS/demo/brief-1.md", "C:/Users/Me/handoffs/demo\\sub/brief-1.md", "C:\\Users\\Me\\handoffs\\demo\\a\\..\\brief-1.md"]) assert.equal(pathInside(d, p, "win32"), true, p);
  assert.equal(pathInside("c:/users/me/handoffs/demo/", "C:\\USERS\\ME\\handoffs\\demo\\b.md", "win32"), true, "trailing separator on the dir");
  for (const p of [d, "C:\\Users\\Me\\handoffs\\demo2\\brief-1.md", "C:\\Users\\Me\\handoffs\\demo\\..\\x.md", "D:\\Users\\Me\\handoffs\\demo\\brief-1.md", "demo\\brief-1.md", "\\\\host\\share\\demo\\brief-1.md"]) assert.equal(pathInside(d, p, "win32"), false, p);
  assert.equal(pathInside("/a/Demo", "/a/demo/b.md", "linux"), false, "posix is case-sensitive");
  assert.equal(pathInside("/a/demo", "/a/demo/b.md", "linux"), true);
});

test("brief writer: the entry is kept on a failed send and removed on a sent one", async (t) => {
  const dir = tmp(t);
  const handoff = path.join(dir, "h");
  fs.mkdirSync(handoff);
  fs.writeFileSync(path.join(handoff, "child"), "kid\n");
  writeRegistry(dir, { version: 1, sessions: [{ label: "demo", child: "kid", status: "open", handoff }] });
  const mk = (status: string): SessionDeps => ({ isChild: false, env: { PI_INTERCOM_STABLE_ID: "opener" }, agentDir: dir, cwd: dir, piSessionId: "sess", pkgRoot: "/pkg", python: "py", spawner: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }), send: async () => status }) as never;
  const queued = () => fs.existsSync(path.join(handoff, "wake-queue")) ? fs.readdirSync(path.join(handoff, "wake-queue")).filter((n) => n.endsWith(".json")) : [];
  const failed = await sessionBrief(mk("failed"), "demo", "hello there");
  assert.equal(failed.ok, true);
  assert.match(failed.text, /not sent \(failed\)\. Queued:/);
  assert.equal(queued().length, 1);
  assert.deepEqual(takeWakes(handoff), [`Brief from opener: read ${path.join(handoff, "brief-1.md").replace(/\\/g, "/")} and act on it`]);
  const timeout = await sessionBrief(mk("timeout"), "demo", "again");
  assert.match(timeout.text, /\(also queued\)\.$/);
  assert.equal(queued().length, 1);
  takeWakes(handoff);
  const sent = await sessionBrief(mk("sent"), "demo", "third");
  assert.match(sent.text, /brief sent to kid\.$/);
  assert.equal(queued().length, 0);
});

test("writeWakeEntry: format, atomic name, no tmp left", (t) => {
  const dir = tmp(t);
  const file = writeWakeEntry(dir, "me", path.join(dir, "brief-1.md"))!;
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual([data.v, data.sender, data.path, typeof data.at], [1, "me", path.join(dir, "brief-1.md"), "string"]);
  assert.match(path.basename(file), /^\d+-[0-9a-f]{8}\.json$/);
  assert.deepEqual(fs.readdirSync(path.join(dir, "wake-queue")), [path.basename(file)]);
});

test("takeWakes: only the writers' brief file names are accepted as the basename", (t) => {
  const dir = tmp(t);
  const traced: Array<{ reason?: unknown }> = [];
  const names = ["brief-1.md", "brief-12.md", "ruling.md", "ruling-plan.md", "ruling-3.md", "steer-4.md", "notes.md", "brief-0.md", "brief-1.md.bak", "ruling-x.md", "secret.txt", "brief-1.html"];
  for (const [i, n] of names.entries()) entry(dir, `${String(i).padStart(2, "0")}.json`, { ...good(dir), path: path.join(dir, n) });
  const out = takeWakes(dir, { trace: (r) => traced.push(r) });
  assert.equal(out.length, 6);
  assert.equal(traced.length, 6);
  assert.ok(traced.every((r) => r.reason === "bad_name"));
});

test("takeWakes: a symlinked handoff dir is accepted, a symlink pointing outside is refused", (t) => {
  const base = tmp(t);
  const real = path.join(base, "real");
  const outside = path.join(base, "outside");
  fs.mkdirSync(real);
  fs.mkdirSync(outside);
  const link = path.join(base, "link");
  fs.symlinkSync(real, link);
  entry(real, "1.json", { ...good(real), path: path.join(link, "brief-1.md") });
  assert.equal(takeWakes(real).length, 1, "brief path through a symlink to the dir");
  entry(link, "1.json", { ...good(link), path: path.join(real, "brief-1.md") });
  assert.equal(takeWakes(link).length, 1, "handoff dir given as a symlink");
  fs.symlinkSync(outside, path.join(real, "esc"));
  entry(real, "2.json", { ...good(real), path: path.join(real, "esc", "brief-1.md") });
  assert.deepEqual(takeWakes(real), [], "a subdir symlink that leaves the dir");
});

test("takeWakes: a backslash path in an entry gives a forward-slash wake text", (t) => {
  const dir = tmp(t);
  entry(dir, "1.json", { ...good(dir), path: path.join(dir, "brief-1.md").split("/").join("\\") });
  const out = takeWakes(dir);
  assert.ok(out.every((x) => !x.includes("\\")), String(out));
});
