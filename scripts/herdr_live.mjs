#!/usr/bin/env node
// Short commands for checking a herdr-app mod change in the real window (skill: .agents/skills/debugging-sidebar, "Drive the window yourself").
// Usage: node scripts/herdr_live.mjs <command> ...
//   status [--errors]                  `herdr-app status` with page ids masked; --errors prints only the errors, one per line
//   snap | restore                     record / restore the shown space, tab and pane (.workflow/shots/herdr-state.json)
//   focus <terminal>                   `herdr-app do agent.focus --terminal <t>`
//   do <command> [args...]             `herdr-app do ...`; a {"error"} reply fails
//   shot <name> [--crop x,y,w,h | --sidebar [--sidebar-px N]] [--width N]
//                                      frame to .workflow/shots/<name>.png (a crop or --width keeps the full frame as <name>-full.png)
//   click <x> <y> --from <name> [--shot <name>]
//                                      macOS only: click at pixel x,y of the shot <name>.png (a full frame)
// Every failure prints one line to stderr and exits nonzero. Stdlib only, all OS (click: macOS).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** Default width of the --sidebar crop in points (logical window pixels); the crop is this times the frame scale. */
export const SIDEBAR_PT = 480;
/** The frame scale used when the window list is unavailable (a Retina screen). */
export const DEFAULT_SCALE = 2;
/** The app name `tell application` activates, and the text the window's owner name must contain (case-insensitive). */
export const APP_NAME = "Herdr";
const NAME_RE = /^[A-Za-z0-9._-]+$/;
const SHOT_DIR = [".workflow", "shots"];

// ---- pure parts ---------------------------------------------------------------------------------------------------------------------------

/** Page-server ids (docs/pages.md: `/` + 26 chars of [a-z2-7], then `/` or the end) become `/<id>`; a longer word is no id. */
export function maskPageIds(text) {
  return String(text).replace(/\/[a-z2-7]{26}(?![A-Za-z0-9_-])/g, "/<id>");
}

export function validName(name) {
  return typeof name === "string" && NAME_RE.test(name);
}

/** The PNG size from its header (8 byte signature, then the IHDR chunk), or null. */
export function pngSize(buf) {
  if (!buf || buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47 || buf.toString("latin1", 12, 16) !== "IHDR") return null;
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

const intArg = (s) => (/^\d+$/.test(String(s)) && Number(s) > 0 ? Number(s) : null);

/** `shot` arguments -> {name, crop: {x,y,w,h}|null, sidebar, sidebarPx, width|null}, or {error}.
 * @param {string[]} args
 * @returns {any}
 */
export function parseShotArgs(args) {
  const out = { name: null, crop: null, sidebar: false, sidebarPx: null, width: null };
  const rest = [...args];
  while (rest.length) {
    const a = rest.shift();
    if (a === "--crop") {
      const m = /^(\d+),(\d+),(\d+),(\d+)$/.exec(rest.shift() ?? "");
      if (!m || Number(m[3]) === 0 || Number(m[4]) === 0) return { error: "shot: --crop needs x,y,w,h (whole numbers, w and h above 0)" };
      out.crop = { x: Number(m[1]), y: Number(m[2]), w: Number(m[3]), h: Number(m[4]) };
    } else if (a === "--sidebar") out.sidebar = true;
    else if (a === "--sidebar-px") {
      out.sidebarPx = intArg(rest.shift());
      if (!out.sidebarPx) return { error: "shot: --sidebar-px needs a whole number above 0" };
    } else if (a === "--width") {
      out.width = intArg(rest.shift());
      if (!out.width) return { error: "shot: --width needs a whole number above 0" };
    } else if (a.startsWith("-")) return { error: `shot: unknown option ${a}` };
    else if (out.name === null) out.name = a;
    else return { error: "shot: one name only" };
  }
  if (out.name === null) return { error: "shot: needs a name" };
  if (!validName(out.name)) return { error: "shot: the name may hold only A-Z a-z 0-9 . _ -" };
  if (out.crop && out.sidebar) return { error: "shot: --crop and --sidebar exclude each other" };
  return out;
}

/** The default sidebar width in frame pixels for a frame scale. */
export function sidebarWidthPx(scale) {
  return SIDEBAR_PT * (Number.isFinite(scale) && scale > 0 ? scale : DEFAULT_SCALE);
}

/** The crop rectangle of the options inside a frame of `size`, clamped to the frame; null for no crop.
 * @param {any} opts
 * @param {{w: number, h: number}} size
 * @param {number} [scale]
 * @returns {any}
 */
export function cropRect(opts, size, scale = DEFAULT_SCALE) {
  const r = opts.crop ?? (opts.sidebar ? { x: 0, y: 0, w: opts.sidebarPx ?? Math.round(sidebarWidthPx(scale)), h: size.h } : null);
  if (!r) return null;
  if (r.x >= size.w || r.y >= size.h) return { error: "shot: the crop lies outside the frame" };
  return { x: r.x, y: r.y, w: Math.min(r.w, size.w - r.x), h: Math.min(r.h, size.h - r.y) };
}

/** The image-tool commands that crop `src` into `dst`, then downscale `dst` to `width`: macOS `sips`, else `magick`. */
export function imageCommands(platform, src, dst, rect, width, size) {
  const cmds = [];
  if (platform === "darwin") {
    if (rect) {
      let { x, y } = rect;
      // sips centres at 0 0; moving both axes would add a black row to a full-height crop.
      if (x === 0 && y === 0) {
        if (rect.w < size.w) x = 1;
        else if (rect.h < size.h) y = 1;
      }
      cmds.push(["sips", ["-c", String(rect.h), String(rect.w), "--cropOffset", String(y), String(x), src, "--out", dst]]);
    } else cmds.push(["sips", [src, "--out", dst]]);
    if (width) cmds.push(["sips", ["--resampleWidth", String(width), dst]]);
  } else {
    cmds.push(["magick", rect ? [src, "-crop", `${rect.w}x${rect.h}+${rect.x}+${rect.y}`, "+repage", dst] : [src, dst]]);
    if (width) cmds.push(["magick", [dst, "-resize", `${width}x`, dst]]);
  }
  return cmds;
}

/** CGWindowList entries (as JSON from the JXA query) -> [{owner, layer, x, y, w, h}], front to back as given. */
export function normalizeWindows(raw) {
  return (Array.isArray(raw) ? raw : []).map((e) => ({
    owner: String(e?.o ?? ""),
    layer: Number(e?.l ?? 0),
    x: Number(e?.b?.X ?? 0),
    y: Number(e?.b?.Y ?? 0),
    w: Number(e?.b?.Width ?? 0),
    h: Number(e?.b?.Height ?? 0),
  }));
}

const isHerdr = (w) => w.owner.toLowerCase().includes(APP_NAME.toLowerCase());

/** The Herdr window: the largest layer-0 window whose owner name contains "herdr" (a toolbar strip may be a window of its own), or null. */
export function findHerdrWindow(list) {
  let best = null;
  for (const w of list) if (isHerdr(w) && w.layer === 0 && w.w > 0 && w.h > 0 && (!best || w.w * w.h > best.w * best.h)) best = w;
  return best;
}

/**
 * Pixel x,y of a frame of size `shot` -> a screen point. scale = frame width / window width; a title bar the frame lacks
 * (window height x scale - frame height, when positive) shifts y down. {error} when the pixel lies outside the frame or the window.
 * @param {number} x
 * @param {number} y
 * @param {{w: number, h: number}} shot
 * @param {{x: number, y: number, w: number, h: number}} win
 * @returns {any}
 */
export function toScreenPoint(x, y, shot, win) {
  if (x < 0 || y < 0 || x >= shot.w || y >= shot.h) return { error: `click: ${x},${y} lies outside the shot (${shot.w}x${shot.h})` };
  const scale = shot.w / win.w;
  const offset = Math.max(0, win.h * scale - shot.h);
  const pt = { x: win.x + x / scale, y: win.y + (y + offset) / scale };
  if (pt.x < win.x || pt.x >= win.x + win.w || pt.y < win.y || pt.y >= win.y + win.h) return { error: "click: the point lies outside the Herdr window" };
  return pt;
}

/** The frontmost layer-0 window that holds the point must be a Herdr window; {ok:true} or {ok:false, by}. */
export function coverCheck(list, pt) {
  const top = list.find((w) => w.layer === 0 && pt.x >= w.x && pt.x < w.x + w.w && pt.y >= w.y && pt.y < w.y + w.h);
  if (!top) return { ok: false, by: "no window" };
  return isHerdr(top) ? { ok: true } : { ok: false, by: top.owner || "another window" };
}

// ---- macOS scripts (JXA through osascript) -------------------------------------------------------------------------------------------------

export const JXA_WINDOWS = `ObjC.import('CoreGraphics');
function run() {
  const raw = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, 0);
  const l = ObjC.deepUnwrap(ObjC.castRefToObject(raw));
  return JSON.stringify(l.map((w) => ({ o: w.kCGWindowOwnerName, l: w.kCGWindowLayer, b: w.kCGWindowBounds })));
}`;

/** argv: x y. Prints "NOACCESS" and posts nothing when the process has no Accessibility right. */
export const JXA_CLICK = `ObjC.import('CoreGraphics');
ObjC.import('ApplicationServices');
function run(argv) {
  if (!$.AXIsProcessTrusted()) return 'NOACCESS';
  const p = $.CGPointMake(Number(argv[0]), Number(argv[1]));
  const post = (t) => $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent($(), t, p, $.kCGMouseButtonLeft));
  post($.kCGEventMouseMoved);
  delay(0.1);
  post($.kCGEventLeftMouseDown);
  delay(0.05);
  post($.kCGEventLeftMouseUp);
  return 'OK';
}`;

// ---- the commands -------------------------------------------------------------------------------------------------------------------------

/** The checkout root: the nearest folder from `cwd` up that holds `.git` (a file in a linked worktree). */
export function findRoot(cwd, exists = fs.existsSync) {
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
    if (exists(path.join(d, ".git"))) return d;
    if (path.dirname(d) === d) return null;
  }
}

/** Real dependencies; tests pass fakes with the same shape. */
export function realDeps() {
  return {
    cwd: process.cwd(),
    platform: process.platform,
    out: (s) => process.stdout.write(s + "\n"),
    err: (s) => process.stderr.write(s + "\n"),
    run: (cmd, args) => {
      const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true });
      return { code: r.error ? 127 : (r.status ?? 1), stdout: r.stdout ?? "", stderr: r.error ? String(r.error.message) : (r.stderr ?? "") };
    },
    sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
    fs,
  };
}

const oneLine = (s) => String(s).trim().split("\n")[0].slice(0, 300);

/** Runs `herdr-app <args>`; {ok:true, text, json} or {ok:false, reason}. A {"error"} reply fails even with exit 0. */
function herdr(d, args) {
  const r = d.run("herdr-app", args);
  let json = null;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    /* not JSON */
  }
  if (json && typeof json === "object" && !Array.isArray(json) && json.error !== undefined) return { ok: false, reason: `herdr-app ${args[0]}: ${oneLine(maskPageIds(typeof json.error === "string" ? json.error : JSON.stringify(json.error)))}` };
  if (r.code !== 0) return { ok: false, reason: `herdr-app ${args[0]} failed: ${oneLine(maskPageIds(r.stderr || r.stdout || `exit ${r.code}`))}` };
  return { ok: true, text: r.stdout, json };
}

function fail(d, reason) {
  d.err(reason);
  return 1;
}

function cmdStatus(d, args) {
  const errorsOnly = args[0] === "--errors";
  if (args.length > (errorsOnly ? 1 : 0)) return fail(d, "usage: status [--errors]");
  const r = herdr(d, ["status"]);
  if (!r.ok) return fail(d, r.reason);
  if (!r.json || typeof r.json !== "object") return fail(d, "herdr-app status: the reply is not JSON");
  if (errorsOnly) {
    const errs = Array.isArray(r.json.errors) ? r.json.errors : [];
    for (const e of errs) d.out(maskPageIds(typeof e === "string" ? e : JSON.stringify(e)).replace(/\n/g, " "));
    return 0;
  }
  d.out(maskPageIds(JSON.stringify(r.json, null, 2)));
  return 0;
}

function stateFile(d) {
  const root = findRoot(d.cwd, d.fs.existsSync);
  if (!root) return null;
  return { root, file: path.join(root, ...SHOT_DIR, "herdr-state.json") };
}

function cmdSnap(d) {
  const s = stateFile(d);
  if (!s) return fail(d, "snap: not inside a git checkout");
  const r = herdr(d, ["status"]);
  if (!r.ok) return fail(d, r.reason);
  const st = { space: r.json?.space ?? null, tab: r.json?.tab ?? null, focused_pane: r.json?.focused_pane ?? null };
  d.fs.mkdirSync(path.dirname(s.file), { recursive: true });
  d.fs.writeFileSync(s.file, JSON.stringify(st, null, 2) + "\n");
  d.out(`snap: saved space, tab and pane to ${path.relative(s.root, s.file)}`);
  return 0;
}

function cmdRestore(d) {
  const s = stateFile(d);
  if (!s) return fail(d, "restore: not inside a git checkout");
  let st;
  try {
    st = JSON.parse(d.fs.readFileSync(s.file, "utf8"));
  } catch {
    return fail(d, "restore: no state recorded (run snap first)");
  }
  const steps = [
    ["space.select", "--id", st.space],
    ["tab.select", "--id", st.tab],
    ["pane.focus", "--pane", st.focused_pane],
  ];
  for (const [cmd, flag, id] of steps) {
    if (typeof id !== "string" || id === "") continue;
    const r = herdr(d, ["do", cmd, flag, id]);
    if (!r.ok) return fail(d, `restore: ${r.reason}`);
  }
  d.out("restore: done");
  return 0;
}

function cmdDo(d, args) {
  if (args.length === 0) return fail(d, "usage: do <command> [args...]");
  const r = herdr(d, ["do", ...args]);
  if (!r.ok) return fail(d, r.reason);
  if (r.text.trim()) d.out(maskPageIds(r.text.trimEnd()));
  return 0;
}

function cmdFocus(d, args) {
  if (args.length !== 1 || args[0].startsWith("-")) return fail(d, "usage: focus <terminal>");
  return cmdDo(d, ["agent.focus", "--terminal", args[0]]);
}

function shotsDir(d, who) {
  const root = findRoot(d.cwd, d.fs.existsSync);
  if (!root) return { error: `${who}: not inside a git checkout` };
  const dir = path.join(root, ...SHOT_DIR);
  d.fs.mkdirSync(dir, { recursive: true });
  return { root, dir };
}

/** Takes one full frame into `file`; returns its size or {error}. */
function takeFrame(d, file) {
  const r = herdr(d, ["shot", file]);
  if (!r.ok) return { error: r.reason };
  const size = pngSize(d.fs.readFileSync(file));
  return size ?? { error: `herdr-app shot: ${path.basename(file)} is no PNG` };
}

/** Frame width / Herdr window width from the window list (macOS), else DEFAULT_SCALE. */
function frameScale(d, size) {
  if (d.platform !== "darwin") return DEFAULT_SCALE;
  try {
    const wl = d.run("osascript", ["-l", "JavaScript", "-e", JXA_WINDOWS]);
    const win = findHerdrWindow(normalizeWindows(JSON.parse(wl.stdout)));
    return win ? size.w / win.w : DEFAULT_SCALE;
  } catch {
    return DEFAULT_SCALE;
  }
}

function cmdShot(d, args) {
  const o = parseShotArgs(args);
  if (o.error) return fail(d, o.error);
  const t = shotsDir(d, "shot");
  if (t.error) return fail(d, t.error);
  const finalPath = path.join(t.dir, `${o.name}.png`);
  const processed = o.crop || o.sidebar || o.width;
  const fullPath = processed ? path.join(t.dir, `${o.name}-full.png`) : finalPath;
  const size = takeFrame(d, fullPath);
  if (size.error) return fail(d, size.error);
  if (processed) {
    const rect = cropRect(o, size, o.sidebar && o.sidebarPx === null ? frameScale(d, size) : DEFAULT_SCALE);
    if (rect?.error) return fail(d, rect.error);
    for (const [cmd, a] of imageCommands(d.platform, fullPath, finalPath, rect, o.width, size)) {
      const r = d.run(cmd, a);
      if (r.code !== 0) return fail(d, `shot: ${cmd} failed: ${oneLine(r.stderr || r.stdout || `exit ${r.code}`)}`);
    }
  }
  d.out(finalPath);
  return 0;
}

function parseClickArgs(args) {
  const rest = [...args];
  const nums = [];
  const o = { from: null, shot: null };
  while (rest.length) {
    const a = rest.shift();
    if (a === "--from") o.from = rest.shift() ?? "";
    else if (a === "--shot") o.shot = rest.shift() ?? "";
    else if (/^\d+$/.test(a) && nums.length < 2) nums.push(Number(a));
    else return { error: "usage: click <x> <y> --from <name> [--shot <name>]" };
  }
  if (nums.length !== 2 || o.from === null) return { error: "usage: click <x> <y> --from <name> [--shot <name>]" };
  for (const n of [o.from, o.shot]) if (n !== null && !validName(n)) return { error: "click: a name may hold only A-Z a-z 0-9 . _ -" };
  return { x: nums[0], y: nums[1], from: o.from, shot: o.shot };
}

function cmdClick(d, args) {
  if (d.platform !== "darwin") return fail(d, "click: macOS only");
  const o = parseClickArgs(args);
  if (o.error) return fail(d, o.error);
  const t = shotsDir(d, "click");
  if (t.error) return fail(d, t.error);
  let ref;
  try {
    ref = pngSize(d.fs.readFileSync(path.join(t.dir, `${o.from}.png`)));
  } catch {
    ref = null;
  }
  if (!ref) return fail(d, `click: no shot ${o.from}.png under .workflow/shots (take one with: shot ${o.from})`);
  const act = d.run("osascript", ["-e", `tell application "${APP_NAME}" to activate`]);
  if (act.code !== 0) return fail(d, `click: cannot activate ${APP_NAME}: ${oneLine(act.stderr)}`);
  d.sleep(400);
  const wl = d.run("osascript", ["-l", "JavaScript", "-e", JXA_WINDOWS]);
  let list = [];
  try {
    list = normalizeWindows(JSON.parse(wl.stdout));
  } catch {
    return fail(d, `click: cannot read the window list: ${oneLine(wl.stderr || wl.stdout)}`);
  }
  const win = findHerdrWindow(list);
  if (!win) return fail(d, `click: no on-screen ${APP_NAME} window`);
  const pre = takeFrame(d, path.join(t.dir, `${o.from}-pre.png`));
  if (pre.error) return fail(d, pre.error);
  if (pre.w !== ref.w || pre.h !== ref.h) return fail(d, `click: the window size changed since ${o.from}.png (${ref.w}x${ref.h} then, ${pre.w}x${pre.h} now); take a new shot and look again`);
  const pt = toScreenPoint(o.x, o.y, pre, win);
  if (pt.error) return fail(d, pt.error);
  const cover = coverCheck(list, pt);
  if (!cover.ok) return fail(d, `click: the point is covered by ${cover.by}; nothing clicked`);
  const c = d.run("osascript", ["-l", "JavaScript", "-e", JXA_CLICK, String(Math.round(pt.x)), String(Math.round(pt.y))]);
  if (c.code !== 0) return fail(d, `click: osascript failed: ${oneLine(c.stderr || c.stdout)}`);
  if (c.stdout.trim() === "NOACCESS") return fail(d, "click: no Accessibility right; allow the app that runs this terminal in System Settings, Privacy and Security, Accessibility");
  d.out(`click: clicked screen ${Math.round(pt.x)},${Math.round(pt.y)}`);
  if (o.shot) {
    d.sleep(500);
    return cmdShot(d, [o.shot]);
  }
  return 0;
}

const COMMANDS = { status: cmdStatus, snap: cmdSnap, restore: cmdRestore, focus: cmdFocus, do: cmdDo, shot: cmdShot, click: cmdClick };

/** Runs one command; returns the exit code.
 * @param {string[]} argv
 * @param {any} [d]
 * @returns {number}
 */
export function main(argv, d = realDeps()) {
  const [cmd, ...rest] = argv;
  const fn = Object.hasOwn(COMMANDS, cmd ?? "") ? COMMANDS[cmd] : null;
  if (!fn) return fail(d, `usage: herdr_live.mjs <${Object.keys(COMMANDS).join("|")}> ...`) + 1;
  return fn(d, rest);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exit(main(process.argv.slice(2)));
