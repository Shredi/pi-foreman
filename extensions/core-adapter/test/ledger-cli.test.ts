// TypeScript twins of the Python tests of ledger.py (tests/test_ledger_item_limit.py, tests/test_ledger_stdout_utf8.py, the ledger.py case of
// tests/test_ledger_lock.py), run through the port's `main`; the twin table is .workflow/scratch/ledger-twins.md. Plus the io-only check: the port reaches the
// outside only through `io`.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";
import { main, runLedger } from "../ledger-cli.ts";
import { isLiveLedgerName, itemLengths, itemLineRefusal, ITEM_LINE_MAX } from "../ledgerrules.ts";
import { moduleData } from "../parity-ports.ts";
import { applyVolatile, checkPortFile, createFileRoot, guardedIo, throwingSpawner, type PortIo } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const SHORT = "- [ ] 1. short\n- [ ] V. verify\n";

/** A fresh `.workflow/LEDGER-x.md` in a temp dir (as the Python setUp) and the port's `main` on it. */
function fixture(text = SHORT) {
  const base = fs.realpathSync.native(mkTestTmp("ledger-cli-"));
  const dir = path.join(base, ".workflow");
  fs.mkdirSync(dir);
  const file = path.join(dir, "LEDGER-x.md");
  fs.writeFileSync(file, text, "utf8");
  return {
    base,
    dir,
    file,
    run: (...args: string[]) => main(["-f", file, ...args], guardedIo(base)),
    read: () => fs.readFileSync(file, "utf8"),
    done: () => rmTestTmp(base),
  };
}

describe("twins of tests/test_ledger_item_limit.py", () => {
  test("test_note_over_limit_refused", async () => {
    const f = fixture();
    try {
      const r = await f.run("note", "1", "n".repeat(1000));
      assert.equal(r.exit, 1);
      assert.ok(r.stderr.includes("keep evidence in a file and link it"), r.stderr);
      assert.ok(f.read().includes("short\n"));
    } finally {
      f.done();
    }
  });

  test("test_add_and_mark_note_over_limit_refused", async () => {
    const f = fixture();
    try {
      assert.equal((await f.run("add", "a".repeat(1000))).exit, 1);
      assert.equal((await f.run("mark", "1", "m".repeat(1000))).exit, 1);
      assert.equal(f.read(), SHORT);
    } finally {
      f.done();
    }
  });

  test("test_note_within_limit_passes", async () => {
    const f = fixture();
    try {
      assert.equal((await f.run("note", "1", "n".repeat(100))).exit, 0);
    } finally {
      f.done();
    }
  });

  // The write guard (ledger_guard_write.py) is ported in step 06; its rules live in ledgerrules.ts and are what this twin checks: the same limit, the same
  // refusal text, the item lengths the growth rule compares. The hook's allow/deny decision itself is not part of this port.
  test("test_write_guard_refuses_growth_only (rules part: limit, refusal text, lengths)", () => {
    const over = `- [ ] 1. ${"w".repeat(1100)}`;
    assert.equal(itemLengths(`${over}\n`)["1"]![0]! > ITEM_LINE_MAX, true);
    assert.ok(itemLineRefusal("1", 1109).includes("keep evidence in a file and link it"));
    // a checkbox flip keeps the length, "more" grows it: the growth rule compares exactly these numbers
    assert.deepEqual(itemLengths(`${over.replace("[ ]", "[x]")}\n`), itemLengths(`${over}\n`));
    assert.ok(itemLengths(`${over}more\n`)["1"]![0]! > itemLengths(`${over}\n`)["1"]![0]!);
  });

  test("test_write_guard_ignores_other_files (rules part: live ledger names)", () => {
    assert.equal(isLiveLedgerName("notes.md"), false);
    assert.equal(isLiveLedgerName("LEDGER-x.md"), true);
  });
});

describe("twin of tests/test_ledger_stdout_utf8.py", () => {
  test("test_note_echo_is_utf8_under_a_cp1252_stdout", async () => {
    // Python's subject is the interpreter's stdout encoding; the port returns text and the adapter encodes it as UTF-8, so the echo keeps the em dash and no cp1252 byte.
    const f = fixture("- [ ] 1. first\n- [ ] V. verify\n");
    try {
      const r = await f.run("note", "1", "a — b");
      assert.equal(r.exit, 0, r.stderr);
      const bytes = Buffer.from(r.stdout, "utf8");
      assert.ok(bytes.includes(Buffer.from("a — b", "utf8")));
      assert.ok(!bytes.includes(Buffer.from([0x97])));
      assert.ok(f.read().includes("a — b"));
    } finally {
      f.done();
    }
  });

  test("a lone surrogate in an argument prints as ? (errors=replace)", async () => {
    const f = fixture();
    try {
      const r = await f.run("note", "1", "x\ud800y");
      assert.equal(r.exit, 0, r.stderr);
      assert.ok(r.stdout.includes("x?y"), r.stdout);
    } finally {
      f.done();
    }
  });
});

describe("twin of tests/test_ledger_lock.py::test_status_with_no_ledger_bound_is_ledger_pys_own_answer (the ledger.py half)", () => {
  test("status with no ledger bound: exit 1 and the 'no ledger of its own' text", async () => {
    const base = fs.realpathSync.native(mkTestTmp("ledger-cli-"));
    try {
      const r = await main(["status"], guardedIo(base, { env: { CLAUDE_CODE_SESSION_ID: "no-such-session", TMPDIR: base } }));
      assert.equal(r.exit, 1);
      assert.equal(r.stdout, "");
      assert.ok(r.stderr.includes("no ledger of its own"), r.stderr);
      assert.deepEqual(fs.readdirSync(base), []);
    } finally {
      rmTestTmp(base);
    }
  });
});

describe("io only: the port reaches the outside through `io`", () => {
  const PORT_FILES = ["ledger-cli.ts", "ledgercore.ts", "ledgerargs.ts", "ledgerrules.ts", "pytext.ts"].map((n) => path.resolve(import.meta.dirname, "..", n));

  test("a run with a throwing spawner and fetch, and a file root that refuses everything outside its sandbox", async () => {
    const f = fixture();
    const outside = fs.realpathSync.native(mkTestTmp("ledger-outside-"));
    try {
      fs.writeFileSync(path.join(outside, "LEDGER-o.md"), SHORT);
      const io: PortIo = guardedIo(f.base);
      assert.equal(io.spawn, throwingSpawner);
      // inside the sandbox: works with every effect through io.fs
      const ok = await main(["-f", f.file, "note", "1", "x"], io);
      assert.equal(ok.exit, 0, ok.stderr);
      // outside the sandbox: the root throws, the port answers with its own OSError-branch refusal and touches nothing
      const out = await main(["-f", path.join(outside, "LEDGER-o.md"), "note", "1", "x"], io);
      assert.equal(out.exit, 1);
      assert.ok(out.stderr.startsWith("ledger: "), out.stderr);
      assert.equal(fs.readFileSync(path.join(outside, "LEDGER-o.md"), "utf8"), SHORT);
      assert.deepEqual(fs.readdirSync(outside), ["LEDGER-o.md"]);
      // a relative path that climbs out of the sandbox
      const up = await main(["-f", "../../escape.md", "add", "x"], io);
      assert.equal(up.exit, 1);
      // no ledger resolved and a marker path outside the sandbox: still no escape, and no spawn
      const none = await main(["status"], guardedIo(f.base, { env: { CLAUDE_CODE_SESSION_ID: "s1", TMPDIR: outside } }));
      assert.equal(none.exit, 1);
      assert.deepEqual(fs.readdirSync(outside), ["LEDGER-o.md"]);
    } finally {
      f.done();
      rmTestTmp(outside);
    }
  });

  test("a spawn or fetch in a run would fail loudly (the stubs the kit hands in)", async () => {
    const f = fixture();
    try {
      const io = guardedIo(f.base);
      await assert.rejects(io.spawn("echo", [], {} as never), /spawn outside io/);
      await assert.rejects(io.fetch("http://example.invalid"), /fetch outside io/);
    } finally {
      f.done();
    }
  });

  test("the port files import no fs, child_process or network module and call no global fetch (kit: checkPortFile)", () => {
    for (const file of PORT_FILES) assert.deepEqual(checkPortFile(file), [], file);
  });

  test("the file root of a run is the sandbox only (createFileRoot refuses a path outside)", () => {
    const f = fixture();
    try {
      const root = createFileRoot(f.base, { cwd: f.base });
      assert.throws(() => root.readFile(path.join(f.base, "..", "x")), /outside the sandbox/);
    } finally {
      f.done();
    }
  });
});

describe("parity data files of the ledger module (parity/ledger/)", () => {
  test("the volatile field names the temp file of a save, and only it", async () => {
    const f = fixture();
    try {
      const names: string[] = [];
      const root = createFileRoot(f.base, { cwd: f.base, onEffect: (e) => void names.push(JSON.stringify(e)) });
      const r = await main(["-f", f.file, "note", "1", "x"], guardedIo(f.base, { fs: root }));
      assert.equal(r.exit, 0, r.stderr);
      const data = moduleData("ledger");
      assert.equal(data.badVolatile.length, 0);
      assert.equal(data.volatile.length, 1);
      const joined = names.join("\n");
      assert.match(joined, /\.ledger-[a-z0-9_]{8}\.tmp/);
      const clean = applyVolatile(joined, data.volatile);
      assert.doesNotMatch(clean, /\.ledger-[a-z0-9_]{8}\.tmp/);
      assert.match(clean, /<ledger-temp-name>/);
      assert.match(clean, /LEDGER-x\.md/);
      assert.deepEqual(data.roots, [".workflow"]);
    } finally {
      f.done();
    }
  });

  test("mark sweeps to .done.md via FileRoot only (no node:fs)", async () => {
    const f = fixture();
    try {
      const r = await main(["-f", f.file, "mark", "1", "done"], guardedIo(f.base));
      assert.equal(r.exit, 0, r.stderr);
      assert.equal(f.read(), "Done: LEDGER-x.done.md | Log: LEDGER-x.log\n- [ ] V. verify\n");
      assert.equal(fs.readFileSync(path.join(f.dir, "LEDGER-x.done.md"), "utf8"), "- [x] 1. short — done\n");
    } finally {
      f.done();
    }
  });
});

describe("Python semantics reached by the port, not covered by a live case", () => {
  test("text-mode newline translation on Windows: every \\n of stdout and stderr goes out as \\r\\n (Python's text-mode streams), elsewhere unchanged", () => {
    const f = fixture();
    try {
      const io = guardedIo(f.base);
      const ctx = { fs: io.fs, env: {}, cwd: io.cwd };
      const win = runLedger(["-f", f.file, "status"], ctx, { platform: "win32" });
      assert.equal(win.stdout, `${f.file}: 2 open item(s)\r\n  - [ ] 1. short\r\n  - [ ] V. verify\r\n`);
      const bad = runLedger(["-f", f.file, "note", "9", "x"], ctx, { platform: "win32" });
      assert.equal(bad.stderr, `ledger: item 9 not found in ${f.file}\r\n`);
      assert.equal(runLedger(["-f", f.file, "status"], ctx, { platform: "linux" }).stdout.includes("\r"), false);
    } finally {
      f.done();
    }
  });
});
