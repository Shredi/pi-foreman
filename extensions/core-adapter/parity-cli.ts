// `foreman parity record on [--days N] | off | status` (bin/foreman, .cmd, .ps1): the switch of the parity recorder (docs/recording.md).
// Temporary: removed with scripts/parity_hook.py when the harness Python is gone.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { homeFor, piAgentDir } from "./env.ts";
import { HOOK_PATH, localDate, parityDir, recordFlag } from "./parityflag.mjs";

const USAGE = "usage: foreman parity record on [--days N] | off | status";
export const DEFAULT_DAYS = 120;

export interface ParityDeps {
  agentDir: string;
  now: Date;
}

function realDeps(): ParityDeps {
  return { agentDir: piAgentDir(process.env, homeFor(process.env)), now: new Date() };
}

/** Parse `--days N` (1..3650); null when invalid. */
function daysOf(rest: string[]): number | null {
  if (rest.length === 0) return DEFAULT_DAYS;
  if (rest.length !== 2 || rest[0] !== "--days" || !/^\d{1,4}$/.test(rest[1]!)) return null;
  const n = Number(rest[1]);
  return n >= 1 && n <= 3650 ? n : null;
}

function lineCount(file: string): number {
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

/** The real path of `p`; for a dir that does not exist yet, the nearest existing parent's real path plus the rest. */
function realOrNearest(p: string): string {
  const rest: string[] = [];
  for (let cur = path.resolve(p); ; ) {
    try {
      return path.join(fs.realpathSync(cur), ...rest.reverse());
    } catch {
      const up = path.dirname(cur);
      if (up === cur) return path.resolve(p);
      rest.push(path.basename(cur));
      cur = up;
    }
  }
}

/** Is `p` (lexically or by its real path, symlinks resolved) inside a git work tree? */
function insideGit(p: string): boolean {
  for (const start of [path.resolve(p), realOrNearest(p)]) {
    for (let cur = start; ; ) {
      if (fs.existsSync(path.join(cur, ".git"))) return true;
      const up = path.dirname(cur);
      if (up === cur) break;
      cur = up;
    }
  }
  return false;
}

/** The CLI: argv after `parity`. Returns the exit code. */
export async function main(argv: string[], out: (s: string) => void, err: (s: string) => void, deps: () => ParityDeps = realDeps): Promise<number> {
  const [group, verb, ...rest] = argv;
  if (group !== "record" || !["on", "off", "status"].includes(verb ?? "") || (verb !== "on" && rest.length > 0)) {
    err(`${USAGE}\n`);
    return 2;
  }
  const d = deps();
  const dir = parityDir(d.agentDir);
  const file = path.join(dir, "record.on");
  if (verb === "on") {
    const days = daysOf(rest);
    if (days === null) {
      err(`${USAGE}\n(--days takes 1..3650)\n`);
      return 2;
    }
    if (insideGit(dir)) {
      err(`parity dir ${dir} lies inside a git work tree: recording would write nothing; use another agent dir\n`);
      return 1;
    }
    const until = localDate(new Date(d.now.getFullYear(), d.now.getMonth(), d.now.getDate() + days));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `until=${until}\ncreated=${d.now.toISOString()}\n`, { mode: 0o600 });
    out(`parity recording on until ${until} (${days} days); records go to ${dir}\n`);
    return 0;
  }
  if (verb === "off") {
    try {
      fs.unlinkSync(file);
      out("parity recording off\n");
    } catch {
      out("parity recording was already off\n");
    }
    return 0;
  }
  const f = recordFlag(d.agentDir, d.now);
  let size = "no records yet";
  try {
    const s = JSON.parse(fs.readFileSync(path.join(dir, "size.json"), "utf8")) as { records?: number; bytes?: number };
    size = `${s.records ?? 0} records, ${s.bytes ?? 0} bytes`;
  } catch {
    // no size file yet
  }
  const errors = lineCount(path.join(dir, "hook-errors.log"));
  out([
    `parity recording: ${f.on ? `on until ${f.until}` : f.until ? `off (expired ${f.until})` : "off"}`,
    `dir: ${dir}`,
    `corpus: ${size}`,
    `hook errors: ${errors}${errors ? ` (see ${path.join(dir, "hook-errors.log")})` : ""}`,
    `hook: ${fs.existsSync(HOOK_PATH) ? "present" : `MISSING (${HOOK_PATH})`}`,
    ...(insideGit(dir) ? [`WARNING: parity dir lies inside a git work tree: the hook records nothing`] : []),
    "",
  ].join("\n"));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2), (s) => process.stdout.write(s), (s) => process.stderr.write(s));
}
