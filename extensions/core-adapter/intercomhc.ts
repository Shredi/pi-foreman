// Doctor check of the pi-intercom hc transport (docs/sessions.md, "Intercom between machines"): for each connected hc machine, start the
// relay's `list --json` through `hc exec` with the configured crossMachine.remoteArgv, the same way a send does. The rules and the
// command shape are pi-intercom's (cross-machine-discovery.ts validateRemoteArgv, cross-machine-transport.ts deliverViaHc).
import * as fs from "node:fs";
import { intercomConfigPath } from "./intercomguard.ts";
import type { Spawner, SpawnResult } from "./spawn.ts";

const HC_EXEC_TIMEOUT_S = 5;
const CALL_TIMEOUT_MS = 8_000;
const LIST_TIMEOUT_MS = 5_000;
const MAX_MACHINES = 8;
const DEFAULT_ARGV = ["pi-intercom"];
const WORD = /^[A-Za-z0-9._:/\\ -]+$/;
const MAX_WORDS = 8;

/** pi-intercom's rule for crossMachine.remoteArgv; the reason it is not usable, or undefined. */
export function remoteArgvProblem(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_WORDS) return `must be an array of 1 to ${MAX_WORDS} words`;
  for (const w of value) if (typeof w !== "string" || !WORD.test(w)) return "words must be strings of letters, digits and . _ : / \\ space - only";
  if ((value[0] as string).trimStart().startsWith("-")) return "the first word must not start with -";
  if ((value[0] as string).trim() === "") return "the first word must not be blank";
  return undefined;
}

/** pi-intercom's load rule for crossMachine.machines: the whole config is rejected on the first bad entry. The first problem, or undefined. */
export function machinesProblem(value: unknown): string | undefined {
  if (!isObj(value)) return "crossMachine.machines must be an object";
  for (const [name, entry] of Object.entries(value)) {
    if (name === "__proto__" || name === "constructor" || name === "prototype") return `crossMachine.machines name ${JSON.stringify(name)} is reserved`;
    if (!name.trim() || name.includes("@")) return `crossMachine.machines name ${JSON.stringify(name)} must be non-empty and must not contain "@"`;
    if (!isObj(entry)) return `crossMachine.machines.${name} must be an object`;
    const bad = remoteArgvProblem(entry.remoteArgv);
    if (bad) return `crossMachine.machines.${name}.remoteArgv ${bad}`;
  }
  return undefined;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const oneLine = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);
const b64 = (v: unknown): string => (typeof v === "string" ? Buffer.from(v, "base64").toString("utf8") : "");

/** The text of hc's `{"error":{"message"}}` on stderr, else the trimmed stderr. */
function hcDetail(stderr: string): string {
  try {
    const m = (JSON.parse(stderr.trim()) as { error?: { message?: unknown } }).error?.message;
    if (typeof m === "string" && m) return oneLine(m);
  } catch {
    // not JSON
  }
  return oneLine(stderr);
}

type Verdict = { kind: "ok" } | { kind: "nobroker" } | { kind: "fail"; why: string };

function verdictOf(r: SpawnResult): Verdict {
  if (r.error) return { kind: "fail", why: `hc: ${oneLine(r.error.message)}` };
  if (r.timedOut) return { kind: "fail", why: "hc: no answer in time" };
  let env: Record<string, unknown> | null = null;
  try {
    const v: unknown = JSON.parse(r.stdout);
    env = isObj(v) ? v : null;
  } catch {
    env = null;
  }
  if (!env || !("code" in env)) return { kind: "fail", why: `hc: ${hcDetail(r.stderr) || `exit ${r.code}`}` };
  if (env.timed_out === true) return { kind: "fail", why: "hc: the relay did not answer in time" };
  const text = b64(env.stdout).trim();
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  let reply: unknown;
  try {
    reply = JSON.parse(text);
  } catch {
    try {
      reply = JSON.parse(lines[lines.length - 1] ?? "");
    } catch {
      reply = undefined;
    }
  }
  if (isObj(reply) && reply.ok === true) return { kind: "ok" };
  if (isObj(reply) && reply.ok === false) return { kind: "nobroker" };
  return { kind: "fail", why: `the relay printed no pi-intercom JSON (exit ${String(env.code)}): ${oneLine(b64(env.stderr)) || oneLine(lines.join(" ")) || "no output"}` };
}

/**
 * Doctor lines for the hc transport: nothing unless <agentDir>/intercom/config.json has crossMachine.transport "hc". One start test
 * per connected machine (hc state "connected" or "up", not this machine, at most 8), all at once, each ending within about 8 s.
 */
export async function intercomHcDoctor(agentDir: string, env: NodeJS.ProcessEnv, spawner: Spawner): Promise<string[]> {
  const file = intercomConfigPath(agentDir);
  let cfg: unknown;
  try {
    cfg = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
  } catch {
    return [];
  }
  const cm = isObj(cfg) && isObj(cfg.crossMachine) ? cfg.crossMachine : null;
  if (!cm) return [];
  if (Object.prototype.hasOwnProperty.call(cm, "machines")) {
    const bad = machinesProblem(cm.machines);
    if (bad) return [`FAIL ${bad} in ${file}: pi-intercom rejects the whole config, so no send works — fix: remove or correct that entry (\`foreman machine setup <name>\` writes a valid one)`];
  }
  if (cm.transport !== "hc") return [];
  const configured = cm.remoteArgv;
  if (configured !== undefined) {
    const bad = remoteArgvProblem(configured);
    if (bad) return [`FAIL crossMachine.remoteArgv in ${file} is not usable: ${bad} — fix: set it to the value \`foreman setup --intercom-hc\` prints on the other machine`];
  }
  const perMachine = isObj(cm.machines) ? cm.machines : {};
  const hcBin = env.HC_BIN?.trim() || (typeof cm.hcBin === "string" && cm.hcBin.trim() ? cm.hcBin.trim() : "hc");
  const ls = await spawner(hcBin, ["machine", "ls", "--json"], { timeoutMs: LIST_TIMEOUT_MS });
  let rows: unknown[] | null = null;
  if (!ls.error && !ls.timedOut && ls.code === 0) {
    try {
      const v: unknown = JSON.parse(ls.stdout);
      rows = Array.isArray(v) ? v : isObj(v) && Array.isArray(v.machines) ? v.machines : null;
    } catch {
      rows = null;
    }
  }
  if (!rows) {
    const why = ls.error ? oneLine(ls.error.message) : ls.timedOut ? "no answer in time" : oneLine(ls.stderr) || `exit ${ls.code}`;
    return [`WARN intercom over hc: \`${hcBin} machine ls --json\` failed (${why}); the relay start test is skipped`];
  }
  const self = typeof cm.machineName === "string" ? cm.machineName : "";
  const names = rows.flatMap((r) => (isObj(r) && typeof r.name === "string" && r.name && (r.state === "connected" || r.state === "up") && r.name !== self ? [r.name] : []));
  const tested = names.slice(0, MAX_MACHINES);
  const lines = await Promise.all(tested.map(async (name) => {
    // The per-machine entry (crossMachine.machines.<name>.remoteArgv) first, then the single value, then the plain program name.
    const entry = Object.prototype.hasOwnProperty.call(perMachine, name) ? perMachine[name] : undefined;
    const own = isObj(entry) ? entry.remoteArgv : undefined;
    if (own !== undefined) {
      const bad = remoteArgvProblem(own);
      if (bad) return `FAIL crossMachine.machines.${name}.remoteArgv in ${file} is not usable: ${bad} — fix: set it to the value \`foreman setup --intercom-hc\` prints on ${name}`;
    }
    const argv = (own as string[] | undefined) ?? (configured as string[] | undefined) ?? DEFAULT_ARGV;
    const r = await spawner(hcBin, ["exec", "--on", name, "--timeout", String(HC_EXEC_TIMEOUT_S), "-i", "--json", "--", ...argv, "list", "--json"], { input: "", timeoutMs: CALL_TIMEOUT_MS });
    const v = verdictOf(r);
    if (v.kind === "ok") return `OK   intercom relay on ${name}: started and answered`;
    if (v.kind === "nobroker") return `OK   intercom relay on ${name}: started, but no Pi broker answered there (no session running?)`;
    return `FAIL intercom relay on ${name}: ${v.why}; set crossMachine.machines.${name}.remoteArgv in ${file} to the value \`foreman setup --intercom-hc\` prints on ${name}`;
  }));
  if (names.length > tested.length) lines.push(`INFO intercom relay: ${names.length - tested.length} more connected machines not tested (at most ${MAX_MACHINES})`);
  if (tested.length === 0) lines.push("INFO intercom over hc: no other connected machine to test");
  return lines;
}
