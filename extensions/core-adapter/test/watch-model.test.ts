import { test } from "node:test";
import assert from "node:assert/strict";
import { filterItems, keepItem, nextSourceState, parseWatchOutput, readWatchDoc, watchConfigOf } from "../watch-model.ts";
import type { WatchItem, SourceState } from "../watch-model.ts";

const item = (o: Record<string, unknown> = {}) => ({ id: "a/b/nightly/test", title: "nightly / test", state: "fail", ...o });
const parse = (v: unknown) => parseWatchOutput(JSON.stringify(v));

test("parse: a valid item keeps its fields; time as ISO text and as unix seconds", () => {
  const got = parse([item({ url: "https://example.org/run/1", time: "2026-12-01T10:14:00Z", repo: "example-org/widgets", name: "nightly / test" }), item({ id: "2", time: 1764584040 })]) as WatchItem[];
  assert.deepEqual(got[0], { id: "a/b/nightly/test", title: "nightly / test", state: "fail", url: "https://example.org/run/1", time: Date.parse("2026-12-01T10:14:00Z") / 1000, repo: "example-org/widgets", name: "nightly / test" });
  assert.equal(got[1].time, 1764584040);
});

test("parse: non-JSON, non-array and non-object entries reject the whole output", () => {
  assert.equal(parseWatchOutput("nope"), null);
  assert.equal(parse({ id: "x" }), null);
  assert.equal(parse([item(), 3]), null);
  assert.deepEqual(parse([]), []);
});

test("parse: an entry without id or title is skipped; a bad state becomes info", () => {
  const got = parse([{ title: "t" }, { id: "x" }, { id: "", title: "t" }, { id: "y".repeat(201), title: "t" }, item({ id: "ok", state: "weird" })]) as WatchItem[];
  assert.deepEqual(got.map((i) => [i.id, i.state]), [["ok", "info"]]);
});

test("parse: only https urls are kept", () => {
  const got = parse([item({ id: "1", url: "http://example.org/x" }), item({ id: "2", url: "javascript:alert(1)" }), item({ id: "3", url: "https://example.org/x" })]) as WatchItem[];
  assert.deepEqual(got.map((i) => i.url), [undefined, undefined, "https://example.org/x"]);
});

test("parse: at most 50 items, the first of a duplicate id wins", () => {
  const many = Array.from({ length: 51 }, (_, i) => item({ id: `i${i}` }));
  assert.equal((parse(many) as WatchItem[]).length, 50);
  const got = parse([item({ id: "d", title: "first" }), item({ id: "d", title: "second" })]) as WatchItem[];
  assert.deepEqual(got.map((i) => i.title), ["first"]);
});

test("parse: control characters are stripped and the title is cut to 120 characters", () => {
  const got = parse([item({ id: "1", title: `a\u0007b\nc${"x".repeat(200)}` })]) as WatchItem[];
  assert.ok(!/[\u0000-\u001f]/.test(got[0].title));
  assert.equal(Array.from(got[0].title).length, 120);
  assert.equal((parse([item({ id: "bad\u0001id" })]) as WatchItem[]).length, 0);
});

const f = (include: string[], exclude: string[], repos: string[] | null) => ({ include, exclude, repos });

test("filters: include, exclude wins, case-insensitive, name else title", () => {
  const a = item({ name: "Tox-Py313" }) as WatchItem;
  assert.ok(keepItem(f([], [], null), a));
  assert.ok(keepItem(f(["tox-*"], [], null), a));
  assert.ok(!keepItem(f(["build-*"], [], null), a));
  assert.ok(!keepItem(f(["tox-*"], ["*py313"], null), a), "exclude wins");
  const b = item() as WatchItem;
  assert.ok(keepItem(f(["nightly / *"], [], null), b), "title used when there is no name, * crosses a slash");
});

test("filters: repos over the lowercased repo; an item without repo is kept", () => {
  const withRepo = item({ repo: "Acme/Service" }) as WatchItem;
  assert.ok(keepItem(f([], [], ["acme/*"]), withRepo));
  assert.ok(!keepItem(f([], [], ["other/*"]), withRepo));
  assert.ok(keepItem(f([], [], ["other/*"]), item() as WatchItem));
  assert.equal(filterItems(f([], ["*x*"], null), [item({ id: "1", title: "x" }) as WatchItem, item({ id: "2", title: "y" }) as WatchItem]).length, 1);
});

test("config: a bad name and a source without command are skipped and named", () => {
  const r = watchConfigOf({ sidebar: { watch: { sources: { "Bad Name": { command: "c" }, nocmd: {}, blank: { command: " " }, ok: { command: "node x" } } } } });
  assert.deepEqual(r.sources.map((s) => s.name), ["ok"]);
  assert.equal(r.errors.length, 3);
  assert.ok(r.errors.some((e) => e.includes("nocmd")) && r.errors.some((e) => e.includes("blank")));
});

test("config: seconds below 60 become 60; timeout is bounded 5..120; defaults 300 and 30", () => {
  const r = watchConfigOf({ sidebar: { watch: { sources: { a: { command: "c", seconds: 10, timeoutSeconds: 1 }, b: { command: "c", seconds: 900, timeoutSeconds: 999 }, c: { command: "c" } } } } });
  assert.deepEqual(r.sources.map((s) => [s.seconds, s.timeoutSeconds]), [[60, 5], [900, 120], [300, 30]]);
});

test("config: 11 sources keep the first 10 by name; the rest are named", () => {
  const sources: Record<string, unknown> = {};
  for (let i = 10; i >= 0; i--) sources[`s${String(i).padStart(2, "0")}`] = { command: "c" };
  const r = watchConfigOf({ sidebar: { watch: { sources } } });
  assert.equal(r.sources.length, 10);
  assert.equal(r.sources[9].name, "s09");
  assert.ok(r.errors[0].includes("s10"));
});

test("config: 51 globs (or a glob over 200 characters) skip the source; empty lists keep all; repos are lowercased", () => {
  const many = Array.from({ length: 51 }, (_, i) => `g${i}`);
  const r = watchConfigOf({ sidebar: { watch: { sources: { a: { command: "c", include: many }, b: { command: "c", exclude: ["x".repeat(201)] }, c: { command: "c", include: [], repos: ["Acme/*"] } } } } });
  assert.deepEqual(r.sources.map((s) => s.name), ["c"]);
  assert.deepEqual(r.sources[0].repos, ["acme/*"]);
  assert.equal(r.errors.length, 2);
});

test("config: absent or odd blocks give no sources", () => {
  assert.deepEqual(watchConfigOf({}).sources, []);
  assert.deepEqual(watchConfigOf(null).sources, []);
  assert.equal(watchConfigOf({ sidebar: { watch: { sources: 3 } } }).errors.length, 1);
});

test("state: success replaces; first failure keeps the last good items; the second shows the error", () => {
  const items = [item() as WatchItem];
  let st = nextSourceState(undefined, { items }, 10);
  assert.deepEqual(st, { lastRun: 10, ok: true, items });
  st = nextSourceState(st, { error: "exit 1" }, 20);
  assert.deepEqual(st, { lastRun: 20, ok: true, fails: 1, items });
  st = nextSourceState(st, { error: "timeout" }, 30);
  assert.deepEqual(st, { lastRun: 30, ok: false, error: "timeout", fails: 2, items: [] });
  st = nextSourceState(st, { error: "timeout" }, 40);
  assert.equal(st.ok, false);
  assert.deepEqual(nextSourceState(st, { items }, 50), { lastRun: 50, ok: true, items });
});

test("state: a first run that fails shows the error line at once (nothing good to keep)", () => {
  assert.deepEqual(nextSourceState(undefined, { error: "not found" }, 5), { lastRun: 5, ok: false, error: "not found", fails: 1, items: [] });
});

test("doc: readWatchDoc drops bad sources and a wrong shape gives an empty doc", () => {
  assert.deepEqual(readWatchDoc("x"), { v: 1, at: 0, sources: {} });
  const d = readWatchDoc({ v: 1, at: 5, sources: { ok: { lastRun: 1, ok: true, items: [item(), 3] }, "Bad": { lastRun: 1, ok: true, items: [] }, b: { lastRun: "x", ok: true, items: [] } } });
  assert.deepEqual(Object.keys(d.sources), ["ok"]);
  assert.equal((d.sources.ok as SourceState).items.length, 1);
});
