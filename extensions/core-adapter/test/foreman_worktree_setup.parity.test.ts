import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { main } from "../foreman-worktree-setup.ts";
import { defaultSpawner } from "../spawn.ts";
import { needPython, runLive, type LiveCase, type Observed, type RecordRoots } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const script = path.resolve(import.meta.dirname, "../../../scripts/foreman_worktree_setup.py");
const flagSets = [["-X", "utf8", "-E", "-s"], ["-E", "-s"]];
const win = process.platform === "win32";
const eol = win ? "\r\n" : "\n";
const npmMissingEnv = { PATH: "empty-tools" };
const linkDir = (target: string, dest: string) => fs.symlinkSync(target, dest, win ? "junction" : "dir");
const content = "export default 42;\n";

function trees(roots: RecordRoots) {
  const nm = path.join(roots.repoTop, "node_modules");
  fs.mkdirSync(path.join(nm, "pkg", "nested"), { recursive: true });
  fs.writeFileSync(path.join(nm, "pkg", "nested", "index.js"), content);
  for (const dir of [roots.cwd, path.join(roots.cwd, "alternate"), path.join(roots.cwd, "café")]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package-lock.json"), "{}");
    linkDir(nm, path.join(dir, "node_modules"));
  }
}

function broken(roots: RecordRoots) {
  const absent = path.join(roots.repoTop, "absent");
  linkDir(absent, path.join(roots.cwd, "node_modules"));
  fs.writeFileSync(path.join(roots.cwd, "package-lock.json"), "{}");
}

function pythonWrapper(before: string, after = "") {
  return { code: `import os, runpy, sys\nsys.argv[0] = ${JSON.stringify(script)}\n${before}\ncode = runpy.run_path(sys.argv[0])['main']()\n${after}\nsys.exit(code)` };
}

async function verify(t: TestContext, c: Partial<LiveCase>, line: RegExp, copiedInto?: string, check?: (side: Observed) => void): Promise<void> {
  const py = await needPython(t);
  if (!py) return;
  const results = await runLive(py, { python: { script }, main, flagSets, env: npmMissingEnv, ...c });
  assert.deepEqual(results.map((r) => r.flags), flagSets);
  for (const r of results) {
    assert.equal(r.comparison.equal, true, `${r.flags.join(" ")}: ${JSON.stringify(r.comparison.diffs)}`);
    for (const side of [r.python, r.ts]) {
      assert.equal(side.exit, 0);
      assert.equal(side.stdout, `{}${eol}`);
      assert.match(side.stderr, line);
      assert.deepEqual(side.stderr.split(eol).length, 2);
      if (copiedInto) {
        assert.equal(side.writes.size, 1);
        const [file, bytes] = side.writes.entries().next().value!;
        assert.ok(file.endsWith(path.join(copiedInto, "node_modules", "pkg", "nested", "index.js")), file);
        assert.equal(bytes.toString(), content);
      }
      check?.(side);
    }
  }
}

/** runLive gives Python a regular file as stdin. Here Python puts a pipe there that already holds the bytes and is closed for writing, before the script looks. */
function readyPipe(stdin: string): Partial<LiveCase> {
  return { stdin, python: pythonWrapper(`r, w = os.pipe()\nos.write(w, ${JSON.stringify(stdin)}.encode())\nos.close(w)\nos.dup2(r, sys.stdin.fileno())`) };
}

for (const [label, stdin] of [["empty", ""], ["malformed", "{invalid"]] as const) {
  test(`${label} pipe stdin still materialises cwd`, (t) => verify(t, { setup: trees, ...readyPipe(stdin) }, /copied from/, "cwd"));
}

test("pipe stdin chooses worktreePath on POSIX and is ignored on Windows", (t) => verify(t, {
  setup: trees,
  ...readyPipe('{"worktreePath":"alternate"}'),
  main: (argv, io) => main(argv, win ? { ...io, stdin: "" } : io),
}, /copied from/, win ? "cwd" : "alternate"));

const alternate = '{"worktreePath":"alternate"}';
function regularInput(stdin: string): Partial<LiveCase> {
  return {
    setup: trees, stdin: "",
    main: (argv, io) => main(argv, { ...io, stdin }),
    files: { "stdin.json": stdin },
    python: pythonWrapper("with open('stdin.json', 'rb') as f:\n    os.dup2(f.fileno(), sys.stdin.fileno())"),
  };
}

test("regular-file stdin chooses worktreePath on both platforms", (t) => verify(t, regularInput(alternate), /copied from/, "alternate"));
test("argv overrides a different worktreePath", (t) => verify(t, { ...regularInput(alternate), argv: ["."] }, /copied from/, "cwd"));
test("even an empty argv[0] overrides a different worktreePath", (t) => verify(t, { ...regularInput(alternate), argv: [""] }, /copied from/, "cwd"));
test("truthy non-string worktreePath fails without materialising either tree", async (t) => {
  await verify(t, { ...regularInput('{"worktreePath":true}'), volatile: [] }, /failed: .*bool/, undefined, (side) => {
    assert.equal(side.writes.size, 0);
  });
});

// Junction fixtures work without the Windows symlink privilege; these two cases need true symlinks.
function canSymlink(t: TestContext): boolean {
  if (!win) return true;
  const dir = mkTestTmp("pf-worktree-link-probe-");
  t.after(() => rmTestTmp(dir));
  try {
    fs.mkdirSync(path.join(dir, "target"));
    fs.symlinkSync("target", path.join(dir, "link"), "dir");
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES") throw e;
    t.skip("Windows directory symlinks require the symlink privilege");
    return false;
  }
}

test("stale staging symlink fails: neither side removes the link or alters its external target", async (t) => {
  if (!canSymlink(t)) return;
  const tmp = "node_modules.foreman-tmp";
  const sentinel = path.join("..", "tmp", "sentinel");
  await verify(t, {
    setup(roots) {
      trees(roots);
      fs.writeFileSync(path.join(roots.tmp, "sentinel"), "inside external target");
      fs.symlinkSync(roots.tmp, path.join(roots.cwd, tmp), "dir");
    },
    python: pythonWrapper("", `assert os.path.islink(${JSON.stringify(tmp)}) and (os.path.islink('node_modules') or getattr(os.path, 'isjunction', lambda _: False)('node_modules'))\nassert open(${JSON.stringify(sentinel)}).read() == 'inside external target'`),
    async main(argv, io) {
      const out = await main(argv, io);
      assert.notEqual(io.fs.readlink?.(tmp), null);
      assert.notEqual(io.fs.readlink?.("node_modules"), null);
      assert.equal(io.fs.readFile(sentinel).toString(), "inside external target");
      return out;
    },
  }, win ? /failed: \[WinError 183\]/ : /failed: \[Errno \d+\] File exists/, undefined, (side) => {
    assert.equal(side.writes.size, 0);
    assert.deepEqual(side.ops, []);
  });
});

test("copies nested file and preserves relative symlink", async (t) => {
  if (!canSymlink(t)) return;
  await verify(t, {
    setup(roots) {
      trees(roots);
      fs.symlinkSync("pkg", path.join(roots.repoTop, "node_modules", "alias"), "dir");
    },
    python: pythonWrapper("", "assert os.readlink('node_modules/alias') == 'pkg'\nassert open('node_modules/alias/nested/index.js').read() == 'export default 42;\\n'"),
    async main(argv, io) {
      const out = await main(argv, io);
      assert.equal(io.fs.readlink?.("node_modules/alias"), "pkg");
      assert.equal(io.fs.readFile("node_modules/alias/nested/index.js").toString(), content);
      return out;
    },
  }, /copied from/, "cwd");
});

test("live POSIX copytree permission errors flatten in scandir order; root scandir errors stay direct", { skip: win || process.getuid?.() === 0 }, async (t) => {
  const quoted = `a'"\\.js`;
  for (const [label, unreadable] of [["one", [quoted]], ["many", ["z.js", quoted, "nested/index.js", "denied"]], ["root", [".."]]] as const) {
    await t.test(label, (t) => verify(t, {
      volatile: [],
      setup(roots) {
        trees(roots);
        const pkg = path.join(roots.repoTop, "node_modules", "pkg");
        fs.writeFileSync(path.join(pkg, "z.js"), "z");
        fs.writeFileSync(path.join(pkg, quoted), "quoted");
        fs.mkdirSync(path.join(pkg, "denied"));
      },
      python: pythonWrapper(`pkg = os.path.join(os.path.realpath('node_modules'), 'pkg')\nfiles = [os.path.normpath(os.path.join(pkg, p)) for p in ${JSON.stringify(unreadable)}]\nfor p in files:\n    os.chmod(p, 0)`,
        `for p in files:\n    os.chmod(p, 0o700)\nassert os.path.islink('node_modules') and not os.path.lexists('node_modules.foreman-tmp')`),
      async main(argv, io) {
        const pkg = path.join(io.fs.realpath("node_modules"), "pkg");
        for (const p of unreadable) fs.chmodSync(path.join(pkg, p), 0);
        try {
          return await main(argv, io);
        } finally {
          for (const p of unreadable) fs.chmodSync(path.join(pkg, p), 0o700);
          assert.notEqual(io.fs.readlink?.("node_modules"), null);
          assert.equal(io.fs.exists("node_modules.foreman-tmp"), false);
        }
      },
    }, label === "root" ? /failed: \[Errno 13\] Permission denied:/ : /failed: \[\(.*Permission denied:/, undefined, (side) => {
      assert.equal(side.writes.size, 0);
      assert.deepEqual(side.ops, []);
    }));
  }
});

test("live POSIX copytree preserves raw bytes in nested dangling link targets", { skip: win }, async (t) => {
  const link = "pkg/nested/raw-dangling";
  const target = Buffer.from([0x61, 0xff, 0x62]);
  await verify(t, {
    setup(roots) {
      trees(roots);
      fs.symlinkSync(target, path.join(roots.repoTop, "node_modules", link));
    },
    python: pythonWrapper("", `assert os.readlink(b'node_modules/${link}') == bytes.fromhex('61ff62')`),
    async main(argv, io) {
      const out = await main(argv, io);
      assert.deepEqual(fs.readlinkSync(path.join(io.cwd, "node_modules", link), { encoding: "buffer" }), target);
      return out;
    },
  }, /copied from/);
});

test("live POSIX staging and unlink failures match Python diagnostics", { skip: win || process.getuid?.() === 0 }, async (t) => {
  for (const kind of ["mkdir", "unlink", "stale"] as const) await t.test(kind, (t) => {
    const stage = "node_modules.foreman-tmp";
    const restrict = kind === "stale" ? stage : ".";
    return verify(t, {
      volatile: [],
      setup(roots) {
        if (kind === "unlink") broken(roots);
        else trees(roots);
        if (kind === "stale") {
          fs.mkdirSync(path.join(roots.cwd, stage));
          fs.writeFileSync(path.join(roots.cwd, stage, "retained"), "not removable");
        }
      },
      python: pythonWrapper(`os.chmod(${JSON.stringify(restrict)}, 0o500)`, `os.chmod(${JSON.stringify(restrict)}, 0o700)\nassert os.path.islink('node_modules')`),
      async main(argv, io) {
        io.fs.chmod?.(restrict, 0o500);
        try { return await main(argv, io); }
        finally {
          io.fs.chmod?.(restrict, 0o700);
          assert.notEqual(io.fs.readlink?.("node_modules"), null);
        }
      },
    }, kind === "stale" ? /\[Errno 17\] File exists: '.*\/node_modules\.foreman-tmp'/
      : kind === "mkdir" ? /\[Errno 13\] Permission denied: '.*\/node_modules\.foreman-tmp'/ : /\[Errno 13\] Permission denied: '.*\/node_modules'/);
  });
});

test("live POSIX copytree modes and nested dangling/relative symlinks", { skip: win }, async (t) => {
  const nested = path.join("pkg", "nested");
  const file = path.join(nested, "index.js");
  const executable = path.join(nested, "exec");
  const modes = [["", 0o700], [nested, 0o500], [file, 0o600], [executable, 0o755]] as const;
  const previous = process.umask(0o022);
  try {
    await verify(t, {
      python: pythonWrapper("os.umask(0o022)", [
        "from pathlib import Path", "p = Path('node_modules')",
        ...modes.map(([file, mode]) => `assert (p / ${JSON.stringify(file)}).stat().st_mode & 0o7777 == ${mode}`),
        `assert os.readlink(p / ${JSON.stringify(path.join(nested, "relative"))}) == 'index.js'`,
        `assert os.readlink(p / ${JSON.stringify(path.join(nested, "dangling"))}) == 'missing'`,
      ].join("\n")),
      setup(roots) {
        trees(roots);
        const src = path.join(roots.repoTop, "node_modules");
        fs.writeFileSync(path.join(src, executable), "run\n", { mode: 0o755 });
        fs.symlinkSync("index.js", path.join(src, nested, "relative"));
        fs.symlinkSync("missing", path.join(src, nested, "dangling"));
        for (const [file, mode] of [...modes].reverse()) fs.chmodSync(path.join(src, file), mode);
      },
      async main(argv, io) {
        const out = await main(argv, io);
        for (const [file, mode] of modes) assert.equal(fs.statSync(io.fs.resolve(path.join("node_modules", file))).mode & 0o7777, mode, file);
        assert.equal(io.fs.readlink!(path.join("node_modules", nested, "relative")), "index.js");
        assert.equal(io.fs.readlink!(path.join("node_modules", nested, "dangling")), "missing");
        return out;
      },
    }, /copied from/);
  } finally {
    process.umask(previous);
  }
});

test("real copy in a non-ASCII worktree", (t) => verify(t, { setup: trees, argv: ["café"] }, /copied from .* into .*café/, "café"));
test("broken link falls back to repoRoot/node_modules", (t) => verify(t, {
  ...regularInput('{"repoRoot":"../repo"}'),
  setup(roots) {
    trees(roots);
    const nm = path.join(roots.cwd, "node_modules");
    fs.unlinkSync(nm);
    broken(roots);
  },
}, /copied from/, "cwd"));
test("POSIX pipe stdin broken link falls back to repoRoot/node_modules", { skip: win }, (t) => verify(t, {
  ...readyPipe('{"repoRoot":"../repo"}'),
  setup(roots) {
    trees(roots);
    const nm = path.join(roots.cwd, "node_modules");
    fs.unlinkSync(nm);
    broken(roots);
  },
}, /copied from/, "cwd"));
test("no lockfile keeps the link", (t) => verify(t, {
  setup(roots) {
    trees(roots);
    fs.unlinkSync(path.join(roots.cwd, "package-lock.json"));
  },
}, /no lockfile .* link kept/));
test("missing worktree is not a link", (t) => verify(t, { argv: ["missing"] }, /not a link .* nothing to do/));
test("broken link and missing npm", (t) => verify(t, { setup: broken }, /link removed .* npm is missing/));

test("POSIX skips a non-executable npm and executes a fake npm with ci and the worktree cwd", { skip: win }, async (t) => {
  exemptFixtureNpm(t);
  await verify(t, {
    setup(roots) {
      broken(roots);
      for (const [dir, mode] of [["noexec", 0o644], ["tools", 0o755]] as const) {
        fs.mkdirSync(path.join(roots.cwd, dir));
        fs.writeFileSync(path.join(roots.cwd, dir, "npm"), "#!/bin/sh\n[ \"$#\" = 1 ] && [ \"$1\" = ci ] && [ -f package-lock.json ] || exit 99\nprintf '%s' \"$PWD\" > invoked\nexit 23\n", { mode });
      }
    },
    env: { PATH: "noexec:tools" }, spawn: defaultSpawner,
  }, /npm ci .* exited 23/, undefined, assertInvocation);
});

test("Windows mixed-case Path finds spaced npm.cmd and runs ci in the worktree", { skip: !win }, async (t) => {
  exemptFixtureNpm(t);
  await verify(t, {
    setup(roots) {
      broken(roots);
      fs.mkdirSync(path.join(roots.cwd, "my tools"));
      fs.writeFileSync(path.join(roots.cwd, "my tools", "npm.cmd"), "@echo off\r\nif not \"%~1\"==\"ci\" exit /b 99\r\nif not \"%~2\"==\"\" exit /b 98\r\nif not exist package-lock.json exit /b 97\r\n<nul set /p \"=%CD%\" > invoked\r\nexit /b 23\r\n");
    },
    env: { Path: "my tools", Pathext: ".EXE;.CMD", ComSpec: process.env.ComSpec ?? "cmd.exe" }, spawn: defaultSpawner,
  }, /npm ci .* exited 23/, undefined, assertInvocation);
});

test("worktree abspath and repoRoot join keep their distinct Python semantics", async (t) => {
  const shapes = (p: string) => [`${p}/`, `${p}/.`, `./${p}`, `missing/../${p}`, ""];
  for (const raw of shapes("alternate")) for (const from of ["argv", "stdin"]) {
    await t.test(`${from}: ${JSON.stringify(raw)}`, (t) => verify(t, {
      ...regularInput(JSON.stringify(from === "stdin" ? { worktreePath: raw } : {})),
      argv: from === "argv" ? [raw] : [],
    }, /copied from/, raw ? "alternate" : "cwd"));
  }
  for (const [i, repoRoot] of shapes("fallback").entries()) {
    const copies = i < 3 || (i === 3 && win);
    await t.test(`repoRoot: ${JSON.stringify(repoRoot)}`, (t) => verify(t, {
      ...regularInput(JSON.stringify({ repoRoot })),
      setup(roots) {
        broken(roots);
        const dir = path.join(roots.cwd, "fallback", "node_modules", "pkg", "nested");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "index.js"), content);
      },
    }, copies ? /copied from/ : /npm is missing/, copies ? "cwd" : undefined));
  }
});

test("POSIX which selects in caller cwd but exec resolves relative commands in worktree", { skip: win }, async (t) => {
  exemptFixtureNpm(t);
  for (const [search, child, mode, body, expected] of [
    ["tools", null, 0, "", /failed: \[Errno 2\] No such file or directory: 'tools\/npm'/],
    ["tools", "tools", 0o755, "#!/bin/sh\nexit 29\n", /exited 29/],
    [".", ".", 0o755, "#!/bin/sh\nexit 29\n", /exited 29/],
    ["./tools", "tools", 0o755, "#!/bin/sh\nexit 29\n", /exited 29/],
    ["missing/../tools", null, 0, "", /npm is missing/],
    [":tools", ".", 0o755, "#!/bin/sh\nexit 29\n", /exited 29/],
    ["tools/", "tools", 0o644, "#!/bin/sh\nexit 29\n", /failed: \[Errno 13\] Permission denied: 'tools\/npm'/],
    ["tools/.", "tools", 0o755, "#!/nonexistent/interp\n", /failed: \[Errno 2\] No such file or directory: 'tools\/\.\/npm'/],
    ...(process.platform === "darwin" ? [["tools", "tools", 0o755, "exit 29\n", /failed: \[Errno 8\] Exec format error: 'tools\/npm'/] as const] : []),
    ["", null, 0, "", /npm is missing/],
  ] as const) {
    await t.test(`${JSON.stringify(search)}: ${expected.source}`, (t) => verify(t, {
      argv: ["work"], env: { PATH: search }, spawn: defaultSpawner,
      setup(roots) {
        const cwd = path.join(roots.cwd, "work");
        fs.mkdirSync(cwd);
        broken({ ...roots, cwd });
        fs.mkdirSync(path.join(roots.cwd, "tools"));
        for (const dir of [roots.cwd, path.join(roots.cwd, "tools")]) fs.writeFileSync(path.join(dir, "npm"), "#!/bin/sh\nexit 23\n", { mode: 0o755 });
        if (child !== null) {
          const dir = path.join(cwd, child);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, "npm"), body, { mode });
        }
      },
    }, expected));
  }
});

test("timeout diagnostics use the Python command repr and hook timeout", { skip: win }, async (t) => {
  const tools = "space and 'quote";
  await verify(t, {
    env: { PATH: tools },
    setup(roots) {
      broken(roots);
      fs.mkdirSync(path.join(roots.cwd, tools));
      fs.writeFileSync(path.join(roots.cwd, tools, "npm"), "", { mode: 0o755 });
    },
    python: pythonWrapper("import subprocess\ndef expire(cmd, **opts):\n    raise subprocess.TimeoutExpired(cmd, opts['timeout'])\nsubprocess.run = expire"),
    spawn: async () => ({ code: null, timedOut: true, stdout: "", stderr: "" }),
  }, /Command '\["space and 'quote\/npm", 'ci'\]' timed out after 540 seconds/);
});

function exemptFixtureNpm(t: TestContext) {
  const saved = process.env.FOREMAN_SPAWN_GUARD_EXEMPT;
  process.env.FOREMAN_SPAWN_GUARD_EXEMPT = "1";
  t.after(() => {
    if (saved === undefined) delete process.env.FOREMAN_SPAWN_GUARD_EXEMPT;
    else process.env.FOREMAN_SPAWN_GUARD_EXEMPT = saved;
  });
}

function assertInvocation(side: Observed) {
  assert.equal(side.writes.size, 1);
  const [file, bytes] = side.writes.entries().next().value!;
  assert.equal(file, path.join(bytes.toString(), "invoked"));
}
