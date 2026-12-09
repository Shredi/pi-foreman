// `foreman share cert|cert renew` (bin/foreman, .cmd, .ps1): the share server's TLS certificate (docs/share.md, plan-sharing D5, D6).
// `foreman share serve` is the share server process itself (shareserver.ts); a session starts it with `spawnShareServe`.
import { pathToFileURL } from "node:url";
import { get, loadMergedConfig, pythonPathHint } from "./config.ts";
import { homeFor, piAgentDir } from "./env.ts";
import { resolvePython } from "./python.ts";
import { certFile, ensureShareCert, renewShareCert, shareStateDir } from "./sharecert.ts";
import type { ShareCertResult } from "./sharecert.ts";
import { PKG_ROOT, plainHost, realShareDeps, runShareServe } from "./shareserver.ts";
import { ShareStore } from "./sharestore.ts";
import { defaultSpawner } from "./spawn.ts";

export const USAGE = "usage: foreman share cert [renew] | serve";

export interface CliDeps {
  agentDir: string;
  /** The share host name (`pages.share.host`); empty: the machine's name. Tests set it; the real one reads `loadHost`. */
  host: string;
  /** The `pages.share.host` of the user's merged config ("" when the key is unset); throws when the config cannot be read. Used when `host` is empty. */
  loadHost?(): Promise<string>;
  /** How many shares are open (a running server answers; else open records on disk). `cert renew` refuses when it is not 0. */
  openShares?(): Promise<number>;
  now: () => number;
  /** `serve`: runs the share server until it exits; resolves with the exit code. Default: the real server for this agent dir. */
  serve?(): Promise<number>;
}

/** `pages.share.host` from the user's merged config (defaults, overlay and user layers; no project). Unset is "". */
export async function loadShareHost(agentDir: string, env: NodeJS.ProcessEnv = process.env, pkgRoot: string = PKG_ROOT): Promise<string> {
  const spawner = defaultSpawner;
  const py = await resolvePython({ configPath: pythonPathHint(pkgRoot, agentDir), envPath: env.PI_FOREMAN_PYTHON, platform: process.platform, spawner });
  if (!py.ok) throw new Error("cannot read pages.share.host: no Python 3.13 for the config call");
  const penv = Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === "string"));
  const m = await loadMergedConfig({ python: py.info.executable, pkgRoot, agentDir, projectDir: agentDir, trusted: false, spawner, env: penv });
  if (m.source !== "cli" || m.safetyFallback) throw new Error(`cannot read pages.share.host: config call failed${m.fallbackReason ? ` (${m.fallbackReason})` : ""}`);
  const h = get(m.config, "pages.share.host");
  if (h === undefined || h === null || h === "") return "";
  if (typeof h !== "string") throw new Error("pages.share.host must be a string");
  return h.trim();
}

/** Open shares: unclosed, unexpired records on disk. A running server writes a record when it opens a share and a `closed` event when it ends one, and a restarted server reopens exactly these. */
export function countOpenShares(agentDir: string, now: () => number = Date.now): number {
  const store = new ShareStore(shareStateDir(agentDir), now);
  store.load();
  let n = 0;
  for (const s of store.shares.values()) if (!s.closed && s.rec.expiresAt > now()) n++;
  return n;
}

export function realCliDeps(env: NodeJS.ProcessEnv = process.env): CliDeps {
  const agentDir = piAgentDir(env, homeFor(env));
  return { agentDir, host: "", loadHost: () => loadShareHost(agentDir, env), openShares: async () => countOpenShares(agentDir), now: Date.now };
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
  cert: async (argv, d, out, err) => {
    if (argv.length > 1 || (argv.length === 1 && argv[0] !== "renew")) {
      err(`${USAGE}\n`);
      return 2;
    }
    const stateDir = shareStateDir(d.agentDir);
    try {
      const host = d.host || (d.loadHost ? await d.loadHost() : "");
      if (host && !plainHost(host)) {
        err(`share cert: pages.share.host "${host.slice(0, 80)}" is not a plain DNS name or IP address\n`);
        return 1;
      }
      if (argv[0] === "renew") {
        const open = d.openShares ? await d.openShares() : 0;
        if (open > 0) {
          err(`share cert: ${open === 1 ? "a share is" : `${open} shares are`} open; a new certificate would break the links in use. Close the shares first (foreman_share close), then run: foreman share cert renew\n`);
          return 1;
        }
      }
      const o = { stateDir, host: host || undefined, now: d.now };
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
