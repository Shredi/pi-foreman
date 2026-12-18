// `main(argv, io)` of the TypeScript twin of core/scripts/ledger_guard_write.py (step 05 of the ts move): the PreToolUse guard of a Write of a live ledger. A Write of an
// EXISTING live ledger (in a `.workflow` directory) that this session's marker does not bind is denied, and a new or longer item line over the limit is denied.
// Same stdin JSON, stdout bytes (`json.dumps` of the verdict, ensure_ascii), exit code (always 0) and reason texts as the Python; the metrics line goes through `io.fs`.
// The rules (item-line regex, limit, fence mask, live name, marker path) are ledgerrules.ts's, not copies. The port touches the outside only through `io`.
// Temporary migration code (removed with the Python script).
import type { FileRoot, PortIo, PortMain, PortOutput } from "./paritykit.ts";
import { donePathOf, ITEM_LINE_MAX, ITEM_LINE_RE, isLiveLedgerName, itemLengths, itemLineRefusal, sessionMarkerPath } from "./ledgerrules.ts";
import { catching, fileProbe, gatePath, isFileOf, MarkerOutsideRoot, memoTempdir, printed, realpathOf } from "./hookio.ts";
import { isDict, isJsonFailure, pyDumps, pyJsonModelLimit, pyStr, pyTruthy, type PyDict, type PyVal } from "./pyjson.ts";
import { pyPathFor, type PyPath } from "./pypath.ts";
import { decodeUtf8Strict, pyCRecursionLimit, pyIntOfDigits, pyLen, pyLstrip, pySplitlines, pyStrInt, pyStrip } from "./pytext.ts";

export interface GuardCtx {
  fs: FileRoot;
  env: Record<string, string>;
  cwd: string;
  /** ms since the epoch (`io.now()`). */
  now: () => number;
}

export interface GuardOpts {
  /** Platform of `os.path` and of the line ending; default `process.platform`. */
  platform?: string;
  /** CPU architecture (the JSON recursion limit); default `process.arch`. */
  arch?: string;
}

/** `over_limit`: [id, length] of the first item line of `newText` longer than ITEM_LINE_MAX that is new or longer than the line of that id in `oldText`; else null. */
export function overLimit(oldText: string, newText: string): [string, number] | null {
  const old = itemLengths(oldText || "");
  const seen = new Map<string, number>();
  let fenced = false;
  for (const line of pySplitlines(newText)) {
    if (pyLstrip(line).startsWith("```")) {
      fenced = !fenced;
      continue;
    }
    const m = fenced ? null : ITEM_LINE_RE.exec(line);
    const len = pyLen(line);
    if (!m || len <= ITEM_LINE_MAX) continue;
    const ident = m.groups!.id!;
    const k = seen.get(ident) ?? 0;
    seen.set(ident, k + 1);
    const before = Object.hasOwn(old, ident) ? old[ident]! : [];
    if (k >= before.length || len > before[k]!) return [ident, len];
  }
  return null;
}

const text = (v: unknown): string | null => (typeof v === "string" ? v : null);
const get = (d: PyDict, k: string): PyVal | undefined => d.get(k);

const DENY_EXISTING =
  " is an EXISTING live ledger — likely another session's or a previous task's. Overwriting it destroys that task's state (.workflow/ is shared and not git-tracked). " +
  "Create a NEW topic-named ledger at ./.workflow/LEDGER-<topic>.md instead. If you genuinely mean to continue THIS ledger, use Edit (surgical, content-preserving) " +
  "rather than Write. Set LEDGER_WRITE_GUARD=0 to disable this guard.";

// Stricter than Python (step 07 stop item: io must reach every drive): the three refusals of a file root that cannot see a path Python would follow.
const DENY_OUTSIDE_PATH =
  ": the path resolves outside the root the harness can read (for example a link to another drive), so the guard cannot tell whether it is a live ledger or whose. " +
  "Write it through its real location instead, or Edit it. Set LEDGER_WRITE_GUARD=0 to disable this guard.";
const DENY_RAW_BYTE = ": the file name is not valid UTF-8; the harness cannot read it. Use a file name in plain UTF-8. Set LEDGER_WRITE_GUARD=0 to disable this guard.";
const DENY_OUTSIDE_MARKER =
  " is an EXISTING live ledger, and the session marker lies outside the root the harness can read (for example on another drive), so the guard cannot tell whether this " +
  "session owns it. Use Edit (surgical, content-preserving) rather than Write, or create a NEW topic-named ledger. Set LEDGER_WRITE_GUARD=0 to disable this guard.";

const DENY_RAW_TEMP =
  " is an EXISTING live ledger, and the name of this session's temp directory is not valid UTF-8, which the harness cannot read, so the guard cannot tell whether this " +
  "session owns it. Use Edit (surgical, content-preserving) rather than Write, or create a NEW topic-named ledger. Set LEDGER_WRITE_GUARD=0 to disable this guard.";

const DENY_RAW_MARKER =
  " is an EXISTING live ledger, and this session's recorded ledger has a file name that is not valid UTF-8, which the harness cannot read, so the guard cannot tell whether " +
  "this session owns it. Use Edit (surgical, content-preserving) rather than Write, or create a NEW topic-named ledger. Set LEDGER_WRITE_GUARD=0 to disable this guard.";

const verdict = (reason: string): string =>
  pyDumps(new Map<string, PyVal>([["hookSpecificOutput", new Map<string, PyVal>([["hookEventName", "PreToolUse"], ["permissionDecision", "deny"], ["permissionDecisionReason", reason]])]]));

/** `_metric`: one event line appended to `<metrics dir>/metrics.jsonl` (best effort: every Python-exception failure is swallowed). */
function metric(ctx: GuardCtx, platform: string, event: string, sessionId: PyVal | undefined, extra: [string, PyVal][]): void {
  if (pyStrip(ctx.env.FABLE_ORCH_METRICS ?? "") === "0") return;
  catching(() => {
    const px = pyPathFor(platform);
    let dir = px.expanduser(pyStrip(ctx.env.FABLE_ORCH_METRICS_DIR ?? ""), ctx.env);
    if (!dir) {
      const home = px.expanduser("~", ctx.env);
      if (home === "~") return; // no home in the env: Python asks the user database, which io has not (the line is lost)
      dir = px.join(px.join(home, ".claude"), "fable-orch");
    }
    // a lone U+D800..U+DC7F raises like Python's (swallowed); a raw-byte name is written like Python on POSIX (the kit encodes it), on Windows the kit refuses a lone surrogate (the line is lost, best effort)
    if (gatePath(dir, platform) === "raw" && platform === "win32") return;
    ctx.fs.mkdir(dir);
    const rec = new Map<string, PyVal>([["ts", Number((ctx.now() / 1000).toFixed(3))], ["event", event]]);
    if (pyTruthy(sessionId)) rec.set("session", Array.from(pyStr(sessionId ?? null)).slice(0, 8).join(""));
    for (const [k, v] of extra) rec.set(k, v);
    const harness = pyStrip(ctx.env.FABLE_ORCH_HARNESS ?? "");
    if (harness) rec.set("harness", harness);
    const file = px.join(dir, "metrics.jsonl");
    const old = ctx.fs.exists(file) ? ctx.fs.readFile(file) : Buffer.alloc(0);
    ctx.fs.writeFile(file, Buffer.concat([old, Buffer.from(printed(pyDumps(rec), platform))])); // open(..., "a"): FileRoot has no append
  }, undefined);
}

/** The program, synchronously (the fuzz target and the live tests call it; `main` wraps it). */
export function runGuard(stdin: string, ctx: GuardCtx, opts: GuardOpts = {}): PortOutput {
  const platform = opts.platform ?? process.platform;
  const px = pyPathFor(platform);
  let data: unknown;
  try {
    data = pyJsonModelLimit(stdin, pyCRecursionLimit(platform, opts.arch ?? process.arch));
  } catch (e) {
    if (isJsonFailure(e)) return { exit: 0, stdout: "", stderr: "" }; // malformed input -> never block
    throw e;
  }
  if (!isDict(data)) return { exit: 0, stdout: "", stderr: "" };
  if (pyStrip(ctx.env.FABLE_ORCH_MODE ?? "").toLowerCase() === "plain") return { exit: 0, stdout: "", stderr: "" };
  const out = catching(() => guard(data, ctx, platform, px, opts), "");
  return { exit: 0, stdout: out, stderr: "" };
}

function guard(data: PyDict, ctx: GuardCtx, platform: string, px: PyPath, opts: GuardOpts): string {
  if (pyStrip(ctx.env.LEDGER_WRITE_GUARD ?? "") === "0") return "";
  const toolInput = get(data, "tool_input");
  if (!isDict(toolInput)) return "";
  const filePath = text(get(toolInput, "file_path"));
  if (!filePath) return "";

  // Stricter than Python (fail CLOSED), whatever the path is named: a raw non-UTF-8 byte in the name (io.fs is string-typed) and a path io.fs refuses (outside its
  // root, or a link out of it) cannot be looked at, and Python's verdict depends on the real target. A lone surrogate Python cannot encode still fails open (realpathOf throws).
  if (gatePath(filePath, platform) === "raw") {
    // Python's order: the item-limit check of a live ledger name under .workflow comes first; the old text of a raw-byte file cannot be read, so every item line counts as new
    const content0 = text(get(toolInput, "content"));
    if (content0 !== null && isLiveLedgerName(px.basename(filePath)) && px.basename(px.dirname(filePath)).toLowerCase() === ".workflow") {
      const hit0 = overLimit("", content0);
      if (hit0) return itemLimitDeny(ctx, platform, px, get(data, "session_id"), filePath, hit0);
    }
    return printed(verdict(`LEDGER GUARD: ${filePath}${DENY_RAW_BYTE}`), platform);
  }
  const real = realpathOf(ctx.fs, filePath, platform);
  if (real === null) return printed(verdict(`LEDGER GUARD: ${filePath}${DENY_OUTSIDE_PATH}`), platform);
  const exists = isFileOf(ctx.fs, real, platform);
  if (!isLiveLedgerName(px.basename(real))) return "";
  // the raw path's parent or the realpath's parent is named .workflow (a symlinked .workflow/ resolves to its target's name)
  const rawParent = px.basename(px.dirname(filePath)).toLowerCase();
  const realParent = px.basename(px.dirname(real)).toLowerCase();
  if (rawParent !== ".workflow" && realParent !== ".workflow") return "";

  const sessionId = get(data, "session_id");
  const content = text(get(toolInput, "content"));
  if (content !== null) {
    let old = "";
    if (exists) {
      // open(real, encoding="utf-8", errors="replace").read(): universal newlines, bad bytes become U+FFFD; an OSError leaves ""
      old = catching(() => ctx.fs.readFile(real).toString("utf8").replace(/\r\n?/g, "\n"), "");
    }
    const hit = overLimit(old, content);
    if (hit) return itemLimitDeny(ctx, platform, px, sessionId, real, hit);

    const donePath = donePathOf(real);
    const linkTarget = ctx.fs.readlink ? catching(() => ctx.fs.readlink!(donePath), null) : null;
    if (linkTarget === null && isFileOf(ctx.fs, donePath, platform)) {
      const doneText = catching<string | null>(() => ctx.fs.readFile(donePath).toString("utf8").replace(/\r\n?/g, "\n"), null);
      if (doneText !== null) {
        const doneIds = itemIds(doneText);
        const writtenIds = itemIds(content);
        const overlap = [...doneIds].filter((id) => writtenIds.has(id));
        if (overlap.length > 0) {
          const colliding = overlap.sort((a, b) => {
            if (a === b) return 0;
            if (a === "V") return 1;
            if (b === "V") return -1;
            const diff = BigInt(a) - BigInt(b);
            return diff < 0n ? -1 : diff > 0n ? 1 : 0;
          });
          let maxNum = 0n;
          for (const id of doneIds) {
            if (id !== "V") {
              const n = BigInt(id);
              if (n > maxNum) maxNum = n;
            }
          }
          for (const id of writtenIds) {
            if (id !== "V") {
              const n = BigInt(id);
              if (n > maxNum) maxNum = n;
            }
          }
          const nextId = pyStrInt(maxNum + 1n);
          const doneBasename = px.basename(donePath);
          metric(ctx, platform, "write_deny_closed_id", sessionId, [["path", px.basename(real)], ["ids", colliding]]);
          return printed(
            verdict(
              `Ledger write denied: item id(s) ${colliding.join(", ")} already exist in ${doneBasename} (next free id: ${nextId}). ` +
                `Keep closed items in ${doneBasename} and use ${nextId} or higher for new items.`,
            ),
            platform,
          );
        }
      }
    }
  }

  if (!exists) return ""; // brand-new file: this IS how a ledger gets created

  const tempdir = memoTempdir(ctx.fs, ctx.env, ctx.cwd, platform);
  let cache: string | null;
  try {
    cache = pyTruthy(sessionId) ? sessionMarkerPath(pyStr(sessionId ?? null), tempdir) : null;
  } catch (e) {
    if (e instanceof MarkerOutsideRoot) return printed(verdict(`LEDGER GUARD: ${real}${e.rawName ? DENY_RAW_TEMP : DENY_OUTSIDE_MARKER}`), platform); // fail closed
    throw e;
  }
  if (!cache) return "";
  const markerState = fileProbe(ctx.fs, cache, platform);
  if (markerState === "refused") return printed(verdict(`LEDGER GUARD: ${real}${DENY_OUTSIDE_MARKER}`), platform); // fail closed: the marker is behind a link out of the root
  if (markerState === "none") return ""; // no marker at all -> fail open (manual install)

  const bound = boundPath(ctx.fs, cache, opts);
  // the marker's value is a path like file_path: U+D800..U+DC7F -> Python's except branch (not equal, denied below); a raw-byte name -> fail closed with its own reason
  if (bound && catching(() => gatePath(bound, platform) === "raw", false)) {
    metric(ctx, platform, "write_deny", sessionId, [["path", px.basename(real)], ["bound", null]]);
    return printed(verdict(`LEDGER GUARD: ${real}${DENY_RAW_MARKER}`), platform);
  }
  if (bound && pathsEqual(ctx.fs, bound, real, px, platform)) return ""; // this session's own ledger -> Write is fine

  metric(ctx, platform, "write_deny", sessionId, [["path", px.basename(real)], ["bound", bound ? px.basename(bound) : null]]);
  return printed(verdict(`LEDGER GUARD: ${real}${DENY_EXISTING}`), platform);
}

function itemIds(text: string): Set<string> {
  const ids = new Set<string>();
  let fenced = false;
  for (const line of pySplitlines(text)) {
    if (pyLstrip(line).startsWith("```")) {
      fenced = !fenced;
      continue;
    }
    const raw = fenced ? undefined : ITEM_LINE_RE.exec(line)?.groups?.id;
    if (raw !== undefined) ids.add(raw.toUpperCase() === "V" ? "V" : pyStrInt(pyIntOfDigits(raw)));
  }
  return ids;
}

function itemLimitDeny(ctx: GuardCtx, platform: string, px: PyPath, sessionId: PyVal | undefined, file: string, hit: [string, number]): string {
  metric(ctx, platform, "write_deny_item_limit", sessionId, [["path", px.basename(file)], ["item", hit[0]]]);
  return printed(verdict(`LEDGER GUARD: ${itemLineRefusal(hit[0], hit[1])}.`), platform);
}

/** `_bound_path`: the `ledger` key of the marker, or null (no readable marker, no dict, no non-empty string). */
function boundPath(fs: FileRoot, cache: string, opts: GuardOpts): string | null {
  const marker = catching<PyVal | null>(() => pyJsonModelLimit(decodeUtf8Strict(fs.readFile(cache)), pyCRecursionLimit(opts.platform ?? process.platform, opts.arch ?? process.arch)), null);
  if (!isDict(marker)) return null;
  const ledger = marker.get("ledger");
  return typeof ledger === "string" && ledger ? ledger : null;
}

/** `_paths_equal`: `normcase(realpath(a)) == normcase(realpath(b))`; a failure answers false. */
function pathsEqual(fs: FileRoot, a: string, b: string, px: PyPath, platform: string): boolean {
  return catching(() => {
    const ra = realpathOf(fs, a, platform);
    const rb = realpathOf(fs, b, platform);
    return ra !== null && rb !== null && px.normcase(ra) === px.normcase(rb);
  }, false);
}

export const main: PortMain = async (_argv: string[], io: PortIo): Promise<PortOutput> => runGuard(io.stdin, { fs: io.fs, env: io.env, cwd: io.cwd, now: () => io.now() });
