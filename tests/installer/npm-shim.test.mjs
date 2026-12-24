// The npm shim of tests/installer/_hermetic-env.mjs: installs are refused, other subcommands reach the real npm.
import "./_sandbox-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = fs.realpathSync(path.resolve(HERE, "..", ".."));
const PRELOAD = pathToFileURL(path.join(HERE, "_hermetic-env.mjs")).href;
const FAKE_PI = path.join(HERE, "fixtures", "fake-pi.mjs");
const WIN = process.platform === "win32";
const shQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

/** Keep both PATH lookup and shim forwarding confined to this recording stand-in. */
function fakeRealNpm(base) {
  const bin = path.join(base, "bin");
  const cwd = path.join(base, "cwd");
  for (const dir of [bin, cwd]) fs.mkdirSync(dir);
  const log = path.join(base, "real-npm.log");
  // Node's ESM loader rejects an encoded backslash in a file URL, even though it is valid in a POSIX path.
  const rec = path.join(base, "record.cjs");
  fs.writeFileSync(rec, `const fs = require("node:fs");\nfs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ") + "\\n");\nif (process.argv[2] === "--version") console.log("99.0.0");\n`);
  const file = path.join(bin, WIN ? "npm.cmd" : "npm");
  if (WIN) fs.writeFileSync(file, `@"${process.execPath}" "${rec}" %*\r\n`);
  else fs.writeFileSync(file, `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(rec)} "$@"\n`, { mode: 0o755 });
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.toUpperCase() === "PATH") delete env[k];
  return { file, cwd, env: { ...env, PATH: bin, FOREMAN_TEST_REAL_NPM: file }, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : []) };
}

const PROBE = `
const { spawnSync } = require("node:child_process");
const win = process.platform === "win32";
const npm = (...a) => { const r = spawnSync(win ? "npm.cmd" : "npm", a, { encoding: "utf8", shell: win }); return { status: r.status, out: r.stdout, err: r.stderr }; };
console.log(JSON.stringify({ first: process.env.PATH.split(require("node:path").delimiter)[0], ci: npm("ci"), install: npm("install"), i: npm("i"), add: npm("add", "x"), version: npm("--version") }));
`;

test("the installer preload refuses a temp path containing the PATH delimiter before running code", () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-npm-shim-test-")));
  try {
    const fake = fakeRealNpm(base);
    const tmp = path.join(base, `bad${path.delimiter}tmp`);
    fs.mkdirSync(tmp);
    const env = { ...fake.env };
    for (const k of Object.keys(env)) if (["TMPDIR", "TEMP", "TMP"].includes(k.toUpperCase())) delete env[k];
    Object.assign(env, { TMPDIR: tmp, TEMP: tmp, TMP: tmp, FOREMAN_TEST_TMP_ROOT: base });
    const r = spawnSync(process.execPath, ["--import", PRELOAD, "-e", 'console.log("probe ran")'], { cwd: fake.cwd, env, encoding: "utf8" });
    assert.notEqual(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /PATH delimiter.*use a temp directory without/i);
    assert.ok(r.stderr.includes(JSON.stringify(path.delimiter)));
    assert.deepEqual(fs.readdirSync(tmp), []);
    assert.deepEqual(fake.calls(), []);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("the preload puts a shim first on PATH that refuses installs and forwards the rest to the real npm", () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-npm-shim-test-")));
  try {
    const fake = fakeRealNpm(base);
    const r = spawnSync(process.execPath, ["--import", PRELOAD, "-e", PROBE], { cwd: fake.cwd, encoding: "utf8", env: fake.env });
    assert.equal(r.status, 0, r.stderr);
    const seen = JSON.parse(r.stdout);
    assert.match(path.basename(seen.first), /^pf-npm-shim-/);
    for (const [sub, key] of [["ci", "ci"], ["install", "install"], ["i", "i"], ["add", "add"]]) {
      assert.equal(seen[key].status, 1, sub);
      assert.match(seen[key].err, new RegExp(`npm ${sub} refused under the installer tests`));
    }
    assert.deepEqual(fake.calls(), ["--version"], "only --version reached the real npm");
    assert.equal(seen.version.status, 0);
    assert.equal(seen.version.out.trim(), "99.0.0");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("npm ci refusal tells the developer to refresh the worktree and rerun tests", () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-npm-shim-test-")));
  try {
    const fake = fakeRealNpm(base);
    const r = spawnSync(process.execPath, ["--import", PRELOAD, "-e", PROBE], { cwd: fake.cwd, encoding: "utf8", env: fake.env });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(fake.calls(), ["--version"]);
    const { ci, install } = JSON.parse(r.stdout);
    assert.equal(ci.status, 1);
    assert.match(ci.err, /^npm ci refused under the installer tests/);
    assert.match(ci.err, /node_modules is missing or older than package-lock\.json \(for example after a merge\).*If node_modules is a symlink or junction, remove the link \(not its target\) first\. Run `npm ci` in this worktree, then run the tests again/is);
    assert.doesNotMatch(install.err, /package-lock\.json/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

for (const quoted of ["TMPDIR", "recording stand-in"]) {
  test(`the installer shim refuses ci and forwards --version with a quoted path in the ${quoted}`, () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-npm-shim-test-")));
    try {
      const special = path.join(base, WIN ? "tmp with ' quote" : "tmp with ' \" $HOME `tick` \\ quotes");
      fs.mkdirSync(special);
      // Exercise each shell wrapper with the other one in a plain directory.
      const fake = fakeRealNpm(quoted === "recording stand-in" ? special : base);
      const tmp = quoted === "TMPDIR" ? special : base;
      const env = { ...fake.env };
      for (const k of Object.keys(env)) if (["TMPDIR", "TEMP", "TMP"].includes(k.toUpperCase())) delete env[k];
      Object.assign(env, { TMPDIR: tmp, TEMP: tmp, TMP: tmp, FOREMAN_TEST_TMP_ROOT: base });
      const r = spawnSync(process.execPath, ["--import", PRELOAD, "-e", PROBE], { cwd: fake.cwd, encoding: "utf8", env });
      assert.equal(r.status, 0, r.stderr);
      const { first, ci, version } = JSON.parse(r.stdout);
      assert.equal(path.dirname(first), tmp);
      assert.equal(ci.status, 1, ci.err);
      assert.match(ci.err, /^npm ci refused under the installer tests/);
      assert.match(ci.err, /remove the link \(not its target\) first\. Run `npm ci` in this worktree, then run the tests again\./);
      assert.equal(version.status, 0, version.err);
      assert.equal(version.out.trim(), "99.0.0");
      assert.deepEqual(fake.calls(), ["--version"]);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
}

test("an inherited FOREMAN_TEST_REAL_NPM survives a nested preload", () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-npm-shim-test-")));
  try {
    const fake = fakeRealNpm(base);
    const inner = `const { spawnSync } = require("node:child_process"); const r = spawnSync(process.execPath, ["--import", ${JSON.stringify(PRELOAD)}, "-e", "console.log(process.env.FOREMAN_TEST_REAL_NPM)"], { encoding: "utf8" }); process.stdout.write(r.stdout);`;
    const r = spawnSync(process.execPath, ["--import", PRELOAD, "-e", inner], { cwd: fake.cwd, encoding: "utf8", env: fake.env });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), fake.file);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("a real, non-dry setup.mjs run on a copied checkout with a stale node_modules marker never reaches the real npm for ci", () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-npm-shim-setup-")));
  try {
    const checkout = path.join(base, "checkout");
    fs.mkdirSync(checkout);
    for (const f of ["setup.mjs", "packages.lock.json", "package.json", "package-lock.json"]) fs.copyFileSync(path.join(ROOT, f), path.join(checkout, f));
    for (const d of ["scripts", "setup", "config"]) fs.cpSync(path.join(ROOT, d), path.join(checkout, d), { recursive: true });
    fs.mkdirSync(path.join(checkout, "extensions", "core-adapter"), { recursive: true });
    for (const f of ["profiles.mjs", "bridgelogin.mjs", "harnessid.mjs"]) fs.copyFileSync(path.join(ROOT, "extensions", "core-adapter", f), path.join(checkout, "extensions", "core-adapter", f));
    fs.mkdirSync(path.join(checkout, ".git"));
    fs.mkdirSync(path.join(checkout, "node_modules"));
    const marker = path.join(checkout, "node_modules", ".package-lock.json");
    fs.writeFileSync(marker, "{}");
    // copyFileSync may keep the source mtime (Windows), so age the marker relative to the copied lock, not the wall clock
    const old = new Date(fs.statSync(path.join(checkout, "package-lock.json")).mtimeMs - 3600_000);
    fs.utimesSync(marker, old, old);
    const fake = fakeRealNpm(base);
    const agentDir = path.join(base, "agent");
    fs.mkdirSync(agentDir);
    const r = spawnSync(process.execPath, ["--import", PRELOAD, path.join(checkout, "setup.mjs"), "--develop", "--agent-dir", agentDir], {
      cwd: fake.cwd,
      encoding: "utf8",
      env: { ...fake.env, PI_CODING_AGENT_DIR: agentDir, PI_FOREMAN_PI_BIN: FAKE_PI, FAKE_PI_LOG: path.join(base, "pi.log") },
    });
    const out = `${r.stdout}${r.stderr}`;
    assert.notEqual(r.status, 0, out);
    assert.match(out, /npm ci refused under the installer tests/);
    assert.deepEqual(fake.calls(), ["--version"], out);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
