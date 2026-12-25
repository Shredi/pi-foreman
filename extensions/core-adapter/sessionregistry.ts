// The session registry of scripts/foreman_session.py (`agent_dir`, `registry_path`, `read_registry`, `write_registry`; step 09 of the ts move): the list of open
// foreman sessions at `<agent dir>/pi-foreman/state/sessions.json`. A missing or invalid file reads as the empty registry; a write goes to a temp file that then
// replaces the old one. A path outside the file root is a refusal and never reads as missing. Later steps import these functions.
import { isDict, isList, isValueError, pathlibFor, type D, type V } from "./configvalue.ts";
import { isDir, mkdirExclusive, unlink, writeTempExclusive } from "./fsroot-compat.ts";
import { passwdHome } from "./guardfs.ts";
import { envGet, isPyException, isSandboxRefusal, pyFsError, pyTextLines } from "./hookio.ts";
import type { PortIo } from "./paritykit.ts";
import { dict, pyJsonDumps, pyJsonReadFile } from "./pyjson.ts";
import { pyPathFor } from "./pypath.ts";
import { PyUncaught } from "./pytext.ts";

type Platform = NodeJS.Platform;

/** `except Exception` around file and JSON calls: a refusal of the file root and a bug of the port stay errors. */
export const isPythonError = (e: unknown): boolean => !isSandboxRefusal(e) && (isPyException(e) || isValueError(e));

/** `agent_dir(given)`: only the environment's value has its `~` expanded. A `~user` there stays as written: `io` has no user database. */
export function agentDir(io: Pick<PortIo, "env">, given: string | null = null, platform: Platform = process.platform): string {
  const { join } = pathlibFor(platform);
  if (given) return join(given);
  // Without HOME, Python asks the user database on POSIX, and keeps the `~` when the user has no entry there. (Bun then answers with HOME of the running process, if set.)
  const home = platform === "win32" || io.env.HOME !== undefined ? null : passwdHome();
  const env = home === null ? io.env : { ...io.env, HOME: home };
  const expand = (p: string): string => pyPathFor(platform).expanduser(p, env);
  const own = envGet(io.env, "PI_CODING_AGENT_DIR", platform);
  if (own) return join(expand(own));
  const base = expand("~");
  if (base.startsWith("~")) throw new PyUncaught("RuntimeError", "Could not determine home directory.");
  return join(base, ".pi", "agent");
}

export const registryPath = (adir: string, platform: Platform = process.platform): string =>
  pathlibFor(platform).join(adir, "pi-foreman", "state", "sessions.json");

export function readRegistry(io: Pick<PortIo, "fs">, adir: string, platform: Platform = process.platform): D {
  const empty = (): D => dict([["version", 1n], ["sessions", []]]);
  let data: V;
  try {
    data = pyJsonReadFile(io.fs.readFile(registryPath(adir, platform)));
  } catch (e) {
    // Nested too deep is a RecursionError: `except (OSError, ValueError)` lets it through.
    if (!isPythonError(e) || (e instanceof PyUncaught && e.type === "RecursionError")) throw e;
    return empty();
  }
  return isDict(data) && isList(data.get("sessions")) ? data : empty();
}

export function writeRegistry(io: Pick<PortIo, "fs">, adir: string, data: V, platform: Platform = process.platform): void {
  replaceText(io.fs, registryPath(adir, platform), ".sessions-", `${pyJsonDumps(data, { indent: 1 })}\n`, platform);
}

/** `Path(dir).mkdir(parents=True, exist_ok=True)`, in pathlib's order, so an error names the folder Python names. */
export function makeDirs(fs: PortIo["fs"], dir: string, platform: Platform, parents = true): void {
  try {
    mkdirExclusive(fs, dir);
  } catch (e) {
    const parent = pathlibFor(platform).parent(dir);
    const missing = (e as NodeJS.ErrnoException).code === "ENOENT";
    if (missing && parents && parent !== dir) {
      makeDirs(fs, parent, platform);
      makeDirs(fs, dir, platform, false); // as pathlib: `x/..` or another process's folder may be there by now
    } else if (missing || isSandboxRefusal(e) || !isDir(fs, dir)) throw pyFsError(e, [dir], platform);
  }
}

/** Python's error of mkstemp and of the file object: only the failed open names a file. On Windows both give the errno of the C runtime, never a WinError. */
function tempError(e: unknown, platform: Platform): unknown {
  const { code = "", path } = e as NodeJS.ErrnoException;
  const names = path === undefined ? [] : [path];
  if (platform !== "win32" || !code) return pyFsError(e, names, platform);
  const crt = { EPERM: "EACCES", EBUSY: "EACCES", EISDIR: "EACCES", ENOTDIR: "ENOENT" }[code];
  return pyFsError(crt ? { code: crt } : e, names, "linux");
}

/** Writes `text` to a new `<prefix>*.json` (mode 0600) beside `target`, then `os.replace`. After any failure the temp file goes and the first error is thrown. */
export function replaceText(fs: PortIo["fs"], target: string, prefix: string, text: string, platform: Platform): void {
  const dir = pathlibFor(platform).parent(target);
  makeDirs(fs, dir, platform);
  let tmp: string;
  try {
    tmp = writeTempExclusive(fs, dir, prefix, ".json", pyTextLines(text, platform));
  } catch (e) {
    throw tempError(e, platform);
  }
  try {
    fs.rename(tmp, target);
  } catch (e) {
    try {
      unlink(fs, tmp);
    } catch {
      // as in Python, the first error counts
    }
    throw pyFsError(e, [fs.resolve(tmp), target], platform); // mkstemp gives the absolute name
  }
}
