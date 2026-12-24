// How a program that may be a Windows batch file (npm.cmd) is found and started without a shell string: `whichNpm` finds it, `programLaunch`
// gives the argv, through cmd.exe with quoted arguments for a .cmd or .bat file. Used by the worktree hook (`npm ci`) and the package update check.
import { envGet, pyPathPredicate } from "./hookio.ts";
import { pyPathFor } from "./pypath.ts";

const pyPath = pyPathFor(process.platform);

/** What the lookup needs: the environment and the executable test of a file root. */
export interface WhichIo {
  env: Record<string, string>;
  fs: { isExecutable?(p: string): boolean };
}

export interface ProgramLaunch {
  command: string;
  args: string[];
  /** Set for a batch file: the arguments already are one quoted cmd.exe command line. */
  windowsVerbatimArguments?: true;
}

/** The file `name` starts, searched on the PATH as Python's shutil.which does (Windows: the current directory first; PATHEXT unless `name` ends with one of it), or null. */
export function whichProgram(name: string, io: WhichIo, platform: string = process.platform): string | null {
  const win = platform === "win32";
  const search = envGet(io.env, "PATH", platform) ?? (win ? ".;C:\\bin" : "/bin:/usr/bin");
  if (!search) return null;
  const dirs = search.split(win ? ";" : ":");
  if (win && envGet(io.env, "NoDefaultCurrentDirectoryInExePath", platform) === undefined) dirs.unshift(".");
  const exts = win ? (envGet(io.env, "PATHEXT", platform) || ".COM;.EXE;.BAT;.CMD;.VBS;.JS;.WS;.MSC").split(";").filter(Boolean).map((ext) => ext.replace(/\.+$/, "")) : [""];
  if (win && exts.some((ext) => name.toLowerCase().endsWith(ext.toLowerCase()))) exts.unshift("");
  const seen = new Set<string>();
  for (const dir of dirs) {
    const key = pyPathFor(platform).normcase(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    for (const ext of exts) {
      const candidate = pyPath.join(dir, `${name}${ext}`);
      if (pyPathPredicate(() => io.fs.isExecutable?.(candidate) ?? false, false)) return candidate;
    }
  }
  return null;
}

export function whichNpm(io: WhichIo, platform: string = process.platform): string | null {
  return whichProgram("npm", io, platform);
}

/** `arg` in quotes for a cmd.exe line. `"`, `%`, `!` and line breaks act inside quotes too: refused. */
export function cmdQuoted(arg: string): string {
  if (/["%!\r\n\0]/.test(arg)) throw new Error("unsafe metacharacter in npm batch argument");
  // a backslash before the closing quote would escape it for the program that reads the line
  return `"${arg.replace(/\\+$/, (tail) => tail + tail)}"`;
}
/** One argument on a cmd.exe line: a plain word as it is, anything else in quotes, also `=`, which separates a batch file's arguments. */
const batchArg = (arg: string): string => (/^[\w@./:\\-]+$/.test(arg) ? arg : cmdQuoted(arg));

/** The spawn arguments for the program file `command` (from `whichNpm` on Windows). Throws when a batch file's path or argument cannot be quoted safely. */
export function programLaunch(command: string, args: readonly string[], env: Record<string, string>, platform: string = process.platform): ProgramLaunch {
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(command)) return { command, args: [...args] };
  if (/["<>|&^%!\r\n]/.test(command)) throw new Error("unsafe metacharacter in npm batch path");
  return {
    command: envGet(env, "ComSpec", platform) || "cmd.exe",
    args: ["/d", "/s", "/c", `""${command}" ${args.map(batchArg).join(" ")}"`],
    windowsVerbatimArguments: true,
  };
}
