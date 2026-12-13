// `foreman session-ops state --json` (bin/foreman, .cmd, .ps1): the running sessions of this machine with the facts the session restart tool decides on
// (sessionops-facts.ts): live fields, round facts, test runs, shares, and the installed versions. Read-only. The tool (sessionops.ts) runs it on another
// machine over `hc exec --on <machine> -- <foremanArgv> session-ops state --json`. This module tree imports no Pi package (a test walks the import graph).
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { homeFor, piAgentDir } from "./env.ts";
import { harnessId } from "./harnessid.mjs";
import { collectFacts, installedPiVersion } from "./sessionops-facts.ts";
import type { MachineFacts } from "./sessionops-facts.ts";

export const USAGE = "usage: foreman session-ops state --json";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export interface OpsCliDeps {
  facts(): Promise<MachineFacts>;
}

/** The Pi package dir this process can name: PI_PACKAGE_DIR (Pi's own override), else Pi's `getPackageDir()` when the package is importable from here; null otherwise. */
async function piPackageDir(env: NodeJS.ProcessEnv): Promise<string | null> {
  if (env.PI_PACKAGE_DIR) return env.PI_PACKAGE_DIR;
  try {
    const d = ((await import("@earendil-works/pi-coding-agent")) as { getPackageDir?: () => unknown }).getPackageDir?.();
    return typeof d === "string" && d ? d : null;
  } catch {
    return null;
  }
}

export function realDeps(env: NodeJS.ProcessEnv = process.env): OpsCliDeps {
  return {
    facts: async () => {
      const home = homeFor(env);
      return collectFacts({ agentDir: piAgentDir(env, home), env, now: Date.now(), platform: process.platform, home, installed: { harness: harnessId(PKG_ROOT), piVersion: installedPiVersion(await piPackageDir(env)) } });
    },
  };
}

/** The CLI: argv after `session-ops`. Returns the exit code. */
export async function main(argv: string[], out: (s: string) => void, err: (s: string) => void, deps: () => OpsCliDeps = realDeps): Promise<number> {
  if (argv.length !== 2 || argv[0] !== "state" || argv[1] !== "--json") {
    err(`${USAGE}\n`);
    return 2;
  }
  out(`${JSON.stringify(await deps().facts())}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2), (s) => process.stdout.write(s), (s) => process.stderr.write(s));
}
