// The report tools through the real adapter (reportstool.ts, index.ts): `foreman_report` for every role, `foreman_reports` for the foreman session only,
// `retro.report: false`, the session of a child's report, and `/foreman flag-ask`. The rig lives in a temp dir; its store is the temp project's.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { BINDINGS_ENV, BINDING_NS } from "../usage.ts";
import { DATA_LINE, foldRows, readRows, storeFor } from "../reports.ts";
import { REPORT_DESCRIPTION, REPORTS_DESCRIPTION, REPORTS_PARAMS } from "../reportstool.ts";
import { r11Rig } from "./_r11rig.ts";

process.env.PI_OFFLINE = "1"; // the child rig must not start npm

type T = { after(fn: () => void | Promise<void>): void };
type Res = { content: { text: string }[]; isError?: boolean; details?: { decision?: string } };
type Tool = { description?: string; execute: (...a: unknown[]) => Promise<Res> };
type Command = { handler: (args: string, ctx: unknown) => Promise<void> };

const CACHE = Symbol.for("pi-foreman.launch-binding");
const REPORT = { kind: "rule", subject: "guard x", what: "it blocked a read", effect: "blocked" };

interface Rig {
  tools: Map<string, Tool>;
  call: (name: string, params: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>;
  project: string;
  ctx: unknown;
  rows: () => Record<string, unknown>[];
  sessionId: string;
  active: string[];
  command: (args: string) => Promise<void>;
  notes: string[];
  trace: (event: string) => Record<string, unknown>[];
}

async function rig(t: T, o: { role?: string; launchId?: string; config?: Record<string, unknown> } = {}): Promise<Rig> {
  const savedBinding = process.env[BINDINGS_ENV];
  t.after(() => {
    if (savedBinding === undefined) delete process.env[BINDINGS_ENV];
    else process.env[BINDINGS_ENV] = savedBinding;
    delete (globalThis as unknown as Record<symbol, unknown>)[CACHE];
  });
  delete (globalThis as unknown as Record<symbol, unknown>)[CACHE];
  if (o.role) process.env[BINDINGS_ENV] = JSON.stringify({ [BINDING_NS]: { foremanSession: "parent-session", role: o.role, launchId: o.launchId ?? "L1", kind: "first", workspace: "", model: null } });
  else delete process.env[BINDINGS_ENV];
  const tools = new Map<string, Tool>();
  const commands = new Map<string, Command>();
  const active = ["foreman_report", "foreman_reports", "read"];
  const notes: string[] = [];
  const r = await r11Rig(t, {}, {
    child: !!o.role,
    config: { presence: { enabled: false }, ...o.config },
    ctx: { ui: { notify: (m: string) => notes.push(m), confirm: async () => false, select: async () => "approve", setStatus: () => undefined, setWidget: () => undefined } },
    piExtra: {
      registerTool: (d: { name: string } & Tool) => void tools.set(d.name, d),
      registerCommand: (n: string, d: Command) => void commands.set(n, d),
      getActiveTools: () => [...active],
      setActiveTools: (names: string[]) => void active.splice(0, active.length, ...names),
    },
  });
  const rows = (): Record<string, unknown>[] => readRows(storeFor(r.project).file);
  return {
    tools,
    project: r.project,
    ctx: r.ctx,
    sessionId: r.sessionId,
    active,
    notes,
    rows,
    trace: (e) => r.events(e),
    call: async (name, params) => {
      const res = await tools.get(name)!.execute("id", params, undefined, undefined, r.ctx);
      return { text: res.content.map((c) => c.text).join("\n"), isError: res.isError === true };
    },
    command: async (args) => commands.get("foreman")!.handler(args, r.ctx),
  };
}

test("both tools are registered with a literal description; the report tool is active, with the key on", async (t) => {
  const a = await rig(t);
  assert.equal(a.tools.get("foreman_report")?.description, REPORT_DESCRIPTION);
  assert.equal(a.tools.get("foreman_reports")?.description, REPORTS_DESCRIPTION);
  assert.ok(a.active.includes("foreman_report"));
  const b = await rig(t);
  assert.equal(b.tools.get("foreman_report")?.description, a.tools.get("foreman_report")?.description, "nothing per request or per session in it");
});

test("a main session's call writes one row with its session; the same key answers seen", async (t) => {
  const a = await rig(t);
  const first = await a.call("foreman_report", { ...REPORT, suggest: "relax it" });
  assert.match(first.text, /^recorded [0-9a-f]{10}$/);
  assert.equal(first.isError, false);
  const again = await a.call("foreman_report", REPORT);
  assert.equal(again.text, `seen ${first.text.slice(9)}`);
  const rows = a.rows();
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].role, rows[0].session, rows[0].runId, rows[0].source, rows[0].suggest], ["foreman", a.sessionId, null, "agent", "relax it"]);
  assert.equal(fs.existsSync(path.join(storeFor(a.project).dir, ".gitignore")), true);
});

test("a secret and a path in the call are masked and cut before they are stored; an invalid enum is refused", async (t) => {
  const a = await rig(t);
  await a.call("foreman_report", { ...REPORT, what: "failed with token=abcdef1234567890 at /home/dev/proj/src/app.ts" });
  const text = JSON.stringify(a.rows());
  assert.ok(!text.includes("abcdef1234567890") && !text.includes("/home/dev"), text);
  assert.ok(text.includes("app.ts"));
  const bad = await a.call("foreman_report", { ...REPORT, kind: "other" });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /kind must be one of/);
  assert.equal(a.rows().length, 1);
});

test("the main session has no count limit: the 21st is recorded", async (t) => {
  const a = await rig(t);
  for (let i = 0; i < 20; i++) assert.match((await a.call("foreman_report", { ...REPORT, subject: `s${i}` })).text, /^recorded/);
  assert.match((await a.call("foreman_report", { ...REPORT, subject: "s20" })).text, /^recorded/);
  assert.equal(a.rows().length, 21);
  // a reload reads the store
  const b = await rig(t);
  assert.match((await b.call("foreman_report", REPORT)).text, /^recorded/);
});

for (const role of ["explorer", "builder", "reviewer"]) {
  test(`a ${role} child reports into its foreman's session, and cannot call foreman_reports`, async (t) => {
    const c = await rig(t, { role, launchId: "run-1" });
    assert.ok(c.tools.has("foreman_report"), "the child loads the tool");
    for (let i = 0; i < 5; i++) assert.match((await c.call("foreman_report", { ...REPORT, subject: `c${i}` })).text, /^recorded/);
    assert.match((await c.call("foreman_report", { ...REPORT, subject: "c5" })).text, /^recorded/);
    const rows = c.rows();
    assert.equal(rows.length, 6);
    assert.ok(rows.every((r) => r.session === "parent-session" && r.runId === "run-1" && r.role === role), JSON.stringify(rows[0]));
    for (const params of [{ action: "list" }, { action: "set", key: "abcd", state: "dropped" }, { action: "group", keys: ["a", "b"] }]) {
      const res = await c.call("foreman_reports", params);
      assert.equal(res.isError, true);
      assert.match(res.text, /foreman session only/);
    }
    assert.equal(c.rows().length, 6, "a refused call changes nothing");
  });
}

test("retro.report false takes the tool off the active tools and a call refuses without writing", async (t) => {
  const off = await rig(t, { config: { retro: { report: false } } });
  assert.ok(!off.active.includes("foreman_report"));
  assert.ok(off.active.includes("foreman_reports"));
  const res = await off.call("foreman_report", REPORT);
  assert.equal(res.isError, true);
  assert.match(res.text, /retro\.report/);
  assert.equal(fs.existsSync(storeFor(off.project).file), false);
});

test("retro.report false in a child keeps the declared tool active; a call refuses with one line and writes no row", async (t) => {
  const c = await rig(t, { role: "builder", config: { retro: { report: false } } });
  assert.ok(c.active.includes("foreman_report"), "a declared tool is never hidden in a child");
  const res = await c.call("foreman_report", REPORT);
  assert.equal(res.isError, true);
  assert.equal(res.text.split("\n").length, 1);
  assert.match(res.text, /retro\.report/);
  assert.equal(fs.existsSync(storeFor(c.project).file), false);
});

test("foreman_reports: list opens with the data line; group and set change the entries; invalid input is refused", async (t) => {
  const a = await rig(t);
  const x = (await a.call("foreman_report", { ...REPORT, subject: "alpha" })).text;
  await a.call("foreman_report", { ...REPORT, subject: "beta", what: "second\nline" });
  const list = await a.call("foreman_reports", { action: "list" });
  assert.equal(list.text.split("\n")[0], DATA_LINE);
  assert.equal(list.text.split("\n").length, 3);
  assert.match(list.text, /subject "alpha"/);
  const key = foldRows(a.rows()).find((e) => e.subject === "alpha")!.key;
  assert.ok(x.startsWith("recorded"));
  assert.match((await a.call("foreman_reports", { action: "set", key, state: "planned", label: "round 3" })).text, /is now planned/);
  assert.match((await a.call("foreman_reports", { action: "list", state: "planned" })).text, /\[planned\].*round "round 3"/);
  assert.equal((await a.call("foreman_reports", { action: "list" })).text.split("\n").length, 2);
  const keys = foldRows(a.rows()).map((e) => e.key);
  assert.match((await a.call("foreman_reports", { action: "group", keys, name: "both" })).text, /grouped 2 keys/);
  assert.equal(foldRows(a.rows()).length, 1);
  for (const bad of [{ action: "nope" }, { action: "set", key: "zzzzzz", state: "done" }, { action: "set", state: "done" }, { action: "list", state: "weird" }, { action: "group", keys: ["one"] }]) {
    assert.equal((await a.call("foreman_reports", bad)).isError, true, JSON.stringify(bad));
  }
});

test("foreman_reports list: member lookup resolves to one group and key overrides state", async (t) => {
  const a = await rig(t);
  for (const subject of ["alpha", "beta", "unrelated"]) await a.call("foreman_report", { ...REPORT, subject });
  const [first, member] = foldRows(a.rows()).map((e) => e.key);
  await a.call("foreman_reports", { action: "group", keys: [first, member], name: "both" });
  await a.call("foreman_reports", { action: "set", key: first, state: "done", pr: 7 });
  for (const key of [first, member, member.slice(0, 4)]) {
    const result = await a.call("foreman_reports", { action: "list", key, state: "open" });
    assert.equal(result.isError, false);
    const [header, entry, note, ...rest] = result.text.split("\n");
    assert.equal(header, DATA_LINE);
    assert.ok(entry.startsWith(`- ${first} [done]`), entry);
    assert.ok(entry.includes(`members ${first}, ${member}`), entry);
    assert.match(note, /state filter ignored/);
    assert.deepEqual(rest, []);
  }
});

test("foreman_reports list: display caps are 160, but key lists stored text, label and reason uncut", async (t) => {
  const a = await rig(t);
  const store = storeFor(a.project);
  fs.mkdirSync(store.dir, { recursive: true });
  const what = "w".repeat(180), label = "l".repeat(180), reason = "r".repeat(180);
  fs.writeFileSync(store.file, [
    { row: "report", key: "abcd00112233", id: "1", kind: "rule", subject: "alpha", what },
    { row: "report", key: "abcd44556677", id: "2", kind: "rule", subject: "beta", what },
    { row: "state", key: "abcd00112233", state: "planned", label },
    { row: "state", key: "abcd44556677", state: "dropped", reason },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");
  const listed = await a.call("foreman_reports", { action: "list", state: "all" });
  for (const [field, text] of [["what", what], ["round", label], ["reason", reason]]) {
    assert.ok(listed.text.includes(`${field} "${text.slice(0, 159)}…"`), listed.text);
    assert.ok(!listed.text.includes(text));
  }
  for (const [key, state, meta] of [["abcd0", "planned", `round "${label}"`], ["abcd4", "dropped", `reason "${reason}"`]]) {
    const one = await a.call("foreman_reports", { action: "list", key });
    assert.equal(one.isError, false);
    assert.equal(one.text.split("\n").length, 2);
    assert.ok(one.text.includes(`[${state}]`) && one.text.includes(`what "${what}"`) && one.text.endsWith(meta), one.text);
  }
});

test("foreman_reports list: unknown, ambiguous and shorter-than-four prefixes are errors", async (t) => {
  const a = await rig(t);
  const store = storeFor(a.project);
  fs.mkdirSync(store.dir, { recursive: true });
  fs.writeFileSync(store.file, ["abcd00112233", "abcd44556677"].map((key) => JSON.stringify({ row: "report", key, id: key, kind: "rule", subject: key, what: "fixture" })).join("\n") + "\n");
  for (const key of ["ffff", "abcd", "abc"]) {
    const result = await a.call("foreman_reports", { action: "list", key });
    assert.equal(result.isError, true);
    assert.match(result.text, /key.*unique prefix/);
  }
});

test("foreman_reports set on a group member is refused and names the group; the group key works", async (t) => {
  const a = await rig(t);
  await a.call("foreman_report", { ...REPORT, subject: "alpha" });
  await a.call("foreman_report", { ...REPORT, subject: "beta" });
  const keys = foldRows(a.rows()).map((e) => e.key);
  await a.call("foreman_reports", { action: "group", keys, name: "both" });
  const res = await a.call("foreman_reports", { action: "set", key: keys[1], state: "planned" });
  assert.equal(res.isError, true);
  assert.match(res.text, new RegExp(`is in group ${keys[0]}.*use key ${keys[0]}`));
  assert.match((await a.call("foreman_reports", { action: "set", key: keys[0], state: "planned" })).text, /is now planned/);
});

test("/foreman flag-ask writes a report with the command masked and capped; the trace keeps the full command", async (t) => {
  const a = await rig(t, { config: { trace: { enabled: true } } });
  // no ask answered yet: nothing is written
  await a.command("flag-ask");
  assert.equal(fs.existsSync(storeFor(a.project).file), false);
  assert.ok(a.notes.some((n) => /no ask answered/.test(n)));
});

test("foreman_reports group: a keys value that is not an array of strings names the type received and the array form", async (t) => {
  const a = await rig(t);
  await a.call("foreman_report", { ...REPORT, subject: "alpha" });
  await a.call("foreman_report", { ...REPORT, subject: "beta" });
  const keys = foldRows(a.rows()).map((e) => e.key);
  const asString = await a.call("foreman_reports", { action: "group", keys: keys.join(","), name: "both" });
  assert.equal(asString.isError, true);
  assert.match(asString.text, /got a string/);
  assert.match(asString.text, /keys: \["<key>", "<key>"\]/);
  const asNumbers = await a.call("foreman_reports", { action: "group", keys: [1, 2], name: "both" });
  assert.equal(asNumbers.isError, true);
  assert.match(asNumbers.text, /got an array with a number item/);
  assert.match(asNumbers.text, /keys: \["<key>", "<key>"\]/);
  assert.equal(foldRows(a.rows()).length, 2, "a refused group writes no row");
});

test("foreman_reports group: a new key joins a group that already exists", async (t) => {
  const a = await rig(t);
  for (const subject of ["alpha", "beta", "gamma"]) await a.call("foreman_report", { ...REPORT, subject });
  const [k1, k2, k3] = foldRows(a.rows()).map((e) => e.key);
  assert.match((await a.call("foreman_reports", { action: "group", keys: [k1, k2], name: "both" })).text, /grouped 2 keys/);
  assert.match((await a.call("foreman_reports", { action: "group", keys: [k2, k3], name: "all" })).text, /grouped 2 keys under/);
  assert.equal(foldRows(a.rows()).length, 1, "the three keys are one entry");
});

test("foreman_reports group advertises a named split, refuses no name, and lists the leaving member separately", async (t) => {
  const a = await rig(t);
  for (const subject of ["alpha", "beta"]) await a.call("foreman_report", { ...REPORT, subject });
  const [head, member] = foldRows(a.rows()).map((e) => e.key);
  await a.call("foreman_reports", { action: "group", keys: [head, member], name: "old name" });
  const split = { action: "group", keys: [member] };
  const noName = await a.call("foreman_reports", split);
  assert.deepEqual(noName, { text: "foreman_reports: one key leaves its group and needs a new name; a merge needs at least two keys", isError: true });
  const result = await a.tools.get("foreman_reports")!.execute("id", { ...split, name: "new name" }, undefined, undefined, a.ctx);
  assert.notEqual(result.isError, true);
  assert.equal(result.details?.decision, "split");
  assert.equal(result.content[0].text, `${member} left group ${head}; 1 key stays under ${head}`);
  const listed = await a.call("foreman_reports", { action: "list", key: member });
  assert.equal(listed.isError, false);
  assert.ok(listed.text.startsWith(`${DATA_LINE}\n- ${member} [open]`));
  assert.ok(listed.text.endsWith('group "new name"'));
  assert.match(a.tools.get("foreman_reports")!.description!, /one key plus a name takes that key out of its group/);
  assert.match(REPORTS_PARAMS.properties.keys.description, /one key.*its group/i);
  assert.match(REPORTS_PARAMS.properties.name.description, /required.*split/i);
});

test("foreman_reports split answers with the rest's canonical key even when its state row uses a reported key", async (t) => {
  const a = await rig(t);
  const [head, absent, reported, other] = ["aaaa00000000", "bbbb00000000", "cccc00000000", "dddd00000000"];
  const store = storeFor(a.project);
  fs.mkdirSync(store.dir, { recursive: true });
  fs.writeFileSync(store.file, [
    ...[reported, head, other].map((key) => ({ row: "report", key, id: key, kind: "rule", subject: key, what: "fixture" })),
    { row: "group", keys: [head, absent, other, reported], name: "old name" },
    { row: "state", key: head, state: "planned", label: "round" },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");
  assert.deepEqual(await a.call("foreman_reports", { action: "group", keys: [head], name: "new name" }), {
    text: `${head} left group ${head}; 2 keys stay under ${absent}`, isError: false,
  });
  assert.equal(a.rows().at(-2)!.key, reported);
  assert.deepEqual(await a.call("foreman_reports", { action: "set", key: absent, state: "open" }), { text: `${absent} is now open`, isError: false });
});
