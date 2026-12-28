import { after, test } from "node:test";
import assert from "node:assert/strict";
import { runChildSync } from "./_childrun.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parityDir } from "../parityflag.mjs";

// The direct Python lines of the launchers in bin/ go through the parity hook while the record switch and the hook file both exist.
const PKG = path.resolve(import.meta.dirname, "..", "..", "..");
const BIN = path.join(PKG, "bin");
const POSIX = process.platform !== "win32";

const made: string[] = [];
after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

/** A fake interpreter that prints its argv, one item per line (a sh script, or a .cmd on Windows). */
function rig(on: boolean): { agent: string; py: string; env: NodeJS.ProcessEnv } {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "parity-launchers-"));
  made.push(d);
  const agent = path.join(d, "agent");
  fs.mkdirSync(agent);
  if (on) {
    fs.mkdirSync(parityDir(agent), { recursive: true });
    fs.writeFileSync(path.join(parityDir(agent), "record.on"), "until=2099-01-01T00:00:00Z\n");
  }
  const py = path.join(d, POSIX ? "fakepy" : "fakepy.cmd");
  if (POSIX) fs.writeFileSync(py, '#!/bin/sh\nif [ "$1" = "-c" ]; then exit 0; fi\nfor a in "$@"; do printf "%s\\n" "$a"; done\n', { mode: 0o755 });
  else fs.writeFileSync(py, '@echo off\r\nif "%~1"=="-c" exit /b 0\r\n:l\r\nif "%~1"=="" exit /b 0\r\necho %~1\r\nshift\r\ngoto l\r\n');
  const env = { ...process.env, PI_CODING_AGENT_DIR: agent, PI_FOREMAN_PYTHON: py };
  return { agent, py, env };
}
const run = (cmd: string, args: string[], env: NodeJS.ProcessEnv) => {
  const r = runChildSync(cmd, args, { env, encoding: "utf8" });
  return { code: r.status, lines: r.stdout.split(/\r?\n/).filter(Boolean) };
};
const HOOK = path.join(PKG, "scripts", "parity_hook.py");
const FLAGS = ["-E", "-s"];

interface Launcher {
  name: string;
  entry: string;
  cmd: string;
  args: string[];
  script: string;
  flags: string[];
  /** PATH for the run (the ledger launchers take the node route when node is on PATH). */
  path?: string;
}
const L = (rel: string) => path.join(BIN, rel);
const sh: Launcher[] = [
  { name: "bin/foreman", entry: "launcher:foreman", cmd: "sh", args: [L("foreman"), "retro", "x"], script: path.join(PKG, "scripts", "foreman_retro.py"), flags: FLAGS },
  { name: "bin/foreman-worktree-setup", entry: "launcher:foreman-worktree-setup", cmd: "sh", args: [L("foreman-worktree-setup"), "x"], script: path.join(PKG, "scripts", "foreman_worktree_setup.py"), flags: FLAGS },
  { name: "bin/ledger", entry: "launcher:ledger", cmd: "sh", args: [L("ledger"), "x"], script: path.join(PKG, "core", "scripts", "ledger.py"), flags: FLAGS, path: "/usr/bin:/bin" },
];
// The ledger launchers take the node route when node is on PATH; a PATH of the Windows folders only keeps node out (cmd.exe and where.exe live there).
const SYS = process.env.SystemRoot ?? "C:\\Windows";
const WINPATH = [path.join(SYS, "System32"), SYS, path.join(SYS, "System32", "WindowsPowerShell", "v1.0")].join(path.delimiter);
const win: Launcher[] = [
  { name: "bin/foreman.cmd", entry: "launcher:foreman", cmd: "cmd", args: ["/c", L("foreman.cmd"), "retro", "x"], script: path.join(PKG, "scripts", "foreman_retro.py"), flags: FLAGS },
  { name: "bin/ledger.cmd", entry: "launcher:ledger", cmd: path.join(SYS, "System32", "cmd.exe"), args: ["/c", L("ledger.cmd"), "x"], script: path.join(PKG, "core", "scripts", "ledger.py"), flags: ["-X", "utf8", ...FLAGS], path: WINPATH },
  { name: "bin/ledger.ps1", entry: "launcher:ledger", cmd: path.join(SYS, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), args: ["-NoProfile", "-File", L("ledger.ps1"), "x"], script: path.join(PKG, "core", "scripts", "ledger.py"), flags: ["-X", "utf8", ...FLAGS], path: WINPATH },
  { name: "bin/foreman.ps1", entry: "launcher:foreman", cmd: "powershell", args: ["-NoProfile", "-File", L("foreman.ps1"), "retro", "x"], script: path.join(PKG, "scripts", "foreman_retro.py"), flags: FLAGS },
];
const nodeInPath = (p: string) => p.split(path.delimiter).some((d) => fs.existsSync(path.join(d, "node")) || fs.existsSync(path.join(d, "node.exe")));
const norm = (l: string[]) => l.map((x) => path.normalize(x));

function cases(list: Launcher[], skip: string | false) {
  for (const l of list) {
    const skipHere = skip || (l.path && nodeInPath(l.path) ? "node is on the minimal PATH: the ledger launcher takes the node route" : false);
    // Windows spells the variable `Path`: drop every spelling first, or the child sees two
    const env = (r: { env: NodeJS.ProcessEnv }) => (l.path ? { ...Object.fromEntries(Object.entries(r.env).filter(([k]) => k.toUpperCase() !== "PATH")), PATH: l.path } : r.env);
    test(`${l.name}: switch off, the interpreter argv is unchanged`, { skip: skipHere }, () => {
      const r = rig(false);
      const out = run(l.cmd, l.args, env(r));
      assert.equal(out.code, 0);
      assert.deepEqual(norm(out.lines), norm([...l.flags, l.script, "x"]));
    });
    test(`${l.name}: switch on, the run goes through the hook with entry ${l.entry}`, { skip: skipHere }, () => {
      const r = rig(true);
      const out = run(l.cmd, l.args, env(r));
      assert.equal(out.code, 0);
      assert.deepEqual(norm(out.lines), norm([...l.flags, HOOK, "record", "--dir", parityDir(r.agent), "--entry", l.entry, "--", l.script, "x"]));
    });
    test(`${l.name}: switch on but the hook file missing, the plain argv`, { skip: skipHere || (POSIX ? false : "hook path of the copy") }, () => {
      const r = rig(true);
      // a copy of the launcher in a tree without scripts/parity_hook.py
      const root = path.dirname(r.agent);
      fs.mkdirSync(path.join(root, "pkg"), { recursive: true });
      fs.cpSync(BIN, path.join(root, "pkg", "bin"), { recursive: true });
      const args = l.args.map((a) => (a === L(path.basename(a)) ? path.join(root, "pkg", "bin", path.basename(a)) : a));
      const out = run(l.cmd, args, env(r));
      assert.equal(out.code, 0);
      assert.ok(!out.lines.includes("record"), out.lines.join(" "));
      assert.deepEqual(norm(out.lines.slice(0, l.flags.length)), norm(l.flags));
      assert.equal(out.lines.at(-1), "x");
    });
  }
}
cases(sh, POSIX ? false : "sh launchers run on POSIX; the .cmd and .ps1 ones are tested on Windows");
cases(win, POSIX ? "cmd and ps1 launchers run on Windows only" : false);
