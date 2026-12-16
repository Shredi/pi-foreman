import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { buildSvg, main } from "../make-banner.ts";
import { createFileRoot } from "../paritykit.ts";
import { needPython, runLive } from "./_parity.ts";

const REPO = path.resolve(import.meta.dirname, "../../..");
const repoScript = path.join(REPO, "scripts", "make_banner.py");
const makeBannerSrc = fs.readFileSync(repoScript, "utf8");
const flagSets = [["-X", "utf8", "-E", "-s"], ["-E", "-s"]];
const eol = process.platform === "win32" ? "\r\n" : "\n";

function assertParity(results: Awaited<ReturnType<typeof runLive>>, exit: number): void {
  assert.equal(results.length, flagSets.length);
  for (const r of results) {
    assert.equal(r.comparison.equal, true, `${r.flags.join(" ")}: ${JSON.stringify(r.comparison.diffs)}`);
    assert.equal(r.ts.exit, exit, r.ts.stderr);
    assert.equal(r.python.exit, exit, r.python.stderr);
  }
}

test("sandbox copy generate matches Python on both flag sets", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const results = await runLive(py, {
    python: { script: "scripts/make_banner.py" },
    main,
    flagSets,
    packageRoot: ".",
    files: { "scripts/make_banner.py": makeBannerSrc },
    argv: [],
  });
  assertParity(results, 0);
  for (const r of results) {
    assert.equal(r.ts.writes.size, 1);
    assert.deepEqual([...r.ts.writes.values()][0], Buffer.from(buildSvg(), "utf8"));
  }
});

test("sandbox copy --check fresh, stale, CRLF and missing match Python on both flag sets", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const cases: [string, Record<string, string>, number][] = [
    ["fresh", { "scripts/make_banner.py": makeBannerSrc, "banner.svg": buildSvg() }, 0],
    ["stale", { "scripts/make_banner.py": makeBannerSrc, "banner.svg": "<svg>stale</svg>\n" }, 1],
    ["crlf", { "scripts/make_banner.py": makeBannerSrc, "banner.svg": buildSvg().replace(/\n/g, "\r\n") }, 1],
    ["missing", { "scripts/make_banner.py": makeBannerSrc }, 1],
  ];
  for (const [label, files, exit] of cases) {
    const results = await runLive(py, {
      python: { script: "scripts/make_banner.py" },
      main,
      flagSets,
      packageRoot: ".",
      files,
      argv: ["--check"],
    });
    assertParity(results, exit);
    for (const r of results) {
      assert.equal(r.ts.writes.size, 0, label);
      if (exit === 1) {
        assert.equal(r.ts.stderr, `banner.svg is stale; run: python scripts/make_banner.py${eol}`, label);
      }
    }
  }
});

test("--out operands are ignored by both the banner generator and checker", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  for (const raw of ["ordinary/.", "ordinary/", "missing/../ordinary"]) {
    for (const prefix of [[], ["--check"]]) {
      const results = await runLive(py, {
        python: { script: "scripts/make_banner.py" }, main, flagSets, packageRoot: ".",
        argv: [...prefix, "--out", raw],
        files: { "scripts/make_banner.py": makeBannerSrc, ordinary: "keep", ...(prefix.length ? { "banner.svg": buildSvg() } : {}) },
      });
      assertParity(results, 0);
      for (const r of results) assert.equal(r.ts.writes.size, prefix.length ? 0 : 1);
    }
  }
});

test("non-ASCII sandbox directory generate and --check match Python on both flag sets", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const gen = await runLive(py, {
    python: { script: "café/scripts/make_banner.py" },
    main,
    flagSets,
    packageRoot: "café",
    files: { "café/scripts/make_banner.py": makeBannerSrc },
    argv: [],
  });
  assertParity(gen, 0);
  const check = await runLive(py, {
    python: { script: "café/scripts/make_banner.py" },
    main,
    flagSets,
    packageRoot: "café",
    files: { "café/scripts/make_banner.py": makeBannerSrc, "café/banner.svg": buildSvg() },
    argv: ["--check"],
  });
  assertParity(check, 0);
});

test("read-only --check directly against repo script matches Python on both flag sets", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const results = await runLive(py, {
    python: { script: repoScript },
    main: (argv, io) => main(argv, { ...io, fs: createFileRoot(REPO, { cwd: REPO }) }),
    flagSets,
    argv: ["--check"],
  });
  assertParity(results, 0);
});

for (const argv of [[], ["--check"]]) {
  test(`directory at banner.svg matches Python's exit-one diagnostic (${argv[0] ?? "generate"})`, async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const results = await runLive(py, {
      python: { script: "scripts/make_banner.py" },
      main, flagSets, argv, packageRoot: ".", volatile: [],
      files: { "scripts/make_banner.py": makeBannerSrc },
      setup: ({ cwd }) => { fs.mkdirSync(path.join(cwd, "banner.svg")); },
    });
    assertParity(results, 1);
    for (const r of results) {
      assert.equal(r.ts.stdout, "");
      assert.match(r.ts.stderr, /^(IsADirectoryError|PermissionError): /);
    }
  });
}
