// A session that `foreman update-check --packages --hand-over` starts works in `<agentDir>/pi-foreman/updates/<name>`: the ledger it writes there is its
// own and binds. Every other path below `<agentDir>/pi-foreman` stays closed to ledger binding, for that session and for every other one.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { boundLedger } from "../marker.ts";
import { ledgerClosedRoots, ownedRoots } from "../owned.ts";
import { updateDirName, updatesDir } from "../pkgupdates.ts";
import { resolvePython } from "../python.ts";
import { defaultSpawner } from "../spawn.ts";
import { r11Rig } from "./_r11rig.ts";

const py = await resolvePython({ envPath: process.env.PI_FOREMAN_PYTHON, platform: process.platform, spawner: defaultSpawner });
const skip = !py.ok ? "no Python >= 3.13" : false;
const NAME = updateDirName("pkg-a", new Date(0));
const LEDGER = "# x\n\nTier: standard\n\n- [ ] 1. work\n";

type Res = { content: { text: string }[]; isError?: boolean };

/** A session whose cwd is `cwdOf(<agentDir>)`; no value: the rig's project folder. */
async function session(t: Parameters<typeof r11Rig>[0], cwdOf?: (agentDir: string) => string, git?: "real") {
  const tools = new Map<string, { execute: (...a: unknown[]) => Promise<Res> }>();
  // the rig makes its agent dir and then reads `cwd` once, before the session starts
  const ctx = {
    get cwd() {
      const cwd = cwdOf!(process.env.PI_CODING_AGENT_DIR!);
      fs.mkdirSync(cwd, { recursive: true });
      return cwd;
    },
  };
  const a = await r11Rig(t, { ledgerHelper: "tool" }, { ...(cwdOf ? { ctx } : {}), git, piExtra: { registerTool: (d: { name: string; execute: never }) => void tools.set(d.name, d as never) } });
  return {
    a,
    cwd: a.ctx.cwd,
    bound: () => boundLedger(path.join(a.agentDir, "pi-foreman", "state"), a.sessionId),
    async ledger(params: Record<string, unknown>) {
      const r = await tools.get("foreman_ledger")!.execute("id", params, undefined, undefined, a.ctx);
      return { text: r.content.map((c) => c.text).join("\n"), isError: r.isError === true };
    },
    /** A `write` of a ledger in `<dir>/.workflow`. */
    async write(dir: string) {
      const file = path.join(dir, ".workflow", "LEDGER-x.md");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const blocked = await a.toolDoing("write", { path: file, content: LEDGER }, () => fs.writeFileSync(file, LEDGER));
      return { file, blocked };
    },
  };
}
const updateFolder = (agentDir: string) => path.join(updatesDir(agentDir), NAME);
const real = (file: string) => fs.realpathSync.native(file);

test("a ledger written in the session's update folder is bound, and foreman_ledger reads it", { skip }, async (t) => {
  const s = await session(t, updateFolder);
  const { file, blocked } = await s.write(s.cwd);
  assert.equal(blocked, undefined);
  assert.equal(s.bound(), real(file));
  const status = await s.ledger({ action: "status" });
  assert.equal(status.isError, false, status.text);
  assert.match(status.text, /\b1\b/);
});

test("a ledger write without a Tier header in the update folder is refused, as in any workspace", { skip }, async (t) => {
  const s = await session(t, updateFolder);
  const res = await s.a.call("write", { path: path.join(s.cwd, ".workflow", "LEDGER-x.md"), content: "# x\n" });
  assert.equal(res?.block, true);
  assert.match(res?.reason ?? "", /Tier/);
});

test("foreman_ledger init creates and binds a ledger in the update folder", { skip }, async (t) => {
  const s = await session(t, updateFolder);
  const r = await s.ledger({ action: "init", topic: "x", texts: ["work"] });
  assert.equal(r.isError, false, r.text);
  assert.equal(s.bound(), real(path.join(s.cwd, ".workflow", "LEDGER-x.md")));
});

test("an edit of an unbound ledger in the update folder binds it", { skip }, async (t) => {
  const s = await session(t, updateFolder);
  const file = path.join(s.cwd, ".workflow", "LEDGER-x.md");
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, LEDGER);
  await s.a.toolDoing("edit", { path: file }, () => fs.appendFileSync(file, "- [ ] 2. more\n"));
  assert.equal(s.bound(), real(file));
});

test("the update session binds no ledger elsewhere below <agentDir>/pi-foreman", { skip }, async (t) => {
  const s = await session(t, updateFolder);
  const state = path.join(s.a.agentDir, "pi-foreman");
  const others = [path.join(updatesDir(s.a.agentDir), `${NAME}-2`), state, path.join(state, "handoffs", "round"), updatesDir(s.a.agentDir)];
  for (const dir of others) {
    await s.write(dir);
    assert.equal(s.bound(), null, dir);
  }
  assert.equal(s.a.events("guard").filter((r) => r.guard === "ledger_bind" && r.reason === "outside_workspace").length, others.length);
  // a link in the own folder that leads to a closed one
  fs.symlinkSync(path.join(state, ".workflow"), path.join(s.cwd, ".workflow"), "junction");
  await s.write(s.cwd);
  assert.equal(s.bound(), null, "through a link");
});

test("a session with another workspace binds no ledger in an update folder", { skip }, async (t) => {
  const s = await session(t);
  await s.write(updateFolder(s.a.agentDir));
  assert.equal(s.bound(), null);
});

for (const [what, cwdOf] of [
  ["below an update folder", (d: string) => path.join(updateFolder(d), "sub")],
  ["the updates folder itself", updatesDir],
  ["<agentDir>/pi-foreman", (d: string) => path.join(d, "pi-foreman")],
] as const)
  test(`a workspace root that is ${what} gets no exemption`, { skip }, async (t) => {
    const s = await session(t, cwdOf);
    await s.write(s.cwd);
    assert.equal(s.bound(), null);
    const r = await s.ledger({ action: "init", topic: "y" });
    assert.equal(r.isError, true, r.text);
    assert.equal(s.bound(), null);
  });

test("an update folder inside a git repository gets no exemption: the workspace root lies above it", { skip }, async (t) => {
  const s = await session(t, (d) => {
    fs.mkdirSync(path.join(d, ".git"), { recursive: true });
    fs.writeFileSync(path.join(d, ".git", "HEAD"), "ref: refs/heads/main\n");
    return updateFolder(d);
  }, "real");
  await s.write(s.cwd);
  assert.equal(s.bound(), null);
});

// ------------------------------------------------------------------ the pure helper, on both path forms

const FORMS: { platform: string; agent: string; other: string; links: Record<string, string>; spelled: string; upper: string; folds: boolean }[] = [
  { platform: "linux", agent: "/h/agent", other: "/w/repo", links: { "/link": "/h" }, spelled: "/link/agent", upper: "/h/AGENT", folds: false },
  { platform: "darwin", agent: "/private/var/agent", other: "/w/repo", links: { "/var": "/private/var" }, spelled: "/var/agent", upper: "/private/var/AGENT", folds: true },
  { platform: "win32", agent: "C:\\Users\\someone\\agent", other: "D:\\repo", links: { "C:\\Users\\SOMEON~1": "C:\\Users\\someone" }, spelled: "C:/Users/SOMEON~1/agent", upper: "c:\\users\\SOMEONE\\AGENT", folds: true },
];

for (const f of FORMS)
  // the roots are joined with the host's separator, so a Windows host cannot stand in for POSIX
  test(`ledgerClosedRoots on ${f.platform}`, { skip: process.platform === "win32" && f.platform !== "win32" ? "POSIX paths" : false }, () => {
    const x = f.platform === "win32" ? path.win32 : path.posix;
    /** `open`: the state root does not count; every other root always does. */
    const open = (workspaceRoot: string, file: string, agentDir = f.agent, links: Record<string, string> = f.links): boolean => {
      const owned = ownedRoots({ agentDir, workspaceRoot, tmpRoot: "/t", npmRoot: "/n" });
      const all = [...owned.readWrite, ...owned.readOnly];
      const state = owned.readOnly[0]!;
      const closed = ledgerClosedRoots(owned, {
        agentDir, workspaceRoot, file, platform: f.platform,
        real: (p) => links[p] ?? (Object.keys(links).some((l) => p.startsWith(l + x.sep)) ? null : p),
      });
      assert.deepEqual(closed.filter((r) => r !== state), all.filter((r) => r !== state));
      return !closed.includes(state);
    };
    const updates = (agent: string) => x.join(agent, "pi-foreman", "updates");
    const own = x.join(updates(f.agent), "a");
    const file = (dir: string) => x.join(dir, ".workflow", "LEDGER-x.md");

    assert.ok(open(own, file(own)));
    // spelled through a link or a short name, on either side
    const spelled = x.join(updates(f.spelled), "a");
    assert.ok(open(spelled, file(spelled)));
    assert.ok(open(spelled, file(own)));
    assert.ok(open(own, file(spelled), f.spelled));
    // names fold where the platform folds them
    assert.equal(open(x.join(updates(f.upper), "A"), file(own)), f.folds);

    for (const dir of [x.join(updates(f.agent), "b"), x.join(updates(f.agent), "ab"), updates(f.agent), x.join(f.agent, "pi-foreman"), x.join(f.agent, "pi-foreman", "handoffs", "a"), f.other]) assert.ok(!open(own, file(dir)), `file in ${dir}`);
    for (const ws of [x.join(own, "sub"), updates(f.agent), x.join(f.agent, "pi-foreman"), f.agent, x.join(f.agent, "pi-foreman", "handoffs", "a"), x.join(f.other, "updates", "a"), f.other]) assert.ok(!open(ws, file(ws)), `workspace ${ws}`);
    // the folder or its .workflow is a link to a closed place
    const state = x.join(f.agent, "pi-foreman", "state");
    assert.ok(!open(own, file(own), f.agent, { [own]: state }));
    assert.ok(!open(own, file(own), f.agent, { [x.join(own, ".workflow")]: state }));
  });
