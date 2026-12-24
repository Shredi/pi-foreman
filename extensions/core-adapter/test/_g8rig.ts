// The g8 rig starts no child process except git about the harness checkout. The injected spawner answers the Python probe
// and fails everything else; each test file declares the fixed Git answers for its project folders.
import { PROBE_CODE } from "../python.ts";
import type { Spawner } from "../spawn.ts";
import { r11Rig } from "./_r11rig.ts";

const spawner: Spawner = async (_command, args) =>
  args.includes(PROBE_CODE) ? { code: 0, stdout: "3.13\n/usr/bin/python3\n/usr/bin/python3\n/usr\n", stderr: "", timedOut: false } : { code: 1, stdout: "", stderr: "", timedOut: false };

export function r11RigFixedProbe(t: Parameters<typeof r11Rig>[0], opts: { child?: boolean } = {}) {
  return r11Rig(t, {}, { ...opts, deps: { spawner } });
}
