// Pi's own package for code that runs outside a Pi process: finds the package folder among the given candidates and imports its entry.
// Pi is never a static import here (the type import is erased), so a script using this module still loads when Pi is not resolvable.
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const PI_PACKAGE = "@earendil-works/pi-coding-agent";

export type PiModule = typeof import("@earendil-works/pi-coding-agent");
export interface PiRoot {
  /** The package folder of Pi, as the candidate named it. */
  root: string;
  /** The file Pi's package.json exports for `import`. */
  entry: string;
}

/** The `import` target of `exports["."]` in a package.json, or null when the field is missing or has another form. */
function importTarget(manifest: { exports?: unknown }): string | null {
  const dot = (manifest.exports as Record<string, unknown> | null | undefined)?.["."];
  const target = (dot as { import?: unknown } | null | undefined)?.import;
  return typeof target === "string" && target ? target : null;
}

/**
 * The first candidate that is Pi's package folder, with its entry from `exports["."].import`. Empty candidates and folders that are
 * not Pi's are passed over. Null when none is; a Pi package without a usable entry throws, since another candidate would hide the fault.
 */
export function findPiRoot(candidates: readonly (string | null | undefined)[]): PiRoot | null {
  for (const root of candidates) {
    if (!root) continue;
    let manifest: { name?: unknown; exports?: unknown } | null;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as typeof manifest;
    } catch {
      continue;
    }
    if (manifest?.name !== PI_PACKAGE) continue;
    const target = importTarget(manifest);
    if (!target) throw new Error(`${path.join(root, "package.json")} names no import entry in exports["."]`);
    const entry = path.resolve(root, target);
    if (!fs.existsSync(entry)) throw new Error(`Pi's entry ${entry} does not exist`);
    return { root, entry };
  }
  return null;
}

/** Pi's exports, loaded from the first candidate that is Pi's package folder. Null when none is; throws as `findPiRoot` does. */
export async function importPi(candidates: readonly (string | null | undefined)[]): Promise<PiModule | null> {
  const found = findPiRoot(candidates);
  return found ? ((await import(pathToFileURL(found.entry).href)) as PiModule) : null;
}

let running: Promise<string | null> | undefined;
/** The package folder of the Pi this process runs in (resolved from the package itself, never a literal path), or null outside Pi. */
export function runningPiRoot(): Promise<string | null> {
  running ??= (async () => {
    try {
      const d = ((await import("@earendil-works/pi-coding-agent")) as { getPackageDir?: () => unknown }).getPackageDir?.();
      return typeof d === "string" && d ? d : null;
    } catch {
      return null;
    }
  })();
  return running;
}
