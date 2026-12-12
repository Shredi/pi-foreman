// Unit tests of the two ledger guard ports (ledger-guard-spawn.ts, ledger-guard-stop.ts): they reach the outside through `io` only, they answer well inside the
// 5 s guard timeout, and the task-count bump holds its lock (forced concurrency, and the unlocked fallback). Live parity with the Python is in the two *.parity tests.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, test } from "node:test";
import { main as spawnMain, runSpawnGuard } from "../ledger-guard-spawn.ts";
import { main as stopMain } from "../ledger-guard-stop.ts";
import { Guard } from "../guardcommon.ts";
import { restoreModes } from "./_guard-parity.ts";
import { checkPortFile, createFileRoot, guardedIo, throwingFetch, throwingSpawner } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const here = (n: string): string => path.resolve(import.meta.dirname, "..", n);
const OPEN = "- [ ] 1. a\n- [ ] V. v\n";
const TASK = JSON.stringify({ tool_name: "TaskCreate", session_id: "s1" });
const BIG = JSON.stringify({ tool_name: "Agent", tool_input: { prompt: "x".repeat(2000) }, session_id: "s1" });
const STOP = JSON.stringify({ session_id: "s1" });

function sandbox(): { dir: string; done: () => void } {
  const dir = fs.realpathSync.native(mkTestTmp("guards-"));
  return { dir, done: () => rmTestTmp(dir) };
}

describe("io only: the guard ports reach the outside through `io`", () => {
  test("no port file imports fs, child_process or a network module, or calls a global fetch (guardfs.ts is the one exempt metadata helper)", () => {
    for (const n of ["ledger-guard-spawn.ts", "ledger-guard-stop.ts", "guardcommon.ts", "pyjson.ts"]) assert.deepEqual(checkPortFile(here(n)), [], n);
  });

  test("spawner and fetch of the kit throw; a run starts no process and fetches nothing", async () => {
    const s = sandbox();
    try {
      const io = guardedIo(s.dir);
      assert.equal(io.spawn, throwingSpawner);
      assert.equal(io.fetch, throwingFetch);
      await assert.rejects(io.spawn("echo", [], {} as never), /spawn outside io/);
      await assert.rejects(io.fetch("http://example.invalid"), /fetch outside io/);
      for (const m of [spawnMain, stopMain]) {
        const r = await m([], guardedIo(s.dir, { stdin: BIG, env: { TMPDIR: s.dir }, now: () => Date.now() }));
        assert.equal(r.exit, 0);
      }
    } finally {
      s.done();
    }
  });

  test("a temp dir, a ledger or a marker outside the file root is never read or written", async () => {
    const s = sandbox();
    const outside = fs.realpathSync.native(mkTestTmp("guards-outside-"));
    try {
      fs.mkdirSync(path.join(outside, ".workflow"));
      fs.writeFileSync(path.join(outside, ".workflow", "LEDGER-o.md"), OPEN);
      fs.writeFileSync(path.join(outside, "fable-orch-model-s1.json"), "{}");
      const before = fs.readFileSync(path.join(outside, "fable-orch-model-s1.json"), "utf8");
      for (const [m, stdin] of [[spawnMain, BIG], [stopMain, STOP], [spawnMain, TASK]] as const) {
        const io = guardedIo(s.dir, { stdin: JSON.stringify({ ...(JSON.parse(stdin) as object), cwd: outside }), env: { TMPDIR: outside, LEDGER_GUARD_TASKS: "1" }, now: () => Date.now() });
        const r = await m([], io);
        assert.equal(r.exit, 0, r.stderr);
        assert.equal(r.stdout, "", "outside the root nothing is found, so nothing is decided");
      }
      assert.equal(fs.readFileSync(path.join(outside, "fable-orch-model-s1.json"), "utf8"), before);
      assert.deepEqual(fs.readdirSync(outside).sort(), [".workflow", "fable-orch-model-s1.json"]);
      assert.deepEqual(fs.readdirSync(s.dir), []);
    } finally {
      s.done();
      rmTestTmp(outside);
    }
  });

  test("the file root of a run is the sandbox only", () => {
    const s = sandbox();
    try {
      assert.throws(() => createFileRoot(s.dir, { cwd: s.dir }).readFile(path.join(s.dir, "..", "x")), /outside the sandbox/);
    } finally {
      s.done();
    }
  });
});

describe("latency: a guard answers far inside its 5 s timeout", () => {
  test("a deny, a block and a pass each take well under 1 s", async () => {
    const s = sandbox();
    try {
      fs.mkdirSync(path.join(s.dir, ".workflow"));
      fs.writeFileSync(path.join(s.dir, ".git"), "");
      fs.writeFileSync(path.join(s.dir, ".workflow", "LEDGER-x.md"), Array.from({ length: 300 }, (_, i) => `- [ ] ${i + 1}. item`).join("\n") + "\n");
      const io = (stdin: string) => guardedIo(s.dir, { stdin, env: { TMPDIR: s.dir }, now: () => Date.now() });
      const t0 = Date.now();
      const stop = await stopMain([], io(STOP));
      assert.match(stop.stdout, /"decision": "block"/);
      fs.rmSync(path.join(s.dir, ".workflow", "LEDGER-x.md"));
      const deny = await spawnMain([], io(BIG));
      assert.match(deny.stdout, /permissionDecision/);
      const pass = await spawnMain([], io(JSON.stringify({ tool_name: "Agent", tool_input: { prompt: "x" } })));
      assert.equal(pass.stdout, "");
      assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0} ms`);
    } finally {
      s.done();
    }
  });
});

describe("the task-count bump holds <sidecar>.lock", () => {
  const sidecar = (dir: string): string => path.join(dir, "fable-orch-tasks-race.json");

  test("8 processes bump at one instant: the count ends at 8, exactly one deny, and no lock file is left", async () => {
    const s = sandbox();
    try {
      const N = 8;
      const start = Date.now() + 1500;
      const worker = path.resolve(import.meta.dirname, "_guard-bump-worker.ts");
      const runs = Array.from({ length: N }, () =>
        new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
          const p = spawn(process.execPath, [worker, s.dir, String(start)], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
          let out = "";
          let err = "";
          p.stdout.on("data", (d: Buffer) => (out += d.toString()));
          p.stderr.on("data", (d: Buffer) => (err += d.toString()));
          p.on("close", (code) => resolve({ code, out, err }));
        }),
      );
      const results = await Promise.all(runs);
      for (const r of results) assert.equal(r.code, 0, r.err);
      const lockErrs = results.flatMap((r) => r.out.split("\n").filter((l) => l.startsWith("LOCKERR")));
      assert.deepEqual(JSON.parse(fs.readFileSync(sidecar(s.dir), "utf8")), { count: N, denied: true }, `lock errors: ${JSON.stringify(lockErrs)}`);
      assert.equal(results.filter((r) => r.out.includes("permissionDecision")).length, 1, `lock errors: ${JSON.stringify(lockErrs)} ${JSON.stringify(results.map((r) => r.out.length))}`);
      assert.deepEqual(fs.readdirSync(s.dir).sort(), ["fable-orch-tasks-race.json"], "the transient lock is gone");
    } finally {
      s.done();
    }
  });

  const run = (dir: string): ReturnType<typeof runSpawnGuard> =>
    runSpawnGuard({ fs: createFileRoot(dir, { cwd: dir }), env: { TMPDIR: dir, LEDGER_GUARD_TASKS: "3", FABLE_ORCH_METRICS: "0" }, cwd: dir, now: () => Date.now() }, JSON.stringify({ tool_name: "TaskCreate", session_id: "race" }));

  test("a lock held by a live process for longer than the 2 s wait: the bump runs unlocked, correct, and leaves the holder's lock alone", () => {
    const s = sandbox();
    try {
      const lock = `${sidecar(s.dir)}.lock`;
      const mine = `${process.pid} ${Date.now()} abc ${os.hostname().replace(/\s+/g, "_")}/${process.platform}\n`;
      fs.writeFileSync(lock, mine);
      fs.writeFileSync(sidecar(s.dir), JSON.stringify({ count: 2, denied: false }));
      const t0 = Date.now();
      const r = run(s.dir);
      assert.equal(r.exit, 0);
      assert.match(r.stdout, /permissionDecision/);
      assert.ok(Date.now() - t0 < 4500, "bounded wait");
      assert.deepEqual(JSON.parse(fs.readFileSync(sidecar(s.dir), "utf8")), { count: 3, denied: true });
      assert.equal(fs.readFileSync(lock, "utf8"), mine, "a lock the run never took is never removed");
    } finally {
      s.done();
    }
  });

  test("a broken lock (a folder at the lock path) still gives a correct unlocked bump, exit 0", () => {
    const s = sandbox();
    try {
      fs.mkdirSync(`${sidecar(s.dir)}.lock`);
      const first = run(s.dir);
      assert.equal(first.exit, 0);
      assert.equal(first.stdout, "");
      assert.deepEqual(JSON.parse(fs.readFileSync(sidecar(s.dir), "utf8")), { count: 1, denied: false });
    } finally {
      s.done();
    }
  });

  test("a stale lock (dead holder) is taken over and removed after the bump", () => {
    const s = sandbox();
    try {
      fs.writeFileSync(`${sidecar(s.dir)}.lock`, `999999999 ${Date.now()} abc ${os.hostname().replace(/\s+/g, "_")}/${process.platform}\n`);
      const r = run(s.dir);
      assert.equal(r.exit, 0);
      assert.deepEqual(fs.readdirSync(s.dir), ["fable-orch-tasks-race.json"]);
    } finally {
      s.done();
    }
  });
});

describe("guardfs append helpers", () => {
  test("openAppendPlus creates a missing file, fails for a missing parent and a directory; appendBytes appends", async () => {
    const fsm = await import("node:fs");
    const osm = await import("node:os");
    const pm = await import("node:path");
    const { createFileRoot } = await import("./_parity.ts");
    const { openAppendPlus, appendBytes } = await import("../guardfs.ts");
    const dir = fsm.realpathSync.native(fsm.mkdtempSync(pm.join(osm.tmpdir(), "pf-gfs-"))); // native: expands the Windows 8.3 short temp name (RUNNER~1) like the kit does
    try {
      const root = createFileRoot(dir, { cwd: dir });
      openAppendPlus(root, pm.join(dir, "a.json"));
      assert.equal(fsm.existsSync(pm.join(dir, "a.json")), true);
      assert.throws(() => openAppendPlus(root, pm.join(dir, "nope", "a.json")));
      fsm.mkdirSync(pm.join(dir, "d"));
      assert.throws(() => openAppendPlus(root, pm.join(dir, "d")));
      appendBytes(root, pm.join(dir, "a.json"), Buffer.from("x\n"));
      appendBytes(root, pm.join(dir, "a.json"), Buffer.from("y\n"));
      assert.equal(fsm.readFileSync(pm.join(dir, "a.json"), "utf8"), "x\ny\n");
    } finally {
      fsm.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("guardfs trailing separator and dot parts", () => {
  const PROBES = ["f/", "f/.", "f//", "lf/", "d/", "d/.", "f", "d", "f/./", "missing/"];
  const mkTree = (): string => {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pf-gfs-sep-"))); // native: expands the Windows 8.3 short temp name
    fs.writeFileSync(path.join(dir, "f"), "x");
    fs.mkdirSync(path.join(dir, "d"));
    try {
      fs.symlinkSync("f", path.join(dir, "lf"));
    } catch {
      // no link right (Windows without developer mode): `lf/` then answers as a missing path in both
    }
    return dir;
  };

  test("POSIX pins: f/, f/., f//, lf/ are not files; d/ is a directory (Python's os.path answers)", { skip: process.platform === "win32" && "POSIX pins; Windows is measured against real Python in the next test" }, async () => {
    const { createFileRoot } = await import("./_parity.ts");
    const g = await import("../guardfs.ts");
    const dir = mkTree();
    try {
      const root = createFileRoot(dir, { cwd: dir });
      // Python: isfile, exists, access(R_OK), getmtime ok, open(rb).read() ok
      const pinned: Record<string, boolean[]> = {
        "f/": [false, false, false, false, false],
        "f/.": [false, false, false, false, false],
        "f//": [false, false, false, false, false],
        "lf/": [false, false, false, false, false],
        "d/": [false, true, true, true, false],
        "f": [true, true, true, true, true],
      };
      for (const [p, want] of Object.entries(pinned)) {
        let read = true;
        try {
          g.readBytes(root, p);
        } catch {
          read = false;
        }
        assert.deepEqual([g.isFile(root, p), g.exists(root, p), g.readable(root, p), g.mtime(root, p) !== null, read], want, p);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Windows pins: the measured answers of real Python 3.x (isfile, exists, isdir) on Windows CI", { skip: process.platform !== "win32" && "win32-only pins" }, async () => {
    const { createFileRoot } = await import("./_parity.ts");
    const g = await import("../guardfs.ts");
    const dir = mkTree();
    try {
      const root = createFileRoot(dir, { cwd: dir });
      const measured: Record<string, boolean[]> = {
        "f/": [false, false, false],
        "f/.": [true, true, false],
        "f//": [false, false, false],
        "lf/": [false, false, false],
        "d/": [false, true, true],
        "d/.": [false, true, true],
        "f": [true, true, false],
        "d": [false, true, true],
        "f/./": [false, false, false],
        "missing/": [false, false, false],
      };
      for (const [p, want] of Object.entries(measured)) {
        let dirOk = true;
        try {
          g.readdir(root, p);
        } catch {
          dirOk = false;
        }
        assert.deepEqual([g.isFile(root, p), g.exists(root, p), dirOk], want, p);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("on every OS: guardfs answers isfile, exists and isdir (readdir) as real Python's os.path does for f/, f/., f//, lf/, d/ and others", async (t) => {
    const { createFileRoot, needPython } = await import("./_parity.ts");
    const g = await import("../guardfs.ts");
    const py = await needPython(t);
    if (!py) return;
    const dir = mkTree();
    try {
      const code = "import os,sys,json\nout={}\nfor p in json.load(sys.stdin):\n  try:\n    os.listdir(p); d=True\n  except OSError:\n    d=False\n  out[p]=[os.path.isfile(p),os.path.exists(p),d]\nprint(json.dumps(out))";
      const r = spawnSync(py.executable, ["-X", "utf8", "-I", "-c", code], { cwd: dir, input: JSON.stringify(PROBES), encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      const want = JSON.parse(r.stdout) as Record<string, boolean[]>;
      const root = createFileRoot(dir, { cwd: dir });
      const bad: string[] = [];
      for (const p of PROBES) {
        let dirOk = true;
        try {
          g.readdir(root, p);
        } catch {
          dirOk = false;
        }
        const got = [g.isFile(root, p), g.exists(root, p), dirOk];
        if (JSON.stringify(got) !== JSON.stringify(want[p])) bad.push(`${p}: guardfs ${JSON.stringify(got)}, Python ${JSON.stringify(want[p])}`);
      }
      // one assertion at the end: a failing run prints the Python answers of every form ([isfile, exists, isdir])
      assert.equal(bad.length, 0, `mismatches (isfile, exists, isdir); all Python answers: ${JSON.stringify(want)}\n${bad.join("\n")}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("guardfs winNeedsDir (path.win32 semantics, every OS)", () => {
  test("only a trailing separator demands a directory; a trailing `.` part without a separator after it, `..`, `f.` and plain names do not", async () => {
    const { winNeedsDir } = await import("../guardfs.ts");
    for (const p of ["f/", "f\\", "f//", "f/./", "f\\.\\", "lf/", "d/", "C:x/", "missing/"]) assert.equal(winNeedsDir(p), true, p);
    for (const p of ["f/.", "f\\.", "d/.", ".", "f", "f.", "f..", "f/..", "f/.x", "d", "missing"]) assert.equal(winNeedsDir(p), false, p);
  });
});

describe("guardfs winKernelPath (Windows: the kernel gets the checked, fully qualified path)", () => {
  // path.win32 semantics on any OS: the resolver is path.win32.resolve on a root on C:, as `root.resolve` is on Windows
  const resolveIn = (p: string): string => path.win32.resolve("C:\\sb\\cwd", p);
  const kernel = async (p: string): Promise<string> => (await import("../guardfs.ts")).winKernelPath(resolveIn(p), p);

  test("a drive-less absolute path or a drive-relative path reaches the kernel with drive and root, never as written", async () => {
    for (const p of ["\\x", "/x", "\\sb\\x", "/sb/x", "C:x", "C:x\\y", "C:\\sb\\x"]) {
      const k = await kernel(p);
      assert.equal(k, resolveIn(p), p);
      assert.match(k, /^C:\\/, p);
      assert.equal(path.win32.isAbsolute(k) && path.win32.parse(k).root, "C:\\", p);
    }
    assert.equal(await kernel("\\x"), "C:\\x");
    assert.equal(await kernel("/x"), "C:\\x");
    assert.equal(await kernel("C:x"), "C:\\sb\\cwd\\x");
  });

  test("a trailing separator or `.` part is appended to the resolved path, nothing else of p", async () => {
    assert.equal(await kernel("f"), "C:\\sb\\cwd\\f");
    assert.equal(await kernel("f/"), "C:\\sb\\cwd\\f\\");
    assert.equal(await kernel("f\\"), "C:\\sb\\cwd\\f\\");
    assert.equal(await kernel("f//"), "C:\\sb\\cwd\\f\\");
    assert.equal(await kernel("f/."), "C:\\sb\\cwd\\f\\.");
    assert.equal(await kernel("f\\."), "C:\\sb\\cwd\\f\\.");
    assert.equal(await kernel("f/./"), "C:\\sb\\cwd\\f\\");
    assert.equal(await kernel("f/.."), "C:\\sb\\cwd");
    assert.equal(await kernel("f.."), "C:\\sb\\cwd\\f..");
    assert.equal(await kernel("C:x/"), "C:\\sb\\cwd\\x\\");
    assert.equal(await kernel("\\x\\"), "C:\\x\\");
    assert.equal(await kernel("/"), "C:\\");
  });
});

describe("guardfs link target that is not valid UTF-8", () => {
  // The kernel follows the bytes; a text readlink turned 0xff into U+FFFD and the check followed another name than the kernel (escape). Skipped where the filesystem
  // refuses such a name (macOS APFS: EILSEQ).
  function nonUtf8Fs(dir: string): string | null {
    try {
      fs.symlinkSync("x", Buffer.concat([Buffer.from(`${dir}/`), Buffer.from([0xfe])]));
      fs.rmSync(Buffer.concat([Buffer.from(`${dir}/`), Buffer.from([0xfe])]));
      return null;
    } catch (e) {
      return `the filesystem refuses non-UTF-8 names (${(e as NodeJS.ErrnoException).code})`;
    }
  }
  const mk = (): { base: string; out: string; root: string } => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-gfs-u8-")));
    return { base, out: path.join(base, "out"), root: path.join(base, "root") };
  };
  const ff = (dir: string): Buffer => Buffer.concat([Buffer.from(`${dir}/`), Buffer.from([0xff])]);

  test("l/../secret.txt (l -> 0xff -> <out>/sub) does not reach <out>: every helper refuses", async (t) => {
    const { createFileRoot } = await import("./_parity.ts");
    const g = await import("../guardfs.ts");
    const { base, out, root } = mk();
    try {
      fs.mkdirSync(path.join(out, "sub"), { recursive: true });
      fs.mkdirSync(root);
      const skip = nonUtf8Fs(root);
      if (skip) {
        t.skip(skip);
        return;
      }
      fs.writeFileSync(path.join(out, "secret.txt"), "OUTSIDE");
      fs.symlinkSync(path.join(out, "sub"), ff(root));
      fs.symlinkSync(Buffer.from([0xff]), path.join(root, "l"));
      const r = createFileRoot(root, { cwd: root });
      const p = "l/../secret.txt";
      const before = fs.statSync(path.join(out, "secret.txt")).mtimeMs;
      assert.throws(() => g.readBytes(r, p));
      assert.throws(() => g.utime(r, p, 1000));
      assert.throws(() => g.openAppendPlus(r, "l/../created.txt"));
      assert.throws(() => g.makedirs(r, "l/../newdir/sub"));
      assert.equal(g.isFile(r, p), false);
      assert.equal(g.exists(r, p), false);
      assert.equal(g.mtime(r, p), null);
      assert.equal(fs.statSync(path.join(out, "secret.txt")).mtimeMs, before);
      assert.deepEqual(fs.readdirSync(out).sort(), ["secret.txt", "sub"]);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  test("a path inside the root through a non-UTF-8 link still resolves (the bytes are followed as Python does)", async (t) => {
    const { createFileRoot } = await import("./_parity.ts");
    const g = await import("../guardfs.ts");
    const { base, root } = mk();
    try {
      fs.mkdirSync(path.join(root, "sub"), { recursive: true });
      const skip = nonUtf8Fs(root);
      if (skip) {
        t.skip(skip);
        return;
      }
      fs.writeFileSync(path.join(root, "sub", "f.txt"), "inside");
      fs.symlinkSync(path.join(root, "sub"), ff(root));
      fs.symlinkSync(Buffer.from([0xff]), path.join(root, "l"));
      const r = createFileRoot(root, { cwd: root });
      assert.equal(g.readBytes(r, "l/f.txt").toString(), "inside");
      assert.equal(g.isFile(r, "l/f.txt"), true);
      assert.equal(g.readBytes(r, "l/../sub/f.txt").toString(), "inside");
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("findLedger keeps the bytes of a non-UTF-8 directory name (Linux)", () => {
  test("cwd root/l with l -> real<0xff> holding an open ledger: the Stop is blocked, and the ledger path keeps the raw byte as a surrogate escape", { skip: process.platform !== "linux" }, async (t) => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-fl-u8-")));
    try {
      const realDir = Buffer.concat([Buffer.from(`${base}/real`), Buffer.from([0xff])]);
      try {
        fs.mkdirSync(Buffer.concat([realDir, Buffer.from("/.workflow")]), { recursive: true });
      } catch (e) {
        t.skip(`the filesystem refuses non-UTF-8 names (${(e as NodeJS.ErrnoException).code})`);
        return;
      }
      fs.writeFileSync(Buffer.concat([realDir, Buffer.from("/.workflow/LEDGER-x.md")]), OPEN);
      fs.symlinkSync(realDir, path.join(base, "l"));
      const tmp = path.join(base, "tmp");
      fs.mkdirSync(tmp);
      const io = guardedIo(base, { stdin: JSON.stringify({ session_id: "s9", cwd: path.join(base, "l") }), env: { TMPDIR: tmp, FABLE_ORCH_METRICS: "0", HOME: base }, now: () => Date.now() });
      const r = await stopMain([], io);
      assert.equal(r.exit, 0, r.stderr);
      assert.match(r.stdout, /LEDGER GUARD/);
      assert.match(r.stdout, /real\\udcff\/\.workflow\/LEDGER-x\.md/);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("the parity build cleans up read-only folders", () => {
  test("restoreModes lets rmTestTmp remove a tree with 0o555 folders (POSIX)", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
    const dir = fs.realpathSync.native(mkTestTmp("pf-guard-modes-"));
    const m = path.join(dir, "cwd", "m");
    fs.mkdirSync(path.join(m, "inner"), { recursive: true });
    fs.writeFileSync(path.join(m, "inner", "f"), "x");
    fs.chmodSync(path.join(m, "inner"), 0o555);
    fs.chmodSync(m, 0o555);
    assert.throws(() => fs.rmSync(dir, { recursive: true }), /ENOTEMPTY|EACCES|EPERM/);
    const leftBefore = fs.existsSync(dir);
    restoreModes(dir);
    rmTestTmp(dir);
    assert.equal(fs.existsSync(dir), false);
    assert.equal(leftBefore, true, "without the restore the read-only folders stay behind");
  });
});

describe("the io clock and the passwd home", () => {
  test("the stop guard touches the session files with the io clock, not the system clock", async () => {
    const s = sandbox();
    try {
      const tmp = path.join(s.dir, "tmp");
      fs.mkdirSync(tmp);
      const file = path.join(tmp, "fable-orch-reads-s1.json");
      fs.writeFileSync(file, "{}");
      const fixed = 1_000_000_000_000; // 2001-09-09, in ms
      const r = await stopMain([], guardedIo(s.dir, { stdin: STOP, env: { TMPDIR: tmp, FABLE_ORCH_METRICS: "0" }, now: () => fixed }));
      assert.equal(r.exit, 0, r.stderr);
      assert.ok(Math.abs(fs.statSync(file).mtimeMs - fixed) < 2000, `file mtime ${fs.statSync(file).mtimeMs}`);
    } finally {
      s.done();
    }
  });

  test("expanduser without HOME gives the passwd home, with HOME the variable (POSIX)", { skip: process.platform === "win32" }, () => {
    const mk = (env: Record<string, string>): Guard => new Guard({ fs: createFileRoot(os.tmpdir()), env, cwd: os.tmpdir(), now: () => 0 });
    assert.equal(mk({ HOME: "/h/" }).expanduser("~/x"), "/h/x");
    const pw = os.userInfo().homedir.replace(/\/+$/, "");
    assert.equal(mk({}).expanduser("~/x"), `${pw}/x`);
    assert.equal(mk({}).expanduser("~"), pw || "/");
    assert.equal(mk({}).expanduser("~other/x"), "~other/x");
  });
});

describe("guardfs realpath with an embedded NUL", () => {
  test("throws on every platform (POSIX realpath raises ValueError; on Windows the ValueError comes later from os.listdir, same fail-open outcome)", async () => {
    const { createFileRoot } = await import("./_parity.ts");
    const g = await import("../guardfs.ts");
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pf-gfs-nul-")));
    try {
      const root = createFileRoot(dir, { cwd: dir });
      assert.throws(() => g.realpath(root, "sub\u0000x"), /embedded null/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
