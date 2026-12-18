import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { npmCiReason } from "../../../setup.mjs";
import { main as worktree } from "../foreman-worktree-setup.ts";
import { guardedIo } from "../paritykit.ts";
import { needPython } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const win = process.platform === "win32";
const flags = [["-X", "utf8", "-E", "-s"], ["-E", "-s"]];
const script = path.resolve(import.meta.dirname, "../../../scripts/foreman_worktree_setup.py");
const port = JSON.stringify(new URL("../foreman-worktree-setup.ts", import.meta.url).href);
const kit = JSON.stringify(new URL("../paritykit.ts", import.meta.url).href);
const nodePort = `import {main} from ${port}; import {guardedIo} from ${kit};
const io = guardedIo(process.cwd());
if (process.argv[1] === 'fallback') delete io.fs.copyTimes;
const r = await main([], io); process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exitCode = r.exit;`;

for (const kind of ["fifo", "socket", "symlinks"] as const) {
  test(`worktree copy matches Python for ${kind}`, { skip: win }, async (t) => {
    const py = await needPython(t);
    if (!py) return;
    for (const flag of flags) {
      const cwd = fs.realpathSync.native(mkTestTmp("pf-special-"));
      t.after(() => rmTestTmp(cwd));
      const src = path.join(cwd, "src");
      const dest = path.join(cwd, "node_modules");
      const stage = dest + ".foreman-tmp";
      const opts = { cwd, encoding: "utf8", timeout: 5000 } as const;
      fs.mkdirSync(src);
      fs.symlinkSync("src", dest);
      fs.writeFileSync(path.join(cwd, "package-lock.json"), "{}");
      fs.writeFileSync(path.join(src, "regular"), "sibling");
      const setup = kind === "fifo" ? "import os; os.mkfifo('src/pipe')"
        : kind === "socket" ? "import socket; s = socket.socket(socket.AF_UNIX); s.bind('src/sock')"
        : "import os; os.mkfifo('pipe'); os.symlink('../pipe', 'src/link-to-pipe'); os.symlink('/dev/null', 'src/link-to-null')";
      const mk: SpawnSyncReturns<string> = spawnSync(py.executable, [...flag, "-c", setup], opts);
      assert.ifError(mk.error);
      assert.equal(mk.status, 0, mk.stderr);
      const expected: SpawnSyncReturns<string> = spawnSync(py.executable, [...flag, script], opts);
      assert.ifError(expected.error);
      assert.equal(expected.status, 0, expected.stderr);
      assert.equal(expected.stdout, "{}\n");
      assert.equal(fs.existsSync(stage), false);
      if (kind === "fifo") {
        const from = path.join(src, "pipe");
        assert.equal(expected.stderr, `foreman-worktree-setup: failed: [('${from}', '${path.join(stage, "pipe")}', '\`${from}\` is a named pipe')]\n`);
      } else if (kind === "socket") {
        assert.match(expected.stderr, /Operation not supported on socket|No such device or address/);
      } else {
        assert.equal(fs.readlinkSync(path.join(dest, "link-to-pipe")), "../pipe");
        assert.equal(fs.readlinkSync(path.join(dest, "link-to-null")), "/dev/null");
        fs.rmSync(dest, { recursive: true });
        fs.symlinkSync("src", dest);
      }
      for (const copy of kind === "fifo" ? ["copyTimes", "fallback"] : ["copyTimes"]) {
        // Bound the old implementation's synchronous FIFO read in a separate process.
        const actual = spawnSync(process.execPath, ["--input-type=module", "-e", nodePort, copy], opts);
        assert.ifError(actual.error);
        assert.equal(actual.status, expected.status);
        assert.equal(actual.stdout, expected.stdout);
        assert.equal(actual.stderr, expected.stderr);
        assert.equal(fs.existsSync(stage), false);
        if (kind !== "symlinks") assert.equal(fs.readlinkSync(dest), "src");
        else {
          assert.equal(fs.readlinkSync(path.join(dest, "link-to-pipe")), "../pipe");
          assert.equal(fs.readlinkSync(path.join(dest, "link-to-null")), "/dev/null");
          assert.equal(fs.readFileSync(path.join(dest, "regular"), "utf8"), "sibling");
          assert.throws(() => guardedIo(cwd).fs.readFile(path.join(dest, "link-to-null")), /outside the sandbox/);
        }
      }
    }
  });
}

const timestamps = (name: string, link: boolean): [bigint, bigint] => {
  const st = (link ? fs.lstatSync : fs.statSync)(name, { bigint: true });
  return [st.atimeNs, st.mtimeNs];
};

test("worktree copy retains pre-epoch lock freshness and file, directory and symlink times", { skip: win }, async (t) => {
  const cwd = fs.realpathSync.native(mkTestTmp("pf-pre-epoch-"));
  t.after(() => rmTestTmp(cwd));
  const src = path.join(cwd, "src");
  const dest = path.join(cwd, "node_modules");
  fs.mkdirSync(path.join(src, "nested"), { recursive: true });
  fs.symlinkSync("src", dest);
  fs.symlinkSync(".package-lock.json", path.join(src, "lock-link"));
  fs.writeFileSync(path.join(src, ".package-lock.json"), "{}");
  const lock = path.join(cwd, "package-lock.json");
  fs.writeFileSync(lock, "{}");
  fs.utimesSync(lock, 1500000000, 1500000000);
  const cases: [string, boolean, string, string][] = [
    [".package-lock.json", false, "-100000.5", "-100000"], ["nested", false, "-1.125", "1234567.625"], ["lock-link", true, "0", "-0.25"],
  ];
  for (const [name, link, a, m] of cases) (link ? fs.lutimesSync : fs.utimesSync)(path.join(src, name), a, m);
  const io = guardedIo(cwd);
  assert.equal(io.fs.mtime("src/.package-lock.json"), -100000);
  const lockTimes = timestamps(path.join(src, ".package-lock.json"), false);
  assert.match((await worktree([], io)).stderr, /copied from/);
  assert.equal(npmCiReason(cwd), "stale");
  assert.deepEqual(timestamps(path.join(dest, ".package-lock.json"), false), lockTimes);
  for (const [name, link] of cases.slice(1)) {
    // Like shutil, directory/link metadata is read after scanning the directory/reading the link.
    const [a, m] = timestamps(path.join(dest, name), link);
    const [srcA, srcM] = timestamps(path.join(src, name), link);
    assert.equal(m, srcM);
    // Scans can replace the source atime with a nanosecond value: float64 conversion (~119 ns at 2026 epoch)
    // plus Node 22 microsecond truncation can shift it by up to ~1120 ns.
    const drift = a - srcA;
    assert.ok(drift > -2000n && drift < 2000n, `${name}: copied atime ${a}, source atime ${srcA}, drift ${drift} ns`);
  }
});

test("copyTimes keeps drift within 2 us across float64 round-down microsecond boundaries on current epochs", { skip: win }, (t) => {
  const cwd = fs.realpathSync.native(mkTestTmp("pf-copy-boundary-"));
  t.after(() => rmTestTmp(cwd));
  const io = guardedIo(cwd);
  const src = path.join(cwd, "src"), dst = path.join(cwd, "dst");
  fs.writeFileSync(src, "");
  fs.writeFileSync(dst, "");
  // At ~1.79e9 s, float64 rounds half of microsecond boundaries slightly down (~46..119 ns);
  // Node 22's uv_fs_utime truncates float64 toward zero to microseconds, dropping 1000 ns on those boundaries.
  for (const ts of ["1797552735.306392", "1797552735.306393", "1797552500.000001", "1797552500.000002", "1797552500.000006", "1797552500.000007"]) {
    fs.utimesSync(src, ts, ts);
    const [srcA, srcM] = timestamps(src, false);
    io.fs.copyTimes!("src", "dst");
    const [a, m] = timestamps(dst, false);
    const aDrift = a - srcA;
    const mDrift = m - srcM;
    assert.ok(aDrift > -2000n && aDrift < 2000n, `${ts}: atime ${a}, srcA ${srcA}, drift ${aDrift} ns`);
    assert.ok(mDrift > -2000n && mDrift < 2000n, `${ts}: mtime ${m}, srcM ${srcM}, drift ${mDrift} ns`);
  }
});

test("copyTimes retains zero, small fractions and distinct positive and negative times", { skip: win }, (t) => {
  const cwd = fs.realpathSync.native(mkTestTmp("pf-copy-times-"));
  t.after(() => rmTestTmp(cwd));
  const io = guardedIo(cwd);
  const src = path.join(cwd, "src"), dst = path.join(cwd, "dst");
  for (const kind of ["file", "dir", "link"]) {
    for (const p of [src, dst]) {
      if (kind === "file") fs.writeFileSync(p, "");
      else if (kind === "dir") fs.mkdirSync(p);
      else fs.symlinkSync("absent", p);
    }
    const link = kind === "link";
    for (const [a, m] of [["-100000", "-1"], ["-86400", "-100000.5"], ["-0.25", "-1.125"], ["0", "1234567.625"], ["-0", "1e-7"], ["-0.000125", "2000000000.125"]] as const) {
      (link ? fs.lutimesSync : fs.utimesSync)(src, a, m);
      const saved = timestamps(src, link);
      if (!link) assert.ok(Math.abs(io.fs.mtime(src)! - Number(saved[1]) / 1e9) < 1e-9, `${kind}: mtime ${m}`);
      io.fs.copyTimes!(src, dst, { followSymlinks: !link });
      assert.deepEqual(timestamps(dst, link), saved, `${kind}: ${a}, ${m}`);
    }
    for (const p of [src, dst]) fs.rmSync(p, { recursive: true });
  }
});
