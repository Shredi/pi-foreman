// Pi's project-trust store for round worktrees: the port of scripts/foreman_trust.py (step 09 of the ts move). The store is `<agent dir>/trust.json`: real path ->
// true / false / null, looked up from the folder upwards. `grant` adds `true` for exactly one folder and never for a parent; `release` takes it out again, only when
// the session registry says that pi-foreman added it. All of it is best effort: a store that cannot be read or is invalid is never overwritten. The wait for the lock
// is asynchronous. A path outside the file root is a refusal (thrown), never a missing store.
import { setTimeout as sleep } from "node:timers/promises";
import { cmpCodePoints, isDict, isValueError, pathlibFor, type D, type V } from "./configvalue.ts";
import { mkdirExclusive, realpathRaw, rmdirEntry } from "./fsroot-compat.ts";
import type { PortIo } from "./paritykit.ts";
import { pyIn, pyJsonDumps, pyJsonReadFile } from "./pyjson.ts";
import { pyPathFor } from "./pypath.ts";
import { PyOSError } from "./pytext.ts";
import { agentDir, isPythonError, makeDirs, readRegistry, replaceText, writeRegistry } from "./sessionregistry.ts";

type Io = Pick<PortIo, "fs" | "env" | "now">;
type Platform = NodeJS.Platform;

const LOCK_TRIES = 10;
const LOCK_DELAY = 20; // ms
const LOCK_STALE = 10; // s

const codeOf = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code;
/** `except OSError`. */
const isOSError = (e: unknown): boolean => e instanceof PyOSError || /^E[A-Z0-9]+$/.test(codeOf(e) ?? "");

export const trustPath = (adir: string, platform: Platform = process.platform): string => pathlibFor(platform).join(adir, "trust.json");

/** The store; empty when absent, null when unreadable or invalid. A value counts when it equals true, false or null, so 0, 1, 0.0 and 1.0 do too, as in Python. */
export function readStore(io: Pick<PortIo, "fs">, path: string): D | null {
  let data: V;
  try {
    const raw = io.fs.readFile(path);
    data = pyJsonReadFile(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf ? raw.subarray(3) : raw);
  } catch (e) {
    if (codeOf(e) === "ENOENT") return new Map();
    if (isOSError(e) || isValueError(e)) return null;
    throw e;
  }
  return isDict(data) && [...data.values()].every((v) => pyIn(v, [true, false, null])) ? data : null;
}

function writeStore(io: Io, path: string, data: D, platform: Platform): void {
  const sorted = new Map([...data].sort(([a], [b]) => cmpCodePoints(a, b)));
  replaceText(io.fs, path, ".trust-", `${pyJsonDumps(sorted, { indent: 2 })}\n`, platform);
}

/** Removes a lock older than LOCK_STALE; false when it is younger or stays. */
function dropStale(io: Io, lock: string): boolean {
  try {
    const at = io.fs.mtime(lock);
    if (at === null || io.now() / 1000 - at <= LOCK_STALE) return false;
    rmdirEntry(io.fs, lock);
    return true;
  } catch (e) {
    if (isOSError(e)) return false;
    throw e;
  }
}

/** Runs `change` under the directory lock Pi takes (`trust.json.lock`); false when the lock is not obtained or the file system fails. */
async function locked(io: Io, path: string, change: () => boolean, platform: Platform): Promise<boolean> {
  const lock = `${path}.lock`;
  try {
    makeDirs(io.fs, pathlibFor(platform).parent(path), platform);
    for (let i = 0; i < LOCK_TRIES; i++) {
      try {
        mkdirExclusive(io.fs, lock);
      } catch (e) {
        if (codeOf(e) !== "EEXIST") throw e;
        if (!dropStale(io, lock)) await sleep(LOCK_DELAY);
        continue;
      }
      try {
        return change();
      } finally {
        try {
          rmdirEntry(io.fs, lock);
        } catch {
          // as in Python: a lock that stays is stale after LOCK_STALE
        }
      }
    }
    return false;
  } catch (e) {
    if (isOSError(e)) return false;
    throw e;
  }
}

/** The stored value of the nearest entry from the real path of `cwd` upwards; null for no entry, a null entry or a store that cannot be used. */
export function decision(io: Io, adir: string, cwd: string, platform: Platform = process.platform): V {
  const data = readStore(io, trustPath(adir, platform));
  if (!data || data.size === 0) return null;
  const py = pyPathFor(platform);
  const keys = new Map([...data].map(([k, v]) => [py.normcase(k), v]));
  for (let p = realpathRaw(io.fs, cwd); ; p = py.dirname(p)) {
    const hit = keys.get(py.normcase(p));
    if (hit !== undefined) return hit;
    if (py.dirname(p) === p) return null;
  }
}

/** Trusts exactly `cwd` (its real path). True when this call added the entry; an entry that is not null is the user's and stays. */
export async function grant(io: Io, adir: string, cwd: string, platform: Platform = process.platform): Promise<boolean> {
  const path = trustPath(adir, platform);
  const key = realpathRaw(io.fs, cwd);
  return locked(io, path, () => {
    const data = readStore(io, path);
    if (!data || (data.get(key) ?? null) !== null) return false;
    writeStore(io, path, data.set(key, true), platform);
    return true;
  }, platform);
}

/** Removes the exact entry for `cwd` when it is `true`. True when it was removed. */
export async function revoke(io: Io, adir: string, cwd: string, platform: Platform = process.platform): Promise<boolean> {
  const path = trustPath(adir, platform);
  const key = realpathRaw(io.fs, cwd);
  return locked(io, path, () => {
    const data = readStore(io, path);
    if (data?.get(key) !== true) return false;
    data.delete(key);
    writeStore(io, path, data, platform);
    return true;
  }, platform);
}

/** For a removed worktree: revokes the entry the session registry records for it and clears the record. Whatever Python raises there answers false. */
export async function release(io: Io, worktree: string, adir: string | null = null, platform: Platform = process.platform): Promise<boolean> {
  try {
    const dir = adir || agentDir(io, null, platform);
    const key = realpathRaw(io.fs, worktree);
    const registry = readRegistry(io, dir, platform);
    const hit = (registry.get("sessions") as V[]).filter((s): s is D => isDict(s) && s.get("trusted") === key);
    if (hit.length === 0) return false;
    const done = await revoke(io, dir, key, platform);
    for (const s of hit) s.delete("trusted");
    writeRegistry(io, dir, registry, platform);
    return done;
  } catch (e) {
    if (isPythonError(e)) return false;
    throw e;
  }
}
