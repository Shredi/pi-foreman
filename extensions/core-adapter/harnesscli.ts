// The harness's own command line tool as a fact for the permission judge (classifier.ts `SESSION OWNS` block). Nothing here reads a command line:
// the path comes from this file's own location, the subcommands from the constant below.
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Subcommands of `bin/foreman` (dispatch: bin/foreman, bin/foreman.cmd, bin/foreman.ps1) that write nothing. A subcommand is listed only when its code is
 * read to write no file, no store and no outbound call.
 * - `rounds`: rounds-cli.ts reads the findings store (`readStore`) and prints; it has no write call, and its `--workspace here` config load only reads.
 */
export const HARNESS_READONLY_SUBCOMMANDS: readonly string[] = ["rounds"];

/** The absolute path of this package's `bin/foreman`, resolved from this file's location (never from PATH or a command text). */
export const harnessBin = (): string => path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "foreman");

export const harnessCliFact = (): { bin: string; subcommands: readonly string[] } => ({ bin: harnessBin(), subcommands: HARNESS_READONLY_SUBCOMMANDS });
