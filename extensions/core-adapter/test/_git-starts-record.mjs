// CLI and its --import preload. Only the preload gets the temp output path, as an import query.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { GIT_STARTS, GIT_STARTS_COMMAND, GIT_STARTS_DATA, GIT_STARTS_ROOT, gitStartLimit, readGitStarts } from "./_git-starts.mjs";

const self = new URL(import.meta.url);
const recording = self.searchParams.get("recording");
if (recording) globalThis[GIT_STARTS] = { root: self.searchParams.get("root"), data: self.searchParams.get("data"), recording };

/**
 * @param {"plain" | "raise" | "raise-named"} mode
 * @param {number | undefined} previous
 * @param {number} count
 * @param {number} threshold
 */
export function nextGitStartRecord(mode, previous, count, threshold) {
  if (mode === "plain") {
    if (previous === undefined || count >= previous) return previous;
    return gitStartLimit(count) > threshold ? count : undefined;
  }
  if (previous !== undefined) return Math.max(previous, count);
  return count > threshold || (mode === "raise-named" && gitStartLimit(count) > threshold) ? count : undefined;
}

export function recordGitStarts({ root, data }, args) {
  const raise = args.includes("--raise");
  const files = args.filter((arg) => arg !== "--raise");
  const mode = raise ? (files.length ? "raise-named" : "raise") : "plain";
  if (files.some((file) => file.startsWith("-"))) throw new Error(`Usage: ${GIT_STARTS_COMMAND} [--raise] [test files]`);
  const { default: threshold, files: old } = readGitStarts(data);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-git-starts-record-"));
  try {
    const preload = new URL(self);
    preload.search = new URLSearchParams({ root, data, recording: dir }).toString();
    const wrapper = fileURLToPath(new URL("../../../scripts/foreman_test_run.mjs", self));
    const hermetic = new URL("./_hermetic-env.mjs", self).href;
    const selection = files.length ? files : ["*.test.*", "retired/*.test.*"].map((glob) => `${root.replaceAll(path.sep, "/").replace(/\/$/, "")}/${glob}`);
    // A previous pass does not populate this recording directory, even if its name was used before.
    const result = spawnSync(process.versions.bun ? "node" : process.execPath, [wrapper, "--import", preload.href, "--import", hermetic, ...selection], {
      stdio: "inherit", windowsHide: true, env: { ...process.env, FOREMAN_TEST_REUSE: "0" },
    });
    if (result.error) throw result.error;
    const tallies = new Map();
    for (const name of fs.readdirSync(dir)) {
      const { file, count, passed } = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      const prior = tallies.get(file);
      tallies.set(file, { count: Math.max(count, prior?.count ?? 0), passed: passed && (prior?.passed ?? true) });
    }
    const next = new Map(Object.entries(old));
    let total = 0, failed = 0;
    for (const file of [...tallies.keys()].sort((a, b) => a < b ? -1 : Number(a > b))) {
      const { count, passed } = tallies.get(file);
      total += count;
      if (!passed) {
        failed++;
        continue;
      }
      const previous = Object.hasOwn(old, file) ? old[file] : undefined;
      const record = nextGitStartRecord(mode, previous, count, threshold);
      if (count > (previous ?? threshold) || (previous === undefined && record !== undefined)) {
        console.log(`${file}: ${count} git starts (was ${previous === undefined ? `default ${threshold}` : `record ${previous}`})${raise ? "" : "; unchanged, use --raise to record"}`);
      }
      if (record === undefined) next.delete(file);
      else next.set(file, record);
    }
    const updated = Object.fromEntries([...next.keys()].sort().map((file) => [file, next.get(file)]));
    if (JSON.stringify(old) !== JSON.stringify(updated)) {
      fs.writeFileSync(data, JSON.stringify({ default: threshold, files: updated }, null, 2) + "\n");
    }
    console.log(`git starts recorded: ${total} (sum of per-file maxima) across ${tallies.size} test file${tallies.size === 1 ? "" : "s"} (${failed} failed; records unchanged for those files)`);
    return result.status ?? 1;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main && !recording) {
  try {
    process.exitCode = recordGitStarts({ root: GIT_STARTS_ROOT, data: GIT_STARTS_DATA }, process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
