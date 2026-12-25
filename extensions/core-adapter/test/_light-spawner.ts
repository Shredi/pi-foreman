// Spawner for rigs whose cases do not test the python guards: the spawn gate (ledger_guard_spawn.py) answers "no opinion" (empty stdout, exit 0,
// which the adapter reads as allow); when `memoConfig` is set, the config CLI (foreman_config.py merged) runs once per argument list; when
// `noFindings` is set, the run-end findings record (foreman_findings.py record) answers "no findings" (for reports that name no file, which is
// what the script would find).
// Everything else (the version probe memo, git, the other scripts) goes to probeSpawner as it is. For a case whose condition does not depend
// on the guard's answer or on a changed config; a case that asserts a guard's decision keeps the real spawner. Not a test: the test glob
// matches only *.test.ts.
import { setGitMinTimeoutForTest } from "../gitask.ts";
import { probeSpawner } from "./_probe-memo.ts";
import type { Spawner, SpawnResult } from "../spawn.ts";

const ALLOW: SpawnResult = { code: 0, stdout: "", stderr: "", timedOut: false };

export function lightSpawner(o: { memoConfig?: boolean; noFindings?: boolean } = {}): Spawner {
  const base = probeSpawner();
  const memo = new Map<string, SpawnResult>();
  return async (command, args, options) => {
    if (args.some((a) => a.endsWith("ledger_guard_spawn.py"))) return { ...ALLOW };
    if (o.noFindings && args.some((a) => a.endsWith("foreman_findings.py")) && args.includes("record")) return { ...ALLOW, stdout: '{"findings":[]}' };
    if (o.memoConfig && args.some((a) => a.endsWith("foreman_config.py")) && args.includes("merged")) {
      const key = JSON.stringify(args);
      const hit = memo.get(key);
      if (hit) return { ...hit };
      const r = await base(command, args, options);
      if (!r.error && !r.timedOut && r.code === 0) memo.set(key, r);
      return r;
    }
    return base(command, args, options);
  };
}

/**
 * The default rig spawner with every call's time limit raised to at least `minMs`: a rig case that runs while the machine is saturated (a full suite plus other runs) can
 * wait longer than the adapter's 10 s config-load limit for a cold python start, and the session then has no resolved child models. Raises a limit, never lowers it.
 * `base` makes the calls (default: the version-probe memo over the real spawner).
 */
export function patientSpawner(minMs = 60_000, base: Spawner = probeSpawner()): Spawner {
  return (command, args, options) => base(command, args, { ...options, timeoutMs: Math.max(options.timeoutMs, minMs) });
}

/**
 * The same patience for the adapter's git questions (gitask.ts), which start git themselves: every limit is at least 60 s from here to the end of the test file. A slow
 * `rev-parse HEAD` otherwise reads as "unknown", which a comparison takes for a change. The shared rigs call this when they are built; a case whose subject is a git
 * question's own time limit calls `setGitMinTimeoutForTest(null)` after building its rig.
 */
export function patientGit(): void {
  setGitMinTimeoutForTest(60_000);
}
