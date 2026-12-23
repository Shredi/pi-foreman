import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { main as pressure } from "../foreman-pressure.ts";
import { main as update } from "../foreman-update-check.ts";
import { blobOfBytes, Normaliser, replaySpawner } from "../paritykit.ts";
import { defaultSpawner } from "../spawn.ts";
import { needPython, runLive } from "./_parity.ts";

const flags = [["-X", "utf8", "-E", "-s"], ["-E", "-s"]];
const scripts = path.resolve(import.meta.dirname, "../../../scripts");
const win = process.platform === "win32";
const env = { PATH: ".", LANG: "C" };
const invalid = "'utf-8' codec can't decode";

test("Darwin pressure ignores vm_stat with invalid stdout and never decodes discarded stderr", { skip: win }, async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const sysctl = "34359738368\ntotal = 10240.00M used = 9052.44M free = 1187.56M\n";
  for (const badStdout of [true, false]) {
    const code = `import sys\nsys.dont_write_bytecode = True\nsys.path.insert(0, ${JSON.stringify(scripts)})\nimport foreman_pressure as p\np.sys.platform = 'darwin'\np._load_per_core = lambda *a: None\np._free_disk_gb = lambda *a: None\nrun = p.subprocess.run\ndef spawn(argv, **kwargs):\n    if argv == ['/usr/sbin/sysctl', '-n', 'hw.memsize', 'vm.swapusage']:\n        assert kwargs['env']['LC_ALL'] == 'C'\n        return p.subprocess.CompletedProcess(argv, 0, stdout=${JSON.stringify(sysctl)})\n    return run(argv, **kwargs)\np.subprocess.run = spawn\nsys.exit(p.main())`;
    const results = await runLive(py, {
      python: { code }, env, flagSets: flags, argv: ["sample", "--state=state", '--limits={"minFreeMemMB": 1024}'],
      spawn: async (cmd, argv, opts) => {
        if (cmd !== "/usr/sbin/sysctl") return defaultSpawner(cmd, argv, opts);
        assert.deepEqual(argv, ["-n", "hw.memsize", "vm.swapusage"]);
        assert.equal(opts.env?.LC_ALL, "C");
        return { code: 0, stdout: sysctl, stderr: "", timedOut: false };
      },
      setup: ({ cwd }) => fs.writeFileSync(path.join(cwd, "vm_stat"), `#!${py.executable}\nimport os\nos.write(1, b'Pages free: 256.\\n${badStdout ? "\\xff\\n" : ""}')\nos.write(2, b'\\xff')\n`, { mode: 0o755 }),
      volatile: [{ name: "at", pattern: /(?<="at": ")[0-9T:Z-]+(?=")/, reason: "fresh UTC clock" }],
      main: (argv, io) => pressure(argv, { ...io, fs: { ...io.fs, statfs: undefined } }, { platform: "darwin", cpus: () => [] }),
    });
    for (const r of results) {
      assert.equal(r.ts.exit, 0, r.ts.stderr);
      assert.equal(r.comparison.equal, true, JSON.stringify(r.comparison.diffs));
      const out = JSON.parse(r.ts.stdout);
      assert.equal(out.host.freeMemMB, badStdout ? null : 1);
      assert.equal(out.host.swapUsedMB, 9052);
      assert.equal(out.level, badStdout ? "ok" : "critical");
    }
  }
});

for (const [label, stdout, stderr, status, message] of [
  ["stdout before stderr", "abcdef1\\xff", "\\xff", 0, "byte 0xff in position 7: invalid start byte"],
  ["stderr on nonzero exit", "abcdef1\\n", "warn: \\xff", 128, "byte 0xff in position 6: invalid start byte"],
  ["invalid continuation", "\\xe1A", "", 0, "byte 0xe1 in position 0: invalid continuation byte"],
  ["incomplete sequence at EOF", "\\xe1\\x80", "", 0, "bytes in position 0-1: unexpected end of data"],
] as const) {
  test(`update check strictly decodes git ${label}`, { skip: win }, async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const results = await runLive(py, {
      python: { script: path.join(scripts, "foreman_update_check.py") }, env, flagSets: flags,
      files: { lock: JSON.stringify({ packages: [{ name: "pi-claude-bridge", version: "github:fixture/fixture" }] }) },
      argv: ["--json", "--lock=lock"], packageRoot: ".", spawn: defaultSpawner, main: update,
      setup: ({ cwd }) => fs.writeFileSync(path.join(cwd, "git"), `#!${py.executable}\nimport os\nos.write(1, b'${stdout}')\nos.write(2, b'${stderr}')\nraise SystemExit(${status})\n`, { mode: 0o755 }),
    });
    for (const r of results) {
      assert.equal(r.python.exit, 1);
      assert.equal(r.python.stderr.trimEnd().split("\n").at(-1), `UnicodeDecodeError: ${invalid} ${message}`);
      // Traceback frame paths are not part of the port CLI's diagnostic.
      assert.deepEqual({ exit: r.ts.exit, stdout: r.ts.stdout, stderr: r.ts.stderr },
        { exit: 1, stdout: "", stderr: `UnicodeDecodeError: ${invalid} ${message}\n` });
    }
  });
}

test("replayed child results retain invalid stream bytes on exit or timeout", async () => {
  const norm = new Normaliser({});
  const cwd = "/fixture";
  const opts = { recordNorm: norm, sandboxNorm: norm, baseEnv: {}, cwd };
  const a = Buffer.from([255]), b = Buffer.from([0xe1, 0x80]);
  for (const error of [undefined, "TimeoutExpired"]) {
    const replay = replaySpawner([{ argv: ["git"], cwd, stdin: "", env: {}, exit: error ? null : 0, stdout: blobOfBytes(a), stderr: blobOfBytes(b), error }], opts);
    const result = await replay.spawn("git", [], { timeoutMs: 1 });
    assert.deepEqual(result.rawStdout, a);
    assert.deepEqual(result.rawStderr, b);
    assert.equal(result.timedOut, Boolean(error));
  }
});

test("defaultSpawner preserves normal result shape and caps decoded UTF-16 output, not raw byte count", async () => {
  const small = await defaultSpawner(process.execPath, ["-e", 'process.stdout.write("é"); process.stderr.write("日本");'], { timeoutMs: 5000 });
  assert.deepEqual(small, { code: 0, stdout: "é", stderr: "日本", timedOut: false });
  const big = await defaultSpawner(process.execPath, ["-e", 'process.stdout.write("日".repeat(2 ** 21));'], { timeoutMs: 5000 });
  assert.equal(big.code, 0);
  assert.match(big.stdout, /^日+$/u);
  assert.ok(big.stdout.length >= 2 ** 20 && big.stdout.length < 2 ** 20 + 65536);
  assert.equal(big.rawStdout, undefined);
});
