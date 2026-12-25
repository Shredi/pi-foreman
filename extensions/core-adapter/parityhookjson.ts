// Reading single values of the recorder's JSON (scripts/parity_hook.py `build_record`) for `fromHookRecord` in paritykit.ts. It imports nothing,
// so the kit can use it without a cycle. Temporary migration tooling (removed with the worker, step 31).

type Json = Record<string, unknown>;
export const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
export const strOf = (v: unknown): string => (typeof v === "string" ? v : "");

/** Interpreter flags of the hook's `sys.flags` dict as a command line, in the order of PY_FLAGS (`-X utf8 -E -s`). */
export function flagsArgv(f: unknown): string[] {
  if (!isObj(f)) return [];
  const on = (k: string): boolean => (typeof f[k] === "number" ? (f[k] as number) > 0 : f[k] === true);
  const out: string[] = [];
  if (on("utf8_mode")) out.push("-X", "utf8");
  if (on("dev_mode")) out.push("-X", "dev");
  if (on("isolated")) out.push("-I");
  else {
    if (on("ignore_environment")) out.push("-E");
    if (on("no_user_site")) out.push("-s");
  }
  if (on("no_site")) out.push("-S");
  if (on("dont_write_bytecode")) out.push("-B");
  if (on("safe_path") && !on("isolated")) out.push("-P");
  if (on("optimize")) out.push("-O");
  if (on("quiet")) out.push("-q");
  return out;
}

/** Opening the null device for writing (`subprocess.DEVNULL` does it) changes nothing: the recorder's entry has a path and no content. */
export function isNullDeviceWrite(e: Json, os: unknown): boolean {
  if (e.op !== "write" || typeof e.path !== "string" || Object.keys(e).some((k) => k !== "op" && k !== "path")) return false;
  return e.path === "/dev/null" || (os === "win32" && /^(?:\\\\\.\\)?nul$/i.test(e.path));
}
