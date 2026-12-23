import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { main as pressure } from "../foreman-pressure.ts";
import { main as updateCheck } from "../foreman-update-check.ts";
import { main as worktree } from "../foreman-worktree-setup.ts";
import { guardedIo } from "../paritykit.ts";
import { pyPathFor } from "../pypath.ts";
import { defaultSpawner } from "../spawn.ts";
import { TARGETS } from "./parity-fuzz-targets.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const win = process.platform === "win32";
const flags = { skip: win };
const childScript = `const fs = require('node:fs');
process.on('SIGTERM', () => {});
fs.writeFileSync('pid', String(process.pid));
setInterval(() => fs.appendFileSync('marker', '.'), 10);
setTimeout(() => process.exit(0), 8000);
`;

for (const kind of ["direct", "vm_stat", "npm ci"]) {
  test(`${kind} timeout waits for the SIGTERM-ignoring child to die and stop writing`, flags, async (t) => {
    const dir = fs.realpathSync.native(mkTestTmp("pf-timeout-"));
    const pidFile = path.join(dir, "pid");
    const marker = path.join(dir, "marker");
    t.after(() => {
      if (fs.existsSync(pidFile)) {
        try { process.kill(Number(fs.readFileSync(pidFile)), "SIGKILL"); }
        catch (e) { assert.equal((e as NodeJS.ErrnoException).code, "ESRCH"); }
      }
      rmTestTmp(dir);
    });
    if (kind === "direct") {
      const res = await defaultSpawner(process.execPath, ["-e", childScript], { cwd: dir, timeoutMs: 1200 });
      assert.equal(res.timedOut, true);
      assert.equal(res.code, null);
    } else {
      const tool = kind === "vm_stat" ? kind : "npm";
      const tools = path.join(dir, "tools");
      fs.mkdirSync(tools);
      fs.writeFileSync(path.join(tools, tool), `#!/usr/bin/env node\n${childScript}`, { mode: 0o755 });
      const env = { PATH: `${tools}${path.delimiter}${path.dirname(process.execPath)}` };
      const io = guardedIo(dir, { env, spawn: async (cmd, argv, opts) => {
        if (tool === "vm_stat" && cmd === "/usr/sbin/sysctl") {
          assert.deepEqual(argv, ["-n", "hw.memsize", "vm.swapusage"]);
          assert.equal(opts.timeoutMs, 5000);
          return { code: 0, stdout: "34359738368\ntotal = 10240.00M used = 9052.44M free = 1187.56M\n", stderr: "", timedOut: false };
        }
        assert.equal(cmd, tool === "npm" ? path.join(tools, tool) : tool);
        assert.equal(opts.timeoutMs, tool === "npm" ? 540_000 : 5000);
        const previous = process.env.FOREMAN_SPAWN_GUARD_EXEMPT;
        if (tool === "npm") process.env.FOREMAN_SPAWN_GUARD_EXEMPT = "1";
        try {
          return await defaultSpawner(cmd, argv, tool === "npm" ? { ...opts, timeoutMs: 1200 } : opts);
        } finally {
          if (previous === undefined) delete process.env.FOREMAN_SPAWN_GUARD_EXEMPT;
          else process.env.FOREMAN_SPAWN_GUARD_EXEMPT = previous;
        }
      } });
      if (tool === "vm_stat") {
        const out = await pressure(["sample", "--state=state", "--limits={}"], io, { platform: "darwin" });
        assert.equal(JSON.parse(out.stdout).host.freeMemMB, null);
        assert.equal(JSON.parse(out.stdout).host.swapUsedMB, 9052);
      } else {
        fs.symlinkSync("absent", path.join(dir, "node_modules"));
        fs.writeFileSync(path.join(dir, "package-lock.json"), "{}");
        assert.match((await worktree([], io)).stderr, /timed out after 540 seconds/);
      }
    }
    const size = fs.statSync(marker).size;
    await delay(80);
    assert.equal(fs.statSync(marker).size, size, "no writes after timeout returns");
    assert.throws(() => process.kill(Number(fs.readFileSync(pidFile)), 0), { code: "ESRCH" });
  });
}

test("POSIX timeout reaps the direct child even if a descendant holds its pipes", flags, async () => {
  const script = `const {spawn}=require('node:child_process');
const child=spawn(process.execPath,['-e','setTimeout(() => {}, 4000)'],{stdio:['ignore',1,2],detached:true});
console.log(process.pid, child.pid);
child.unref();
setTimeout(() => {}, 5000);`;
  const start = Date.now();
  const res = await defaultSpawner(process.execPath, ["-e", script], { timeoutMs: 1200 });
  const [pid, descendant] = res.stdout.trim().split(" ").map(Number);
  try {
    assert.equal(res.timedOut, true);
    assert.equal(res.signal, "SIGKILL");
    assert.ok(Date.now() - start < 3000, "an inherited pipe must not keep the timed-out call pending");
    assert.ok(pid);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } finally {
    if (descendant) {
      try { process.kill(descendant, "SIGKILL"); }
      catch (e) { assert.equal((e as NodeJS.ErrnoException).code, "ESRCH"); }
    }
  }
});

test("PyPath retains its two-operand join API", () => {
  for (const platform of ["linux", "win32"]) assert.equal(pyPathFor(platform).join.length, 2);
});

test("update-check argparse fuzz answers distinguish explicit lock paths", () => {
  const target = TARGETS.find(({ name }) => name === "foreman_update_check_argparse")!;
  assert.notDeepEqual(target.ts("c"), target.ts("g"));
});

test("POSIX link targets round-trip surrogateescaped bytes without weakening containment", flags, (t) => {
  const dir = fs.realpathSync.native(mkTestTmp("pf-raw-link-"));
  t.after(() => rmTestTmp(dir));
  const io = guardedIo(dir);
  const raw = Buffer.from([0x61, 0xff, 0x62]);
  fs.symlinkSync(raw, path.join(dir, "fixture"));
  assert.equal(io.fs.readlink!("fixture"), "a\udcffb");
  io.fs.symlink!("a\udcffb", "copy");
  assert.deepEqual(fs.readlinkSync(path.join(dir, "copy"), { encoding: "buffer" }), raw);
  assert.throws(() => io.fs.realpath("copy"), /link target is not valid UTF-8/);
  assert.equal(io.fs.realpathRaw!("copy"), path.join(dir, "a\udcffb"));
  io.fs.symlink!("../a\udcffb", "escaping");
  assert.throws(() => io.fs.realpathRaw!("escaping"), /outside the sandbox/);
  assert.throws(() => io.fs.symlink!("a\udcffb", "../escaping"), /outside the sandbox/);
});

test("worktree copy preserves raw bytes in nested symlink targets", flags, async (t) => {
  const dir = fs.realpathSync.native(mkTestTmp("pf-raw-copy-"));
  t.after(() => rmTestTmp(dir));
  fs.mkdirSync(path.join(dir, "dependencies", "nested"), { recursive: true });
  fs.symlinkSync(Buffer.from([0x61, 0xff, 0x62]), path.join(dir, "dependencies", "nested", "dangling"));
  fs.symlinkSync("dependencies", path.join(dir, "node_modules"));
  fs.writeFileSync(path.join(dir, "package-lock.json"), "{}");
  assert.match((await worktree([], guardedIo(dir))).stderr, /copied from/);
  assert.deepEqual(fs.readlinkSync(path.join(dir, "node_modules", "nested", "dangling"), { encoding: "buffer" }), Buffer.from([0x61, 0xff, 0x62]));
});

test("POSIX diagnostics escape raw paths on stderr rather than substituting U+FFFD", flags, async (t) => {
  const dir = fs.realpathSync.native(mkTestTmp("pf-raw-diagnostics-"));
  t.after(() => rmTestTmp(dir));
  const io = guardedIo(dir);
  assert.equal((await updateCheck(["--lock", "a\udcffb"], io)).stderr, "cannot read a\\udcffb: No such file or directory\n");
  assert.equal((await worktree(["a\udcffb"], io)).stderr, `foreman-worktree-setup: node_modules is not a link in ${dir}/a\\udcffb: nothing to do\n`);
});

test("Darwin pressure reports EILSEQ with the raw name when APFS refuses state creation", { skip: process.platform !== "darwin" }, async (t) => {
  const dir = fs.realpathSync.native(mkTestTmp("pf-raw-state-"));
  t.after(() => rmTestTmp(dir));
  const io = guardedIo(dir);
  fs.writeFileSync(path.join(dir, "host"), "{}");
  const raw = Buffer.concat([Buffer.from(`${dir}/a`), Buffer.from([0xff]), Buffer.from("b")]);
  try { fs.writeFileSync(raw, ""); }
  catch (e) { assert.equal((e as NodeJS.ErrnoException).code, "EILSEQ"); }
  if (fs.existsSync(raw)) { t.skip("fixture filesystem accepts raw names"); return; }
  const out = await pressure(["sample", "--state=a\udcffb", "--limits={}", "--fixture=host"], io);
  assert.equal(out.exit, 1);
  assert.match(out.stderr, /^OSError: \[Errno 92\] Illegal byte sequence: '.*\/a\\udcffb\.[a-f\d]{8}\.tmp'\n$/);
});

for (const kind of ["staging mkdir", "unlink", "stale staging dir"]) {
  test(`worktree ${kind} reports Python filesystem diagnostics`, { skip: win || process.getuid?.() === 0 }, async (t) => {
    const dir = fs.realpathSync.native(mkTestTmp("pf-readonly-worktree-"));
    const checkout = path.join(dir, "checkout");
    const stage = path.join(checkout, "node_modules.foreman-tmp");
    const nodeModules = path.join(checkout, "node_modules");
    fs.mkdirSync(checkout);
    t.after(() => {
      fs.chmodSync(checkout, 0o700);
      if (kind === "stale staging dir") fs.chmodSync(stage, 0o700);
      rmTestTmp(dir);
    });
    if (kind !== "unlink") fs.mkdirSync(path.join(dir, "source"));
    fs.symlinkSync("../source", nodeModules);
    fs.writeFileSync(path.join(checkout, "package-lock.json"), "{}");
    if (kind === "stale staging dir") {
      fs.mkdirSync(stage);
      fs.writeFileSync(path.join(stage, "retained"), "");
      fs.chmodSync(stage, 0o500);
    } else fs.chmodSync(checkout, 0o500);
    const io = guardedIo(dir, { cwd: checkout });
    const out = await worktree([], io);
    const expected = kind === "stale staging dir" ? `[Errno 17] File exists: '${stage}'`
      : `[Errno 13] Permission denied: '${kind === "unlink" ? nodeModules : stage}'`;
    assert.equal(out.stderr, `foreman-worktree-setup: failed: ${expected}\n`);
    assert.ok(fs.lstatSync(nodeModules).isSymbolicLink());
  });
}
