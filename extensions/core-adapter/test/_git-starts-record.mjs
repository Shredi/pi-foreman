// CLI and its --import preload. Only the preload gets the temp output path, as an import query.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { GIT_STARTS, GIT_STARTS_COMMAND, GIT_STARTS_DATA, GIT_STARTS_ROOT, readGitStarts } from "./_git-starts.mjs";

const self = new URL(import.meta.url);
const recording = self.searchParams.get("recording");
if (recording) globalThis[GIT_STARTS] = { root: self.searchParams.get("root"), data: self.searchParams.get("data"), recording };

export function recordGitStarts({ root, data }, args) {
  const raise = args.includes("--raise");
  const files = args.filter((arg) => arg !== "--raise");
  if (files.some((file) => file.startsWith("-"))) throw new Error(`Usage: ${GIT_STARTS_COMMAND} [--raise] [test files]`);
  const { default: threshold, files: old } = readGitStarts(data);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-git-starts-record-"));
  try {
    const preload = new URL(self);
    preload.search = new URLSearchParams({ root, data, recording: dir }).toString();
    const wrapper = fileURLToPath(new URL("../../../scripts/foreman_test_run.mjs", self));
    const hermetic = new URL("./_hermetic-env.mjs", self).href;
    const selection = files.length ? files : ["*.test.*", "retired/*.test.*"].map((glob) => `${root.replaceAll(path.sep, "/").replace(/\/$/, "")}/${glob}`);
    const result = spawnSync(process.versions.bun ? "node" : process.execPath, [wrapper, "--import", preload.href, "--import", hermetic, ...selection], { stdio: "inherit", windowsHide: true });
    if (result.error) throw result.error;
    const tallies = fs.readdirSync(dir).map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")));
    const next = new Map(Object.entries(old));
    for (const { file, count, passed } of tallies.sort((a, b) => a.file < b.file ? -1 : Number(a.file > b.file))) {
      if (!passed) continue;
      const previous = next.get(file);
      if (count > (previous ?? threshold)) {
        console.log(`${file}: ${count} git starts (was ${previous === undefined ? `default ${threshold}` : `record ${previous}`})${raise ? "" : "; unchanged, use --raise to record"}`);
        if (raise) next.set(file, count);
      } else if (count <= threshold) {
        next.delete(file);
      } else {
        next.set(file, count);
      }
    }
    const updated = Object.fromEntries([...next.keys()].sort().map((file) => [file, next.get(file)]));
    if (JSON.stringify(old) !== JSON.stringify(updated)) {
      fs.writeFileSync(data, JSON.stringify({ default: threshold, files: updated }, null, 2) + "\n");
    }
    console.log(`git starts recorded: ${tallies.reduce((sum, { count }) => sum + count, 0)} across ${tallies.length} test files (${tallies.filter(({ passed }) => !passed).length} failed; records unchanged for those files)`);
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
