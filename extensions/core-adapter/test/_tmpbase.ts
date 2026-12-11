// Test-fixture temp base that is never under a literal /tmp. The guards add /tmp as a write root on non-win32,
// so a fixture created below /tmp (Linux CI: os.tmpdir() === "/tmp") would be classed tmp-scratch / write-in
// and hide the containment these tests assert. PI_FOREMAN_TEST_TMP overrides the base.
import * as fs from "node:fs";
import { after } from "node:test";
import * as os from "node:os";
import * as path from "node:path";
import { removeTree } from "../../../scripts/test_tmp_root.mjs";

function underTmp(p: string): boolean {
  const win = process.platform === "win32";
  // win32: a foreman writes into the OS temp dir by default (effectCtxOf tmpWrite), in either spelling (8.3 `RUNNER~1` or long); elsewhere /tmp
  const tmps = win ? [path.resolve(os.tmpdir())] : ["/tmp"];
  if (win) try { tmps.push(fs.realpathSync.native(os.tmpdir())); } catch { /* literal only */ }
  const cands = [path.resolve(p)];
  try { cands.push(fs.realpathSync.native(p)); } catch { /* missing dir: literal check only */ }
  const norm = (s: string): string => (win ? s.toLowerCase() : s);
  return cands.some((c) => tmps.some((t) => norm(c) === norm(t) || norm(c).startsWith(norm(t) + (win ? path.sep : "/"))));
}

/** A fresh mkdtemp dir (caller removes it) whose path is not below /tmp. */
export function mkTestTmp(prefix: string): string {
  const env = process.env.PI_FOREMAN_TEST_TMP;
  let root = env && env.trim() ? env : os.tmpdir();
  if (underTmp(root)) root = path.join(os.homedir(), ".cache", "pi-foreman-tests");
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, prefix));
}

const tracked: string[] = [];
// Registered once per importing test file (each file is its own process); a file that never calls trackedTmp removes nothing.
after(() => {
  for (const d of tracked) rmTestTmp(d);
});

/** `mkdtemp` under os.tmpdir() whose dir is removed by this file's top-level after hook. */
export function trackedTmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tracked.push(d);
  return d;
}

// Captured at load: tests mock setTimeout via t.mock.timers, and an after hook can still run under the mock.
const realSetTimeout = globalThis.setTimeout;

/** Poll until the dir listing (names + sizes) is unchanged for two polls, at most 5 s. Call after the adapter shutdown, before rmTestTmp. */
export async function waitQuiet(dir: string): Promise<void> {
  const snap = (): string => {
    try { return fs.readdirSync(dir).sort().map((n) => `${n}:${fs.statSync(path.join(dir, n)).size}`).join("|"); } catch { return ""; }
  };
  let prev = snap();
  let stable = 0;
  for (let waited = 0; waited < 5000 && stable < 2; waited += 100) {
    await new Promise((r) => realSetTimeout(r, 100));
    const cur = snap();
    stable = cur === prev ? stable + 1 : 0;
    prev = cur;
  }
}

/**
 * Turn pi-intercom off for a temp agent dir a test hands to a session: with `enabled: false` its broker never
 * spawns, so no detached broker outlives the dir. Call it before the session is created.
 */
export function disableIntercom(agentDir: string): void {
  const dir = path.join(agentDir, "intercom");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ enabled: false }));
}

/** Every `<...>/intercom/broker.pid` under `dir` (a pi-intercom broker's pid file); symlinks are not followed. */
function brokerPidFiles(dir: string): string[] {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const out: string[] = [];
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...brokerPidFiles(p));
    else if (e.isFile() && e.name === "broker.pid" && path.basename(dir) === "intercom") out.push(p);
  }
  return out;
}

/**
 * SIGTERM each broker a session left under `root` (the broker shuts down cleanly on SIGTERM), then wait briefly
 * for it to exit so it does not write into the dir while it is removed. The pid comes from a file inside `root`,
 * which is the only check; a stale pid file whose pid was reused would signal that process.
 */
function stopBrokersUnder(root: string): void {
  for (const file of brokerPidFiles(root)) {
    let pid: number;
    try { pid = Number(fs.readFileSync(file, "utf8").trim()); } catch { continue; }
    if (!Number.isInteger(pid) || pid <= 0) continue;
    try { process.kill(pid, "SIGTERM"); } catch { continue; } // ESRCH: already gone; EPERM: not ours
    for (let waited = 0; waited < 500 && alive(pid); waited += 50) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

/**
 * Remove a fixture dir. Windows refuses to delete a directory that is the process cwd or is still held by a
 * just-exited child (EBUSY), so step out of it first and retry a few times. A pi-intercom broker a session left
 * under the dir is stopped first.
 */
export function rmTestTmp(dir: string): void {
  try {
    const cwd = path.resolve(process.cwd());
    const target = path.resolve(dir);
    if (cwd === target || cwd.startsWith(target + path.sep)) process.chdir(os.tmpdir());
  } catch { /* cwd may already be gone */ }
  stopBrokersUnder(dir);
  const r = removeTree(dir);
  if (r.removed) return;
  // Windows: a detached child can keep the dir open past the retries; a leaked temp dir on a runner is harmless.
  if (process.platform === "win32" && (r.code === "EBUSY" || r.code === "EPERM" || r.code === "ENOTEMPTY")) return;
  throw Object.assign(new Error(`could not remove ${dir}: ${r.code}`), { code: r.code });
}
