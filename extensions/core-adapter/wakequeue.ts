// The brief wake queue: `<handoff dir>/wake-queue/<unix-ms>-<rand>.json` = {v:1, sender, path, at}. A brief writer (scripts/foreman_session.py,
// session.ts) queues the wake before it sends it and removes the entry when the send is ok; a session child takes what is left at the end of a
// turn or after a restart (registerQueuedWakes) and sends `Brief from <sender>: read <path> and act on it` as a follow-up. The wake text is rebuilt from the
// checked sender and path: an entry never carries free text into the child.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TraceRecord } from "./trace.ts";

const QUEUE = "wake-queue";
// as OPENER_ID_RE / ADDRESS_RE in scripts/foreman_session.py
const OPENER_ID_RE = /^[A-Za-z0-9._:-]{1,120}$/;
const ADDRESS_RE = /^[A-Za-z0-9._:-]{1,120}@[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// the brief file names the writers produce (DELIVER_NAMES in scripts/foreman_session.py, session.ts)
const BRIEF_NAME_RE = /^(brief-[1-9]\d{0,2}|ruling|ruling-plan|ruling-[1-9]\d{0,2}|steer-[1-9]\d{0,2})\.md$/;

/** True when `sender` is a local opener id: the reader accepts it. */
/** The one path form of a wake text: forward slashes (as `Path.as_posix()` in scripts/foreman_session.py), also for a Windows path. */
export const wakePath = (p: string): string => p.replace(/\\/g, "/");

export const queueableSender = (sender: string): boolean => OPENER_ID_RE.test(sender);

/** Writes the entry atomically (`.tmp-` file, then rename); its path, or null when it cannot be written (the wake is then sent as before). */
export function writeWakeEntry(handoff: string, sender: string, brief: string): string | null {
  const dir = path.join(handoff, QUEUE);
  const name = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}.json`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.tmp-${name}`);
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, sender, path: wakePath(brief), at: new Date().toISOString() }), { flag: "wx" });
    fs.renameSync(tmp, path.join(dir, name));
    return path.join(dir, name);
  } catch {
    return null;
  }
}

/** Removes an entry after a sent wake; a missing file (the child took it already) is fine. */
export function dropWakeEntry(entry: string | null): void {
  if (!entry) return;
  try {
    fs.unlinkSync(entry);
  } catch {
    // already taken
  }
}

/** Both separators, case-insensitive on win32: the resolved form two paths are compared in; null for a relative path or one with control characters. */
function normalised(p: string, platform: NodeJS.Platform): string | null {
  if (/[\u0000-\u001f\u007f-\u009f]/.test(p)) return null;
  if (platform === "win32") {
    if (!path.win32.isAbsolute(p)) return null;
    return path.win32.resolve(p).toLowerCase();
  }
  if (!path.posix.isAbsolute(p)) return null;
  return path.posix.resolve(p);
}

/** The real path of `p` (symlinks resolved); `p` itself when that fails. */
function real(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

/** True when `file` is strictly inside `dir`, compared in the resolved form of `platform`; on the host's own platform the real paths of `dir` and of the file's directory are compared. */
export function pathInside(dir: string, file: string, platform: NodeJS.Platform): boolean {
  let d = normalised(dir, platform);
  let f = normalised(file, platform);
  if (d === null || f === null) return false;
  if (platform === process.platform) {
    const sep0 = platform === "win32" ? path.win32 : path.posix;
    d = normalised(real(d), platform) ?? d;
    const fd = normalised(real(sep0.dirname(f)), platform);
    if (fd === null) return false;
    f = sep0.join(fd, sep0.basename(f));
  }
  const sep = platform === "win32" ? "\\" : "/";
  const prefix = d.endsWith(sep) ? d : d + sep;
  return f.length > prefix.length && f.startsWith(prefix);
}

/**
 * Takes every waiting entry of `dir`: claims each by rename to `<name>.taken` (a failed rename means another reader took it), reads and removes it,
 * and returns the wake texts in name order. A bad entry (not JSON, `v` not 1, a bad sender, a path outside `dir`) is dropped and traced.
 */
export function takeWakes(dir: string, opts: { platform?: NodeJS.Platform; trace?: (r: TraceRecord) => void } = {}): string[] {
  const platform = opts.platform ?? process.platform;
  const qdir = path.join(dir, QUEUE);
  let names: string[];
  try {
    names = fs.readdirSync(qdir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of names.filter((n) => n.endsWith(".json") && !n.startsWith(".tmp-")).sort()) {
    const mine = path.join(qdir, `${name}.taken`);
    try {
      fs.renameSync(path.join(qdir, name), mine);
    } catch {
      continue; // another reader took it
    }
    let raw: string;
    try {
      raw = fs.readFileSync(mine, "utf8");
    } catch {
      raw = "";
    }
    try {
      fs.unlinkSync(mine);
    } catch {
      // best effort
    }
    const bad = (why: string): void => opts.trace?.({ event: "wake_entry_dropped", reason: why, file: name });
    let e: { v?: unknown; sender?: unknown; path?: unknown };
    try {
      e = JSON.parse(raw) as typeof e;
    } catch {
      bad("not_json");
      continue;
    }
    if (!e || typeof e !== "object" || e.v !== 1) bad("bad_version");
    else if (typeof e.sender !== "string" || !(OPENER_ID_RE.test(e.sender) || ADDRESS_RE.test(e.sender))) bad("bad_sender");
    else if (typeof e.path !== "string" || !pathInside(dir, e.path, platform)) bad("bad_path");
    else if (!BRIEF_NAME_RE.test((platform === "win32" ? path.win32 : path.posix).basename(e.path))) bad("bad_name");
    else out.push(`Brief from ${e.sender}: read ${wakePath(e.path)} and act on it`);
  }
  return out;
}

/**
 * A session child (not a subagent) takes the wakes a brief writer queued when its wake send failed, at the end of a turn that was not aborted and
 * once after a restart when idle. Appended follow-ups only: nothing earlier in the conversation changes. `sent`: called after each wake.
 */
export function registerQueuedWakes<S extends { isChild: boolean }>(
  pi: ExtensionAPI,
  deps: { session: (ctx: ExtensionContext) => S | undefined; trace: (s: S, r: TraceRecord) => void; sent: (s: S) => void },
): { scheduleCheck: (s: S, ctx: ExtensionContext, reason: string) => void } {
  const wakeDir = (s: S): string | null => (s.isChild ? null : process.env.PI_FOREMAN_HANDOFF_DIR?.trim() || null);
  const send = (s: S): void => {
    const dir = wakeDir(s);
    if (!dir) return;
    for (const text of takeWakes(dir, { trace: (r) => deps.trace(s, r) })) {
      pi.sendUserMessage(text, { deliverAs: "followUp" });
      deps.sent(s);
    }
  };
  pi.on("agent_settled", async (event, ctx) => {
    if (event.aborted) return;
    const s = deps.session(ctx);
    if (s) send(s);
  });
  let check: ReturnType<typeof setTimeout> | undefined;
  pi.on("session_shutdown", async () => {
    if (check) clearTimeout(check);
    check = undefined;
  });
  return {
    /** A restarted child (`--session <file>`: reason resume, or startup with user messages in its history) takes the queue once after 5 s when idle; a fresh launch never does. */
    scheduleCheck: (s, ctx, reason) => {
      if (!wakeDir(s)) return;
      const hasUser = ((ctx.sessionManager.getEntries?.() ?? []) as { type?: unknown; message?: { role?: unknown } }[]).some((e) => e?.type === "message" && e.message?.role === "user");
      if (reason !== "resume" && !(reason === "startup" && hasUser)) return;
      if (check) clearTimeout(check);
      check = setTimeout(() => {
        check = undefined;
        try {
          if (ctx.isIdle()) send(s);
        } catch {
          // the session was replaced meanwhile
        }
      }, 5000);
      check.unref?.();
    },
  };
}
