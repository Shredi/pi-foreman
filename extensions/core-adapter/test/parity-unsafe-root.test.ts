// N4 revision: a record whose roots do not map strictly below the sandbox directory is refused before anything is built.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import { UnsafeRootError, buildSandbox, strictlyInside, deriveSandboxRoots, type ParityRecord, type TmpBase } from "../paritykit.ts";
import { corpusDir } from "../paritycorpus.ts";
import { shadowRecord } from "../parityreplay.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";
import { cleanup, mk, record, TOY_ECHO, world, writeScript } from "./_shadow-world.ts";
import { needPython } from "./_parity.ts";

after(cleanup);

const GOOD = { home: "/Users/someone", agentDir: "/Users/someone/.pi/agent", cwd: "/work/repo", repoTop: "/work/repo", tmp: "/var/folders/ab/T" };

function rec(roots: Record<string, string>): ParityRecord {
  return {
    v: 1, module: "demo", scriptHash: "h", entry: "adapter", flags: [], argv: [], stdin: "", env: {}, cwd: roots.cwd ?? "/work/repo",
    roots: roots as never, clock: 1_700_000_000_000, reads: [{ path: "/Users/someone/.pi/agent/foreman.json", blob: "{}" }], lists: [], children: [], effects: [],
    exit: 0, stdout: "", stderr: "", flags2: {},
  } as unknown as ParityRecord;
}

/** A fake parent folder; the base counts what it creates and removes. */
function fakeBase(parent: string): TmpBase & { made: string[] } {
  const made: string[] = [];
  return {
    made,
    make: (prefix) => {
      const d = fs.mkdtempSync(path.join(parent, prefix));
      made.push(d);
      return d;
    },
    remove: (d) => fs.rmSync(d, { recursive: true, force: true }),
  };
}

describe("unsafe record roots", () => {
  const cases: [string, Record<string, string>][] = [
    ["cwd is /", { ...GOOD, cwd: "/", repoTop: "/" }],
    ["home is /", { ...GOOD, home: "/", agentDir: "/.pi/agent" }],
    ["tmp is empty", { ...GOOD, tmp: "" }],
  ];
  for (const [label, roots] of cases) {
    test(`buildSandbox refuses and leaves the parent untouched: ${label}`, (t) => {
      const parent = mkTestTmp("pf-unsafe-");
      t.after(() => rmTestTmp(parent));
      const base = fakeBase(parent);
      assert.throws(() => buildSandbox(rec(roots), base), (e: unknown) => e instanceof UnsafeRootError && /unsafe-root/.test((e as Error).message));
      assert.deepEqual(fs.readdirSync(parent), [], "no sandbox directory or file left");
      assert.deepEqual(base.made, [], "nothing was made");
    });
  }
  test("a good record still builds", (t) => {
    const parent = mkTestTmp("pf-unsafe-");
    t.after(() => rmTestTmp(parent));
    const sb = buildSandbox(rec(GOOD), fakeBase(parent));
    assert.ok(strictlyInside(sb.dir, sb.roots.cwd));
    sb.remove();
  });
  test("strictlyInside: separator bound, equal dir and drive forms", () => {
    assert.equal(strictlyInside("/a/b", "/a/b/c"), true);
    assert.equal(strictlyInside("/a/b", "/a/b"), false);
    assert.equal(strictlyInside("/a/b", "/a/bc"), false);
    assert.equal(strictlyInside("/a/b", "/a/b/../c"), false);
    assert.equal(strictlyInside("C:\\Sb\\x", "c:\\sb\\X\\home"), true);
    assert.equal(strictlyInside("C:\\Sb\\x", "C:\\Sb\\xy"), false);
    assert.equal(strictlyInside("C:\\Sb\\x", "D:\\Sb\\x\\a"), false);
  });
  for (const [label, roots] of cases) {
    test(`deriveSandboxRoots itself refuses: ${label}`, () => {
      assert.throws(() => deriveSandboxRoots(roots as never, (n) => path.join("/SB", n)), (e: unknown) => e instanceof UnsafeRootError);
    });
  }
  for (const bad of ["C:\\", "C:", "\\"]) {
    test(`deriveSandboxRoots refuses a bare root ${JSON.stringify(bad)}`, () => {
      assert.throws(() => deriveSandboxRoots({ ...GOOD, cwd: bad, repoTop: bad } as never, (n) => path.join("/SB", n)), (e: unknown) => e instanceof UnsafeRootError);
    });
  }
  test("deriveSandboxRoots accepts a good record", () => {
    const { target } = deriveSandboxRoots(GOOD as never, (n) => path.join("/SB", n));
    assert.equal(target.cwd, path.join("/SB", "cwd"));
  });
  test("shadowRecord of a record with cwd / is skipped unsafe-root and writes nothing", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const w = world();
    writeScript(w, "toyecho", TOY_ECHO);
    process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR = w.scripts;
    const ref = record(py, w, "toyecho", ["a"]);
    const file = path.join(corpusDir(w.pdir), ref.module, ref.day, `${ref.id}.json`);
    assert.ok(fs.existsSync(file), `record file ${file}`);
    const j = JSON.parse(fs.readFileSync(file, "utf8")) as { roots: Record<string, string>; cwd: string };
    j.roots.cwd = "/";
    j.roots.repoTop = "/";
    j.cwd = "/";
    fs.writeFileSync(file, JSON.stringify(j));
    const tmpDir = mk("pt-");
    const line = await shadowRecord({ parityDir: w.pdir, ref, tmpDir, python: py as never });
    assert.equal(line.outcome, "skipped", JSON.stringify(line));
    assert.equal(line.reason, "unsafe-root");
    assert.deepEqual(fs.readdirSync(tmpDir), []);
  });
});
