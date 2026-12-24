// The g8 tests inject a spawner that answers the Python probe and fails other calls through it.
// Named Git questions inside the r11 rig use its default no-repository answers; other Git calls can start real Git.
import { PROBE_CODE } from "../python.ts";
import type { Spawner } from "../spawn.ts";
import { isolateGitEnvForFile } from "./_gitask-env.ts";
import { r11Rig } from "./_r11rig.ts";

isolateGitEnvForFile();

const spawner: Spawner = async (_command, args) =>
  args.includes(PROBE_CODE) ? { code: 0, stdout: "3.13\n/usr/bin/python3\n/usr/bin/python3\n/usr\n", stderr: "", timedOut: false } : { code: 1, stdout: "", stderr: "", timedOut: false };

export function r11RigNoSpawn(t: Parameters<typeof r11Rig>[0], opts: { child?: boolean } = {}) {
  return r11Rig(t, {}, { ...opts, deps: { spawner } });
}
