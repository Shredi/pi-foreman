// The session registry functions of scripts/foreman_session.py beside sessionregistry.ts: the same calls on equal folders, under both flag sets.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import nodeOs from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { createFileRoot, type FileRoot } from "../paritykit.ts";
import { PyOSError, PyUncaught } from "../pytext.ts";
import type { PyValue } from "../pyjson.ts";
import { agentDir, makeDirs, readRegistry, registryPath, writeRegistry } from "../sessionregistry.ts";
import { checkPortFile, needPython } from "./_parity.ts";
import { sameCalls, type Call, type Table } from "./_pylib.ts";
import { inTemp, py, usePython } from "./_oskinds.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const WIN = process.platform === "win32";
const root = process.getuid?.() === 0;
const REG = "a/pi-foreman/state/sessions.json";
const EMPTY = { version: 1, sessions: [] };

const table: Table = {
  agent_dir: (io, given) => agentDir(io, (given ?? null) as string | null),
  registry_path: (_io, adir) => registryPath(adir as string),
  read_registry: (io, adir) => readRegistry(io, adir as string),
  write_registry: (io, adir, data) => writeRegistry(io, adir as string, data as PyValue),
};
const same = (t: Parameters<typeof sameCalls>[0], calls: Call[], more?: Parameters<typeof sameCalls>[4]) => sameCalls(t, "foreman_session", table, calls, more);

test("agent_dir: the given folder, then PI_CODING_AGENT_DIR with ~, then the home folder", async (t) => {
  const calls: Call[] = [["agent_dir"], ["agent_dir", ""], ["agent_dir", "x//y/./z/"], ["agent_dir", "~/given"], ["registry_path", "x//y/"]];
  // [the variable (null: unset), the end of the answer]
  const cases: [string | null, string[]][] = [[null, ["home", ".pi", "agent"]], ["", ["home", ".pi", "agent"]], ["~/agents//a/", ["home", "agents", "a"]], ["~", ["home"]], ["rel/dir", ["rel", "dir"]]];
  for (const [value, end] of cases) {
    const runs = await same(t, [["@env", "PI_CODING_AGENT_DIR", value], ...calls]);
    for (const { answers: a } of runs ?? []) {
      assert.deepEqual((a[1]!.value as string).split(path.sep).slice(-end.length), end, `PI_CODING_AGENT_DIR=${value}`);
      assert.equal(a[2]!.value, a[1]!.value);
      assert.equal(a[4]!.value, path.join("~", "given"), "a given folder is not expanded");
    }
  }
});

/** Runs `f` while HOME of this process names a folder that is not the one of the user database. */
async function withOtherHome<T>(f: () => Promise<T>): Promise<T> {
  const before = process.env.HOME;
  process.env.HOME = "/not/the/home";
  try {
    return await f();
  } finally {
    if (before === undefined) delete process.env.HOME;
    else process.env.HOME = before;
  }
}

test("agent_dir without HOME: the user database, never HOME of the running process; an empty HOME counts", { skip: WIN }, async (t) => {
  const info = await needPython(t);
  if (!info) return;
  usePython(info.executable);
  const home = inTemp((dir) => py(dir, `import pwd\nout({"home": pwd.getpwuid(os.getuid()).pw_dir})`).home as string);
  await withOtherHome(async () => {
    const calls: Call[] = [["@env", "PI_CODING_AGENT_DIR", null], ["agent_dir"], ["@env", "PI_CODING_AGENT_DIR", "~/x"], ["agent_dir"], ["@env", "PI_CODING_AGENT_DIR", "~"], ["agent_dir"]];
    for (const { answers: a } of (await same(t, [["@env", "HOME", null], ...calls])) ?? []) {
      assert.deepEqual([a[2], a[4], a[6]].map((x) => x!.value), [path.join(home, ".pi", "agent"), path.join(home, "x"), path.join(home)]);
    }
    for (const { answers: a } of (await same(t, [["@env", "HOME", ""], ...calls])) ?? []) {
      assert.deepEqual([a[2], a[4], a[6]].map((x) => x!.value), ["/.pi/agent", "/x", "/"]);
    }
  });
});

test("agent_dir without HOME and without an entry in the user database: as Python", { skip: WIN }, async (t) => {
  const info = await needPython(t);
  if (!info) return;
  usePython(info.executable);
  await withOtherHome(async () => inTemp((dir) => {
    const theirs = py(dir, `
import pwd, foreman_session
def unknown(uid):
    raise KeyError(uid)
pwd.getpwuid = unknown
os.environ.pop("HOME", None)
os.environ["PI_CODING_AGENT_DIR"] = "~/x"
own = str(foreman_session.agent_dir())
del os.environ["PI_CODING_AGENT_DIR"]
try:
    default = str(foreman_session.agent_dir())
except Exception as e:
    default = type(e).__name__
out({"own": own, "default": default})`);
    const r = createFileRoot(dir, { cwd: fs.realpathSync.native(dir) });
    const { userInfo } = nodeOs;
    Object.assign(nodeOs, { userInfo: () => { throw Object.assign(new Error("uv_os_get_passwd returned ENOENT"), { code: "ERR_SYSTEM_ERROR" }); } });
    syncBuiltinESMExports();
    try {
      assert.equal(agentDir(io(r, { PI_CODING_AGENT_DIR: "~/x" })), theirs.own);
      assert.throws(() => agentDir(io(r)), (e) => e instanceof PyUncaught && e.type === theirs.default);
    } finally {
      Object.assign(nodeOs, { userInfo });
      syncBuiltinESMExports();
    }
    assert.deepEqual(theirs, { own: "~/x", default: "RuntimeError" });
  }));
});

const TEXTS: Record<string, string> = {
  "a registry": '{"version": 1, "sessions": [{"id": "x", "trusted": "/w"}], "more": 1.50}',
  "\\r\\n line ends": '{"version": 1,\r\n "sessions": []}\r\n',
  "a byte order mark": '\ufeff{"version": 1, "sessions": [1]}',
  "no JSON": "{not json",
  "empty": "",
  "a list": "[]",
  "no sessions": '{"version": 2}',
  "sessions is an object": '{"version": 2, "sessions": {}}',
  "a key twice": '{"sessions": 1, "version": 3, "sessions": [2]}',
  "an int over 4300 digits": `{"sessions": [${"9".repeat(4301)}]}`,
  "lone surrogate": '{"sessions": ["\\ud800"]}',
};
for (const [name, text] of Object.entries(TEXTS)) {
  test(`read_registry: ${name}`, async (t) => {
    await same(t, [["read_registry", "a"]], { files: { [REG]: text } });
  });
}
test("read_registry: missing, a folder, below a file and not UTF-8 give the empty registry", async (t) => {
  const runs = await same(t, [["read_registry", "none"], ["read_registry", "folder"], ["read_registry", "file"], ["read_registry", "bytes"]], {
    files: { file: "x" },
    setup: ({ cwd }) => {
      fs.mkdirSync(path.join(cwd, "folder", "pi-foreman", "state", "sessions.json"), { recursive: true });
      fs.mkdirSync(path.join(cwd, "bytes", "pi-foreman", "state"), { recursive: true });
      fs.writeFileSync(path.join(cwd, "bytes", "pi-foreman", "state", "sessions.json"), Buffer.from([0x7b, 0xff, 0x7d]));
    },
  });
  for (const r of runs ?? []) assert.deepEqual(r.answers.map((a) => a.value), [EMPTY, EMPTY, EMPTY, EMPTY]);
});

test("write_registry: bytes, mode, new folders; an existing registry is replaced and no temp file stays", async (t) => {
  const data = { version: 1, sessions: [{ id: "é \u2028 \ud83d\ude00", n: 1, f: 2.5, big: 12345678901234, t: true, none: null, deep: [[], {}, [1]] }], "last": "\n" };
  const runs = await same(t, [["write_registry", "a", data], ["@show", REG], ["write_registry", "a", { sessions: [] }], ["@tree", "."], ["read_registry", "a"]]);
  for (const { answers } of runs ?? []) {
    assert.equal(answers[2]!.oserror, undefined);
    if (!WIN) assert.ok((answers[3]!.value as string[]).some((l) => l.endsWith("sessions.json file 600")), JSON.stringify(answers[3]));
    assert.equal((answers[1]!.value as string).includes("\r\n"), WIN);
  }
});

test("write_registry: onto a folder and below a file the error is Python's and no temp file stays", async (t) => {
  const calls: Call[] = [["write_registry", "folder", EMPTY], ["write_registry", "file", EMPTY], ["@tree", "."]];
  const runs = await same(t, calls, { files: { file: "x", "folder/pi-foreman/state/sessions.json/inner": "x" } });
  for (const { answers } of runs ?? []) {
    assert.ok(answers[0]!.oserror && answers[1]!.oserror, JSON.stringify(answers));
    assert.equal(JSON.stringify(answers[2]).includes(".sessions-"), false);
  }
});

test("write_registry: `..` behind a missing folder", async (t) => {
  const runs = await same(t, [["write_registry", "x/..", EMPTY], ["@tree", "."], ["read_registry", "x/.."]]);
  for (const { answers } of runs ?? []) {
    assert.equal(answers[0]!.oserror, undefined);
    assert.ok((answers[1]!.value as string[]).some((l) => l.startsWith("pi-foreman/state/sessions.json file")), JSON.stringify(answers[1]));
  }
});

test("write_registry: a folder that takes no new file", { skip: WIN || root }, async (t) => {
  const dir = path.posix.dirname(REG);
  const runs = await same(t, [["@mkdir", dir], ["@chmod", dir, 0o500], ["write_registry", "a", EMPTY], ["@chmod", dir, 0o700], ["@tree", "."]]);
  for (const { answers } of runs ?? []) assert.match(answers[2]!.oserror!, /^\[Errno 13\] Permission denied: '.*\.sessions-<random>\.json'$/);
});

test("sameCalls: a difference behind the cut of the comparison is shown with its position and both texts", async (t) => {
  if (!(await needPython(t))) return;
  const wrong: Table = { read_registry: (io, adir) => readRegistry(io, adir as string).set("x", `${"a".repeat(1000)}2`) };
  const files = { [REG]: `{"sessions": [], "x": "${"a".repeat(1000)}1"}` };
  await assert.rejects(sameCalls(t, "foreman_session", wrong, [["read_registry", "a"]], { files }), /stdout differs first at character \d{4}\n python: "a{80}1.*\n port: {3}"a{80}2/);
});

test("sameCalls: the folder of the driver is there during the run and gone after it, for several test files in one process", async (t) => {
  if (!(await needPython(t))) return;
  const base = mkTestTmp("pf-driver-");
  const before = process.env.PI_FOREMAN_TEST_TMP;
  t.after(() => {
    if (before === undefined) delete process.env.PI_FOREMAN_TEST_TMP;
    else process.env.PI_FOREMAN_TEST_TMP = before;
    rmTestTmp(base);
  });
  process.env.PI_FOREMAN_TEST_TMP = base;
  const during: number[] = [];
  await same(t, [["read_registry", "a"]], { setup: () => { during.push(fs.readdirSync(base).filter((n) => n.startsWith("pf-pylib-")).length); } });
  assert.ok(during.length > 0 && during.every((n) => n === 1), JSON.stringify(during));
  assert.deepEqual(fs.readdirSync(base), []);
});

// ---------------------------------------------------------------------------------------------------------------- what only the port has

const io = (fsRoot: FileRoot, env: Record<string, string> = {}) => ({ fs: fsRoot, env });

test("without HOME on Windows: Python's RuntimeError, never a user database", () => {
  inTemp((dir) => {
    const r = createFileRoot(dir, { cwd: fs.realpathSync.native(dir) });
    assert.throws(() => agentDir(io(r), null, "win32"), (e) => e instanceof PyUncaught && e.type === "RuntimeError");
    assert.equal(agentDir(io(r, { Pi_Coding_Agent_Dir: "C:/a" }), null, "win32"), "C:\\a");
  });
});

/** makeDirs("a/b") without a/: `event` is what another process does after a/ was made and before the second attempt at a/b. */
function secondAttempt(event: (dir: string) => void, check: (run: () => void, dir: string) => void): void {
  inTemp((dir) => {
    const r = createFileRoot(dir, { cwd: fs.realpathSync.native(dir) });
    let attempts = 0;
    const racing: FileRoot = {
      ...r,
      mkdirExclusive: (p, mode) => {
        if (p === "a/b" && ++attempts === 2) event(dir);
        r.mkdirExclusive!(p, mode);
      },
    };
    check(() => makeDirs(racing, "a/b", process.platform), dir);
    assert.equal(attempts, 2);
  });
}
test("makeDirs: another process makes the folder before the second attempt", () => {
  secondAttempt((dir) => fs.mkdirSync(path.join(dir, "a", "b")), (run, dir) => {
    run();
    assert.equal(fs.statSync(path.join(dir, "a", "b")).isDirectory(), true);
  });
});
const SECOND_ERRORS: [what: string, event: (dir: string) => void, posix: string, win: string][] = [
  ["another process makes a file of that name", (dir) => fs.writeFileSync(path.join(dir, "a", "b"), ""),
    "[Errno 17] File exists", "[WinError 183] Cannot create a file when that file already exists"],
  ["the parent vanishes again", (dir) => fs.rmdirSync(path.join(dir, "a")),
    "[Errno 2] No such file or directory", "[WinError 2] The system cannot find the file specified"],
  ["no rights", () => { throw Object.assign(new Error("EACCES: permission denied, mkdir"), { code: "EACCES", errno: -13, syscall: "mkdir" }); },
    "[Errno 13] Permission denied", "[WinError 5] Access is denied"],
];
for (const [what, event, posix, win] of SECOND_ERRORS) {
  test(`makeDirs: the second attempt fails with Python's error: ${what}`, () => {
    secondAttempt(event, (run) => assert.throws(run, (e) => {
      assert.ok(e instanceof PyOSError, String(e));
      assert.equal(e.message, `${WIN ? win : posix}: 'a/b'`);
      return true;
    }));
  });
}

test("a failed replace removes the temp file and reports the first error, also when the removal fails", () => {
  for (const stuck of [false, true]) {
    inTemp((dir) => {
      const r = createFileRoot(dir, { cwd: fs.realpathSync.native(dir) });
      const removed: string[] = [];
      const failing: FileRoot = {
        ...r,
        rename: () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); },
        unlink: (p) => { removed.push(p); if (stuck) throw Object.assign(new Error("no"), { code: "EPERM" }); r.unlink!(p); },
      };
      assert.throws(() => writeRegistry(io(failing), "a", new Map()), (e) => e instanceof PyOSError && e.message.includes("No space left"));
      assert.equal(removed.length, 1);
      assert.equal(fs.readdirSync(path.join(dir, "a", "pi-foreman", "state")).length, stuck ? 1 : 0);
    });
  }
});

test("write_registry: a full disk gives the error of the replace, also when the temp file cannot be removed", { skip: WIN }, async (t) => {
  const data = { version: 1, sessions: [] };
  const calls: Call[] = [["@fail", "replace"], ["write_registry", "a", data], ["@tree", "."], ["@fail", "unlink"], ["write_registry", "a", data], ["@leftovers", "a/pi-foreman/state"]];
  for (const { answers: a } of (await same(t, calls)) ?? []) {
    for (const i of [1, 4]) assert.match(a[i]!.oserror!, /No space left on device: .*<random>\.json' -> .*sessions\.json'$/);
    assert.deepEqual(a[5]!.value, [".sessions-<random>.json"]);
  }
});

for (const step of ["create", "write", "close"]) {
  test(`write_registry: a full disk at the ${step} of the temp file gives Python's error, and no temp file stays`, async (t) => {
    const calls: Call[] = [["write_registry", "a", { sessions: [1] }], ["@fail", step], ["write_registry", "a", EMPTY], ["@tree", "."], ["read_registry", "a"]];
    for (const { answers: a } of (await same(t, calls)) ?? []) {
      assert.match(a[2]!.oserror!, step === "create" ? /^\[Errno 28\] No space left on device: '.*\.sessions-<random>\.json'$/ : /^\[Errno 28\] No space left on device$/);
      assert.equal(JSON.stringify(a[3]).includes(".sessions-"), false);
      assert.deepEqual(a[4]!.value, { sessions: [1] });
    }
  });
}

// Python on Windows: os.open and the calls of a file object raise with the errno of the C runtime, where a sharing or access error is EACCES; never a WinError.
const TEMP_ERRORS: [platform: NodeJS.Platform, code: string, path: string | undefined, text: string][] = [
  ["linux", "EACCES", "/a/t.json", "[Errno 13] Permission denied: '/a/t.json'"],
  ["linux", "EIO", undefined, "[Errno 5] Input/output error"],
  ["win32", "EPERM", "C:\\a\\t.json", "[Errno 13] Permission denied: 'C:\\\\a\\\\t.json'"],
  ["win32", "ENOENT", "C:\\a\\t.json", "[Errno 2] No such file or directory: 'C:\\\\a\\\\t.json'"],
  ["win32", "ENOSPC", undefined, "[Errno 28] No space left on device"],
  ["win32", "EBUSY", undefined, "[Errno 13] Permission denied"],
];
for (const [platform, code, at, text] of TEMP_ERRORS) {
  test(`write_registry on ${platform}: ${code} ${at ? "at the create" : "in the content"} of the temp file`, () => {
    inTemp((dir) => {
      const failing: FileRoot = {
        ...createFileRoot(dir),
        mkdirExclusive: () => {},
        writeTempExclusive: () => { throw Object.assign(new Error(code), { code }, at ? { path: at } : {}); },
      };
      assert.throws(() => writeRegistry(io(failing), "a", new Map(), platform), (e) => {
        assert.ok(e instanceof PyOSError, String(e));
        assert.equal(e.message, text);
        return true;
      });
    });
  });
}

test("a registry outside the file root is refused, never read as missing", () => {
  inTemp((dir) => {
    const r = createFileRoot(dir, { cwd: fs.realpathSync.native(dir) });
    assert.throws(() => readRegistry(io(r), path.dirname(dir)), /file access outside the sandbox/);
    assert.throws(() => writeRegistry(io(r), path.dirname(dir), new Map()), /file access outside the sandbox/);
  });
});

test("the port reaches files only through its file root", () => {
  assert.deepEqual(checkPortFile(path.resolve(import.meta.dirname, "..", "sessionregistry.ts")), []);
});
