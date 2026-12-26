// pi-intercom adoption (Phase 4, ledger items 3, 4, 22): the guard on the `intercom` tool, the
// inbound-message turn notice and the doctor lines. Facts from pi-intercom 0.20.0 (the fork pin
// in packages.lock.json: upstream v0.20.0 (7e1fc99) plus the patches named there; line numbers are the fork's):
//   - tool `intercom` (index.ts:2766), params incl. action, to, cwd, openProjectPaneIfMissing;
//     a `to` of the form name@machine is a cross-machine send, over SSH (crossMachine.transport
//     "herdr", default) or `hc` (transport "hc") (cross-machine-discovery.ts).
//   - inbound messages: pi.sendMessage({customType: "intercom_message", details: {from, message,
//     replyCommand?, bodyText}}) (delivery index.ts:1425-1437); on Pi 1.2.0 and newer an idle
//     session gets sendMessage's triggerTurn and no wake line: no `input` event, the message
//     reaches before_agent_start (messageType "custom") and then message_end; on Pi before 1.2.0
//     an idle session is woken with pi.sendUserMessage("New intercom message above.") (index.ts:1447)
//     (version switch index.ts:744). A busy session gets { triggerTurn: false } (index.ts:749): Pi
//     appends the message when the turn ends, without an extension message_end (heldintercom.ts).
//     intercomInbound below reads the other three, keyed on the custom message, not on the wake text.
//   - config: <agentDir>/intercom/config.json (config.ts getConfigPath, broker/paths.ts).
// Intercom messages are data: no gate is relaxed for a turn they start.
import * as fs from "node:fs";
import * as path from "node:path";
import { parseCloseText } from "./closetext.ts";
import { INTERCOM_WAKE_TEXT } from "./usage.ts";

export const INTERCOM_TOOL = "intercom";
export const INTERCOM_PACKAGE = "pi-intercom";
export const INTERCOM_MESSAGE_TYPE = "intercom_message";

export interface IntercomPolicy {
  isChild: boolean;
  allowRemote: boolean;
  allowOpenPane: boolean;
  /** `<child id>@<machine>` for the bare id of a registry child on another machine, else undefined. */
  remoteAddressOf?: (to: string) => string | undefined;
  /** `<label>@<machine>` for close-remote, not the intercom address. */
  remoteCloseTargetOf?: (to: string) => string | undefined;
}

type MachineRow = Record<string, unknown> & { machine: string };

function machineRows(agentDir: string): MachineRow[] {
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(agentDir, "pi-foreman", "state", "sessions.json"), "utf8")) as { sessions?: unknown };
    return (Array.isArray(reg.sessions) ? reg.sessions : []).filter((e: unknown): e is MachineRow =>
      isRecord(e) && typeof e.machine === "string" && !!e.machine);
  } catch {
    return [];
  }
}

/** The address `<child id>@<machine>` a send to the bare child id `to` of a registry child on another machine needs (the registry's structured fields), else undefined. A label is never matched: a local session may share it. */
export function remoteChildAddress(agentDir: string, to: string): string | undefined {
  const hit = machineRows(agentDir).find((e) => e.child === to);
  return hit ? `${to}@${typeof hit.originMachine === "string" && hit.originMachine ? hit.originMachine : hit.machine}` : undefined;
}

/** Resolve the intercom target to a `close-remote` address, where the parent uses its own configured machine name. */
export function remoteChildCloseTarget(agentDir: string, to: string): string | undefined {
  const at = to.lastIndexOf("@");
  const name = at < 0 ? to : to.slice(0, at);
  const machine = at < 0 ? undefined : to.slice(at + 1);
  const row = machineRows(agentDir).findLast((e): e is MachineRow & { label: string } =>
    typeof e.label === "string" && !!e.label &&
    (e.child === name || (machine !== undefined && e.label === name)) &&
    (machine === undefined || e.machine === machine || e.originMachine === machine));
  return row ? `${row.label}@${row.machine}` : undefined;
}

/** Refusal reason for an `intercom` call, or undefined (allowed, or not the intercom tool). */
export function intercomBlock(toolName: string, input: unknown, p: IntercomPolicy): string | undefined {
  if (toolName !== INTERCOM_TOOL) return undefined;
  if (p.isChild) return "pi-foreman: the intercom tool is not available to child sessions; use contact_supervisor to reach the foreman.";
  const i = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  if (i.openProjectPaneIfMissing && !p.allowOpenPane) {
    return "pi-foreman: intercom openProjectPaneIfMissing is refused: starting Pi in a new pane is a launch outside the role allowlist. Send to a running session, or set intercom.allowOpenPane in your foreman.json.";
  }
  const to = typeof i.to === "string" ? i.to : "";
  const qualified = to.includes("@");
  const remote = to && !qualified ? p.remoteAddressOf?.(to) : undefined;
  if ((qualified || remote) && (i.action === "send" || i.action === "ask" || i.action === "handover") && parseCloseText(i.message)) {
    const target = p.remoteCloseTargetOf?.(to) ?? "<label>@<machine> (find the address with foreman session list).";
    return `pi-foreman: foreman:close does not close a session on another machine. Run: foreman session close-remote ${target}`;
  }
  if (remote) {
    return `pi-foreman: ${to} is a session on another machine. Send to ${remote}; that needs intercom.allowRemote in your foreman.json on this machine${p.allowRemote ? " (it is set)" : " (it is not set)"}.`;
  }
  if (qualified && !p.allowRemote) {
    return "pi-foreman: intercom targets of the form name@machine (cross-machine over SSH or hc) are refused. Send to a session on this machine, or set intercom.allowRemote in your foreman.json.";
  }
  return undefined;
}

/** Inputs pi-intercom refuses before it delivers a cross-machine send (index.ts explicitCrossMachineSendRestriction); a refusal for one of them is not a delivery failure. */
const PRE_DELIVERY_INPUTS = ["cwd", "noWake", "attachments", "replyTo", "supersedes", "retryOf", "openProjectPaneIfMissing"];

/**
 * The one hint line for a failed cross-machine delivery over hc, else undefined. pi-intercom marks such a failure with
 * `details.error === true` and `details.crossMachine === false` (index.ts, the catch after sendCrossMachine); its refusals before
 * delivery (unsupported inputs, a malformed target) carry the same two fields, so those inputs and the target shape are excluded here.
 * The result text is never read. Append-only: the hint goes after the result's own content.
 */
export function intercomDeliveryHint(toolName: string, input: unknown, details: unknown, agentDir: string): string | undefined {
  if (toolName !== INTERCOM_TOOL) return undefined;
  const i = isRecord(input) ? input : {};
  if (i.action !== "send" && i.action !== "handover") return undefined;
  const d = isRecord(details) ? details : {};
  if (d.error !== true || d.crossMachine !== false) return undefined;
  if (typeof i.to !== "string") return undefined;
  const parts = i.to.split("@");
  if (parts.length !== 2 || parts.some((p) => !p || /\s/.test(p))) return undefined;
  for (const k of PRE_DELIVERY_INPUTS) {
    const v = i[k];
    if (Array.isArray(v) ? v.length > 0 : !!v) return undefined;
  }
  let cfg: unknown;
  try {
    cfg = JSON.parse(fs.readFileSync(intercomConfigPath(agentDir), "utf8").replace(/^﻿/, ""));
  } catch {
    return undefined;
  }
  const cm = isRecord(cfg) && isRecord(cfg.crossMachine) ? cfg.crossMachine : null;
  if (!cm || cm.transport !== "hc") return undefined;
  const machine = parts[1].replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 80);
  return `pi-foreman: check crossMachine.machines.${machine}.remoteArgv (fallback crossMachine.remoteArgv) in ${intercomConfigPath(agentDir)}; run foreman doctor`;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Sender label of an inbound pi-intercom message (`details.from.name`, else the id prefix). */
export function intercomSender(details: unknown): string {
  const d = details && typeof details === "object" ? (details as Record<string, unknown>) : {};
  const from = d.from && typeof d.from === "object" ? (d.from as Record<string, unknown>) : {};
  const msg = d.message && typeof d.message === "object" ? (d.message as Record<string, unknown>) : {};
  const raw = typeof from.name === "string" && from.name.trim() ? from.name : typeof from.id === "string" ? from.id.slice(0, 8) : "an unknown session";
  const name = raw.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 80);
  return msg.crossMachine ? `${name} (unverified cross-machine)` : name;
}

export const intercomConfigPath = (agentDir: string): string => path.join(agentDir, "intercom", "config.json");

/** Keys of the pi-intercom config that change what it runs or where it sends (trusted overrides). */
export function intercomConfigRisks(agentDir: string): string[] {
  let cfg: unknown;
  try {
    cfg = JSON.parse(fs.readFileSync(intercomConfigPath(agentDir), "utf8").replace(/^﻿/, ""));
  } catch {
    return [];
  }
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return [];
  return ["brokerCommand", "brokerArgs", "crossMachine", "stableId"].filter((k) => Object.prototype.hasOwnProperty.call(cfg, k));
}

const isIntercomEntry = (e: unknown): boolean => {
  const src = typeof e === "string" ? e : e && typeof e === "object" && typeof (e as { source?: unknown }).source === "string" ? (e as { source: string }).source : "";
  return /(^|[/:\\])pi-intercom(@|$|[/\\])/.test(src);
};

const filtersIntercom = (e: unknown): boolean => {
  const ext = e && typeof e === "object" ? (e as { extensions?: unknown }).extensions : undefined;
  return Array.isArray(ext) && ext.some((x) => typeof x === "string" && x.startsWith("!") && x.includes("node_modules/pi-intercom"));
};

/** Doctor lines: pi-intercom installed (top-level or bundled under pkgRoot)?, its config's trusted overrides, the Herdr pane-state hint. */
export function intercomDoctor(agentDir: string, packageLists: unknown[], env: NodeJS.ProcessEnv = process.env, pkgRoot?: string): string[] {
  const out: string[] = [];
  const listed = packageLists.some((l) => Array.isArray(l) && l.some(isIntercomEntry));
  const bundled = !!pkgRoot && fs.existsSync(path.join(pkgRoot, "node_modules", INTERCOM_PACKAGE, "package.json"));
  const filtered = packageLists.some((l) => Array.isArray(l) && l.some(filtersIntercom));
  if (listed) out.push(`OK   ${INTERCOM_PACKAGE} listed in settings.json packages`);
  else if (bundled && filtered) out.push(`INFO ${INTERCOM_PACKAGE} bundled but disabled by a package filter (--no-intercom)`);
  else if (bundled) out.push(`OK   ${INTERCOM_PACKAGE} bundled under ${path.join(pkgRoot!, "node_modules")}`);
  else out.push(`INFO ${INTERCOM_PACKAGE} not installed (bundled with pi-foreman: pi update --extensions, or npm install in a checkout)`);
  const all = intercomConfigRisks(agentDir);
  const risks = all.filter((k) => k !== "stableId");
  // Security review S6: a shared stableId makes every session (children too) register under one id.
  if (all.includes("stableId")) out.push(`WARN ${intercomConfigPath(agentDir)} sets stableId: every Pi session of this agent dir, child sessions included, registers under that one intercom id, so a child can pose as the foreman's parent (foreman:close). Remove it and set PI_INTERCOM_STABLE_ID per session if you need a fixed id.`);
  if (risks.length) out.push(`WARN ${intercomConfigPath(agentDir)} sets ${risks.join(", ")}: brokerCommand/brokerArgs choose the program pi-intercom starts as its broker, crossMachine enables sends over SSH or hc. Fine if you set them on purpose.`);
  if (env.HERDR_ENV === "1" && !fs.existsSync(path.join(agentDir, "extensions", "herdr-agent-state.ts"))) {
    out.push("INFO Herdr detected; run `herdr integration install pi` for pane state");
  }
  return out;
}

/**
 * Details of the newest pi-intercom message since the last user message in a session branch
 * (entries oldest first), or null. On Pi before 1.2.0 an idle session gets the message without an
 * extension `message_end`, then pi-intercom's wake prompt; this finds the message for that prompt.
 */
export function lastIntercomDetails(entries: readonly unknown[]): { details: unknown } | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i] as { type?: unknown; customType?: unknown; details?: unknown; message?: { role?: unknown } } | null;
    if (!e || typeof e !== "object") continue;
    if (e.type === "custom_message" && e.customType === INTERCOM_MESSAGE_TYPE) return { details: e.details };
    if (e.type === "message" && e.message?.role === "user") return null;
  }
  return null;
}

/** A pi-intercom inbound custom message: the customType plus `details.from` and `details.message` objects (never the text). */
export function isIntercomCustom(message: unknown): boolean {
  const m = message as { customType?: unknown; details?: { from?: unknown; message?: unknown } | null } | null;
  if (!m || typeof m !== "object" || m.customType !== INTERCOM_MESSAGE_TYPE) return false;
  const d = m.details;
  return !!d && typeof d === "object" && !!d.from && typeof d.from === "object" && !!d.message && typeof d.message === "object";
}

export type IntercomInboundEvent =
  | { hook: "input"; source: unknown; text: unknown; branch: readonly unknown[] }
  | { hook: "before_agent_start"; messageType: unknown; message?: unknown }
  | { hook: "message_end"; message: unknown };

/**
 * The inbound pi-intercom message an event carries, or null. Version-free: `before_agent_start`
 * (Pi 1.2+ idle triggerTurn run) and `message_end` (that run once more, and a message Pi steers into
 * a run) read the custom message itself; `input` is the legacy wake line (Pi before 1.2.0),
 * which then reads the newest intercom entry of the branch. `id` is `details.message.id` ("" when
 * absent); before_agent_start and message_end of one message report the same id.
 */
export function intercomInbound(event: IntercomInboundEvent): { details: unknown; id: string } | null {
  let details: unknown;
  if (event.hook === "input") {
    if (event.source !== "extension" || event.text !== INTERCOM_WAKE_TEXT) return null;
    const hit = lastIntercomDetails(event.branch);
    if (!hit) return null;
    details = hit.details;
  } else if (event.hook === "before_agent_start") {
    if (event.messageType !== "custom" || !isIntercomCustom(event.message)) return null;
    details = (event.message as { details: unknown }).details;
  } else {
    const m = event.message as { role?: unknown } | null;
    if (!m || typeof m !== "object" || m.role !== "custom" || !isIntercomCustom(m)) return null;
    details = (m as { details: unknown }).details;
  }
  const id = (details as { message?: { id?: unknown } } | null)?.message?.id;
  return { details, id: typeof id === "string" ? id : "" };
}

/** Sender label of the newest pi-intercom message since the last user message, or null. */
export function lastIntercomSender(entries: readonly unknown[]): string | null {
  const hit = lastIntercomDetails(entries);
  return hit ? intercomSender(hit.details) : null;
}
