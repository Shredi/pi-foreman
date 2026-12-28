// scripts/foreman_trust.py beside foreman-trust.ts: the same calls on equal folders, under both flag sets of foreman_session.py. runLive compares the answers and
// every file; `@tree` adds kinds, modes and empty folders (the lock).
import assert from "node:assert/strict";
import { runChildSync } from "./_childrun.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { decision, grant, release, revoke, trustPath } from "../foreman-trust.ts";
import { liveArgv, needPython, type RecordRoots } from "./_parity.ts";
import { libCase, sameCalls, SCRIPTS, type Call, type Table } from "./_pylib.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const WIN = process.platform === "win32";
const root = process.getuid?.() === 0;

const table: Table = {
  trust_path: (_io, adir) => trustPath(adir as string),
  decision: (io, adir, cwd) => decision(io, adir as string, cwd as string),
  grant: (io, adir, cwd) => grant(io, adir as string, cwd as string),
  revoke: (io, adir, cwd) => revoke(io, adir as string, cwd as string),
  release: (io, p, adir) => release(io, p as string, (adir ?? null) as string | null),
};

/** Each side's store and folders: `text` gets the folder of that side (keys are absolute paths). */
const store = (text: (cwd: string) => string | Uint8Array, dirs: string[] = ["w/sub"]) => ({ cwd }: RecordRoots): void => {
  for (const d of dirs) fs.mkdirSync(path.join(cwd, d), { recursive: true });
  fs.mkdirSync(path.join(cwd, "a"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "a", "trust.json"), text(cwd));
};
const key = (cwd: string, p: string): string => JSON.stringify(path.join(cwd, p));
const same = (t: TestContext, calls: Call[], setup?: (r: RecordRoots) => void) => sameCalls(t, "foreman_trust", table, calls, setup ? { setup } : {});
/** The answers of each run; a difference between the sides has already failed. */
async function answers(t: TestContext, calls: Call[], setup?: (r: RecordRoots) => void): Promise<unknown[][]> {
  return ((await same(t, calls, setup)) ?? []).map((r) => r.answers.map((a) => a.exception ?? a.oserror ?? a.value));
}

test("parity_cov.mjs counts the lines of foreman_trust.py that the driver reaches", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const base = mkTestTmp("pf-trustcov-");
  t.after(() => rmTestTmp(base));
  const [cwd, cover, none] = ["cwd", "cover", "none"].map((d) => path.join(base, d)) as [string, string, string];
  for (const d of [cwd, cover, none]) fs.mkdirSync(d);
  const c = libCase(base, "foreman_trust", table, [["grant", "a", "."]]);
  const flags = c.flagSets![1]!;
  const run = runChildSync(py.executable, liveArgv(flags, c, c.argv!, cover), { cwd, input: c.stdin, encoding: "utf8", windowsHide: true });
  assert.equal(run.status, 0, run.stderr);
  const report = (dir: string): { module: string; lines: { parity: number } } => {
    const r = runChildSync(process.execPath, [path.join(SCRIPTS, "parity_cov.mjs"), "foreman_trust", "--from", `${none},${dir}`, "--json"], { encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout) as ReturnType<typeof report>;
  };
  assert.equal(report(none).lines.parity, 0);
  assert.ok(report(cover).lines.parity > 30, `parity lines ${report(cover).lines.parity}`);
});

const ON_VALUE: Call[] = [["decision", "a", "w"], ["decision", "a", "w/sub"], ["grant", "a", "w"], ["decision", "a", "w"], ["revoke", "a", "w"], ["decision", "a", "w"]];
// [text of the value, decision, grant, revoke afterwards]; null as decision with grant false: the whole store is refused.
const VALUES: [text: string, was: unknown, granted: boolean, revoked: boolean][] = [
  ["true", true, false, true], ["false", false, false, false], ["null", null, true, true],
  ["0", 0, false, false], ["1", 1, false, false], ["0.0", 0, false, false], ["1.0", 1, false, false], ["1e0", 1, false, false], ["-0.0", -0, false, false],
  ["2", null, false, false], ["\"x\"", null, false, false], ["[]", null, false, false], ["{}", null, false, false], ["NaN", null, false, false],
];
for (const [text, was, granted, revoked] of VALUES) {
  test(`a stored ${text}: decision, grant, revoke`, async (t) => {
    for (const a of await answers(t, ON_VALUE, store((cwd) => `{${key(cwd, "w")}: ${text}}`))) {
      assert.deepEqual([a[0], a[2], a[4]], [was, granted, revoked]);
      assert.deepEqual(a[1], a[0], "a folder below takes the nearest entry");
    }
  });
}
test("a rewrite prints each kept value as Python does, in code point order of the keys", async (t) => {
  const others = String.raw`"b": 1, "B": 1e0, "c": 1, "d": 0, "e": -0.0, "\ud83d\ude00": true, "\uffff": false, "\ud800": null, "\ue000": true, "b": 0.0, "\u00e9\n": null`;
  const runs = await same(t, [["grant", "a", "w"], ["@show", "a/trust.json"], ["revoke", "a", "w"]], store(() => `\ufeff{${others}}`));
  for (const { answers: a } of runs ?? []) {
    assert.deepEqual([a[0]!.value, a[2]!.value], [true, true]);
    const shown = a[1]!.value as string;
    const entries = Array.from(shown.matchAll(/^ {2}("(?:[^"\\]|\\.)*"): (.*?),?$/gm), ([, k, v]): [string, string] => [JSON.parse(k!) as string, v!]);
    // The real path of `w` starts with "/" or with a drive letter, so it sorts before "B" or between "B" and "b": its place is checked with the order of all keys.
    assert.deepEqual(entries.filter(([k]) => !path.isAbsolute(k)), [
      ["B", "1.0"], ["b", "0.0"], ["c", "1"], ["d", "0"], ["e", "-0.0"], ["\u00e9\n", "null"], ["\ud800", "null"], ["\ue000", "true"], ["\uffff", "false"], ["\u{1f600}", "true"],
    ], shown);
    assert.deepEqual(entries.filter(([k]) => path.isAbsolute(k)).map(([k, v]) => [path.basename(k), v]), [["w", "true"]], shown);
    const points = entries.map(([k]) => Array.from(k, (c) => c.codePointAt(0)!.toString(16).padStart(6, "0")).join(""));
    assert.deepEqual(points, [...points].sort(), shown);
  }
});

const TEXTS: Record<string, string | Uint8Array> = {
  "no JSON": "{not json", "empty": "", "a list": "[]", "an empty object": "{}", "two byte order marks": "\ufeff\ufeff{}", "\\r line ends": "{\r}\r",
  "not UTF-8": Buffer.from([0x7b, 0xff, 0x7d]), "one bad value among good ones": '{"/keep": true, "/bad": 3}', "an int over 4300 digits": `{"/x": ${"1".repeat(4301)}}`,
};
for (const [name, text] of Object.entries(TEXTS)) {
  test(`the store is ${name}`, async (t) => {
    await same(t, [["decision", "a", "w"], ["grant", "a", "w"], ["revoke", "a", "w"], ["@tree", "."]], store(() => text));
  });
}
test("a store nested too deep is a RecursionError, and release answers False", async (t) => {
  const deep = `{"/x": ${"[".repeat(200_000)}${"]".repeat(200_000)}}`;
  const registry = (cwd: string): void => {
    fs.mkdirSync(path.join(cwd, "a", "pi-foreman", "state"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "a", "pi-foreman", "state", "sessions.json"), `{"sessions": [{"trusted": ${key(cwd, "w")}}]}`);
  };
  for (const a of await answers(t, [["decision", "a", "w"], ["grant", "a", "w"], ["release", "w", "a"], ["@tree", "."]], (r) => { store(() => deep)(r); registry(r.cwd); })) {
    assert.deepEqual(a.slice(0, 3), ["RecursionError", "RecursionError", false]);
  }
});

test("no store: decision writes nothing, grant makes the folders, revoke of nothing changes nothing", async (t) => {
  const dirs = ({ cwd }: RecordRoots): void => { fs.mkdirSync(path.join(cwd, "w")); };
  const calls: Call[] = [["trust_path", "new//agent/"], ["decision", "new/agent", "w"], ["@tree", "."], ["revoke", "none", "w"], ["grant", "new/agent", "w"], ["grant", "new/agent", "w"], ["grant", "new/agent", "missing"], ["@tree", "."]];
  for (const a of await answers(t, calls, dirs)) assert.deepEqual([a[1], a[3], a[4], a[5], a[6]], [null, false, true, false, true]);
});

test("grant, decision and revoke with `..` behind a missing folder in the agent folder", async (t) => {
  const calls: Call[] = [["grant", "x/..", "w"], ["@tree", "."], ["decision", "x/..", "w"], ["revoke", "x/..", "w"]];
  for (const a of await answers(t, calls, ({ cwd }) => fs.mkdirSync(path.join(cwd, "w")))) assert.deepEqual([a[0], a[2], a[3]], [true, true, true]);
});

test("an entry for the root of the file system counts for every folder below it", async (t) => {
  for (const value of [true, false]) {
    const setup = store((cwd) => `{${JSON.stringify(path.parse(cwd).root)}: ${value}}`);
    for (const a of await answers(t, [["decision", "a", "w/sub"], ["decision", "a", "missing/below"]], setup)) assert.deepEqual(a, [value, value]);
  }
});

test("the nearest entry wins over those further up, the root among them; a null entry ends the search too", async (t) => {
  const setup = store((cwd) => `{${key(cwd, ".")}: true, ${key(cwd, "w")}: null, ${key(cwd, "x/y")}: false, ${JSON.stringify(path.parse(cwd).root)}: false}`, ["w/sub", "x/y/z", "x/q"]);
  for (const a of await answers(t, [["decision", "a", "w/sub"], ["decision", "a", "x/y/z"], ["decision", "a", "x/q"], ["decision", "a", "missing/below"]], setup)) {
    assert.deepEqual(a, [null, false, true, true]);
  }
});

test("the key is the real path: a link and `..` name the folder they lead to", async (t) => {
  const setup = (r: RecordRoots): void => {
    store(() => "{}", ["w/sub"])(r);
    fs.symlinkSync(path.join(r.cwd, "w"), path.join(r.cwd, "to-w"), WIN ? "junction" : "dir");
  };
  for (const a of await answers(t, [["grant", "a", "to-w/sub/.."], ["decision", "a", "w"], ["revoke", "a", "w"], ["grant", "a", "to-w"], ["decision", "a", "to-w/sub"]], setup)) {
    assert.deepEqual(a, [true, true, true, true, true]);
  }
});

test("the case of a key counts only where os.path.normcase keeps it", async (t) => {
  for (const a of await answers(t, [["decision", "a", "w"]], store((cwd) => `{${JSON.stringify(path.join(cwd, "w").toUpperCase())}: true}`))) assert.deepEqual(a, [WIN ? true : null]);
});

test("the lock: a held one is waited for, an old empty one is taken, an old one that cannot be removed stays", async (t) => {
  const setup = (r: RecordRoots): void => { store(() => "{}")(r); };
  const lock = "a/trust.json.lock";
  const calls: Call[] = [
    ["@mkdir", lock], ["grant", "a", "w"], ["revoke", "a", "w"], ["@tree", "a"],
    // Below the 10 s after which a lock is stale, with room for a slow machine: each side ages and checks the lock by the real clock.
    ["@age", lock, 5], ["grant", "a", "w"],
    ["@age", lock, 60], ["grant", "a", "w"], ["@tree", "a"],
    ["@mkdir", `${lock}/inner`], ["@age", lock, 60], ["revoke", "a", "w"], ["@tree", "a"],
  ];
  for (const a of await answers(t, calls, setup)) assert.deepEqual([a[1], a[2], a[5], a[7], a[11]], [false, false, false, true, false]);
});

test("the lock's name is a file or a dangling link: nothing changes", async (t) => {
  const calls: Call[] = [["grant", "a", "w"], ["@tree", "a"]];
  const old = Date.now() / 1000 - 60;
  for (const a of await answers(t, calls, (r) => {
    store(() => "{}")(r);
    fs.writeFileSync(path.join(r.cwd, "a", "trust.json.lock"), "");
    fs.utimesSync(path.join(r.cwd, "a", "trust.json.lock"), old, old);
  })) assert.equal(a[0], false);
  if (WIN) return; // a link needs a right there
  for (const a of await answers(t, calls, (r) => { store(() => "{}")(r); fs.symlinkSync("missing", path.join(r.cwd, "a", "trust.json.lock")); })) assert.equal(a[0], false);
});

test("the agent folder is a file, the store is a folder", async (t) => {
  const setup = ({ cwd }: RecordRoots): void => {
    fs.writeFileSync(path.join(cwd, "file"), "x");
    fs.mkdirSync(path.join(cwd, "dir", "trust.json"), { recursive: true });
  };
  const calls = ["file", "dir"].flatMap((a): Call[] => [["decision", a, "."], ["grant", a, "."], ["revoke", a, "."]]);
  for (const a of await answers(t, [...calls, ["@tree", "."]], setup)) assert.deepEqual(a.slice(0, 6), [null, false, false, null, false, false]);
});

test("no rights: a store that cannot be read, a folder that takes no lock", { skip: WIN || root }, async (t) => {
  const file = "a/trust.json";
  const calls: Call[] = [
    ["@chmod", file, 0], ["decision", "a", "w"], ["grant", "a", "w"], ["@chmod", file, 0o644],
    ["@chmod", "a", 0o500], ["grant", "a", "w"], ["@chmod", "a", 0o700], ["@tree", "."],
  ];
  for (const a of await answers(t, calls, store(() => "{}"))) assert.deepEqual([a[1], a[2], a[5]], [null, false, false]);
});

test("a full disk: the store keeps its entries, the temp file goes when it can, a lock that cannot be removed stays", async (t) => {
  const setup = store((cwd) => `{${key(cwd, "x")}: true}`, ["w", "x"]);
  const calls: Call[] = [
    ["@fail", "replace"], ["grant", "a", "w"], ["revoke", "a", "x"], ["@tree", "a"],
    ["@fail", "unlink"], ["grant", "a", "w"], ["@leftovers", "a"], ["decision", "a", "x"], ["@tree", "a"],
  ];
  for (const a of await answers(t, calls, setup)) assert.deepEqual([a[1], a[2], a[5], a[6], a[7]], [false, false, false, [".trust-<random>.json"], true]);
  for (const a of await answers(t, [["@fail", "rmdir"], ["grant", "a", "w"], ["revoke", "a", "w"], ["@tree", "a"]], setup)) assert.deepEqual(a.slice(1, 3), [true, false]);
});

test("a full disk at the create, the write or the close of the temp file: grant and revoke answer False, the store stays, no temp file and no lock", async (t) => {
  for (const step of ["create", "write", "close"]) {
    const calls: Call[] = [["@fail", step], ["grant", "a", "w"], ["revoke", "a", "x"], ["decision", "a", "w"], ["decision", "a", "x"], ["@tree", "a"]];
    for (const a of await answers(t, calls, store((cwd) => `{${key(cwd, "x")}: true}`, ["w", "x"]))) {
      assert.deepEqual(a.slice(1, 5), [false, false, null, true], step);
      assert.equal((a[5] as string[]).length, 1, JSON.stringify(a[5]));
    }
  }
});

/** a/ with a registry and a store; `sessions` and `entries` get the folder of the side. */
const registered = (sessions: (cwd: string) => string, entries: (cwd: string) => string, agent = "a") => (r: RecordRoots): void => {
  const at = path.join(r.cwd, agent);
  fs.mkdirSync(path.join(at, "pi-foreman", "state"), { recursive: true });
  fs.mkdirSync(path.join(r.cwd, "w"));
  fs.writeFileSync(path.join(at, "pi-foreman", "state", "sessions.json"), sessions(r.cwd));
  fs.writeFileSync(path.join(at, "trust.json"), entries(r.cwd));
};
test("release: only a recorded path, its record goes, everything else stays", async (t) => {
  const sessions = (cwd: string): string =>
    `{"version": 1, "x": 1.0, "sessions": [{"id": "1", "trusted": ${key(cwd, "w")}, "n": 2}, "text", {"trusted": ${key(cwd, "other")}}, {"trusted": ${key(cwd, "w")}}, {"trusted": null}]}`;
  const calls: Call[] = [["release", "other/below", "a"], ["release", "w", "a"], ["release", "w", "a"], ["@tree", "a"]];
  for (const a of await answers(t, calls, registered(sessions, (cwd) => `{${key(cwd, "w")}: true, "/keep": true}`))) assert.deepEqual(a.slice(0, 3), [false, true, false]);
});
test("release: the record goes also when the store holds no true for it, is broken or is locked", async (t) => {
  const sessions = (cwd: string): string => `{"sessions": [{"trusted": ${key(cwd, "w")}}]}`;
  for (const text of [(cwd: string) => `{${key(cwd, "w")}: false}`, () => "{}", () => "{broken"]) {
    for (const a of await answers(t, [["release", "w", "a"], ["@tree", "a"]], registered(sessions, text))) assert.equal(a[0], false);
  }
  const calls: Call[] = [["@mkdir", "a/trust.json.lock"], ["release", "w", "a"], ["@tree", "a"]];
  for (const a of await answers(t, calls, registered(sessions, (cwd) => `{${key(cwd, "w")}: true}`))) assert.equal(a[1], false);
});
test("release: without an agent folder the one of the environment is used; no registry is no error", async (t) => {
  const setup = registered((cwd) => `{"sessions": [{"trusted": ${key(cwd, "w")}}]}`, (cwd) => `{${key(cwd, "w")}: true}`, "env-agent");
  for (const a of await answers(t, [["@env", "PI_CODING_AGENT_DIR", "env-agent"], ["release", "w", "none"], ["release", "w"], ["@tree", "env-agent"]], setup)) assert.deepEqual(a.slice(1, 3), [false, true]);
});
test("release: a registry that cannot be written after the revoke answers False", { skip: WIN || root }, async (t) => {
  const setup = registered((cwd) => `{"sessions": [{"trusted": ${key(cwd, "w")}}]}`, (cwd) => `{${key(cwd, "w")}: true}`);
  const state = "a/pi-foreman/state";
  for (const a of await answers(t, [["@chmod", state, 0o500], ["release", "w", "a"], ["@chmod", state, 0o700], ["@tree", "."]], setup)) assert.equal(a[1], false);
});
