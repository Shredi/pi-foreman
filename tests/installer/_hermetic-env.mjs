// Preload for test:installer and the CI installer step (node --import): setup.mjs reads the herdr-app home, so an unset HERDR_APP_HOME would read the developer's installed mods. Tests that need a home set their own.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// A direct run gets its own temp root first, so the dirs below land inside it.
import "../../scripts/test_tmp_root_preload.mjs";
// setup.mjs writes the resume block under PI_FOREMAN_HOME (else the real home): an unset one gets its own temp directory.
import "./_sandbox-home.mjs";
import { scrubSessionEnv } from "../../scripts/session_env.mjs";

// A session's own variables (session-env.json) go first: the HERDR_ prefix would remove the HERDR_APP_HOME set below.
scrubSessionEnv(process.env);
// foreman_test_run.mjs must not answer a test's run from an earlier recorded pass; reuse tests set FOREMAN_TEST_REUSE=1.
process.env.FOREMAN_TEST_REUSE ??= "0";

// An empty temp directory, removed on exit (the same style as the npm-root seed in extensions/core-adapter/test/_hermetic-env.mjs).
const appHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-app-home-")));
process.env.HERDR_APP_HOME = appHome;
process.on("exit", () => fs.rmSync(appHome, { recursive: true, force: true }));

// An `npm` shim first on PATH: the real setup.mjs runs `npm ci` in the real checkout when node_modules is older than the lock, so the shim refuses installs and forwards every
// other subcommand to the real npm (found on the original PATH; an inherited FOREMAN_TEST_REAL_NPM wins, so a nested preload never points at an outer shim).
const WIN = process.platform === "win32";
function findNpm() {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const file = path.join(dir, WIN ? "npm.cmd" : "npm");
    try {
      if (fs.statSync(file).isFile()) return file;
    } catch {}
  }
  return "";
}
const SHIM_SCRIPT = `const { spawnSync } = require("node:child_process");
const [sub, ...rest] = process.argv.slice(2);
if (["ci", "install", "i", "add"].includes(sub)) {
  console.error(\`npm \${sub} refused under the installer tests\`);
  if (sub === "ci") console.error("node_modules is missing or older than package-lock.json (for example after a merge). If node_modules is a symlink or junction, remove the link (not its target) first. Run \`npm ci\` in this worktree, then run the tests again.");
  process.exit(1);
}
const real = process.env.FOREMAN_TEST_REAL_NPM;
if (!real) {
  console.error("npm shim: no real npm found");
  process.exit(127);
}
const args = sub === undefined ? [] : [sub, ...rest];
// Only the forwarded npm gets the marker; the shim and the test keep the normal guard.
const options = { stdio: "inherit", env: { ...process.env, FOREMAN_SPAWN_GUARD_EXEMPT: "1" } };
const r = process.platform === "win32"
  ? spawnSync([real, ...args].map((a) => '"' + a.replace(/"/g, '\\\\"') + '"').join(" "), { ...options, shell: true, windowsHide: true })
  : spawnSync(real, args, options);
process.exit(r.status ?? 1);
`;
process.env.FOREMAN_TEST_REAL_NPM ||= findNpm();
const shimDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-npm-shim-")));
if (shimDir.includes(path.delimiter)) {
  fs.rmdirSync(shimDir);
  throw new Error(`Test shim directory ${JSON.stringify(shimDir)} contains PATH delimiter ${JSON.stringify(path.delimiter)}; use a temp directory without that character.`);
}
const shQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
fs.writeFileSync(path.join(shimDir, "npm-shim.cjs"), SHIM_SCRIPT);
fs.writeFileSync(path.join(shimDir, "npm"), `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(path.join(shimDir, "npm-shim.cjs"))} "$@"\n`, { mode: 0o755 });
fs.writeFileSync(path.join(shimDir, "npm.cmd"), `@"${process.execPath}" "${path.join(shimDir, "npm-shim.cjs")}" %*\r\n`);
process.env.PATH = `${shimDir}${path.delimiter}${process.env.PATH ?? ""}`;
process.on("exit", () => fs.rmSync(shimDir, { recursive: true, force: true }));
