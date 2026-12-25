// permconfig.ts: every top-level key a permissions file does not know (the removed modes, profiles and rule lists, or a typo) is ignored and recorded in `Resolved.ignored`.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { PermStore, userFilePath } from "../permconfig.ts";
import type { PermEnv } from "../permconfig.ts";
import { mkTestTmp } from "./_tmpbase.ts";

const root = fs.realpathSync(mkTestTmp("pfc-perm-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
let n = 0;

function store(user?: unknown, project?: unknown, ignored = true, tracked?: unknown): PermStore {
  const base = path.join(root, `w${++n}`);
  const agentDir = path.join(base, "agent");
  const main = path.join(base, "main");
  const wt = path.join(base, "wt");
  for (const d of [path.join(agentDir, "pi-foreman"), path.join(main, ".workflow"), path.join(wt, ".pi")]) fs.mkdirSync(d, { recursive: true });
  if (user !== undefined) fs.writeFileSync(userFilePath(agentDir), JSON.stringify(user));
  if (project !== undefined) fs.writeFileSync(path.join(main, ".workflow", "permissions.json"), JSON.stringify(project));
  if (tracked !== undefined) fs.writeFileSync(path.join(wt, ".pi", "permissions.json"), JSON.stringify(tracked));
  const git: NonNullable<PermEnv["git"]> = {
    worktrees: () => ({ ok: true, out: `worktree ${main}\nHEAD abc\n\nworktree ${wt}\nHEAD abc\n` }),
    tracked: () => ({ ok: false, status: 1 }),
    ignored: () => ignored ? { ok: true, out: "" } : { ok: false, status: 1 },
  };
  return new PermStore({ agentDir, cwd: wt, home: path.join(base, "home"), git });
}

test("missing files: nothing ignored, no notice", () => {
  const s = store();
  const r = s.resolve();
  assert.deepEqual([r.ignored, r.prose.deny, r.protected], [[], [], []]);
  assert.deepEqual(s.drainNotices(), []);
});

test("a leftover mode key is ignored and recorded", () => {
  assert.deepEqual(store({ mode: "allow" }).resolve().ignored, ["user mode"]);
});

test("leftover rule lists and profiles are ignored and recorded, one entry per key; classifier.allow is read as allow sentences", () => {
  const r = store({ allow: ["Bash(ls)"], ask: ["Bash(rm *)"], deny: ["Bash(x)"], classifier: { allow: ["Anything."], deny: ["Never touch prod."] }, profiles: { p: { mode: "ask" } } }).resolve();
  assert.deepEqual([...r.ignored].sort(), ["user allow", "user ask", "user deny", "user profiles"]);
  assert.deepEqual(r.prose.deny.map((e) => e.text), ["Never touch prod."]);
  assert.deepEqual(r.allow.map((e) => [e.id, e.text]), [["A1", "Anything."]]);
});

test("deny sentences and protected entries still apply", () => {
  const r = store({ classifier: { deny: ["Never touch prod."] }, protected: [{ host: "prod-*.example.net" }] }).resolve();
  assert.deepEqual(r.prose.deny.map((e) => e.id), ["D1"]);
  assert.deepEqual(r.protected.map((e) => [e.id, e.kind, e.glob]), [["P1", "host", "prod-*.example.net"]]);
});

test("the permissions profile key of the CLI no longer exists on the resolved shape", () => {
  const r = store({ mode: "deny" }).resolve() as unknown as Record<string, unknown>;
  for (const k of ["mode", "modeSource", "profile", "rules"]) assert.equal(k in r, false, k);
});

const KNOWN = { protected: [{ host: "prod-*.example.net" }], additionalDirectories: ["/srv/data"], classifier: { allow: ["Anything."], deny: ["Never touch prod."] }, floors: { noteTools: ["note"] }, workFolders: [] };

test("a file with only known keys reports nothing, in all three file kinds", () => {
  assert.deepEqual(store(KNOWN, KNOWN, true, KNOWN).resolve().ignored, []);
});

test("a stale deny list, a typo and an empty value are named in all three file kinds", () => {
  const file = { ...KNOWN, deny: ["Bash(x)"], protcted: [], mode: null };
  assert.deepEqual(store(file, file, true, file).resolve().ignored, ["user", "project", "tracked"].flatMap((k) => [`${k} deny`, `${k} protcted`, `${k} mode`]));
});

test("a long unknown key is cut in the record", () => {
  assert.deepEqual(store({ ["k".repeat(500)]: 1 }).resolve().ignored, [`user ${"k".repeat(60)}...`]);
});

test("an unknown key changes no trust: a tracked file and a distrusted project file still widen nothing, and their deny sentences apply", () => {
  const r = store(undefined, { ...KNOWN, deny: ["Bash(x)"] }, false, { ...KNOWN, deny: ["Bash(x)"] }).resolve();
  assert.deepEqual(r.ignored, ["project deny", "tracked deny"]);
  assert.deepEqual([r.protected, r.allow, r.additionalDirectories], [[], [], []]);
  assert.deepEqual(r.prose.deny.map((e) => [e.text, e.source]), [["Never touch prod.", "project"], ["Never touch prod.", "tracked"]]);
});
