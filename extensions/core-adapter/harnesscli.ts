// The harness's own command line tool as a fact for the permission judge (classifier.ts `SESSION OWNS` block). Nothing here reads a command line:
// the path comes from this file's own location, the subcommands from the constant below.
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Subcommands of `bin/foreman` (also dispatched by bin/foreman.cmd and bin/foreman.ps1) whose code writes no files, ends no other process and sends nothing.
 * The opt-in parity recorder can still write a diagnostic record around Python commands; it does not change the command's effects on session state.
 * - `rounds`: rounds-cli.ts reads the findings store (`readStore`) and prints; it has no write call, and its `--workspace here` config load only reads.
 * - `dialogs`: dialogs-cli.ts calls `dialogsJson` to read a trace and print counts and lines.
 * - `reports list` and `reports show`: reports-cli.ts `main` reads and folds the report store, then prints.
 * - `parity status`: parity-cli.ts `shadowMain` reads parity results and prints status (no replay).
 * - `session list --peek`: foreman_session.py `cmd_list` reads and prints the registry without cleanup.
 */
export const HARNESS_READONLY_SUBCOMMANDS: readonly string[] = ["rounds", "dialogs", "reports list", "reports show", "parity status", "session list --peek"];

/** The absolute path of this package's `bin/foreman`, resolved from this file's location (never from PATH or a command text). */
export const harnessBin = (): string => path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "foreman");

export const harnessCliFact = (): { bin: string; subcommands: readonly string[] } => ({ bin: harnessBin(), subcommands: HARNESS_READONLY_SUBCOMMANDS });
