// Report groups resolve in file order; the split writer and expiry step preserve the resulting entries.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { expireLocked, findEntry, foldRows, groupKeys, keyOf, readRows, recordReport, setState, storeFor, type Entry } from "../reports.ts";

const A = "aaaa00000000", B = "bbbb00000000", C = "cccc00000000", D = "dddd00000000";
const ts = "2030-01-01T00:00:00.000Z";
const later = "2030-01-02T00:00:00.000Z";
const now = Date.parse("2030-05-01T00:00:00.000Z");
const report = (key: string, id = key, session = id, time = ts) => ({ row: "report", key, id, session, ts: time, kind: "rule", subject: `fault ${key}`, what: "synthetic report" });
const group = (keys: string[], name: string | null = null) => ({ row: "group", keys, name, by: "test", ts });
const state = (key: string, value: Entry["state"], fields: Record<string, unknown> = {}) => ({ row: "state", key, state: value, label: null, pr: null, reason: null, by: "test", ts, ...fields });
const lines = (rows: readonly object[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

function fixture(t: { after(fn: () => void): void }, rows?: readonly object[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-report-split-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = storeFor(dir);
  if (rows) {
    fs.mkdirSync(store.dir, { recursive: true });
    fs.writeFileSync(store.file, lines(rows));
  }
  return store;
}

const view = (e: Entry) => [e.key, e.keys, e.name, e.state, e.label, e.count];
const status = (e: Entry) => ({ state: e.state, label: e.label, pr: e.pr, reason: e.reason, stateTs: e.stateTs });

test("fold: a plain member leaves, with each half's name, planned label and session count", () => {
  const rows = [report(A, "1", "s1"), report(B, "2", "s1"), report(C, "3", "s2"), report(B, "4", "s3"), report(A, "5", "s2"),
    group([A, B, C], "old name"), state(B, "planned", { label: "round 1" }), state(A, "planned", { label: "round 1" }), group([B], "new name")];
  assert.deepEqual(foldRows(rows).map(view), [[A, [A, C], "old name", "planned", "round 1", 2], [B, [B], "new name", "planned", "round 1", 2]]);
});

test("fold: when the head leaves, the first joined member leads, not the first report", () => {
  for (const order of [[A, B, C], [C, A, B]]) {
    const rows = [...order.map((k) => report(k)), group([A, B], "old name"), group([C, A]), group([C], "first split"),
      group([A, C]), state(A, "planned", { label: "round 2" }), state(B, "planned", { label: "round 2" }), group([A], "second split")];
    const entries = foldRows(rows);
    assert.deepEqual(view(entries.find((e) => e.key === B)!), [B, order.filter((k) => k !== A), "first split", "planned", "round 2", 2]);
    assert.deepEqual(view(entries.find((e) => e.key === A)!), [A, [A], "second split", "planned", "round 2", 1]);
  }
});

test("fold: a singleton can be named, and a nameless split clears only the leaving key's name", () => {
  const rows = [report(A), report(B), group([A], "single"), group([B, A]), group([A]), group([B])];
  assert.deepEqual(foldRows(rows).map((e) => [e.key, e.name]), [[A, null], [B, "single"]]);
});

test("fold: filtering a malformed multi-key row does not make it a split", () => {
  const rows = [report(A), report(B), group([A, B], "old name"), { row: "group", keys: [B, null], name: "later name" }];
  assert.deepEqual(foldRows(rows).map((e) => [e.key, e.keys, e.name]), [[A, [A, B], "later name"]]);
});

test("fold: a sole remaining member keeps the group's name and state and accepts set", (t) => {
  const store = fixture(t, [report(A), report(B), group([A, B], "old name"), state(A, "planned"), state(B, "planned"), group([A], "new name")]);
  assert.deepEqual(foldRows(readRows(store.file)).map(view), [[A, [A], "new name", "planned", null, 1], [B, [B], "old name", "planned", null, 1]]);
  assert.deepEqual(setState(store, B, { state: "open" }, "test"), { ok: true, key: B, state: "open" });
});

for (const [description, history] of [
  ["done with a PR and stale member state", [state(B, "dropped", { reason: "stale" }), group([A, B], "old name"), state(A, "done", { pr: 7, label: "round 3", ts: later })]],
  ["dropped with a reason", [group([A, B], "old name"), state(A, "dropped", { reason: "duplicate" })]],
  ["expired", [group([A, B], "old name"), state(A, "expired", { reason: "old" })]],
  ["open after done", [group([A, B], "old name"), state(A, "done", { pr: 8 }), report(A, "again", "new", later)]],
  ["open without a state row", [group([A, B], "old name")]],
] as const) {
  test(`split writer: both halves keep ${description}, with the original state timestamp`, (t) => {
    const store = fixture(t, [report(A), report(B), ...history]);
    const before = status(foldRows(readRows(store.file))[0]);
    assert.equal(groupKeys(store, [B.slice(0, 4)], "  new   name  ", "splitter", now).ok, true);
    const rows = readRows(store.file);
    const payload = { label: before.label, pr: before.pr, reason: before.reason, ts: before.stateTs, by: "splitter" };
    assert.deepEqual(rows.slice(-3), [state(B, before.state, payload), state(A, before.state, payload),
      { row: "group", keys: [B], name: "new name", by: "splitter", ts: new Date(now).toISOString() }]);
    const entries = foldRows(rows);
    assert.deepEqual(entries.map((e) => [e.key, e.name, status(e)]), [[A, "old name", before], [B, "new name", before]]);
  });
}

test("split writer: the rest's state row uses the next canonical key even when reported out of order", (t) => {
  const store = fixture(t, [report(C), report(A), report(B), group([A, B, C], "both"), state(A, "planned")]);
  assert.equal(groupKeys(store, [A], "apart", "test").ok, true);
  assert.equal(readRows(store.file).at(-2)!.key, B);
  assert.deepEqual(foldRows(readRows(store.file)).map((e) => [e.key, e.keys]), [[B, [C, B]], [A, [A]]]);
});

test("split writer: set and a new report affect only their half; the two halves can merge again", (t) => {
  const member = keyOf("rule", "member");
  const store = fixture(t, [report(A), report(member), group([A, member], "old name"), state(A, "done", { pr: 11 })]);
  const when = Date.parse(later);
  assert.equal(groupKeys(store, [member], "new name", "test", when).ok, true);
  assert.equal(setState(store, A, { state: "planned", label: "separate round" }, "test", when).ok, true);
  assert.deepEqual(foldRows(readRows(store.file)).map((e) => [e.key, e.state]), [[A, "planned"], [member, "done"]]);
  assert.equal(recordReport({ cwd: store.dir, role: "foreman", session: "new", runId: null, source: "agent", repo: null, workspace: null, branch: null, now: when },
    { kind: "rule", subject: "member", what: "new sighting", effect: "note" }, store).status, "recorded");
  assert.deepEqual(foldRows(readRows(store.file)).map((e) => [e.key, e.state, e.reason]), [[A, "planned", null], [member, "open", "reopened after done (PR #11)"]]);
  assert.deepEqual(groupKeys(store, [A, member], "together again", "test"), { ok: true, key: A, keys: [A, member] });
  assert.deepEqual(foldRows(readRows(store.file)).map((e) => [e.key, e.name]), [[A, "together again"]]);
});

const nameError = "one key leaves its group and needs a new name; a merge needs at least two keys";

test("split refusals: no keys or no usable name do not create the store or lock", (t) => {
  const store = fixture(t);
  for (const [keys, name, error] of [[[], "some name", "group needs at least two keys"], [[B], undefined, nameError], [[B], "  \t\u202e ", nameError]] as const) {
    assert.deepEqual(groupKeys(store, keys, name, "test"), { ok: false, error });
    assert.equal(fs.existsSync(store.dir), false);
    assert.equal(fs.existsSync(store.lock), false);
  }
});

test("split refusals: no row on missing name, ungrouped or unknown key, ambiguous member prefix, or duplicate merge", (t) => {
  const b2 = "bbbb00000001";
  const store = fixture(t, [report(A), report(B), report(b2), report(C), group([D, A, B, b2], "both")]);
  const before = fs.readFileSync(store.file, "utf8");
  for (const [keys, name, error] of [
    [[B], undefined, nameError], [[B], " ", nameError], [[C], "apart", `key ${C} is in no group`],
    [[D], "apart", `no entry for key ${D}`], [["ffff"], "apart", "no entry for key ffff"],
    [["bbbb"], "apart", "no entry for key bbbb"], [["bbb"], "apart", "no entry for key bbb"],
    [[B, B], "merge", "group needs two different entries"],
  ] as const) {
    assert.deepEqual(groupKeys(store, keys, name, "test"), { ok: false, error });
    assert.equal(fs.readFileSync(store.file, "utf8"), before);
  }
  // An exact reported key still leaves even though its prefix matches two keys in this group.
  assert.equal(groupKeys(store, [B], "apart", "test").ok, true);
});

test("a cut-off split append leaves the unsplit group in its previous state", (t) => {
  const store = fixture(t, [report(A), report(B), group([A, B], "old name"), state(A, "done", { pr: 12, label: "round 4" })]);
  const text = fs.readFileSync(store.file, "utf8");
  const before = foldRows(readRows(store.file));
  assert.equal(groupKeys(store, [A], "new name", "test", now).ok, true);
  const rows = readRows(store.file).slice(-3);
  assert.deepEqual(rows.map((r) => r.row), ["state", "state", "group"]);
  for (const tail of [lines(rows.slice(0, 1)), lines(rows.slice(0, 2)), lines(rows).slice(0, -4)]) {
    fs.writeFileSync(store.file, text + tail);
    assert.deepEqual(foldRows(readRows(store.file)), before);
  }
});

test("archive: one old half leaves the split in place, including when that key is reported again", (t) => {
  const history = [group([A, B], "old name"), group([B], "new name")];
  const store = fixture(t, [report(A), report(B), ...history, state(B, "done")]);
  assert.deepEqual(expireLocked(store, now, Infinity), { expired: 0, archived: 2 });
  assert.deepEqual(readRows(store.file), [report(A), ...history]);
  assert.deepEqual(foldRows(readRows(store.file)).map(view), [[A, [A], "old name", "open", null, 1]]);
  fs.appendFileSync(store.file, lines([report(B, "again", "new", new Date(now).toISOString())]));
  assert.deepEqual(foldRows(readRows(store.file)).map(view), [[A, [A], "old name", "open", null, 1], [B, [B], "new name", "open", null, 1]]);
});

test("archive: all rows of a split family move together once both halves are old", (t) => {
  const rows = [report(A), report(B), group([A, B], "old name"), group([B], "new name"), state(A, "done"), state(B, "done")];
  const store = fixture(t, rows);
  assert.deepEqual(expireLocked(store, now, Infinity), { expired: 0, archived: rows.length });
  assert.deepEqual(readRows(store.file), []);
  assert.deepEqual(readRows(store.archive), rows);
});

test("archive: a split row with no merges forms its own family", (t) => {
  const solo = group([A], "solo");
  const store = fixture(t, [solo, report(A), state(A, "done"), group([B], "no report")]);
  assert.deepEqual(expireLocked(store, now, Infinity), { expired: 0, archived: 4 });
  assert.deepEqual(readRows(store.file), []);
  assert.deepEqual(readRows(store.archive), [solo, report(A), state(A, "done"), group([B], "no report")]);
  const orphan = fixture(t, [solo]);
  assert.deepEqual(expireLocked(orphan, now, Infinity), { expired: 0, archived: 1 });
  assert.deepEqual(readRows(orphan.file), []);
});

test("archive: a transitive merge and split chain preserves the surviving entries whichever one ages out", (t) => {
  const history = [group([A, B], "first"), group([A, C]), group([B], "apart"), group([D, B], "joined"), group([A], "head apart"), group([B], "apart again")];
  const reports = [report(A), report(B), report(C), report(D)];
  for (const old of [A, B, C, D]) {
    const store = fixture(t, [...reports, ...history, state(old, "done")]);
    const before = foldRows(readRows(store.file));
    assert.deepEqual(before.map((e) => [e.key, e.keys]), [[A, [A]], [B, [B]], [C, [C]], [D, [D]]]);
    assert.deepEqual(expireLocked(store, now, Infinity), { expired: 0, archived: 2 });
    const kept = readRows(store.file);
    assert.deepEqual(kept.filter((r) => r.row === "group"), history);
    assert.deepEqual(foldRows(kept), before.filter((e) => e.key !== old));
  }
});

test("archive: a family without a split moves the same rows as the base", (t) => {
  const rows = [report(A), report(B), group([A, B], "old name"), state(A, "done")];
  const store = fixture(t, [...rows, report(C)]);
  assert.deepEqual(expireLocked(store, now, Infinity), { expired: 0, archived: rows.length });
  assert.deepEqual(readRows(store.file), [report(C)]);
  assert.deepEqual(readRows(store.archive), rows);
});

test("findEntry accepts a unique prefix of an unreported head", () => {
  const entries = foldRows([report(B), group([A, B], "both"), report("aaaa00000001")]);
  assert.equal(findEntry(entries, "aaaa"), null, "the absent head also makes a prefix ambiguous");
  assert.equal(findEntry(entries, "aaaa0000000"), null);
  assert.equal(findEntry(entries, A)?.key, A);
  assert.equal(findEntry(entries.slice(0, 1), "aaa"), null);
  assert.deepEqual(findEntry(entries.slice(0, 1), "aaaa")?.keys, [B]);
});

test("archive: state rows for unreported keys in a split family move with their entry", (t) => {
  const history = [group([A, B]), group([C, D]), group([C], "apart"), group([A, D])];
  const rows = [...history, report(B), state(D, "done"), state(A, "done")];
  const store = fixture(t, rows);
  assert.deepEqual(foldRows(readRows(store.file)).map((e) => [e.key, e.state]), [[A, "done"]]);
  assert.deepEqual(expireLocked(store, now, Infinity), { expired: 0, archived: rows.length });
  assert.deepEqual(readRows(store.file), []);
  assert.deepEqual(readRows(store.archive), rows);
});

test("archive full cycle: an unreported head works by prefix and its state rows move before the family does", (t) => {
  const history = [group([A, B, C], "old name"), group([C], "new name")];
  const store = fixture(t, [report(A), report(B), report(C), ...history, state(A, "done")]);
  expireLocked(store, now, Infinity);
  assert.deepEqual(foldRows(readRows(store.file)).map((e) => e.key), [C]);
  fs.appendFileSync(store.file, lines([report(B, "again", "new", later)]));
  const prefix = A.slice(0, 4);
  const entries = foldRows(readRows(store.file));
  assert.deepEqual(findEntry(entries, prefix)?.keys, [B]);
  assert.deepEqual(setState(store, prefix, { state: "done" }, "test", Date.parse(later)), { ok: true, key: A, state: "done" });
  expireLocked(store, now, Infinity);
  assert.deepEqual(readRows(store.file), [report(C), ...history]);
  assert.ok(readRows(store.archive).some((r) => r.row === "state" && r.key === A && r.ts === later));
  assert.equal(setState(store, C, { state: "done" }, "test", Date.parse(later)).ok, true);
  expireLocked(store, now, Infinity);
  assert.deepEqual(readRows(store.file), []);
  assert.deepEqual(readRows(store.archive).filter((r) => r.row === "group"), history);
});

test("old rows: synthetic merge chains and states fold to the fixed base entries", () => {
  const rows = [report(B, "b1", "s1"), report(A, "a1", "s1"), state(A, "done", { pr: 3 }), group([A, B], "early name"),
    report(C, "c1", "s2", later), group([C, A]), state(B, "planned", { label: "round 5" }), report(D, "d1", "s3", later),
    group([C, D], "later name"), state(C, "dropped", { reason: "noise", ts: later }), report("eeee", "e1", "s1", later), group([D, C])];
  // Expected list from e0ac79f4, including first-report order rather than merge order.
  assert.deepEqual(foldRows(rows), [
    { key: C, keys: [B, A, C, D], name: "later name", kind: "rule", subject: `fault ${D}`, what: "synthetic report", effect: "note", suggest: null,
      state: "dropped", label: null, pr: null, reason: "noise", stateTs: later, count: 3, first: ts, last: later, ids: ["b1", "a1", "c1", "d1"] },
    { key: "eeee", keys: ["eeee"], name: null, kind: "rule", subject: "fault eeee", what: "synthetic report", effect: "note", suggest: null,
      state: "open", label: null, pr: null, reason: null, stateTs: null, count: 1, first: later, last: later, ids: ["e1"] },
  ]);
});

test("an older reader sees one group with the new name and unchanged state after a split", (t) => {
  const store = fixture(t, [report(A), report(B), group([A, B], "old name"), state(A, "planned", { label: "round 6" })]);
  assert.equal(groupKeys(store, [A], "new name", "test").ok, true);
  const rows = readRows(store.file);
  // Projected e0ac79f4 fold for this fixture: union aliases first, apply the last state in file order, then give the final group the last name.
  const alias = new Map<string, string>();
  const canon = (k: string) => alias.get(k) ?? k;
  const groups = rows.filter((r) => r.row === "group");
  for (const r of groups) {
    const keys = r.keys as string[];
    if (keys.length < 2) continue;
    const target = canon(keys[0]);
    for (const k of keys) {
      const old = canon(k);
      if (old === target) continue;
      for (const [m, c] of alias) if (c === old) alias.set(m, target);
      alias.set(old, target);
    }
    for (const k of keys) alias.set(k, target);
    alias.set(target, target);
  }
  const oldKeys = new Set(rows.filter((r) => r.row === "report").map((r) => canon(r.key as string)));
  assert.deepEqual([...oldKeys], [A]);
  const lastState = rows.findLast((r) => r.row === "state" && canon(r.key as string) === A);
  const lastName = groups.findLast((r) => r.name && canon((r.keys as string[])[0]) === A)?.name;
  assert.deepEqual([lastName, lastState?.state, lastState?.label, lastState?.ts], ["new name", "planned", "round 6", ts]);
  assert.equal(foldRows(rows).length, 2);
});
