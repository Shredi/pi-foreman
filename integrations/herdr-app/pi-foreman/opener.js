// The one way a page opens (docs/herdr.md, "Pages in the sidebar"): the sidebar's buttons, the list window and the terminal link handler all call it.
// Pure: the host calls (`exec`, `window`, `notify`, `readTextFile`, `writeTextFile`, `appHome`, `home`) come in as `host`, so node tests drive it with stubs.
//
// A page opens in the herdr-web-browser pane of the owner's tab (`herdr-web-browser --owner <terminal> open <url> --show`) when that plugin is found and
// the tab is on this computer. The plugin is never called without `--owner` (it would open a new view each time, or navigate whatever browser tab has focus).
// Every other case (no plugin, the plugin failed, a tab of another computer, no owner) goes to the platform opener, with one notice per session and a
// line in <app home>/mods/pi-foreman/cache/opener.log. The plugin is found on PATH, then in <home>/.local/bin (its `install-cli` target); nothing of it
// is read or vendored.
import { openFailure, maskSecret } from "./model.js";
import { sameTerminal, termId } from "./logic.js";

export const PLUGIN = "herdr-web-browser";
const PLUGIN_TIMEOUT_MS = 10000;
const VERSION_TIMEOUT_MS = 5000;
const OPEN_TIMEOUT_MS = 10000;
const MISS_RECHECK_MS = 60000; // a plugin miss is looked up again after this long, not before
const LOG_FILE = "opener.log";
const LOG_KEEP = 64000; // characters of the log kept: the newest lines
const LOG_FIELD = 300; // a logged text is cut here

const guard = (f, fallback) => { try { return f(); } catch { return fallback; } };
const alwaysCurrent = () => true;
const cut = (v, n = LOG_FIELD) => String(v ?? "").slice(0, n);
// A served page URL is `<base>/<26 base32 characters>/<file>` (the base may carry a path prefix): that secret never reaches the log (docs/pages.md, no request log for the same reason).

// ---- the moved helpers of the plan mod: system openers, copy slots, file URLs -------------------------------------------

export const SLOTS = 8;
const SLOT_DIR = ["mods", "pi-foreman", "cache", "pages"];

/** The slot name prefixes of the instance kinds: the sidebar (`s`), the list window (`w`) and the link handler (`l`) each own eight slots, so
 *  near-simultaneous opens of two kinds never overwrite each other's copy. The empty prefix is the plain `slot-<n>` of the first version. */
export const SLOT_PREFIXES = ["", "s", "w", "l"];

/** `<appHome>/mods/pi-foreman/cache/pages/slot-<prefix><n>.html` in the separator of `appHome`, or null for a bad home, slot or prefix. */
export function slotPath(appHome, n, prefix = "") {
  if (typeof appHome !== "string" || !appHome || !Number.isInteger(n) || n < 0 || n >= SLOTS || !SLOT_PREFIXES.includes(prefix)) return null;
  const sep = appHome.includes("\\") && !appHome.includes("/") ? "\\" : "/";
  return [appHome.replace(/[\\/]+$/, ""), ...SLOT_DIR, `slot-${prefix}${n}.html`].join(sep);
}

const SAFE_PAGE_URL = /^https?:\/\/[A-Za-z0-9[][A-Za-z0-9\-._~:/?#[\]@!$()*+,;=%]*$/;
const SAFE_PLUGIN_URL = /^(?:https?|file):\/\/[A-Za-z0-9[/][A-Za-z0-9\-._~:/?#[\]@!$()*+,;=%]*$/;

/** The platform opener for a served page URL (the answer of `foreman pages url`): http or https, nothing else. */
export function pageUrlArgv(platform, url) {
  if (typeof url !== "string" || url.length > 2048 || !SAFE_PAGE_URL.test(url)) return null;
  try { new URL(url); } catch { return null; }
  if (platform === "darwin") return ["open", url];
  if (platform === "linux") return ["xdg-open", url];
  if (platform === "win32") return ["rundll32", "url.dll,FileProtocolHandler", url];
  return null;
}

/** The platform opener for a page copy: argv `open` / `xdg-open` / `rundll32 url.dll,FileProtocolHandler`, no shell. Only the exact
 *  path of one of the eight slots below `appHome` is accepted (case-insensitive on macOS and Windows, where `\` and `/` are the
 *  same on Windows); anything else, a relative or `..` home included, answers null. */
export function pageOpenerArgv(platform, appHome, copyPath) {
  if (typeof appHome !== "string" || typeof copyPath !== "string" || copyPath.length > 4096) return null;
  if (!/^(?:[A-Za-z]:)?[\\/]/.test(appHome) || /[\u0000-\u001f]/.test(appHome) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(appHome)) return null;
  const norm = (s) => {
    const a = platform === "win32" ? s.replace(/\\/g, "/") : s;
    return platform === "darwin" || platform === "win32" ? a.toLowerCase() : a;
  };
  let hit = false;
  for (const p of SLOT_PREFIXES) for (let n = 0; n < SLOTS && !hit; n++) hit = norm(slotPath(appHome, n, p)) === norm(copyPath);
  if (!hit) return null;
  if (platform === "darwin") return ["open", copyPath];
  if (platform === "linux") return ["xdg-open", copyPath];
  if (platform === "win32") return ["rundll32", "url.dll,FileProtocolHandler", copyPath];
  return null;
}

/** The `file://` URL of a folder, with a trailing slash, every path segment percent-encoded; null for a folder that is not absolute. */
export function dirFileUrl(dir) {
  try {
    const d = String(dir);
    const win = /^[A-Za-z]:[\\/]/.test(d) || (d.includes("\\") && !d.includes("/"));
    const p = (win ? d.replace(/\\/g, "/") : d).replace(/\/+$/, "");
    if (!/^(?:[A-Za-z]:)?\//.test(p)) return null;
    const seg = (s, i) => (i === 0 && /^[A-Za-z]:$/.test(s) ? s : encodeURIComponent(s).replace(/'/g, "%27"));
    return `file://${p.startsWith("/") ? "" : "/"}${p.split("/").map(seg).join("/")}/`;
  } catch { return null; }
}

/** The `file://` URL of one file path (every segment percent-encoded), or null for a path that is not absolute. */
export const fileUrl = (path) => { const u = dirFileUrl(path); return u === null ? null : u.slice(0, -1); };

const REL_ATTR = /([\s"'/]|^)(src|poster)(\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi;
// One code point at a time (`u`); a lone surrogate cannot be encoded and becomes U+FFFD.
const encodePoint = (c) => { try { return encodeURIComponent(c).replace(/'/g, "%27"); } catch { return "%EF%BF%BD"; } };
const percent = (v) => v.replace(/%(?![0-9A-Fa-f]{2})/g, "%25").replace(/[^A-Za-z0-9\-._~!$&()*+,;=:@/?#%]/gu, encodePoint);

/** `html` with every relative `src` and `poster` attribute value (quoted; no scheme, not starting with `/` or `#`) made absolute
 *  against `base` (a `file://` folder URL ending in `/`). Links, `#` anchors, absolute and scheme values, `srcset`, `<link href>` and
 *  CSS `url()` stay as they are. */
export function rewriteRelative(html, base) {
  return String(html).replace(REL_ATTR, (m, pre, name, eq, dq, sq) => {
    const v = dq ?? sq;
    const t = v.trim();
    if (t === "" || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(t) || /^[\\/#]/.test(t)) return m;
    const q = dq !== undefined ? '"' : "'";
    return `${pre}${name}${eq}${q}${base}${percent(t)}${q}`;
  });
}

/** `darwin` | `win32` | `linux` from the host's `window().platform` (`macos`, `windows`, else linux). */
export const platformOf = (windowFn) => { const p = guard(() => windowFn().platform, ""); return p === "macos" ? "darwin" : p === "windows" ? "win32" : "linux"; };

/** Candidate paths of the plugin binary below the user's home (`<home>/.local/bin`; on Windows also the `.exe` the plugin's `install-cli` copies). */
export function pluginPaths(home, platform) {
  if (typeof home !== "string" || !home) return [];
  const win = platform === "win32";
  const sep = win && !home.includes("/") ? "\\" : "/";
  const dir = [home.replace(/[\\/]+$/, ""), ".local", "bin"].join(sep);
  return win ? [`${dir}${sep}${PLUGIN}.exe`, `${dir}${sep}${PLUGIN}`] : [`${dir}${sep}${PLUGIN}`];
}

// The viewer may outlive the click (and the app). Its argv and its signal contain no page URL.
const FLOAT_START = 'unset HERDR_ENV HERDR_PANE_ID; i=0; while [ ! -f "$2" ] && [ "$i" -lt 300 ]; do if sleep 0.05 2>/dev/null; then i=$((i+1)); else sleep 1; i=$((i+20)); fi; done; [ -f "$2" ] || exit 1; rm -f "$2"; exec "$1" view';
const modPath = (app, ...parts) => [app.replace(/[\\/]+$/, ""), "mods", "pi-foreman", ...parts].join(app.includes("\\") && !app.includes("/") ? "\\" : "/");
export const floatSignalPath = (app, token) => modPath(app, "cache", `float-go-${token}`);
export function floatViewerArgv(platform, app, bin, signalPath) {
  return platform === "win32"
    ? ["node", modPath(app, "float-view.mjs"), bin, signalPath]
    : ["sh", "-c", FLOAT_START, "_", bin, signalPath];
}

// ---- the opener ----------------------------------------------------------------------------------------------------------

/** The opener bound to host calls `{exec, window, notify, readTextFile, writeTextFile, appHome, home, now?}`:
 *  `{openUrl, openCopy, pluginBinary, log}`. One instance per mod copy: the plugin lookup, the slot counter and the once-per-session notices live in it. */
export function createOpener(host) {
  const { exec, window, notify, readTextFile, writeTextFile, appHome, home } = host;
  const prefix = SLOT_PREFIXES.includes(host.slotPrefix) ? host.slotPrefix : "";
  const now = host.now ?? Date.now;
  let found = null; // the plugin binary of the last successful `--version` answer, kept for this Herdr run
  let missAt = null; // when the last lookup found nothing: a new lookup waits MISS_RECHECK_MS
  let missWhy = "not found";
  let slot = 0;
  const noticed = new Set(); // sessions that got their one fallback notice

  /** One JSON line `{at, ...entry}` appended to <app home>/mods/pi-foreman/cache/opener.log (the newest LOG_KEEP characters). A write that fails is dropped:
   *  the log helps the owner, it never stops an open. */
  async function log(entry, isCurrent = alwaysCurrent) {
    try {
      if (!isCurrent()) return;
      const app = guard(() => appHome(), "");
      if (!app) return;
      const sep = app.includes("\\") && !app.includes("/") ? "\\" : "/";
      const path = [app.replace(/[\\/]+$/, ""), ...SLOT_DIR.slice(0, 3), LOG_FILE].join(sep);
      const prev = await readTextFile(path);
      if (!isCurrent()) return;
      const line = JSON.stringify({ at: new Date(now()).toISOString(), ...Object.fromEntries(Object.entries(entry).map(([k, v]) => [k, typeof v === "string" ? cut(maskSecret(v)) : v])) });
      await writeTextFile(path, `${prev ?? ""}${line}\n`.slice(-LOG_KEEP), prev);
    } catch { /* not logged */ }
  }

  // `bin --version`: {bin} when it answers 0, else {bin: null, why}. A start failure (not installed) is "not found".
  async function probe(bin) {
    try {
      const r = await exec(bin, ["--version"], { timeout: VERSION_TIMEOUT_MS });
      if (r && r.code === 0) return { bin, why: "" };
      return { bin: null, why: r ? openFailure(r) || "no answer" : "no answer" };
    } catch { return { bin: null, why: "not found" }; }
  }

  /** The plugin binary: `herdr-web-browser` on PATH, then in `<home>/.local/bin`; the first that answers `--version` with 0 wins and is kept for the run.
   *  A miss is looked up again after one minute (not before). `{bin, why}`: bin null with why "not found" or the last exit text. */
  async function pluginBinary(isCurrent = alwaysCurrent) {
    if (!isCurrent()) return { bin: null, why: "" };
    if (found !== null) return { bin: found, why: "" };
    if (missAt !== null && now() - missAt < MISS_RECHECK_MS) return { bin: null, why: missWhy };
    const candidates = [PLUGIN, ...pluginPaths(guard(() => home(), ""), platformOf(window))];
    let why = "not found";
    for (const c of candidates) {
      const p = await probe(c);
      if (!isCurrent()) return { bin: null, why: "" };
      if (p.bin) { found = p.bin; missAt = null; return { bin: p.bin, why: "" }; }
      if (p.why !== "not found") why = p.why;
    }
    missAt = now();
    missWhy = why;
    return { bin: null, why };
  }

  // One plugin call: {ok} or {ok: false, why}.
  async function viaPlugin(bin, owner, url, show) {
    try {
      const r = await exec(bin, ["--owner", owner, "open", url, ...(show ? ["--show"] : [])], { timeout: PLUGIN_TIMEOUT_MS });
      if (r && r.code === 0) return { ok: true, why: "" };
      return { ok: false, why: `browser pane: ${openFailure(r ?? { code: "?" }) || "no answer"}` };
    } catch (e) { return { ok: false, why: `browser pane: ${openFailure(e) || "failed"}` }; }
  }

  function openViewer(bin, owner, url, isCurrent = alwaysCurrent) {
    if (!isCurrent() || !termId(owner)) return { ok: false, why: "browser pane: no owner terminal" };
    if (!SAFE_PLUGIN_URL.test(url) || url.length > 2048) return { ok: false, why: "not a plain http(s) or file URL" };
    return viaPlugin(bin, owner, url, false);
  }

  // Released 1.8.1 runs dead-owner GC as a side effect of `tabs`; do not launch Chrome just to clean up.
  async function gcViewers(bin, owns = alwaysCurrent) {
    try {
      if (!owns()) return;
      const r = await exec(bin, ["--json", "status"], { timeout: VERSION_TIMEOUT_MS });
      if (owns() && r?.code === 0 && JSON.parse(r.stdout)?.running === true) await exec(bin, ["tabs"], { timeout: PLUGIN_TIMEOUT_MS });
    } catch { /* best effort: the next browser start can clean the dead owner */ }
  }

  // The route of one open: plugin first (never without owner, never for a tab of another computer, never for an owner that `host.placed` says sits in no tab here: the plugin would split the focused pane), else the system opener `argv`.
  // Page clicks can refresh placement after preparing a copy or discovering the plugin.
  async function route(url, argv, ctx) {
    const { isCurrent = alwaysCurrent } = ctx;
    if (!isCurrent()) return false;
    const placementError = ({ remote, owner }) => {
      if (remote === true) return "the browser pane works in tabs of this computer only";
      if (!termId(owner)) return "browser pane: no owner terminal for this tab";
      if (typeof host.placed === "function" && !guard(() => host.placed(owner), false)) return "browser pane: the owner terminal sits in no tab of this computer";
      return "";
    };
    if (!ctx.systemReason && ctx.resolvePlacement) ctx = { ...ctx, ...ctx.resolvePlacement() };
    let why = ctx.systemReason || placementError(ctx);
    let bin = null;
    if (!why) {
      const f = await pluginBinary(isCurrent);
      if (!isCurrent()) return false;
      if (ctx.resolvePlacement) ctx = { ...ctx, ...ctx.resolvePlacement() };
      why = placementError(ctx);
      if (!why && f.bin) {
        bin = f.bin;
        const first = await viaPlugin(f.bin, ctx.owner, url, true);
        if (!isCurrent()) return false;
        if (first.ok) {
          // The clicked session's own pane is focused separately. Don't raise a moved owner.
          if (ctx.raiseOwner !== false && typeof host.raise === "function") {
            const now = ctx.resolvePlacement?.() ?? ctx;
            if (sameTerminal(now.owner, ctx.owner) && now.tab === ctx.tab && now.raiseOwner !== false) {
              try { await host.raise(now.owner); }
              catch (e) { await log({ route: "raise", url, owner: now.owner, bin, reason: `could not show the owner's tab: ${openFailure(e) || "failed"}` }, isCurrent); }
            }
          }
          return isCurrent();
        }
        why = first.why;
      } else if (!why) why = `browser pane: plugin ${f.why === "not found" ? "not found" : f.why}`;
    }
    const title = "Could not open the page";
    if (!argv) {
      // A `file:` link has no system opener by design (only the plugin opens it): the reason is why the plugin did not.
      const reason = why || "no opener for this platform";
      await log({ route: "failed", url, owner: termId(ctx.owner), bin, reason }, isCurrent);
      if (isCurrent()) guard(() => notify({ title, body: maskSecret(reason), level: "error" }));
      return false;
    }
    try {
      const r = await exec(argv[0], argv.slice(1), { timeout: OPEN_TIMEOUT_MS });
      if (!isCurrent()) return false;
      const bad = openFailure(r);
      if (bad) throw new Error(bad);
    } catch (e) {
      const reason = `${why ? `${why}; ` : ""}system browser: ${openFailure(e) || "failed"}`;
      if (!isCurrent()) return false;
      await log({ route: "failed", url, owner: termId(ctx.owner), bin, reason }, isCurrent);
      if (isCurrent()) guard(() => notify({ title, body: maskSecret(reason), level: "error" }));
      return false;
    }
    await log({ route: "system", url, owner: termId(ctx.owner), bin, reason: why }, isCurrent);
    if (!isCurrent()) return false;
    const key = String(ctx.session ?? "");
    if (!noticed.has(key)) {
      noticed.add(key);
      guard(() => notify({ title: "Opened in the system browser", body: maskSecret(why || "browser pane not used"), level: "info" }));
    }
    return true;
  }

  /** Opens an http(s) page URL (the served page): `true` when something opened it. A `file:` URL goes to the plugin only; the system opener takes
   *  http(s) addresses (a copy of the page is `openCopy`'s). */
  async function openUrl(url, ctx = {}) {
    const { isCurrent = alwaysCurrent } = ctx;
    if (!isCurrent()) return false;
    if (typeof url !== "string" || url.length > 2048 || !SAFE_PLUGIN_URL.test(url)) {
      await log({ route: "refused", url: String(url ?? ""), owner: termId(ctx.owner), reason: "URL not a plain http(s) or file address" }, isCurrent);
      if (isCurrent()) guard(() => notify({ title: "Could not open the page", body: "the address is not a plain http(s) or file URL", level: "error" }));
      return false;
    }
    return route(url, pageUrlArgv(platformOf(window), url), ctx);
  }

  /** Writes `html` into the next of the eight slot files and opens that copy: `file:` URL in the plugin, the platform opener on the path otherwise.
   *  `true` when something opened it. */
  async function copyPage(html, ctx) {
    const { isCurrent = alwaysCurrent } = ctx;
    if (!isCurrent()) return null;
    const app = guard(() => appHome(), "");
    const copy = slotPath(app, slot, prefix);
    const os = platformOf(window);
    const argv = copy ? pageOpenerArgv(os, app, copy) : null;
    const url = copy ? fileUrl(copy) : null;
    if (!copy || !url) {
      guard(() => notify({ title: "Could not open the page", body: "no opener for this platform", level: "error" }));
      return null;
    }
    slot = (slot + 1) % SLOTS;
    try {
      const have = await readTextFile(copy);
      if (!isCurrent()) return null;
      await writeTextFile(copy, html, have);
    } catch {
      if (isCurrent()) guard(() => notify({ title: "Could not open the page", body: "the copy could not be written", level: "error" }));
      return null;
    }
    return isCurrent() ? { url, argv } : null;
  }

  async function openCopy(html, ctx = {}) {
    const copy = await copyPage(html, ctx);
    return copy ? route(copy.url, copy.argv, ctx) : false;
  }

  return { openUrl, openCopy, pluginBinary, log, openViewer, gcViewers, copyPage, route };
}
