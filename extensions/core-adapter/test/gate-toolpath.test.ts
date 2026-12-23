// Compare the guard's Pi 1.11 path spellings against Pi's helpers, then check the gate verdicts and the self-ruling refusal.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { baseFloorEnv, gateEvaluate } from "../gate.ts";
import type { GateResult } from "../gate.ts";
import type { GateRoots } from "../pathrules.ts";
import { tmpRoots } from "../pathrules.ts";
import { toolPath, toolPathCandidates } from "../pathnorm.ts";
import { mkTestTmp } from "./_tmpbase.ts";
import { r11Rig } from "./_r11rig.ts";
import { readCandidates, resolveToCwd } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/path-utils.js";

const platform = process.platform;
const base = fs.realpathSync(mkTestTmp("pf-toolpath-"));
const wt = path.join(base, "wt");
const scr = path.join(base, "tmp", "pi-foreman-scratch", "mine");
const HOME = path.join(base, "home");
const handoff = path.join(HOME, "handoffs", "h1");
const outside = path.join(base, "outside");
const agentDir = path.join(HOME, ".pi", "agent");
for (const d of [path.join(wt, "src"), scr, handoff, outside, agentDir]) fs.mkdirSync(d, { recursive: true });
after(() => fs.rmSync(base, { recursive: true, force: true }));

const NBSP = String.fromCodePoint(0xa0);
const url = (p: string): string => pathToFileURL(p).href;
const tilde = (p: string): string => `~/${path.relative(HOME, p).split(path.sep).join("/")}`;
const real = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};

const childRoots: GateRoots = { worktree: wt, scratch: [scr], tmp: [], scratchBase: path.join(base, "tmp", "pi-foreman-scratch"), owned: [], install: [], roundFlow: [], handoffs: [], childHandoff: handoff, child: true, role: "builder", tmpAccess: false, agentDir };
const mainRoots: GateRoots = { worktree: wt, scratch: [], tmp: tmpRoots(os.tmpdir(), platform, real), owned: [], install: [], roundFlow: [], handoffs: [], child: false, role: "foreman", tmpAccess: true, agentDir };
const verdictOf = (r: GateResult): string => (r === undefined ? "none" : "block" in r ? `block:${r.rule}` : "allow" in r ? `allow:${r.rule}` : `ask:${r.rule}`);
const env = (child: boolean) => baseFloorEnv(wt, { child, home: HOME, agentDir, platform });
function gate(tool: string, input: Record<string, unknown>, o: { child?: boolean; } = {}): string {
  const child = o.child ?? false;
  return verdictOf(
    gateEvaluate(tool, input, wt, {
      env: () => env(child),
      roots: () => (child ? childRoots : mainRoots),
    }).result,
  );
}
const w = (p: string, o?: { child?: boolean; }): string => gate("write", { path: p, content: "x" }, o);

// ------------------------------------------------------------------ toolPath against Pi's function

test("toolPath gives what Pi's resolveToCwd gives, and null where Pi's function throws", () => {
  const table = [
    "a/b.txt", "./x", "../x", "x/../y", path.join(outside, "x"), "~", "~/x", "~user/x", "@x", "@/tmp/x", "@~/x", "@@x", "@", "", ".",
    url(path.join(outside, "x")), `@${url(path.join(outside, "x"))}`, `file://${outside}/a%20b`, `a${NBSP}b/c`, `${outside}/a${NBSP}b`, `@${NBSP}x`, `~${NBSP}/x`,
    "file://host/x", "file:///x", "file://", "file:relative", "FILE:///x",
  ];
  for (const raw of table) {
    let pi: string | null;
    try {
      pi = resolveToCwd(raw, wt);
    } catch {
      pi = null;
    }
    // Pi reads `~` through os.homedir(): the same home for both
    const mine = toolPath(raw, wt, os.homedir(), platform);
    assert.equal(mine, pi, JSON.stringify(raw));
  }
});

test("toolPath fails closed: a malformed file:// link is null, a plain path is not", () => {
  const throws = (raw: string): boolean => {
    try {
      resolveToCwd(raw, wt);
      return false;
    } catch {
      return true;
    }
  };
  const bad = ["file://host/x", "file:///x"].find(throws);
  assert.ok(bad, "one of the spellings makes Pi's function throw on this platform");
  assert.equal(toolPath(bad as string, wt, HOME, platform), null);
  assert.notEqual(toolPath("file:///", wt, HOME, platform) === null && !throws("file:///"), true);
  assert.equal(w(bad as string), "block:tool-path-unreadable");
  assert.equal(w(path.join(wt, "src", "a.ts")), "allow:path-write-worktree");
});

test("toolPath keeps leading @ and Unicode spaces; a bare tilde or file URL still expands", () => {
  assert.equal(toolPath(`@${tilde(path.join(HOME, "x"))}`, wt, HOME, platform), path.join(wt, "@~", "x"));
  assert.equal(toolPath("@@x", wt, HOME, platform), path.join(wt, "@@x"));
  assert.equal(toolPath(`${NBSP}x`, wt, HOME, platform), path.join(wt, `${NBSP}x`));
  assert.equal(toolPath("~user/x", wt, HOME, platform), path.join(wt, "~user", "x"));
  assert.equal(toolPath("x", `file://${url(wt).slice(7)}`, HOME, platform), path.join(wt, "x"));
});

test("toolPathCandidates mirrors Pi's ordered, deduplicated spellings without touching cwd", () => {
  const cwd = path.join(wt, `caf\u00e9${NBSP}notes`);
  const raw = `@caf\u00e9 d'\u00e9cran${NBSP}PM.md`;
  for (const spelling of [raw, `~/${raw}`, url(path.join(wt, `${raw} #%.txt`)), "ordinary.txt", "a/../ordinary.txt"]) {
    assert.deepEqual(toolPathCandidates(spelling, cwd, os.homedir(), platform), readCandidates(spelling, cwd).map(({ absolutePath }) => absolutePath), spelling);
  }
  assert.equal(toolPathCandidates("file:///%zz", cwd, HOME, platform), null);
});

test("file tools gate all fallback spellings without requiring the fallback to exist", () => {
  const plain = "meeting notes.md";
  const spaced = `meeting${NBSP}notes.md`;
  const composed = "caf\u00e9.md";
  const nfd = composed.normalize("NFD");
  const protectedPaths = [plain, nfd].map((glob, i) => ({ id: `P${i}`, kind: "path" as const, glob, source: "user" as const }));
  const decide = (toolName: string, raw: string): string => verdictOf(gateEvaluate(toolName, { path: raw }, wt, {
    env: () => env(false), roots: () => mainRoots, protected: protectedPaths,
  }).result);
  assert.equal(decide("edit", plain), "ask:protected:P0");
  assert.equal(decide("edit", url(path.join(wt, spaced))), "ask:protected:P0");
  assert.equal(decide("edit", nfd), "ask:protected:P1");
  assert.equal(decide("edit", composed), "ask:protected:P1");
  assert.equal(decide("edit", "ordinary.md"), "allow:path-write-worktree");
  assert.equal(decide("write", spaced), "allow:path-write-worktree");
});

test("a fallback denial beats the literal edit allow even when the literal entry exists", (t) => {
  const alias = path.join(wt, "shared notes");
  const literalDir = path.join(wt, `shared${NBSP}notes`);
  fs.symlinkSync(outside, alias, "junction");
  fs.mkdirSync(literalDir);
  const literal = path.join(literalDir, "draft.md");
  fs.writeFileSync(literal, "draft\n");
  t.after(() => {
    fs.rmSync(literalDir, { recursive: true });
    fs.unlinkSync(alias);
  });
  assert.equal(w(literal, { child: true }), "allow:path-write-worktree");
  assert.equal(gate("edit", { path: literal }, { child: true }), "block:child-write-outside");
});

test("write judges @x as a literal file in the cwd", () => {
  const protect = (raw: string): string => verdictOf(gateEvaluate("write", { path: raw }, wt, {
    env: () => env(false), roots: () => mainRoots, protected: [{ id: "P1", kind: "path", glob: "x", source: "user" }],
  }).result);
  assert.equal(protect("x"), "ask:protected:P1");
  assert.equal(protect("@x"), "allow:path-write-worktree");
  assert.equal(toolPath("@x", wt, HOME, platform), path.join(wt, "@x"));
});

// ------------------------------------------------------------------ the child fence

test("a child write outside its worktree via ~ or file:// is refused; a literal @ makes the spelling relative", () => {
  const o = path.join(outside, "x");
  assert.equal(w(o, { child: true }), "block:child-write-outside", "plain, the baseline");
  for (const spelled of [url(o), tilde(o), path.join(outside, `a${NBSP}b`), `@${tilde(o).replace(/^~\//, "~/../")}`]) assert.equal(w(spelled, { child: true }), "block:child-write-outside", spelled);
  for (const spelled of ["@src/a.ts", `@${path.join(wt, "src", "a.ts")}`, url(path.join(wt, "src", "a.ts")), path.join(wt, "src", `a${NBSP}b.ts`), `@${o}`, `@${url(o)}`, "@~/x"]) assert.equal(w(spelled, { child: true }), "allow:path-write-worktree", spelled);
});

test("a child can write its handoff result but not its ruling via ~ or file://; @ names a worktree file", () => {
  const res = path.join(handoff, "result.md");
  const rul = path.join(handoff, "ruling.md");
  for (const spelled of [tilde(res), url(res)]) assert.equal(w(spelled, { child: true }), "allow:path-write-handoff", spelled);
  for (const spelled of [rul, tilde(rul), url(rul)]) assert.equal(w(spelled, { child: true }), "block:child-write-outside", spelled);
  for (const spelled of [`@${res}`, `@${tilde(res)}`, `@${rul}`, `@${tilde(rul)}`]) assert.equal(w(spelled, { child: true }), "allow:path-write-worktree", spelled);
});

// ------------------------------------------------------------------ the main session

test("main: file:// reaches the outside path; a leading @ stays inside the worktree", () => {
  const t = path.join(mainRoots.tmp[0], "pf-toolpath-probe", "x");
  const plain = w(t);
  assert.equal(plain, "allow:path-write-tmp", "the tmp class: not the worktree rule the old reading gave");
  assert.equal(w(url(t)), plain);
  const o = path.join(outside, "x");
  assert.equal(w(url(o)), w(o));
  assert.notEqual(w(o), "allow:path-write-worktree");
  for (const spelled of [`@${t}`, `@${url(t)}`, `@${o}`, "@~/x"]) assert.equal(w(spelled), "allow:path-write-worktree", spelled);
  // beside it: inside the worktree stays allowed
  assert.equal(w("@src/a.ts"), w("src/a.ts"));
  assert.equal(w("@src/a.ts"), "allow:path-write-worktree");
});

test("main: @.git and @.pi are distinct from the protected .git and .pi paths", () => {
  assert.notEqual(w(".git/hooks/post-checkout"), "allow:path-write-worktree");
  assert.equal(w("@.git/hooks/post-checkout"), "allow:path-write-worktree");
  assert.match(w(".pi/settings.json"), /^ask:/);
  assert.equal(w("@.pi/settings.json"), "allow:path-write-worktree");
  // beside it: an ordinary file next to them stays allowed
  assert.equal(w("@src/a.ts"), "allow:path-write-worktree");
});

test("main: the Pi agent files and ~/.ssh in ~ and file:// spellings get the verdict of the plain path", () => {
  const auth = path.join(agentDir, "auth.json");
  assert.equal(w(auth), "block:floor-secret-path");
  for (const spelled of [tilde(auth), url(auth)]) assert.equal(w(spelled), w(auth), spelled);
  for (const literal of [`@${tilde(auth)}`, `@${auth}`]) assert.equal(w(literal), "allow:path-write-worktree", literal);
  const key = path.join(HOME, ".ssh", "id_rsa");
  assert.equal(w(key), "block:floor-secret-path");
  // A .ssh component remains protected even in a literal @-prefixed path under the worktree.
  for (const spelled of [tilde(key), `@${tilde(key)}`, url(key), `@${key}`]) assert.equal(w(spelled), "block:floor-secret-path", spelled);
  assert.notEqual(w("@src/a.ts"), "block:floor-secret-path");
});

// ------------------------------------------------------------------ rules

// ------------------------------------------------------------------ the shell keeps its own reading

test("shell words are untouched: @ and file:// are literal names there", () => {
  const sh = (command: string, child = false): string => gate("bash", { command }, { child });
  // the verdicts of the base commit: both are plain names under the cwd, judged as the same names without the prefix
  assert.equal(sh("echo x > @f"), sh("echo x > f"));
  assert.equal(sh("echo x > @f", true), sh("echo x > f", true));
  assert.ok(!sh("echo x > @f", true).startsWith("block:"), "a name inside the worktree, not a refusal");
  assert.equal(sh("cat file://x"), sh("cat x"));
  assert.equal(sh("cat file://x", true), "allow:default-read");
  // beside it: a redirect outside the worktree is still not a default allow
  assert.notEqual(sh(`echo x > ${outside}/f`, true), "allow:default-write-in");
});

// ------------------------------------------------------------------ handoff paths through aliases

test("a .. spelling of the handoff dir resolves lexically; a link is judged on its real path", () => {
  // `..` is resolved by toolPath as Pi resolves it: the same file as the plain spelling
  assert.equal(w(`${handoff}/sub/../result.md`, { child: true }), "allow:path-write-handoff");
  // a link to the handoff dir: the verdicts of today, pinned (the link is not followed by toolPath, the path rules read the real path)
  const link = path.join(base, "handoff-link");
  fs.symlinkSync(handoff, link, "junction");
  assert.equal(w(path.join(link, "ruling.md"), { child: true }), "block:child-write-outside");
  // open: its result.md through the link is refused although it is the allowed file (a false block, not a hole)
  assert.equal(w(path.join(link, "result.md"), { child: true }), "block:child-write-outside");
  // toolPath alone is the literal spelling; read-like tools also try the fallback candidates.
  assert.equal(toolPath("café.txt", wt, HOME, platform), path.join(wt, "café.txt"));
});

// ------------------------------------------------------------------ the ruling refusal at its call site

test("a parent-ruling path spelled with ~ or file:// is refused like the plain one; a literal @ path is not a ruling", async (t) => {
  const prev = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  // inTmp: the gate (which runs before this refusal) asks for a write outside the worktree under the home directory, where Linux CI keeps the default base
  const c = await r11Rig(t, {}, { inTmp: true });
  // `~` is the rig's temp root for this test, so the spelling reaches the handoff dir
  const rigHome = path.dirname(c.agentDir);
  process.env.HOME = rigHome;
  process.env.USERPROFILE = rigHome;
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  });
  const dir = c.handoff("h-ruling", "child");
  const rel = (f: string): string => `~/${path.relative(rigHome, path.join(dir, f)).split(path.sep).join("/")}`;
  const refusedBySelfRuling = async (p: string): Promise<boolean> => /parent's ruling/.test(String((await c.call("write", { path: p, content: "x" }))?.reason));
  const ruling = path.join(dir, "ruling.md");
  for (const spelled of [ruling, rel("ruling.md"), url(ruling)]) assert.ok(await refusedBySelfRuling(spelled), spelled);
  const other = path.join(dir, "notes.md");
  for (const spelled of [other, rel("notes.md"), `@${other}`, url(other), `@${ruling}`, `@${rel("ruling.md")}`]) assert.ok(!(await refusedBySelfRuling(spelled)), spelled);
});

test("the self-ruling guard checks every spelling edit may use", async (t) => {
  const c = await r11Rig(t, {}, { inTmp: true });
  const dir = c.handoff("handoff notes", "child");
  const ruling = path.join(dir, "ruling.md");
  const alt = ruling.replace("handoff notes", `handoff${NBSP}notes`);
  const refusal = await c.call("edit", { path: alt, edits: [{ oldText: "old", newText: "new" }] });
  assert.match(refusal?.reason ?? "", /parent's ruling/);
});

test("a secret path is a floor deny in every spelling, and the denial names the path as it was written (the repeat stop counts equal sentences)", () => {
  const deny = (p: string): { block?: boolean; reason?: string } | undefined => gateEvaluate("read", { path: p }, wt, { env: () => env(true), roots: () => childRoots }).result as { block?: boolean; reason?: string } | undefined;
  const key = "~/.ssh/id_rsa";
  assert.ok(deny(key)?.block);
  assert.ok(String(deny(key)?.reason).includes(`'${key}'`), String(deny(key)?.reason));
  for (const spelled of [`@${key}`, url(path.join(HOME, ".ssh", "id_rsa"))]) assert.ok(deny(spelled)?.block, spelled);
  // beside it: a plain file in the same spellings is no floor deny
  for (const spelled of ["~/notes.txt", "@~/notes.txt", url(path.join(HOME, "notes.txt"))]) assert.ok(!deny(spelled)?.block || !/permission floor/.test(String(deny(spelled)?.reason)), spelled);
});
