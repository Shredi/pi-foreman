// pi-foreman: the Node runner of the switch board (extensions/core-adapter/board.ts), for the launchers and the detached close.
// Usage: node --experimental-strip-types board-run.mjs <key> -- [args...]
// Runs the key's TypeScript main with the real io and ends with its exit code (stdout and stderr as the main returned them).
// Exit 97 (BOARD_FALLTHROUGH_EXIT) means "run the Python route instead": the key has no board entry, PI_FOREMAN_LEGACY_PYTHON forces
// Python, or the main returned NOT_PORTED. A main that returns 97 itself is refused (exit 1, one stderr line), so 97 never means anything else.
// A main that throws: exit 1 and the message on stderr. Temporary migration tooling: removed with the legacy Python path in step 31.
import * as fs from "node:fs";
import { BOARD_FALLTHROUGH_EXIT, runBoardMain } from "../extensions/core-adapter/board.ts";

/** Standard input, read only when a main first asks (never on a terminal). */
function readStdin() {
  try {
    return process.stdin.isTTY ? "" : fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
const key = argv[0];
if (!key || sep !== 1) {
  process.stderr.write("board-run: usage: board-run.mjs <key> -- [args...]\n");
  process.exitCode = 2;
} else {
  try {
    const out = await runBoardMain(key, argv.slice(2), process.env, readStdin);
    if (!out) process.exitCode = BOARD_FALLTHROUGH_EXIT;
    else if (typeof out !== "object" || !Number.isInteger(out.exit)) {
      process.stderr.write(`board-run: the ${key} main returned no integer exit code; treated as a failed run\n`);
      process.exitCode = 1;
    } else if (out.exit === BOARD_FALLTHROUGH_EXIT) {
      process.stderr.write(`board-run: the ${key} main returned the reserved exit code ${BOARD_FALLTHROUGH_EXIT}; refused\n`);
      process.exitCode = 1;
    } else {
      if (out.stdout) process.stdout.write(out.stdout);
      if (out.stderr) process.stderr.write(out.stderr);
      process.exitCode = out.exit;
    }
  } catch (err) {
    process.stderr.write(`board-run: ${key}: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
