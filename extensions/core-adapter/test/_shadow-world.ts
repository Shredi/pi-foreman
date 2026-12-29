// Test helper of parity-shadow.test.ts: a recorded toy world (agent dir, parity dir, toy scripts, a real hook record). Not a test.
import * as fs from "node:fs";
import * as path from "node:path";
import { runChildSync } from "./_childrun.ts";
import { HOOK_PATH, parityDir } from "../parityflag.mjs";
import { listRecords } from "../paritycorpus.ts";
import type { RecordRef } from "../paritycorpus.ts";
import * as os from "node:os";
import { rmTestTmp } from "./_tmpbase.ts";
import type { PythonInfo } from "../python.ts";

const made: string[] = [];
export function cleanup(): void {
  for (const d of made.splice(0)) rmTestTmp(d);
}
/** A short base: macOS temp folders hold a 32-character hash that the recorder masks (the record would be `masked` and never compared). */
export function mk(prefix: string): string {
  const d = fs.mkdtempSync(path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", prefix));
  made.push(d);
  return d;
}

export const TOY_ECHO = `import sys, os, subprocess, tempfile
d = tempfile.mkdtemp()
out = os.path.join(os.environ["HOME"], "toy-out.txt")
r = subprocess.run(["git", "--version", "x=" + d], capture_output=True, text=True)
with open(out, "w") as f:
    f.write("hello " + " ".join(sys.argv[1:]) + "\\n")
print("done", r.stdout.strip())
`;
export const TOY_RAND = `import os
print(os.urandom(6).hex())
`;
export const TOY_SLEEP = `import os, sys, time, tempfile
with open(os.path.join(tempfile.gettempdir(), "pid"), "w") as f:
    f.write(str(os.getpid()))
time.sleep(float(os.environ.get("PI_FOREMAN_TOY_SLEEP", "0")))
print("slept")
`;

export interface World {
  agent: string;
  pdir: string;
  scripts: string;
  home: string;
  cwd: string;
  tmp: string;
}

export function world(): World {
  const agent = mk("ps-");
  const pdir = parityDir(agent);
  fs.mkdirSync(pdir, { recursive: true });
  fs.writeFileSync(path.join(pdir, "record.on"), "until=2099-01-01\n");
  const scripts = path.join(agent, "scripts");
  const home = path.join(agent, "home");
  const cwd = path.join(agent, "cwd");
  const tmp = path.join(agent, "tmp");
  for (const d of [scripts, home, cwd, tmp]) fs.mkdirSync(d, { recursive: true });
  return { agent, pdir, scripts, home, cwd, tmp };
}

export function writeScript(w: World, module: string, body: string): string {
  const f = path.join(w.scripts, `${module}.py`);
  fs.writeFileSync(f, body);
  return f;
}

/** Runs the script once through the hook's record mode; returns the new record. */
export function record(py: PythonInfo, w: World, module: string, args: string[] = [], extraEnv: Record<string, string> = {}, expectedStatus = 0): RecordRef {
  const before = new Set(listRecords(w.pdir, module).map((r) => r.id));
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: w.home,
    USERPROFILE: w.home,
    TMPDIR: w.tmp,
    TEMP: w.tmp,
    TMP: w.tmp,
    PI_CODING_AGENT_DIR: w.agent,
    // test-agent guard: a generous budget so a slow runner never drops the record (production keeps 200 ms)
    PI_FOREMAN_TEST_AGENT_DIR: w.agent,
    PI_FOREMAN_PARITY_TEST_TIME_MS: "600000",
    ...extraEnv,
  };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const r = runChildSync(py.executable, ["-B", HOOK_PATH, "record", "--dir", w.pdir, "--entry", "adapter", "--", path.join(w.scripts, `${module}.py`), ...args], { cwd: w.cwd, env, encoding: "utf8", input: "" });
  const failure = (reason: string): never => {
    const log = path.join(w.pdir, "hook-errors.log");
    const hookErrors = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "(missing)";
    throw new Error(`${reason}\nstatus: ${r.status}\nsignal: ${r.signal}\nerror: ${r.error?.stack ?? r.error}\nstdout: ${r.stdout}\nstderr: ${r.stderr}\nhook-errors.log: ${hookErrors}`);
  };
  if (r.status !== expectedStatus) failure(`record failed (expected status ${expectedStatus})`);
  const fresh = listRecords(w.pdir, module).filter((x) => !before.has(x.id));
  if (fresh.length === 0) failure("no record written");
  return fresh[0]!;
}
