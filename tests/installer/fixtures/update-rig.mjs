// A sandbox for the update script of the skill updating-packages: the real check and hand-over write the brief, the real helper writes the script, and
// the real `sh`, Node, Pi, npm and git run it against the feeds of pkg-feed.mjs. Only `foreman setup` is a fake: it belongs to the fake pi-foreman.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createPkgSandbox, PI_ROOT, run, serveSsh, startRegistry } from "./pkg-feed.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TS = ["--no-warnings", "--experimental-strip-types"];
export const HELPER = path.join(REPO, "skills", "updating-packages", "scripts", "update-package.mjs");

/** Files of a fake pi-foreman whose `foreman setup` logs its version and arguments, then runs `body` with `{fs, path, agentDir, edit(file, fn)}`. */
export function fakeForeman(version, body = "") {
  const bin = `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const agentDir = process.env.PI_CODING_AGENT_DIR;
const edit = (file, fn) => {
  const f = path.join(agentDir, file);
  const doc = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : {};
  fn(doc);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(doc, null, 2) + "\\n");
};
fs.appendFileSync(path.join(agentDir, "..", "setup.log"), ${JSON.stringify(version)} + " " + process.argv.slice(2).join(" ") + " picker=" + process.env.PI_FOREMAN_PICKER + " stdin=" + fs.readFileSync(0).length + "\\n");
${body}
`;
  return {
    manifest: { bin: { foreman: "bin/foreman" } },
    files: { "bin/foreman": bin, "packages.lock.json": JSON.stringify({ pi: { range: PI_LINE } }) },
  };
}
const PI_VERSION = JSON.parse(fs.readFileSync(path.join(PI_ROOT, "package.json"), "utf8")).version;
const PI_LINE = PI_VERSION.replace(/\.\d+$/, ".x");

// Loaded into the update program: stops the process right after it wrote the phase named in PF_STOP_AT, so a test can kill it there or change the world first.
const STOPPER = `import fs from "node:fs";
const at = process.env.PF_STOP_AT, rename = fs.renameSync;
fs.renameSync = (from, to) => {
  rename(from, to);
  if (/[\\\\/]run[\\\\/]phase$/.test(to) && fs.readFileSync(to, "utf8").trim() === at) {
    fs.writeFileSync(process.env.PF_STOPPED, String(process.pid));
    process.kill(process.pid, "SIGSTOP");
  }
};
`;

/** A sandbox with a registry of its own whose user has the package `name` checked. */
export async function updateRig(t, name) {
  const registry = await startRegistry();
  t.after(() => registry.close());
  const sb = createPkgSandbox({ registry: registry.url });
  t.after(() => sb.remove());
  const ssh = process.platform === "win32" ? undefined : serveSsh(sb);
  const agent = (...p) => path.join(sb.agentDir, ...p);
  const read = (file) => (fs.existsSync(agent(file)) ? JSON.parse(fs.readFileSync(agent(file), "utf8")) : undefined);
  const write = (file, doc) => {
    fs.mkdirSync(path.dirname(agent(file)), { recursive: true });
    fs.writeFileSync(agent(file), `${JSON.stringify(doc, null, 2)}\n`);
  };
  write("foreman.json", { updates: { packages: [name] } });
  const ok = (r, status = 0) => {
    assert.equal(r.status, status, r.out);
    return r;
  };
  const setupLog = path.join(sb.base, "setup.log");
  const rig = {
    ...sb, registry, read, write, ok, sshRules: ssh?.rules, sshCalls: ssh?.calls,
    edit: (file, fn) => {
      const doc = read(file) ?? {};
      fn(doc);
      write(file, doc);
    },
    setups: () => (fs.existsSync(setupLog) ? fs.readFileSync(setupLog, "utf8").trim().split("\n") : []),
    check: (...args) => run(process.execPath, [...TS, path.join(REPO, "scripts", "foreman_pkg_updates.mjs"), ...args, "--pi-root", PI_ROOT], { cwd: sb.cwd, env: sb.env }),
    /** Every file of the agent dir but caches and the update folders, for "nothing changed". */
    tree: () => Object.fromEntries(["settings.json", "foreman.json", "npm/package-lock.json", "pi-foreman/state/updates-state.json"].map((f) => [f, read(f)])),
    /** The check and the hand-over of this rig's package; `brief` overwrites fields of the Data block. */
    async handOver(brief = {}, pkg = name) {
      ok(await rig.check("--packages", "--now"));
      const { cwd: dir } = JSON.parse(ok(await rig.check("--packages", "--hand-over", pkg, "--json")).stdout);
      const file = path.join(dir, "brief.md");
      const text = fs.readFileSync(file, "utf8");
      const data = { ...JSON.parse(/```json\n([\s\S]*?)\n```/.exec(text)[1]), ...brief };
      if (!brief.foremanBin) data.foremanBin = path.join(data.installedPath, "bin", "foreman");
      // the script puts pathDirs before the sandbox PATH; a distribution Node's folder also holds the real ssh
      if (ssh) data.pathDirs = [ssh.bin, ...data.pathDirs];
      fs.writeFileSync(file, text.replace(/```json\n[\s\S]*?\n```/, () => `\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\``));
      const helper = (...args) => run(process.execPath, [...TS, HELPER, ...args], { cwd: dir, env: sb.env });
      const update = {
        dir, data, helper, script: "",
        run: path.join(dir, "run"),
        phase: () => fs.readFileSync(path.join(dir, "run", "phase"), "utf8").trim(),
        record: (f) => JSON.parse(fs.readFileSync(path.join(dir, "run", f), "utf8")),
        /** Writes the script; returns the output of both commands. */
        async write(...args) {
          const [a, b] = [ok(await helper("prepare")), ok(await helper("write", ...args))];
          update.script = /^Script: (.*)$/m.exec(b.stdout)[1];
          // on Windows the script wants the list of the sessions that had to quit
          if (process.platform === "win32") fs.writeFileSync(path.join(data.scratch, "sessions.json"), '{"sessions":[]}');
          return `${a.stdout}${b.stdout}`;
        },
        sh: (args = [], env = {}, file = update.script) => run("sh", [file, ...args], { cwd: sb.cwd, env: { ...sb.env, ...env } }),
        /** Runs the undo from the copy in `run/`, as the owner does. */
        undo: (...args) => update.sh(["undo", ...args], {}, path.join(update.run, path.basename(update.script))),
        /** Starts the script (or, with `args`, the undo) and stops it at `phase`: `kill()` ends it there, `go()` lets it run on and resolves to its result. */
        async stopAt(phase, args = []) {
          const hook = path.join(sb.base, "stopper.mjs");
          const stopped = path.join(sb.base, `stopped-${phase}-${args.length}`);
          fs.writeFileSync(hook, STOPPER);
          const child = spawn("sh", [update.script, ...args], { cwd: sb.cwd, env: { ...sb.env, NODE_OPTIONS: `--import ${pathToFileURL(hook)}`, PF_STOP_AT: phase, PF_STOPPED: stopped }, stdio: ["ignore", "pipe", "pipe"] });
          let out = "";
          for (const s of [child.stdout, child.stderr]) s.setEncoding("utf8").on("data", (d) => (out += d));
          const ended = new Promise((resolve) => child.on("close", (status) => resolve({ status, out, stdout: out })));
          let early;
          void ended.then((r) => (early = r));
          t.after(() => child.kill("SIGKILL"));
          while (!fs.existsSync(stopped) || !fs.readFileSync(stopped, "utf8")) {
            if (early) assert.fail(`ended before phase ${phase}: ${early.out}`);
            await new Promise((r) => setTimeout(r, 20));
          }
          assert.equal(Number(fs.readFileSync(stopped, "utf8")), child.pid, "one process: the pid in the lock is the script's");
          return {
            go: () => (child.kill("SIGCONT"), ended),
            kill: () => (child.kill("SIGKILL"), ended),
          };
        },
      };
      return update;
    },
  };
  return rig;
}
