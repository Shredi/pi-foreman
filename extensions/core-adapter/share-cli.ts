// `foreman share cert|cert renew` (bin/foreman, .cmd, .ps1): the share server's TLS certificate (docs/share.md, plan-sharing D5, D6).
// `foreman share serve` is the share server process itself (shareserver.ts); a session starts it with `spawnShareServe`.
import { pathToFileURL } from "node:url";
import { homeFor, piAgentDir } from "./env.ts";
import { certFile, ensureShareCert, renewShareCert, shareStateDir } from "./sharecert.ts";
import type { ShareCertResult } from "./sharecert.ts";
import { realShareDeps, runShareServe } from "./shareserver.ts";

export const USAGE = "usage: foreman share cert [renew] | serve";

export interface CliDeps {
  agentDir: string;
  /** The share host name (`pages.share.host`); empty: the machine's name. */
  host: string;
  now: () => number;
  /** `serve`: runs the share server until it exits; resolves with the exit code. Default: the real server for this agent dir. */
  serve?(): Promise<number>;
}

export function realCliDeps(env: NodeJS.ProcessEnv = process.env): CliDeps {
  return { agentDir: piAgentDir(env, homeFor(env)), host: "", now: Date.now };
}

function showCert(c: ShareCertResult, file: string, out: (s: string) => void): void {
  out(`${c.created ? "created" : "certificate"}: ${file}\nfingerprint (SHA-256): ${c.fingerprint256}\nexpires: ${new Date(c.notAfter).toISOString()}\nnames: ${c.names.join(", ")}\n`);
}

/** The subcommands: argv after the name, the exit code. */
const SUBCOMMANDS: Record<string, (argv: string[], d: CliDeps, out: (s: string) => void, err: (s: string) => void) => Promise<number> | number> = {
  serve: (argv, d, _out, err) => {
    if (argv.length > 0) {
      err(`${USAGE}\n`);
      return 2;
    }
    return d.serve ? d.serve() : runShareServe(realShareDeps());
  },
  cert: (argv, d, out, err) => {
    if (argv.length > 1 || (argv.length === 1 && argv[0] !== "renew")) {
      err(`${USAGE}\n`);
      return 2;
    }
    const stateDir = shareStateDir(d.agentDir);
    const o = { stateDir, host: d.host || undefined, now: d.now };
    try {
      showCert(argv[0] === "renew" ? renewShareCert(o) : ensureShareCert(o), certFile(stateDir), out);
    } catch (e) {
      err(`share cert: ${(e as Error).message}\n`);
      return 1;
    }
    return 0;
  },
};

/** The CLI: argv after `share`. Returns the exit code. */
export async function main(argv: string[], out: (s: string) => void, err: (s: string) => void, deps: () => CliDeps = realCliDeps): Promise<number> {
  const run = Object.hasOwn(SUBCOMMANDS, argv[0] ?? "") ? SUBCOMMANDS[argv[0]] : null;
  if (!run) {
    err(`${USAGE}\n`);
    return 2;
  }
  return run(argv.slice(1), deps(), out, err);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2), (s) => process.stdout.write(s), (s) => process.stderr.write(s));
}
