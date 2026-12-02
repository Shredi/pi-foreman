// D282: with the memory add-on, setup installs the pinned qmd globally with npm install scripts off, unless qmd is on PATH;
// a failed install is reported and setup goes on. A fake `npm` first on PATH records the call (the hermetic shim would refuse it).
import "./_hermetic-env.mjs";
import { test, after } from "node:test";
import "./_sandbox-home.mjs";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = fs.realpathSync(path.resolve(HERE, "..", ".."));
const SETUP = path.join(ROOT, "setup.mjs");
const FAKE_PI = path.join(HERE, "fixtures", "fake-pi.mjs");
const FOREMAN = "git:github.com/Shredi/pi-foreman";
const PIN = "@tobilu/qmd@2.9.0";
const skip = process.platform === "win32" ? "fake npm is a shell script" : false;

/** Temp dirs this file made; removed when the file ends. */
const made = [];
after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

function fresh({ qmdOnPath = false } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-qmd-")));
  made.push(base);
  const agentDir = path.join(base, "agent");
  const cwd = path.join(base, "project");
  const home = path.join(base, "home");
  const bin = path.join(base, "bin");
  for (const d of [agentDir, cwd, home, bin]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(agentDir, "settings.json"), `${JSON.stringify({ packages: [FOREMAN] })}\n`);
  // PATH holds only the fake npm and links to the few programs setup runs, so a qmd the developer has installed cannot hide the install step
  const tools = path.join(base, "tools");
  fs.mkdirSync(tools);
  fs.symlinkSync(process.execPath, path.join(tools, "node"));
  for (const name of ["git", "sh", "env", "python3", "python"]) {
    for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
      const file = path.join(dir, name);
      if (fs.existsSync(file)) {
        fs.symlinkSync(file, path.join(tools, name));
        break;
      }
    }
  }
  const log = path.join(base, "npm-calls.log");
  fs.writeFileSync(path.join(bin, "npm"), `#!/bin/sh\necho "$npm_config_ignore_scripts $*" >> "${log}"\nexit "\${FAKE_NPM_EXIT:-0}"\n`, { mode: 0o755 });
  if (qmdOnPath) fs.writeFileSync(path.join(bin, "qmd"), "#!/bin/sh\n", { mode: 0o755 });
  return { base, agentDir, cwd, home, bin, tools, log, pilog: path.join(base, "pi.jsonl") };
}

function run(env, args, extra = {}) {
  const r = spawnSync(process.execPath, [SETUP, ...args, "--agent-dir", env.agentDir], {
    cwd: env.cwd,
    encoding: "utf8",
    input: "",
    env: {
      ...process.env, CI: "1", PI_FOREMAN_PICKER: "off", PI_CODING_AGENT_DIR: env.agentDir, PI_FOREMAN_PI_BIN: FAKE_PI, FAKE_PI_LOG: env.pilog,
      PI_FOREMAN_PI_AI_DATA: path.join(env.base, "no-models"), PI_FOREMAN_HOME: env.home, SHELL: "/bin/zsh", PI_FOREMAN_PLATFORM: "linux", PI_BG_FEATURES: undefined,
      PATH: `${env.bin}${path.delimiter}${env.tools}`, ...extra,
    },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
/** The recorded `npm install -g` calls: `<ignore-scripts env> install -g <spec> --ignore-scripts`. */
const globalInstalls = (env) => {
  try {
    return fs.readFileSync(env.log, "utf8").split("\n").filter((l) => /\binstall -g\b/.test(l));
  } catch {
    return [];
  }
};

test("setup installs the pinned qmd globally with install scripts off", { skip }, () => {
  const env = fresh();
  const r = run(env, []);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(globalInstalls(env), [`true install -g ${PIN} --ignore-scripts`]);
  assert.match(r.out, /qmd not on PATH, installing @tobilu\/qmd@2\.9\.0/);
});

test("qmd already on PATH: no install, the line says so", { skip }, () => {
  const env = fresh({ qmdOnPath: true });
  const r = run(env, []);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(globalInstalls(env), []);
  assert.match(r.out, /qmd found on PATH/);
});

test("a failed qmd install is reported and setup finishes", { skip }, () => {
  const env = fresh();
  const r = run(env, [], { FAKE_NPM_EXIT: "1" });
  assert.equal(r.code, 0, r.out);
  assert.equal(globalInstalls(env).length, 1);
  assert.match(r.out, /warning: @tobilu\/qmd@2\.9\.0 .*was not installed \(exit 1\)/);
  assert.match(r.out, /memory_search` stays unavailable/);
});

test("--dry-run lists the qmd step and runs nothing", { skip }, () => {
  const env = fresh();
  const r = run(env, ["--dry-run"]);
  assert.equal(r.code, 0, r.out);
  assert.ok(r.out.includes(`would run: npm install -g ${PIN} --ignore-scripts`), r.out);
  assert.deepEqual(globalInstalls(env), []);
});

test("without the memory add-on there is no qmd step", { skip }, () => {
  const env = fresh();
  const r = run(env, ["--skip-addon", "memory"]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(globalInstalls(env), []);
  assert.doesNotMatch(r.out, /qmd not on PATH|qmd found on PATH/);
});
