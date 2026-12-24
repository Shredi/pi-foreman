// pi-foreman mod for herdr-app: an Agents view with the foreman rows built in under each agent that is a foreman session.
// Reads `foreman radar --json` and, per agent terminal, `hc get <terminal> --json` (exec, argv only; the child records of
// pi-subagents), joins on hcTerminal, never writes; `foreman prs poll` fetches.
// At start it runs `foreman pages ensure` once (the page server of docs/pages.md; the answer is ignored). The other execs are `foreman prs poll --json` per machine,
// the platform opener on a PR chip click (after the URL passed the https rule, model.js) and, for the page buttons, `foreman pages url <page file>` and the page
// opener of opener.js (the herdr-web-browser plugin when found, else the platform opener). The button of a waiting package update runs
// `foreman update-check --packages --hand-over <name>` and, on macOS and Linux, starts the printed argv with `hc run`. It reads
// <show dir>/pages/pages.json of each session and writes the page copies of opener.js, its log, and the shared keys pi-foreman.seen, pi-foreman.pageRoots and pi-foreman.browserOwner.

import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, Collapsible, HoverCard } from "gpui-base";
import { agents, terminals, focused, spaces, panes, run, theme, setAgentOrder, exec, props, window, setShared, readTextFile, writeTextFile, shared, layout, notify, openOverlay, closeOverlay, nextCommand, appHome, home, checking } from "herdr";
import {
  parseRadarDoc, buildTree, joinAgents, joinChildren, nestedAgents, sessionTree, hcChildItems, bareChildren, displayStatus, urgentStatus, detailLine, statusLine, prDotState, prGateText, splitPrs, prCard, prCardHeight, prCardKey, prTooltip, radarKey, PR_LEGEND, placeCardBox, prTones, enrichPrs, openPrGroups, openPrsAge, shownSet,
  ORPHANS, adoptOrphans, itemSessionCount,
  radarBinary, foremanArgvFor, hasForemanProp, parseRecords, hcAnswerOk, recsKey, parseAttachTarget, remoteClick, attachNests, agentStatus, glyphSpec, isSafeHttpsUrl, openerArgv, openFailure, prUrl, fmtSince, workerStatus, childTerminals,
  updateGroups, updateText, handOverRun, handOverRefusal,
  stripRows, stripSummary, stripStale, lastUpdateText, joinPath, allSessions, findPanelBlock, clashingTabs, agentLabel, remoteNodesOf, endedRemoteNodesOf, remoteTwins, remoteTarget, drawnRemoteTargets, dropDrawnEndedMirrors, spaceGroups, mergeFeeds, blockNeedsYou, needsYouItems, idleHour,
} from "./model.js";
import { maskSecret, prsStaleText, PR_STALE_WORDS, isBotPr, mergeWatch, watchEntries, newKeys, nextSeen, updateCleared, prWatchKey, watchMarks, watchBases, sessionsKey } from "./model.js";
import { SAMPLE, SAMPLE_MANY, sampleSeen } from "./sample.mjs";
import { parsePages, pagePath, pageStamp, pageUnseen, chipText, PAGE_FILE, MAX_PAGE_CHARS } from "./pages.js";
import { unreadPages, pageInfo, line2Kind, groupOf, seenOfDir, markSeen, pruneSeen, pruneRoots, chooseOwner, placedLocal, raiseCalls, tabIsRemote, windowPages, servedRoot, withRoot, rootKey, dropRawRoots, paneRenames, trackAgents, sameTerminal, termId } from "./logic.js";
import { createOpener, dirFileUrl, rewriteRelative, PLUGIN } from "./opener.js";
import { ChildFloats } from "./child-float.js";

const STRIP_NAME_MIN_W = 64; // the status strip's name stack (px): it takes the widest name's width and shrinks to this; each name ends in an ellipsis
const STRIP_VALUE_W = 32; // the status strip's value and extra cells (px); the bar takes the rest of the cells (at least STRIP_BAR_MIN)
const STRIP_EXTRA_W = 58;
const STRIP_GAP = 4; // the gap between a row's cells, and between the name stack and the cell stack (px)
const STRIP_BAR_MIN = 24;
const STRIP_CELLS_MIN_W = STRIP_BAR_MIN + STRIP_VALUE_W + STRIP_EXTRA_W + 2 * STRIP_GAP; // the cell stack's floor (px)
const LOCAL_MS = 3000;
const REMOTE_MS = 15000;
const RETRY_MS = 30000;
const SHOW_EVERY_MS = 30000; // pages.json of a session is re-read this often (sooner when its plan/note version hint moves)
const SHOW_REMOTE_IDLE_MS = 300000; // a remote session without a plan or note version: its pages.json is read this often at most
const WATCHDOG_MS = 35000; // a radar exec running this long (from its start, not from the queue) is given up: its key is freed and the next call goes out at its normal time
const REMOTE_CAP = 2; // at most this many mod-issued execs in flight per remote machine (the rest wait in the mod's queue), and at most this many abandoned ones (an exec the watchdog gave up that has not settled) before the machine is asked nothing new
const ABANDON_MAX = 2; // at most this many abandoned execs (or reads) per key: with that many unsettled, the key is not issued again until one settles
const LONG_EXEC_MS = 60000; // an exec with a longer timeout (prs, watch) holds one slot at most per machine, so radar and hc get still pass
const PRS_EVERY_MS = 30000; // `foreman prs poll` starts this long after its previous run ended
const WATCH_EVERY_MS = 30000; // `foreman watch poll` starts this long after its previous run ended
const PRS_WATCHDOG_MS = 20 * 60000; // a prs poll exec that started and is older than this is given up (its key is freed then, the exec is counted as abandoned until it settles)
const PRESS_MS = 1500; // a clicked element shows its pending state this long (the 1 s timer then redraws it)
const RENDER_NOTICE_MS = 600000; // the render notice comes at most this often
const RENDER_RETRY_MS = 10000; // a redraw is asked for at most this often after a render that did not finish
const SLOW_RENDER_MS = 16; // a render over one 60 Hz frame is traced on the next tick
const OPEN_PR_FOLD_AT = 15; // with more Open PRs than this, the groups without a failing check or a conflict start folded
const OPEN_PR_GROUP_LINES = 8; // a group open for a failing check or a conflict draws this many lines, then "+N more"
const LEGEND_LEAVE_MS = 1000; // the legend's content is dropped this long after the pointer left the "?"
// Exec timeouts (ms) per job; the Promise.race watchdogs also free the mod's queue slots.
const P_RADAR = 0; // queue priorities of a remote exec: lower starts first
const P_HC = 1;
const P_OTHER = 2;
const T_RADAR = 30000;
const T_PRS = 600000; // the cap of exec
const T_WATCH = 300000; // above the worst `watch poll` run (120 s budget + one 120 s source)
const WATCH_STALE_MS = 180000; // the window says "sidebar not running" when the heartbeat is older than this
const WATCH_WINDOW = { mod: "pi-foreman", kind: "window", key: "pi-foreman.watch", keep: true, width: 520, height: 0.7, props: { view: "watch" } };
const T_HC_LOCAL = 10000;
const T_HC_REMOTE = 15000;
const T_ATTACH = 15000;
const T_PAGES = 5000; // `foreman pages ensure` at start
const T_OPEN = 10000;
const T_URL = 5000; // `foreman pages url <file>`
const T_HAND_OVER = 30000; // reads the config and asks git for two local values
const T_START = 15000; // `hc run --bg`
const T_RESTART = 120000; // a remote restart probes and starts on the other machine
const BELL = "mods/pi-foreman/bell.svg";
const SPINNER = "mods/workspace-chrome/spinner.svg";
const CHEVRON = { open: "mods/workspace-chrome/chevron-down.svg", closed: "mods/workspace-chrome/chevron-right.svg" };
const AGENT_GLYPH = "🤖"; // the mark of an agent row, an emoji like the ⏳ / ⚙ of the status lines
const CARD = 5; // inset of a session card: 4px margin and its 1px border
const LINE = 14; // width of one connector cell

// Pi is the only harness: its logo and a leading "π - " in a terminal title say nothing, so sessions carry neither. Only agent
// rows (subagent runs and agent-marked background tasks) carry an icon; a shell task is the gear line only.
const stripPi = (s) => (typeof s === "string" ? s.replace(/^\s*π\s*(?:-\s*)?/, "") : s);

// One status mark from a glyphSpec: a spinner, the "Needs you" pill, or a dot (hollow ring or filled).
function glyph(t, spec) {
  const ink = t[spec.tone] ?? t.dim;
  switch (spec.kind) {
    case "spin":
      return svg(SPINNER).flex_none().size(13).mx(1).text_color(spec.hollow ? ink + "99" : ink).spin(spec.ms ?? 1100);
    case "square":
      return div().flex_none().size(7).mx(2).rounded(2).bg(ink);
    case "pill":
      return h_flex().flex_none().items_center().h(17).px(7).rounded(6)
        .bg(ink + "2e").border(1).border_color(ink + "55")
        .text_size(10).font_semibold().text_color(ink)
        .child("Needs you");
    default: {
      const dot = div().flex_none().size(8).mx(2).rounded(4);
      return spec.hollow ? dot.border(1.5).border_color(ink) : dot.bg(ink);
    }
  }
}

const statusGlyph = (t, status) => glyph(t, glyphSpec(status));

const tones = prTones;

// The number of a PR in a badge (the "Needs you" recipe): its colour is the PR's state, a tint behind the text and a border. It pulses (opacity,
// native loop) while a job runs or the checks are not settled. A ready PR (`mark: "check"`) has a check mark before the number, never pulsing.
// A PR that waits on required checks (`hollow`) has the border only, no tint. The badge never shrinks or truncates.
function prBadge(t, st, label) {
  const ink = tones(t)[st.fill];
  return h_flex().flex_none().items_center().h(16).px(5).rounded(5).whitespace_nowrap()
    .when(!st.hollow, (el) => el.bg(ink + "2e"))
    .border(1).border_color(st.hollow ? ink : ink + "55")
    .text_size(10).font_semibold().text_color(ink)
    .when(st.pulse, (el) => el.loop("opacity", { from: 0.35, to: 1, period: 1200 }))
    .when(st.mark === "check", (el) => el.child("✓ ")).child(label);
}

// An Open PRs line needs attention when a finished check failed (its dot is red) or the PR conflicts with its base (the conflict mark).
const prFailing = (pr) => prDotState(pr).fill === "red";
const prConflict = (pr) => prDotState(pr).conflict === true;

// Conflict marker, independent of the dot: a small red disc with a bang.
const conflictMark = (t) => h_flex().flex_none().size(11).rounded(6).bg(t.blocked).items_center().justify_center()
  .text_size(8).font_semibold().text_color(t.chrome).child("!");

// A section heading ("Open PRs", the space groups): one look for all of them. `rule` draws a 1px line above it, with more space above the
// line than a repository group gets (its own rule is 5 px down), so the section start does not look like one more repository divider.
const sectionHead = (t, id, label, { rule = false } = {}) => h_flex().id(id).px(8).pt(8).h(30).flex_none().gap(6).items_center().text_size(13).font_semibold()
  .when(rule, (el) => el.mt(10).border_t(1).border_color(t.border))
  .child(div().truncate().text_color(t.foreground).child(label));

// The watch window is dragged by any press the mod does not stop: every control stops its mouse-down, free space drags.
const noDrag = (el) => el.on_mouse_down("left", (_e, cx) => cx.stop_propagation?.());
// The colour of a tag: "new" blue, "changed" amber.
const markInk = (t, tag) => (tag === "changed" ? tones(t).amber : tones(t).blue);
// The dot of a tagged row, in the tag's colour. It is drawn absolute in the row's left padding, so the icon or badge of a tagged row starts where an untagged one does.
const newDot = (t, tag, left, top) => div().absolute().top(top).left(left).size(6).rounded(3).bg(markInk(t, tag));
// The second line of a tagged row: the tag as bold coloured text, " · ", the reason in the same colour.
const markLine = (t, mark, left) => h_flex().flex_none().h(14).pl(left).pr(8).items_center().text_size(10).text_color(markInk(t, mark.tag))
  .child(div().flex_none().font_semibold().child(mark.tag)).child(div().flex_none().child(" · ")).child(div().flex_1().min_w(0).truncate().child(mark.why));
// "2 new" and "1 changed" in their colours, for the marks of a folded or truncated group.
const markCounts = (t, list) => ["new", "changed"].map((tag) => [tag, list.filter((m) => m?.tag === tag).length]).filter(([, n]) => n > 0)
  .map(([tag, n]) => div().flex_none().text_size(10).text_color(markInk(t, tag)).child(` · ${n} ${tag}`));
// The name of another machine on a row of the window.
const machineTag = (t, name) => div().flex_none().max_w(90).truncate().text_size(10).text_color(t.dim).child(name);
const STATE_MARK = { fail: ["✕", "blocked"], warn: ["!", "amber"], run: ["●", "amber"], info: ["○", "dim"] };

// A failed or garbled radar read (the binary busy, a half-written file) keeps the last good data for as long as reads fail (D1): costs,
// waits, PR chips and the strip element stay, the strip hides its values after its own stale rule (STRIP_STALE_MS), and the age line
// (lastUpdateText) says when the data is old. Only a machine that never read good has no data (`{ok: false}`: no radar).
// A remote machine's last good data is kept the same way: its nodes carry `remoteStale` (seconds since the last good read, once past
// 3 minutes) so the rows say `stale <m>m`.
const keepRadar = (prev, machine = null) => {
  if (!prev?.ok) return { ok: false, tried: Date.now() };
  const kept = { ...prev, misses: (prev.misses ?? 0) + 1, tried: Date.now() };
  const age = machine && prev.okAt ? Math.floor((Date.now() - prev.okAt) / 1000) : 0;
  if (age >= 180 && Array.isArray(prev.nodes)) {
    kept.nodes = prev.nodes.map((n) => ({ ...n, remoteStale: Math.max(n.remoteStale ?? 0, age) }));
    kept.tree = buildTree(kept.nodes);
  }
  return kept;
};

// Short stable hash of a card's content: part of the HoverCard id, so a card whose content changed is a new element.
const hashOf = (s) => {
  let x = 5381;
  for (let i = 0; i < s.length; i++) x = ((x * 33) ^ s.charCodeAt(i)) >>> 0;
  return x.toString(36);
};

const guard = (f, fallback) => { try { return f(); } catch { return fallback; } };
// Adds `d` to a counter map entry; an entry at zero is removed, so the map never grows with keys long gone.
const HUNG = Symbol("watchdog"); // what a watchdog race answers when the clock won
const bump = (map, key, d) => { const n = (map.get(key) ?? 0) + d; if (n > 0) map.set(key, n); else map.delete(key); };
// The counts an Open PRs group is sorted and folded by; `prs` is null for a group without a PR list.
const openPrInfo = (g) => {
  const prs = Array.isArray(g?.prs) ? g.prs : null;
  return { g, prs, failing: (prs ?? []).filter(prFailing).length, conflicts: (prs ?? []).filter(prConflict).length };
};
const PANE_LABELS = "pi-foreman.paneLabels";
const why = (e) => maskSecret(String(e?.message ?? e ?? "")).slice(0, 200);
// No foreman on this machine: Herdr 0.1.14's texts for a program that does not start (mods.rs `cannot run`, the core's `cannot start ... program not found`).
// A setup state that still stops every PR report: the poll posts one notice that names the machine and the fix (`foreman` prop or PATH).
const missingBinary = (e) => /cannot (start|run) [^:]+: (program not found|No such file or directory)/.test(String(e?.message ?? e ?? ""));
const isObjLike = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const listOfArr = (v) => (Array.isArray(v) ? v.filter((x) => x !== null && typeof x === "object") : []);
const listOfStr = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);

export default class ForemanAgents extends View {
  init(p, cx) {
    this.changed = {};
    this.feed = []; // radar openPrs of all machines, merged: twins of session PRs (title, description, jobs)
    this.renderOpen = false; // set by render, cleared at its end: still set at the tick, the last render did not finish
    this.renderBroke = false; // a render started while the previous one was still open
    this.prFault = false; // a PR part fell back to its guard since the last tick
    this.folded = new Set(); // tree item ids the user folded
    this.localMachines = {}; // `machines` of the last good local radar doc: foreman argv per remote machine (kept when the record is dropped)
    this.radar = new Map(); // machine key -> {ok, tree, openPrs, tried}
    this.busy = new Map(); // key -> when its task started
    const given = guard(() => props() ?? p ?? {}, {});
    this.foremanProp = given.foreman;
    this.hcProp = given.hc;
    // The sample view (docs/development.md): the radar comes from sample.mjs once; nothing is polled and nothing is started.
    this.sample = given.sample === true;
    // An older version stored raw root ids as keys of pi-foreman.pageRoots; they are secrets, so they go (the keys are digests now, see rootKey).
    if (!this.sample) { const roots = guard(() => shared("pi-foreman.pageRoots"), null); const clean = dropRawRoots(roots); if (clean !== roots) guard(() => setShared("pi-foreman.pageRoots", clean)); }
    // The watch window is a second copy of this mod (props `{view: "watch"}`): it reads the shared keys the sidebar copy publishes and starts nothing.
    // The list window of a session's pages (props `{view: "pages", pages: [...]}`) is a third copy of this mod, like the watch window: it draws the snapshot
    // the sidebar put into its props and opens pages through the same opener; it never asks for the focused terminal (the props carry tab and owner per page).
    this.view = ["watch", "pages", "child-page-bar"].includes(given.view) ? given.view : "sidebar";
    this.given = given;
    this.overlayId = given.overlay;
    if (this.view === "child-page-bar") {
      if (!checking()) {
        const mount = () => { const page = this.floats.mount(given); if (page) this.markPageSeen(page); };
        mount();
        // The title bar may already be alive when the sidebar is remounted with a new boot id.
        cx.timer.every(1000, () => guard(mount));
      }
      return;
    }
    this.manyPrs = given.manyPrs === true; // with the sample: the 52-PR feed of sample.mjs (SAMPLE_MANY) instead of the legend's
    // The Needs-me filter: its state is the app-global shared value; in sample mode the prop `needsMe` overrides it (docs/development.md).
    const savedFilter = guard(() => shared("pi-foreman.filter"), null);
    this.needsMe = (this.sample && typeof given.needsMe === "boolean" ? given.needsMe : savedFilter?.needsMe) === true;
    // The Idle 1h+ filter shares that key and excludes Needs me; the sample prop `idleHour` overrides it the same way.
    this.idleHour = !this.needsMe && (this.sample && typeof given.idleHour === "boolean" ? given.idleHour : savedFilter?.idleHour) === true;
    if (this.sample) {
      const doc = parseRadarDoc(JSON.stringify(this.manyPrs ? SAMPLE_MANY.radar : SAMPLE.radar));
      this.radar.set("local", { ok: true, tree: buildTree(doc.nodes), nodes: doc.nodes, openPrs: doc.openPrs, openPrsAt: Date.now() - 60000, watch: doc.watch ?? {}, watchSources: doc.watchSources ?? 0, prAuthors: doc.prAuthors ?? [], updates: doc.updates ?? [], updatesBlocked: doc.updatesBlocked === true, tried: Date.now() });
    }
    // The sample sidebar gives the window something to tag: its seen list is written at every start (the sample's times are relative to the start, so an older list would tag more rows).
    if (this.sample && this.view !== "watch" && !this.manyPrs) guard(() => setShared("pi-foreman.watch-seen", sampleSeen()));
    this.recs = new Map(); // agent address -> {recs, tried}
    this.childPi = new Set(); // pane-less pi child terminals (set by render), polled for records too
    this.remoteTargets = new Set(); // `<machine>/<t>` of the remote sessions drawn as registry rows (set by render), polled for records too
    this.pgs = new Map(); // `${machine}|${show dir}` -> {hint, read, idx}: what was read of a session's pages.json (idx: parsePages, null when none or not an index)
    this.rootAsked = new Set(); // local show dirs whose served page root `foreman pages url` was asked this run (pi-foreman.pageRoots)
    this.prsRan = new Map(); // busy key -> when its prs poll last ended
    this.failed = new Set(); // keys of runs whose last try failed: one error notice per failure, not per retry
    this.pressed = new Map(); // element id -> when it was clicked: the next render shows it pending (visible feedback, same frame)
    this.seenChips = new Set();
    this.clocks = new Map(); // id -> a shown age and how to read it again (see clock)
    this.expanded = new Set(); // repositories whose capped Open PRs group shows all its lines
    this.legendHot = false; // the pointer rests on the legend's "?": only then is its content built
    this.legendLeft = null; // when it left (the content goes LEGEND_LEAVE_MS later)
    this.hotCard = null; // id of the PR chip the pointer last rested on, cleared when that chip is no longer drawn: the only chip whose hover card is built
    this.bell = null; // sidebar copy: the count of new items, null until a radar answered
    this.watchShown = null; // sidebar copy: {set, keys, id} of the last render: what the sidebar draws (shownSet) and the sessionsKey of each machine's record then; null until the first render
    this.watchRev = Date.now(); // sidebar copy: the revision of the published doc, seeded with the mount time so a remounted sidebar never repeats an old value
    this.cleared = {}; // watch window: {key: clearedAt} of the keys seen red that turned not red or went away (sidebar copy, in memory)
    if (this.view === "watch") {
      this.watchRefresh(cx);
      // Each step runs on its own: a throw in one does not stop the others.
      cx.timer.every(1000, (cx) => { for (const step of [() => this.unpress(cx), () => this.tickClocks(cx), () => this.watchRefresh(cx)]) guard(step); });
      return;
    }
    if (this.view === "pages" || checking()) return;
    if (!this.sample) {
      this.floats.start(cx, (page, cx, request, reason) => this.finishPage({ ...page, target: { address: request.key } }, cx, request, reason));
      this.paneOwners = guard(() => JSON.parse(globalThis.localStorage.getItem(PANE_LABELS)), null) ?? {};
    }
    this.poll(cx);
    this.pollPrs(cx, Date.now());
    this.pollWatch(cx, Date.now());
    this.ensurePages(cx);
    if (this.sample) this.publishWatch(cx);
    cx.timer.every(1000, (cx) => {
      const steps = [() => this.listenCommands(cx), () => this.poll(cx), () => this.pollPrs(cx, Date.now()), () => this.pollWatch(cx, Date.now()), () => this.publishWatch(cx), () => this.unpress(cx), () => this.tickClocks(cx)];
      if (!this.sample) steps.push(() => this.floats.sweep(cx), () => this.syncPaneLabels());
      for (const step of steps) guard(step); // each step on its own: a throw in one does not stop the others
    });
  }

  // `foreman pages ensure` once at mod start, so the page server runs when a page button opens a served page; the result is ignored.
  ensurePages(cx) {
    if (this.sample) return;
    cx.spawn(async (cx) => {
      try { await Promise.race([this.execT(radarBinary(this.foremanProp, null), ["pages", "ensure"], {}, T_PAGES), cx.sleep(WATCHDOG_MS)]); } catch { /* no server: file copies stay */ }
    });
  }

  // A click gives feedback in the render it causes: the element lights up and shows "…" until PRESS_MS has passed.
  press(id, cx) {
    this.pressed ??= new Map();
    this.pressed.set(id, Date.now());
    cx?.notify?.();
  }

  pressing(id) {
    const at = this.pressed?.get(id);
    return at !== undefined && Date.now() - at < PRESS_MS;
  }

  unpress(cx) {
    let gone = false;
    for (const [id, at] of this.pressed ?? []) if (Date.now() - at >= PRESS_MS) { this.pressed.delete(id); gone = true; }
    if (gone) cx.notify();
  }

  // A click sets the Needs-me filter and stores it app-global; never called from render.
  setNeedsMe(on, cx) {
    this.needsMe = on;
    if (on) this.idleHour = false;
    guard(() => setShared("pi-foreman.filter", { needsMe: on }));
    cx.notify();
  }

  // The Idle 1h+ chip: exclusive with Needs me, stored under the same key; never called from render.
  setIdleHour(on, cx) {
    this.idleHour = on;
    if (on) this.needsMe = false;
    guard(() => setShared("pi-foreman.filter", { idleHour: on }));
    cx.notify();
  }

  // The title bar's pills (Needs me, the legend's ?, the watch bell) share one look: an outline at rest, the hover fill, and the fill of an active one.
  pill(t, id, on = false) {
    return h_flex().id(id).h(22).items_center().rounded(11).border(1).border_color(t.border).cursor_pointer().text_size(11)
      .text_color(on ? t.foreground : t.muted)
      .when(on, (el) => el.bg(t.raised))
      .hover((el) => el.bg(t.hover).text_color(t.foreground));
  }

  // A shown age that comes from now (a row's time in its status, a plan or note age, the Open PRs header) is a clock: render records the text it
  // drew and how to get it again, and the 1 s timer redraws only when one of them reads differently. Their steps are minutes.
  clock(id, text, now) {
    const shown = text(now);
    this.clocks ??= new Map();
    this.clocks.set(id, { text, shown });
    return shown;
  }

  tickClocks(cx) {
    const now = Date.now();
    let changed = false;
    for (const c of this.clocks?.values() ?? []) if (c.text(now) !== c.shown) changed = true;
    if (this.legendHot && this.legendLeft !== null && now - this.legendLeft >= LEGEND_LEAVE_MS) { this.legendHot = false; changed = true; }
    if (changed) cx.notify();
  }

  machines() {
    const names = guard(() => spaces().map((s) => s.machine).filter((m) => typeof m === "string" && m), []);
    return [null, ...new Set(names)];
  }

  // Runs foreman on a machine with the argv foremanArgvFor gives: argv[0] is the program, the rest comes before `args`.
  execForeman(machine, args, options, timeout, onStart, prio, handle) {
    const argv = foremanArgvFor(this.foremanProp, machine, this.localMachines);
    return this.execT(argv[0], [...argv.slice(1), ...args], options, timeout, onStart, prio, handle);
  }

  // A remote machine without a `foreman` prop entry waits for the first try of the local radar (it may list the machine's argv).
  waitsForLocal(machine) {
    return !!machine && !hasForemanProp(this.foremanProp, machine) && !this.radar.has("local");
  }

  // A remote exec (`on` a machine) first waits for a slot of its machine (see gate); `onStart` runs when it gets one. Local execs and
  // the URL opener never wait. A caller whose watchdog gives the exec up passes a `handle` object: a remote exec sets `handle.release`, which
  // hands its gate slot back (once); a local exec has no slot and leaves it unset.
  execT(command, args, options, timeout, onStart, prio = P_OTHER, handle = undefined) {
    const machine = typeof options?.on === "string" && options.on ? options.on : null;
    if (!machine || this.sample) { onStart?.(); return this.execRaw(command, args, options, timeout); }
    return this.gate(machine, timeout, onStart, prio, () => this.execRaw(command, args, options, timeout), handle);
  }

  // Per-machine cap of REMOTE_CAP execs in flight. A waiting exec starts when one settles: by its explicit priority (P_RADAR, then
  // P_HC, then P_OTHER), in order within one priority, so the radar waits for one exec at most however many hc gets are queued;
  // a long one (prs, watch) only when no other long one runs on that machine. The hc gets hold REMOTE_CAP-1 slots at most, so the
  // other slot always serves the radar and the polls and a long queue of hc gets cannot starve them. A slot is given back when the exec settles
  // or, earlier, when its caller's watchdog gave it up (`handle.release`, at most once): the freed slot serves only the calls already waiting.
  gate(machine, timeout, onStart, prio, go, handle) {
    this.gates ??= new Map();
    let g = this.gates.get(machine);
    if (!g) { g = { active: 0, long: 0, hc: 0, wait: [] }; this.gates.set(machine, g); }
    const long = typeof timeout === "number" && timeout > LONG_EXEC_MS;
    return new Promise((resolve, reject) => {
      g.wait.push({ prio, long, run: () => {
        g.active++; if (long) g.long++; if (prio === P_HC) g.hc++;
        let freed = false;
        const release = () => { if (freed) return; freed = true; g.active--; if (long) g.long--; if (prio === P_HC) g.hc--; this.drain(g); };
        if (handle) handle.release = release;
        try { onStart?.(); } catch { /* a watchdog hook must not break the queue */ }
        let p;
        try { p = Promise.resolve(go()); } catch (e) { p = Promise.reject(e); }
        p.then(resolve, reject).finally(release);
      } });
      this.drain(g);
    });
  }

  drain(g) {
    while (g.active < REMOTE_CAP) {
      let best = -1;
      g.wait.forEach((w, i) => { if ((!w.long || g.long === 0) && (w.prio !== P_HC || g.hc < REMOTE_CAP - 1) && (best < 0 || w.prio < g.wait[best].prio)) best = i; });
      if (best < 0) return;
      g.wait.splice(best, 1)[0].run();
    }
  }

  // A key's task: `claim` marks it busy under a new token; `free` frees it only while that token is still the key's newest, so the late settle
  // of a task the watchdog gave up never touches a newer task's key. `giveUp` is the watchdog path: it frees the key, counts the exec as
  // abandoned for its key and (remote) its machine, hands back its gate slot and returns the call that undoes the count when the exec settles.
  // `capped` is true while the key, or its remote machine, has too many abandoned execs: nothing new is issued for it.
  claim(key, now) {
    this.gen ??= new Map();
    const token = (this.genSeq = (this.genSeq ?? 0) + 1);
    this.busy.set(key, now);
    this.gen.set(key, token);
    return token;
  }

  free(key, token) {
    if (this.gen?.get(key) !== token) return false;
    this.busy.delete(key);
    this.gen.delete(key);
    return true;
  }

  capped(key, machine) {
    return (this.abandoned?.get(key) ?? 0) >= ABANDON_MAX || (!!machine && (this.abandonedOn?.get(machine) ?? 0) >= REMOTE_CAP);
  }

  giveUp(key, token, machine, handle) {
    this.free(key, token);
    this.abandoned ??= new Map();
    this.abandonedOn ??= new Map();
    bump(this.abandoned, key, 1);
    if (machine) bump(this.abandonedOn, machine, 1);
    handle?.release?.();
    return () => { bump(this.abandoned, key, -1); if (machine) bump(this.abandonedOn, machine, -1); };
  }

  async execRaw(command, args, options, timeout) {
    if (this.sample) return { code: 1, stdout: "" };
    return exec(command, args, { ...options, timeout });
  }

  // One error notice when a run starts failing; none while it keeps failing, so a machine without foreman does not toast every round.
  fail(key, title, e) {
    this.failed ??= new Set();
    if (this.failed.has(key)) return;
    this.failed.add(key);
    guard(() => notify({ title, body: why(e), level: "error" }));
  }

  // `guard` for the PR parts: a fallback also sets `prFault`, which the next tick turns into the render notice. The first error since the
  // last log line (name and message, 200 characters) is kept for that tick's log line.
  prGuard(f, fallback) {
    try { return f(); } catch (e) {
      this.prFault = true;
      if (this.prErr === undefined) {
        try { this.prErr = maskSecret(`${e?.name ?? "Error"}: ${e?.message ?? e}`).slice(0, 200); } catch { this.prErr = "Error"; }
      }
      return fallback;
    }
  }

  // The kept PR error goes to the log (the channel of `traceSlowRenders`), on the tick only, at most once per RENDER_NOTICE_MS, whether or
  // not the toast is shown.
  logPrError(now) {
    if (this.prErr === undefined || (this.prErrLogAt !== undefined && now - this.prErrLogAt < RENDER_NOTICE_MS)) return;
    const text = this.prErr;
    this.prErr = undefined;
    this.prErrLogAt = now;
    try { console.log(`pi-foreman: a PR part of the Agents view fell back: ${text}`); } catch { /* no console here */ }
  }

  // One trace line per tick that saw renders over SLOW_RENDER_MS (D292): how many, the slowest and the agents drawn. Printed on the tick, never from render.
  traceSlowRenders() {
    const s = this.slowRenders;
    if (!s) return;
    this.slowRenders = undefined;
    try { console.log(`pi-foreman: ${s.n} renders over ${SLOW_RENDER_MS} ms since the last tick, slowest ${s.max} ms, ${s.agents} agents`); } catch { /* no console here */ }
  }

  // The Agents view did not finish drawing: a render cut short (`renderOpen` still set at the tick) or a PR part that fell back since
  // the last tick. Read and cleared here, on the tick only, so no host call is made from render. One warning per RENDER_NOTICE_MS at
  // most; the toast names the state, never an error text: the first PR error since the last log line goes to the log instead (`logPrError`).
  // With `cx`, a render that did not finish (`renderOpen` or `renderBroke` at the tick) also asks for one redraw (`cx.notify`), at most once
  // per RENDER_RETRY_MS and independent of the toast; a render that reaches its end clears the wish.
  renderNotice(cx) {
    this.traceSlowRenders();
    this.logPrError(Date.now());
    if (this.renderOpen === true || this.renderBroke === true) this.retryDue = true;
    if (this.retryDue === true && (this.retryAt === undefined || Date.now() - this.retryAt >= RENDER_RETRY_MS)) {
      this.retryDue = false;
      this.retryAt = Date.now();
      guard(() => cx?.notify?.());
    }
    const broke = this.renderBroke === true || this.prFault === true || this.renderOpen === true;
    this.renderBroke = false;
    this.prFault = false;
    this.renderOpen = false;
    const now = Date.now();
    if (!broke || (this.renderNoticeAt !== undefined && now - this.renderNoticeAt < RENDER_NOTICE_MS)) return;
    this.renderNoticeAt = now;
    guard(() => notify({
      title: "The Agents view did not finish drawing",
      body: "Parts of it, such as the pull requests, may be incomplete or out of date. Many open pull requests or a slow computer can cause this.",
      level: "warning",
    }));
  }

  poll(cx) {
    if (this.sample) return;
    this.renderNotice(cx);
    const now = Date.now();
    for (const machine of this.machines()) {
      const key = machine ?? "local";
      const rec = this.radar.get(key);
      const every = !rec ? 0 : !rec.ok ? RETRY_MS : machine ? REMOTE_MS : LOCAL_MS;
      // A key is busy while its exec runs; when the watchdog gives the exec up the key is freed (the exec counts as abandoned, see giveUp),
      // and a key with ABANDON_MAX abandoned execs (or a machine with REMOTE_CAP of them) is not issued again until one settles.
      if (this.busy.has(key) || this.capped(key, machine) || (rec && now - rec.tried < every) || this.waitsForLocal(machine)) continue;
      const token = this.claim(key, now);
      cx.spawn(async (cx) => {
        let next;
        let execDone = Promise.resolve();
        let undo = null;
        const handle = {};
        try {
          // The watchdog starts when the exec leaves the mod's queue.
          let started;
          const startedP = new Promise((r) => { started = r; });
          const p = this.execForeman(machine, ["radar", "--json"], { on: machine }, T_RADAR, started, P_RADAR, handle);
          execDone = p.then(() => {}, () => {});
          const r = await Promise.race([
            p,
            startedP.then(() => cx.sleep(WATCHDOG_MS)).then(() => ({ code: -1, stdout: "", watchdog: true })),
          ]);
          if (r.watchdog) undo = this.giveUp(key, token, machine, handle);
          const doc = r.code === 0 ? parseRadarDoc(r.stdout, machine) : null;
          if (doc && !machine) this.localMachines = doc.machines ?? {}; // a good local doc without `machines` clears the kept list
          next = doc ? { ok: true, tree: buildTree(doc.nodes), nodes: doc.nodes, openPrs: doc.openPrs, openPrsAt: doc.openPrsAt ?? null, trackedAt: doc.trackedAt, trackedN: doc.trackedN, trackedOff: doc.trackedOff, strip: doc.strip ?? null, watch: doc.watch ?? {}, watchSources: doc.watchSources ?? 0, prAuthors: doc.prAuthors ?? [], updates: doc.updates ?? [], updatesBlocked: doc.updatesBlocked === true, tried: Date.now(), okAt: Date.now() } : null;
        } catch {
          next = null;
        }
        next = next ?? keepRadar(this.radar.get(key), machine);
        this.radar.set(key, next);
        // Not given up: the key is freed when the exec settles. Given up: it was freed at the watchdog and only the count is undone.
        execDone.then(() => { if (undo) undo(); else this.free(key, token); });
        // Stored always (fresh ages and `tried`); redrawn only when what it shows changed (ages by their label, see radarKey).
        this.radarKeys ??= new Map();
        const shown = radarKey(next);
        const same = this.radarKeys.get(key) === shown;
        this.radarKeys.set(key, shown);
        if (!same) cx.notify();
      });
    }
    this.pollRecords(cx, now);
    this.pollShows(cx, now);
    this.planBlockNotice();
    this.pruneShared();
  }

  // The layout still has the old Pages panel (a `plan` block): one notice per Herdr run says the pages moved to the sidebar and the block can go.
  // This mod runs in every layout; the layout walk is cached by layout name.
  planBlockNotice() {
    if (this.planNoticed === true || this.sample) return;
    if (!this.layoutHasPlan()) return;
    this.planNoticed = true;
    guard(() => notify({
      title: "Pages moved to the sidebar",
      body: "The plan block of this layout is now a one-line stub; remove {\"mod\": \"pi-foreman-plan\"} from its stack (layouts/<name>.json). To open page links from another personal layout, add \"link_handlers\": [\"pi-foreman\"] to it. See docs/herdr.md#pages-in-the-sidebar.",
      level: "info",
    }));
  }

  // True only when the layout is readable and has a pi-foreman-plan block; an unreadable layout counts as having none.
  layoutHasPlan() {
    const raw = guard(() => shared("layout"), undefined);
    const name = typeof raw === "string" ? raw : isObjLike(raw) && typeof raw.name === "string" ? raw.name : "";
    if (this.layoutCache?.name === name) return this.layoutCache.has;
    const tree = guard(() => layout(), null);
    const has = isObjLike(tree) ? findPanelBlock(tree, "pi-foreman-plan") !== null : false;
    this.layoutCache = { name, has };
    return has;
  }

  // The shared state of the page buttons is shared with the list window and the link handler, so it is app-global (every mod copy re-renders on a write):
  // `pi-foreman.seen` {<machine>:<show dir>|<page id>: stamp}, `pi-foreman.pageRoots` {<served root id>: <show dir>}, `pi-foreman.browserOwner` {<herdr tab>: <terminal>}.
  seenObj() { const v = guard(() => shared("pi-foreman.seen"), null); return isObjLike(v) ? v : {}; }

  markPageSeen(e) { guard(() => setShared("pi-foreman.seen", markSeen(this.seenObj(), e.machine, e.dir, e.id, pageStamp(e)))); }

  // Entries of sessions the radar no longer lists go from `pi-foreman.seen` (and the served roots of local ones from `pi-foreman.pageRoots`), per machine and only
  // for a machine whose radar read in this Herdr run was good (a kept record after a miss is no read); written only when something went.
  pruneShared() {
    if (this.sample) return;
    const listed = new Map();
    const good = new Set();
    for (const [mk, rec] of this.radar) {
      if (!rec.ok || (rec.misses ?? 0) > 0) continue;
      good.add(mk);
      listed.set(mk, new Set(allSessions(rec.tree).map((n) => n.show?.dir).filter((d) => typeof d === "string" && d)));
    }
    if (good.size === 0) return;
    const seen = this.seenObj();
    const next = pruneSeen(seen, listed, good);
    if (next !== seen) guard(() => setShared("pi-foreman.seen", next));
    if (good.has("local")) {
      const roots = guard(() => shared("pi-foreman.pageRoots"), null);
      const kept = pruneRoots(roots, listed.get("local"));
      if (kept !== roots) guard(() => setShared("pi-foreman.pageRoots", kept));
    }
  }

  // The pages of a session as the last good pages.json read lists them (newest first); none before the first read or when it is missing.
  pagesOf(mk, dir) { return this.pgs?.get(`${mk}|${dir}`)?.idx?.pages ?? []; }

  // pages.json of each session with a show folder, for line 2 and the page buttons: re-read when the plan/note version hint of the radar changed, else every 30 s
  // (a new result.html changes no hint, so it shows within 30 s). A remote session without a plan or note version is read every 5 minutes at most. The read
  // runs under its own key (`pages:<machine>|<dir>`) with its own watchdog, apart from the other reads. A missing or bad file leaves the old list (a failed read)
  // or none (no index).
  pollShows(cx, now) {
    for (const [mk, rec] of this.radar) {
      if (!rec.ok) continue;
      const machine = mk === "local" ? null : mk;
      for (const n of allSessions(rec.tree)) {
        const s = n.show;
        if (!s || typeof s.dir !== "string" || !s.dir) continue;
        const id = `${mk}|${s.dir}`;
        const hint = `${s.plan ?? ""}/${s.note ?? ""}`;
        const every = machine && s.plan === undefined && s.note === undefined ? SHOW_REMOTE_IDLE_MS : SHOW_EVERY_MS;
        const have = this.pgs.get(id);
        const bk = `pages:${id}`;
        if (this.busy.has(bk) || this.capped(bk, machine) || (have && have.hint === hint && now - have.read < every)) continue;
        const token = this.claim(bk, now);
        cx.spawn(async (cx) => {
          // One watchdog for the read: a read that outlives it is given up (the key is freed, the old list stays and the next try waits its interval).
          let idx = have?.idx ?? null;
          try {
            const read = readTextFile(joinPath(joinPath(s.dir, "pages"), "pages.json"), { on: machine });
            const settled = Promise.resolve(read).then(() => {}, () => {});
            const text = await Promise.race([read, cx.sleep(WATCHDOG_MS).then(() => HUNG)]);
            if (text === HUNG) settled.then(this.giveUp(bk, token, machine)); // the read stays counted as abandoned until it settles
            else idx = text === null ? null : parsePages(text);
          } catch { /* a failed read keeps the last list and is tried again at the next round */ }
          this.pgs.set(id, { hint, read: Date.now(), idx });
          this.free(bk, token);
          if (JSON.stringify(have?.idx ?? null) !== JSON.stringify(idx)) cx.notify();
          if (!machine) this.learnRoot(s.dir, idx, cx);
        });
      }
    }
  }

  // The served URL of one page file (`foreman pages url`), or null (no answer, an error, a non-http answer).
  async servedUrl(file) {
    try {
      const r = await this.execT(radarBinary(this.foremanProp, null), ["pages", "url", file], {}, T_URL);
      if (!r || (r.code !== undefined && r.code !== 0)) return null;
      const u = String(r.stdout ?? "").trim();
      return /^https?:\/\//.test(u) ? u : null;
    } catch { return null; }
  }

  // The served root id of a local session, learnt once per Herdr run from `foreman pages url` of its first page, and again from every served open (an open that
  // returns another root id, after `foreman pages rotate`, replaces the dir's mapping): link.js maps a served URL clicked in a terminal to its show dir with it.
  learnRoot(dir, idx, cx) {
    if (this.rootAsked.has(dir) || !idx?.pages?.length) return;
    this.rootAsked.add(dir);
    const file = pagePath(dir, idx.pages[0].file);
    if (file) cx.spawn(async () => { const url = await this.servedUrl(file); if (url) this.noteRoot(dir, url); });
  }

  noteRoot(dir, url) {
    const id = servedRoot(url);
    const key = rootKey(id);
    if (!key) return;
    const roots = guard(() => shared("pi-foreman.pageRoots"), null);
    const next = withRoot(roots, key, dir);
    if (next !== roots) guard(() => setShared("pi-foreman.pageRoots", next));
  }

  // The herdr tab, the owner terminal and whether the tab is on another computer, for a page open of the session whose terminal is `address` (null: its card has
  // none). One browser view per tab: the owner of a tab is stored in `pi-foreman.browserOwner` and kept while its terminal exists (see chooseOwner). Called at
  // click time or just before dispatch. A snapshot supplies a last known tab, never keyboard focus.
  resolveOwner(address, clicked = null, snapshot = null) {
    const live = new Map(guard(() => terminals(), []).filter((x) => termId(x?.address)).map((x) => [x.address, x]));
    const isBrowser = (a) => { const x = live.get(a); return x !== undefined && JSON.stringify([x.argv, x.program, x.name, x.template]).includes(PLUGIN); };
    const target = { ...clicked, address: termId(clicked?.address ?? address) };
    const paneList = guard(() => panes(), []);
    const candidates = paneList.filter((p) => sameTerminal(p.terminal, target.address));
    const clickPane = candidates.find((p) => p.pane === target.pane) ?? candidates[0];
    const clickAgent = guard(() => agents().find((a) => sameTerminal(a.address, target.address)), null);
    const term = live.get(target.address);
    target.pane = clickPane?.pane ?? clickAgent?.pane ?? null;
    target.tab = clickPane?.tab ?? clickAgent?.tab ?? term?.tab ?? snapshot?.tab ?? target.tab ?? null;
    target.parent = termId(term?.parent);
    const spaceList = guard(() => spaces(), []);
    target.remote = target.remote === true || tabIsRemote(spaceList, target.tab, target.address);
    if (this.isPageChild(target)) return { tab: target.tab ?? "", owner: null, remote: false, target };
    const foc = snapshot ? null : guard(() => focused(), null);
    const parentOf = (a) => termId(live.get(a)?.parent);
    const tab = target.tab ?? foc?.tab ?? "";
    const tabPanes = paneList.filter((p) => p.tab === tab);
    const placed = (a) => live.get(a)?.state === "live" && placedLocal(tabPanes, spaceList, a);
    const v = guard(() => shared("pi-foreman.browserOwner"), null);
    const map = isObjLike(v) ? v : {};
    const stored = [map[tab], snapshot?.owner].find((a) => placed(a) && !isBrowser(a));
    const { owner } = chooseOwner({ stored, live: new Set(live.keys()), isBrowser, tab, focusedTab: foc?.tab ?? null, focusedTerm: termId(foc?.terminal), clicked: target.address, placed, parentOf });
    const remote = target.remote || (!target.parent && tabIsRemote(spaceList, tab, owner));
    if (owner && !sameTerminal(owner, map[tab]) && !remote) guard(() => setShared("pi-foreman.browserOwner", { ...map, [tab]: owner }));
    return { tab, owner, remote, target };
  }

  ownerPlaced(a) { return placedLocal(guard(() => panes(), []), guard(() => spaces(), []), a); }

  get pageOpener() {
    this._opener ??= createOpener({
      exec: (c, a, o) => this.execT(c, a, {}, o?.timeout), window, notify, readTextFile, writeTextFile, appHome, home, placed: (a) => this.ownerPlaced(a), raise: (a) => { for (const [n, g] of raiseCalls(guard(() => panes(), []), guard(() => spaces(), []), a)) run(n, g); }, slotPrefix: this.view === "pages" ? "w" : "s",
    });
    return this._opener;
  }

  get floats() {
    this._floats ??= new ChildFloats(this.pageOpener, (args) => this.execT(radarBinary(this.hcProp, null, "hc"), args, {}, T_HC_LOCAL), (address) => this.isPageChild({ address }));
    return this._floats;
  }

  pageAttach(target) {
    const plan = remoteClick(target, terminals().filter((t) => termId(t.address) && !t.address.includes("/")), (a) => termId(this.recs?.get(a)?.attach) ?? "");
    return plan?.kind === "focus" ? termId(plan.address) : null;
  }

  focusPageTarget(target, childFallback = false) {
    const address = target?.remote ? this.pageAttach(target) : termId(target?.address);
    if (!address) return;
    const candidates = panes().filter((p) => sameTerminal(p.terminal, address));
    const pane = candidates.find((p) => p.pane === target.pane) ?? candidates[0];
    if (pane?.pane) {
      for (const [cmd, args] of raiseCalls([pane], spaces(), address)) run(cmd, args);
      run("pane.focus", { pane: pane.pane });
    } else if (target.remote || childFallback || this.isPageChild(target)) run("terminal.peek", { terminal: address });
  }

  isPageChild(t) {
    const address = termId(t?.address);
    return !this.sample && !t?.remote && address !== null && !address.includes("/") && guard(() =>
      terminals().some((x) => sameTerminal(x.address, address) && x.state === "live" && termId(x.parent)) &&
      !panes().some((p) => sameTerminal(p.terminal, address)) && !agents().some((a) => sameTerminal(a.address, address) && a.pane), false);
  }

  // Sidebar, palette and All Pages reserve one sequence before any preparation, regardless of placement.
  openPage(e, cx) {
    if (!PAGE_FILE.test(String(e?.file))) return;
    const address = termId(e.target?.address);
    const key = termId(remoteTarget(e.target)) ?? address ?? JSON.stringify([e.machine ?? "local", e.dir]);
    const request = this.floats.begin(key);
    if (!request) return;
    const page = { ...e, ...this.resolveOwner(address, e.target, this.view === "pages" ? e : null) };
    cx.spawn((cx) => this.finishPage(page, cx, request));
  }

  async finishPage(e, cx, request, fallbackReason) {
    const { isCurrent } = request;
    if (!isCurrent()) return;
    try {
      const ok = await this.openPageNow(e, cx, request, fallbackReason);
      if (isCurrent() && ok) { this.markPageSeen(e); cx.notify(); }
    } catch (err) {
      if (isCurrent()) guard(() => notify({ title: "Could not open the page", body: why(err) || "the page could not be prepared", level: "error" }));
    }
  }

  // Local pages prefer the served URL. Otherwise open a copy, read on its own machine.
  async openPageNow(e, cx, request, fallbackReason) {
    const file = pagePath(e.dir, e.file);
    const machine = e.machine || null;
    const { isCurrent } = request;
    const ctx = { session: `${machine ?? "local"}|${e.dir}`, isCurrent };
    const place = () => this.resolveOwner(e.target?.address, e.target, e);
    const title = "Could not open the page";
    const openPrepared = (url, open) => {
      const { target } = place();
      const dispatch = async (systemReason) => {
        if (!isCurrent()) return false;
        const ok = await open({ ...ctx, systemReason, resolvePlacement: () => {
          const { owner, remote, tab, target } = place();
          return { owner, remote, tab, raiseOwner: !target.pane };
        } });
        if (!isCurrent()) return false;
        guard(() => this.focusPageTarget(target, Boolean(systemReason)));
        return ok;
      };
      if (fallbackReason) return dispatch(fallbackReason);
      if (machine || !this.isPageChild(target)) return dispatch();
      const { dir, file, id, state, version, at } = e;
      return this.floats.open(request, url, e.session || e.title || "Child session", { dir, file, id, state, version, at }, dispatch, cx);
    };
    if (!machine && !e.remote) {
      const url = await this.servedUrl(file);
      if (!isCurrent()) return false;
      if (url) {
        this.noteRoot(e.dir, url);
        return openPrepared(url, (route) => this.pageOpener.openUrl(url, route));
      }
    }
    let text = null;
    try { text = await Promise.race([readTextFile(file, { on: machine }), cx.sleep(WATCHDOG_MS).then(() => HUNG)]); } catch { text = null; }
    if (!isCurrent()) return false;
    if (text === HUNG || text === null) { guard(() => notify({ title, body: "the page could not be read", level: "error" })); return false; }
    if (text.length > MAX_PAGE_CHARS) { guard(() => notify({ title, body: "the page is larger than 1 MiB", level: "error" })); return false; }
    const base = machine ? null : dirFileUrl(joinPath(e.dir, "pages"));
    const html = base ? rewriteRelative(text, base) : text;
    const copy = await this.pageOpener.copyPage(html, ctx);
    if (!isCurrent() || !copy) return false;
    return openPrepared(copy.url, (route) => this.pageOpener.route(copy.url, copy.argv, route));
  }

  // The list window of one session's pages, or of the unread pages of several sessions (a section's "N new"). `sessions`: [{machine, dir, label, address}].
  // The tab and owner of each session are resolved here, at click time, and travel in the props.
  openList(sessions, label, unreadOnly, key) {
    const seen = this.seenObj();
    const rows = sessions.map((s) => {
      const placement = this.resolveOwner(s.address, s.target);
      // The list does not poll hc get. Carry the attach already identified by the sidebar;
      // pageAttach still requires that local terminal to be live on click.
      const target = placement.target;
      if (target.remote) target.attach = this.pageAttach(target) ?? termId(target.attach);
      return { ...s, ...placement, pages: this.pagesOf(s.machine ?? "local", s.dir) };
    });
    const pages = windowPages(rows, seen, unreadOnly);
    guard(() => openOverlay({ mod: "pi-foreman", kind: "window", key, width: 420, height: 0.5, props: { view: "pages", label, unread: unreadOnly, pages, foreman: this.foremanProp, hc: this.hcProp } }));
  }

  // `foreman prs poll --json` per machine, 30 s after its previous run ended: it polls the tracked PRs and the PR search and writes
  // the store files the radar reads. The mod only runs it; a failure raises one error notice and the next round tries again.
  pollPrs(cx, now) {
    if (this.sample) return;
    for (const machine of this.machines()) {
      const key = `prs:${machine ?? "local"}`;
      this.prsRan ??= new Map();
      const ended = this.prsRan.get(key);
      if (this.busy.has(key) || this.capped(key, machine) || (ended !== undefined && now - ended < PRS_EVERY_MS) || this.waitsForLocal(machine)) continue;
      const token = this.claim(key, now);
      cx.spawn(async (cx) => {
        let execDone = Promise.resolve();
        let undo = null;
        const handle = {};
        try {
          // The watchdog starts when the exec leaves the mod's queue; when it fires the key is freed (see giveUp) and the next run
          // waits its interval from then.
          let started;
          const startedP = new Promise((r) => { started = r; });
          const p = this.execForeman(machine, ["prs", "poll", "--json"], { on: machine }, T_PRS, started, undefined, handle);
          execDone = p.then(() => {}, () => {});
          const r = await Promise.race([
            p,
            startedP.then(() => cx.sleep(PRS_WATCHDOG_MS)).then(() => ({ code: -1, stdout: "", watchdog: true })),
          ]);
          if (r?.watchdog) { undo = this.giveUp(key, token, machine, handle); this.prsRan.set(key, Date.now()); }
          this.failed?.delete(`${key}:bin`);
          if (r?.watchdog) this.fail(key, "Foreman PR poll timed out", `on ${machine ?? "this computer"}`);
          else if (typeof r?.code === "number" && r.code !== 0) this.fail(key, "Foreman PR poll failed", openFailure({ ...r, stderr: String(r.stderr || r.stdout || "") }));
          else this.failed?.delete(key);
        } catch (e) {
          if (missingBinary(e)) this.fail(`${key}:bin`, "Foreman PR poll cannot start", machine
            ? `foreman was not found on ${machine}: PR watches get no reports. Set sessions.machines.${machine}.foremanArgv in the user config, or the foreman prop for this machine.`
            : "foreman was not found on this computer: PR watches get no reports. Put foreman on PATH or set the foreman prop for this machine.");
          else {
            this.failed?.delete(`${key}:bin`);
            this.fail(key, "Foreman PR poll failed", e);
          }
        }
        execDone.then(() => { if (undo) undo(); else if (this.free(key, token)) this.prsRan.set(key, Date.now()); });
      });
    }
  }

  // `foreman watch poll --json` on each machine whose radar says it has watch sources, 30 s after its previous run ended: it runs the sources
  // that are due and writes state/watch.json, which the radar carries. A machine with an older radar has no `watchSources` and is never asked.
  // A failure raises one notice; the next success clears the mark, so the next failure raises one again.
  pollWatch(cx, now) {
    if (this.sample) return;
    for (const machine of this.machines()) {
      const key = `watch:${machine ?? "local"}`;
      if (!(this.radar.get(machine ?? "local")?.watchSources > 0)) continue;
      this.prsRan ??= new Map();
      const ended = this.prsRan.get(key);
      if (this.busy.has(key) || this.capped(key, machine) || (ended !== undefined && now - ended < WATCH_EVERY_MS) || this.waitsForLocal(machine)) continue;
      const token = this.claim(key, now);
      cx.spawn(async (cx) => {
        let execDone = Promise.resolve();
        let undo = null;
        const handle = {};
        try {
          // The watchdog starts when the exec leaves the mod's queue; when it fires the key is freed (see giveUp) and the next run
          // waits its interval from then.
          let started;
          const startedP = new Promise((r) => { started = r; });
          const p = this.execForeman(machine, ["watch", "poll", "--json"], { on: machine }, T_WATCH, started, undefined, handle);
          execDone = p.then(() => {}, () => {});
          const r = await Promise.race([
            p,
            startedP.then(() => cx.sleep(PRS_WATCHDOG_MS)).then(() => ({ code: -1, stdout: "", watchdog: true })),
          ]);
          if (r?.watchdog) { undo = this.giveUp(key, token, machine, handle); this.prsRan.set(key, Date.now()); }
          if (r?.watchdog) this.fail(key, "Foreman watch poll failed", `timed out on ${machine ?? "this computer"}`);
          else if (typeof r?.code === "number" && r.code !== 0) this.fail(key, "Foreman watch poll failed", openFailure({ ...r, stderr: String(r.stderr || r.stdout || "") }));
          else this.failed?.delete(key);
        } catch (e) {
          this.fail(key, "Foreman watch poll failed", e);
        }
        execDone.then(() => { if (undo) undo(); else if (this.free(key, token)) this.prsRan.set(key, Date.now()); });
      });
    }
  }

  // The watch window's data, from the radar of all machines: `{v, prs, watch, sources, cleared, rev}`. `prs` is every open PR the window lists: those no session row
  // of the sidebar shows (the merged feed after hideRepos plus the PRs of sessions that are not drawn), each with `group` (its repository heading), `bot` and, from another machine, `machine`.
  buildWatch(now) {
    const recs = [...this.radar].filter(([, r]) => r.ok);
    const tagged = recs.map(([key, r]) => r.openPrs.map((p) => ({ ...p, ...(key !== "local" ? { machine: key } : {}), bot: isBotPr(p, r.prAuthors) })));
    const feed = mergeFeeds(tagged);
    const tops = recs.flatMap(([, r]) => r.tree);
    // The PRs a session row of the sidebar shows are left out (the rule of the sidebar's old Open PRs list): the set the last render drew.
    const prs = openPrGroups(feed, tops, this.watchShown?.set ?? new Set()).flatMap((g) => enrichPrs(g.prs, feed).map((p) => ({ ...p, group: g.repo })));
    const { items, sources } = mergeWatch(recs.map(([key, r]) => ({ machine: key === "local" ? null : key, watch: r.watch })));
    return { prs, watch: items, sources };
  }

  // The heartbeat doc: the current minute, and per machine the minute its PR list was made and its stale flag.
  watchClock(now) {
    const machines = {};
    for (const [key, r] of this.radar) if (r.ok) machines[key] = { listedAt: r.openPrsAt ? Math.floor(r.openPrsAt / 60000) * 60000 : 0, stale: prsStaleText([r], now) === "stale" };
    return { at: Math.floor(now / 60000) * 60000, machines };
  }

  readSeen() {
    const s = guard(() => shared("pi-foreman.watch-seen"), null);
    return isObjLike(s) && s.v === 1 && isObjLike(s.entries) ? s : null;
  }

  // The keys of a radar record the watch publish compares (radarKey, its session part, and its `watch` and `prAuthors`), made once per record object:
  // a poll stores a new record, so a record is never changed after it was stored.
  recKeys(rec) {
    this.keyCache ??= new WeakMap();
    let c = this.keyCache.get(rec);
    if (!c) this.keyCache.set(rec, (c = { radar: radarKey(rec), sessions: sessionsKey(rec), watch: JSON.stringify([rec.watch ?? {}, rec.prAuthors ?? []]) }));
    return c;
  }

  // Sidebar render, once its rows are known: what it shows (`shownSet`) and, per machine, the sessionsKey the rows were drawn from. The window's PR list
  // leaves out the PRs of these rows; it is valid while every machine's sessionsKey is still the one stored here.
  noteWatchShown(joined, drawnItems) {
    const keys = new Map();
    for (const [key, rec] of this.radar) if (rec.ok) keys.set(key, this.recKeys(rec).sessions);
    this.watchShown = { set: shownSet([...joined.values()], drawnItems), keys, id: (this.watchShown?.id ?? 0) + 1 };
  }

  // Sidebar copy, once a second and never from render: publishes the window's data when its content changed and the heartbeat clock, and holds the bell's count.
  // The cleared map is updated here, from the seen list the window writes. Nothing is built, stringified or written when nothing changed: the build stamp
  // (the record keys, the machine list, whether all answered, the set of the last render) decides the rebuild, the seen stamp (the seen list) the bell and the cleared keys.
  // Nothing is published before the first render (the sample view excepted), and while a session change arrived after the last render (its node change redraws the sidebar, which ends the wait).
  publishWatch(cx) {
    if (this.view === "watch") return;
    guard(() => {
      const now = Date.now();
      const recs = [...this.radar].filter(([, r]) => r.ok);
      if (recs.length === 0) { if (this.bell !== null) { this.bell = null; cx?.notify?.(); } return; }
      // The heartbeat: the minute, and per machine the minute the PR list was made and its stale flag; the window ages the list from it.
      const clock = this.watchClock(now);
      const clockText = JSON.stringify(clock);
      if (clockText !== this.watchClockText) { this.watchClockText = clockText; guard(() => setShared("pi-foreman.watch-clock", clock)); }
      const shown = this.watchShown;
      if (shown === null && !this.sample) return; // the sample view polls nothing and publishes once before its first render
      if (shown && recs.some(([key, rec]) => shown.keys.get(key) !== this.recKeys(rec).sessions)) return;
      const complete = this.machines().every((m) => this.radar.get(m ?? "local")?.ok === true);
      const parts = [complete, shown?.id ?? 0, ...recs.flatMap(([key, rec]) => { const c = this.recKeys(rec); return [key, c.radar, c.watch]; })];
      const same = this.buildParts?.length === parts.length && parts.every((p, i) => p === this.buildParts[i]);
      const seen = this.readSeen();
      const seenText = seen ? JSON.stringify(seen.entries) : "";
      const seenSame = seenText === this.seenText;
      if (same && seenSame) return;
      if (!same) {
        const body = this.buildWatch(now);
        this.buildParts = parts;
        this.built = { body, entries: watchEntries(body), badSources: new Set(body.sources.filter((s) => !s.ok).map((s) => s.source)), bodyText: JSON.stringify(body), complete };
      }
      this.seenText = seenText;
      const { body, entries, badSources, bodyText } = this.built;
      this.cleared = updateCleared(this.cleared, seen?.entries ?? null, entries, now, { complete, badSources });
      const cleared = Object.keys(this.cleared).sort();
      let changed = false;
      // The doc's content: the body and the cleared keys (the revision is no content).
      const text = `${bodyText}|${cleared.join("\n")}|${complete}`;
      if (text !== this.watchText) {
        this.watchText = text;
        changed = true;
        guard(() => setShared("pi-foreman.watch", { v: 1, ...body, cleared, ...(complete ? {} : { partial: true }), rev: ++this.watchRev }));
      }
      const n = newKeys(entries, seen?.entries ?? null, new Set(cleared)).size;
      if (n !== this.bell) { this.bell = n; changed = true; }
      if (changed) cx?.notify?.();
    });
  }

  // Sidebar copy: the app command `pi-foreman.watch` does what a bell click does. Page commands
  // use the most recent render's focused session, even when the palette itself has focus.
  listenCommands(cx) {
    if (this.listening) return;
    this.listening = true;
    cx.spawn(async (cx) => {
      for (;;) {
        let c;
        try { c = await nextCommand(); } catch { return; }
        guard(() => {
          if (c === "watch") { this.openWatch(); return; }
          const ref = this.focusedSession;
          if (!ref) return;
          const pages = this.pagesOf(ref.mk, ref.dir);
          if (c === "pages" && pages.length) this.openList([ref], ref.label, false, `pi-foreman.pages:${ref.mk}|${ref.dir}`);
          else if (c === "plan" || c === "note") {
            const page = pages.find((p) => p.kind === c);
            if (page) this.openFrom(ref, page, cx);
          }
        });
      }
    });
  }

  // The bell: opens the floating window, or replaces the open one in place (same key).
  openWatch() {
    guard(() => openOverlay(WATCH_WINDOW));
  }

  // Window copy, at start and once a second (never from render): reads the published doc and heartbeat. The doc is parsed only when its revision
  // (`rev`, a doc without one is compared by text) changed. At the first read it keeps the seen list and the cleared keys as they were (the baseline of the tags)
  // and writes the new seen list; later it writes again when the doc changed, so the bell stays at zero. The tags (`this.marks`) stay for the life of this copy.
  watchRefresh(cx) {
    const raw = guard(() => shared("pi-foreman.watch"), null);
    const doc = isObjLike(raw) && raw.v === 1 ? raw : null;
    this.clockDoc = guard(() => shared("pi-foreman.watch-clock"), null);
    const rev = Number.isFinite(raw?.rev) ? raw.rev : null;
    const text = rev === null ? JSON.stringify(doc) : null;
    if (this.held && rev === this.docRev && text === this.docText) return;
    this.docRev = rev;
    this.docText = text;
    const seen = this.readSeen();
    this.held ??= { seen: seen?.entries ?? null, cleared: new Set(), written: false };
    this.watchDoc = doc;
    this.watchEnt = doc ? watchEntries(doc) : [];
    for (const k of listOfStr(doc?.cleared)) this.held.cleared.add(k);
    if (doc) {
      // Written when it is the first one, when what is shown differs from the list, when a source baseline is missing, or when a shown key is still cleared (so the sidebar can drop it).
      const cur = seen?.entries ?? {};
      const bases = watchBases(doc);
      const differs = this.watchEnt.some((e) => cur[e.key]?.red !== e.red || (cur[e.key]?.t ?? null) !== (e.t ?? null) || !cur[e.key]) || bases.some((k) => !cur[k]);
      const clearedShown = this.watchEnt.some((e) => this.held.cleared.has(e.key) && listOfStr(doc.cleared).includes(e.key));
      if (!this.held.written || differs || clearedShown) {
        this.held.written = true;
        const next = nextSeen(cur, this.watchEnt, Date.now(), doc.partial === true, bases);
        guard(() => setShared("pi-foreman.watch-seen", { v: 1, entries: next }));
        // The baseline of an issues source this copy set counts for issues that arrive while it is open.
        for (const k of bases) if (!this.held.seen?.[k]) this.held.seen = { ...(this.held.seen ?? {}), [k]: next[k] };
      }
    }
    this.marks = watchMarks(this.watchEnt, this.held.seen, this.held.cleared);
    this.dots = new Set(this.marks.keys());
    cx?.notify?.();
  }

  // One `hc get` per agent terminal per interval; a failure leaves no records.
  pollRecords(cx, now) {
    // Only pi terminals (listing field `app`) can have pi-subagents records.
    const paned = guard(() => agents().filter((a) => a?.app === "pi" && termId(a.address)).map((a) => a.address), []);
    const list = [...new Set([...paned, ...this.childPi, ...(this.remoteTargets ?? [])])];
    for (const addr of this.recs.keys()) if (!list.includes(addr)) this.recs.delete(addr);
    for (const addr of list) {
      const rec = this.recs.get(addr);
      const cut = addr.indexOf("/");
      const machine = cut > 0 ? addr.slice(0, cut) : null;
      const bk = `hc:${addr}`;
      if (this.busy.has(bk) || this.capped(bk, machine) || (rec && now - rec.tried < (machine ? REMOTE_MS : LOCAL_MS))) continue;
      const token = this.claim(bk, now);
      cx.spawn(async (cx) => {
        let recs = [];
        let attach = "";
        let good = false;
        let undo = null;
        let execDone = Promise.resolve();
        const handle = {};
        const timeout = machine ? T_HC_REMOTE : T_HC_LOCAL;
        try {
          // The watchdog (the exec's timeout and 5 s) counts from the exec start; a read it gives up counts as failed.
          let started;
          const startedP = new Promise((r) => { started = r; });
          const p = this.execT(radarBinary(this.hcProp, machine, "hc"), ["get", addr.slice(cut + 1), "--json"], { on: machine }, timeout, started, P_HC, handle);
          execDone = p.then(() => {}, () => {});
          const r = await Promise.race([p, startedP.then(() => cx.sleep(timeout + 5000)).then(() => ({ code: -1, stdout: "", watchdog: true }))]);
          if (r.watchdog) undo = this.giveUp(bk, token, machine, handle);
          else if (r.code === 0 && hcAnswerOk(r.stdout)) { recs = parseRecords(r.stdout); attach = parseAttachTarget(r.stdout); good = true; }
        } catch { /* no hc here: no records */ }
        // A failed read (exec error, non-zero exit, watchdog, garbled stdout) keeps the last good records of the terminal, on this computer and
        // a remote one, marked stale (`stale: true`); a valid answer with no records clears them.
        const prev = this.recs.get(addr);
        const keep = !good && prev ? { recs: prev.recs, attach: prev.attach, stale: true } : null;
        if (undo) execDone.then(undo); else this.free(bk, token);
        if (this.childPi.has(addr) || this.remoteTargets?.has(addr) || guard(() => agents().some((a) => sameTerminal(a?.address, addr)), false)) {
          const before = this.recs.get(addr);
          this.recs.set(addr, keep ? { ...keep, tried: Date.now() } : { recs, attach, tried: Date.now() });
          if (!keep && (recsKey(before?.recs) !== recsKey(recs) || (before?.attach ?? "") !== attach)) cx.notify();
        }
      });
    }
  }

  track(list, now) { this.changed = trackAgents(this.changed, list, now); }

  // Work off the last render's joins, but use the current names and radar health before renaming.
  syncPaneLabels() {
    if (this.view !== "sidebar" || this.sample || !this.labelSnapshot) return;
    const { names, radar } = this.labelSnapshot;
    const good = (pane) => {
      const key = pane.includes("/") ? pane.split("/")[0] : "local";
      const rec = this.radar.get(key);
      const rendered = radar.get(key);
      return rec?.ok && !rec.misses && rendered?.ok && this.recKeys(rec).sessions === this.recKeys(rendered).sessions;
    };
    const prev = this.paneOwners ?? {};
    const { calls, owners } = paneRenames(panes(), names, good, prev);
    for (const args of calls) if (!guard(() => { run("pane.rename", args); return true; }, false)) {
      if (prev[args.pane]) owners[args.pane] = prev[args.pane]; else delete owners[args.pane];
    }
    if (JSON.stringify(owners) !== JSON.stringify(prev)) {
      this.paneOwners = owners;
      guard(() => globalThis.localStorage.setItem(PANE_LABELS, JSON.stringify(owners)));
    }
  }

  // A click on a remote session card: focus the local `hc attach` terminal of it, else start one (`hc run`, removed once it exits).
  openRemote(node, cx) {
    const plan = guard(() => remoteClick(node, this.terms, (a) => this.recs.get(a)?.attach ?? ""), null);
    if (!plan) return;
    if (plan.kind === "focus") {
      const pane = guard(() => agents().find((a) => sameTerminal(a?.address, plan.address))?.pane, undefined);
      run(pane === undefined ? "terminal.peek" : "pane.focus", pane === undefined ? { terminal: plan.address } : { pane });
      return;
    }
    const hc = radarBinary(this.hcProp, null, "hc");
    cx.spawn(async () => {
      try {
        await this.execT(hc, ["run", "--json", "--bg", "--no-notify", "--rm", "--name", plan.name, "--", hc, "attach", plan.target], {}, T_ATTACH);
      } catch (e) { guard(() => notify({ title: "Could not open the remote session", body: why(e), level: "error" })); }
    });
  }

  // The Restart action of an ended child row radar flagged `restartable`: `foreman session restart <child id>` (a new kept terminal; no
  // tab or pane is closed). The card joins the new terminal by its address once the registry holds it.
  restartChild(child, cx) {
    const bin = radarBinary(this.foremanProp, null);
    cx.spawn(async () => {
      try {
        const r = await this.execT(bin, ["session", "restart", child], {}, T_RESTART);
        if (r && typeof r.code === "number" && r.code !== 0) guard(() => notify({ title: "Could not restart the session", body: String(r.stderr || r.stdout || "").trim().split("\n")[0].slice(0, 200) || `exit ${r.code}`, level: "error" }));
      } catch (e) { guard(() => notify({ title: "Could not restart the session", body: why(e), level: "error" })); }
    });
  }

  // The button of a waiting package update: `foreman update-check --hand-over` writes the brief and prints how to start Pi; on macOS and Linux that
  // argv then runs in a kept terminal of its own, elsewhere the notice shows the command to run by hand. One start at a time.
  handToAgent(name, cx) {
    if (checking() || this.sample || this.handing) return;
    this.handing = name;
    cx.notify();
    const launches = ["macos", "linux"].includes(guard(() => window().platform, ""));
    const fail = (body) => guard(() => notify({ title: `Could not start the update of ${name}`, body, level: "error" }));
    cx.spawn(async (cx) => {
      try {
        const r = await this.execForeman(null, ["update-check", "--packages", "--hand-over", name, ...(launches ? ["--json"] : [])], {}, T_HAND_OVER);
        if (!launches) {
          if (r?.code === 0 && r.stdout) guard(() => notify({ title: `Update ${name}: run this in a terminal`, body: String(r.stdout).trim(), level: "info" }));
          else fail(handOverRefusal(r));
          return;
        }
        const args = r?.code === 0 ? handOverRun(r.stdout) : null;
        if (!args) { fail(handOverRefusal(r)); return; }
        const bad = openFailure(await this.execT(radarBinary(this.hcProp, null, "hc"), args, {}, T_START));
        if (bad) fail(bad);
      } catch (e) { fail(why(e)); } finally {
        this.handing = null;
        cx.notify();
      }
    });
  }

  // The package updates under the title: a muted line each, under the machine's name when more than this computer has some.
  updateLines(t) {
    return updateGroups(this.radar).flatMap((g) => [
      ...(g.title ? [div().id(`updates:${g.key}`).flex_none().px(14).text_size(10).text_color(t.dim).child(g.title)] : []),
      ...g.entries.map((u, i) => (u.interrupted ? this.interruptedLine(t, u, `update:${g.key}:${i}`) : this.updateLine(t, u, `update:${g.key}:${i}`))),
    ]);
  }

  updateLine(t, u, id) {
    const text = `Update: ${updateText(u)}`;
    const starting = this.handing === u.name;
    return h_flex().id(id).flex_none().h(18).px(14).gap(6).items_center().text_size(10.5).text_color(t.muted)
      .child(div().id(`${id}:text`).flex_1().min_w(0).truncate().tooltip(text).child(text))
      .when(u.handOver, (el) => el.child(div().id(`hand-over:${u.name}`).flex_none().cursor_pointer().text_color(this.handing ? t.dim : t.working).child(starting ? "Starting …" : "Hand to agent")
        .on_click((_e, cx) => { cx.stop_propagation?.(); this.handToAgent(u.name, cx); })));
  }

  // The undo line wraps: it is there to be read and typed as a whole.
  interruptedLine(t, u, id) {
    return v_flex().id(id).flex_none().px(14).pb(2).text_size(10.5).text_color(t.muted)
      .child(div().child(`update of ${u.name} stopped halfway`))
      .when(u.undoLine !== "", (el) => el.child(div().w_full().text_color(t.dim).child(`Close Pi and run: ${u.undoLine}`)));
  }

  openUrl(url, cx) {
    if (!isSafeHttpsUrl(url)) return;
    const p = guard(() => window().platform, "");
    const argv = openerArgv(p === "macos" ? "darwin" : p === "windows" ? "win32" : "linux", url);
    const fail = (body) => guard(() => notify({ title: "Could not open the link", body, level: "error" }));
    if (!argv) { fail("no opener for this platform"); return; }
    cx.spawn(async () => {
      try {
        const r = await this.execT(argv[0], argv.slice(1), {}, T_OPEN);
        const bad = openFailure(r);
        if (bad) fail(bad);
      } catch (e) { fail(openFailure(e) || "the opener could not run"); }
    });
  }

  // A PR is a line: the number in a badge (its colour is the state), the conflict mark, the title. A click opens its page when radar gave a URL (or a repository URL to
  // derive it from). Resting on the line opens the hover card; the tooltip names the state in words. `line` is {title, form}: the title and the form (`session` labels `PR #n`, `list` labels `#n`).
  prChip(t, pr, href, key, line = {}) {
    return this.prGuard(() => this.prChipRaw(t, pr, href, key, line), h_flex().flex_none().px(6).text_size(10.5).text_color(t.muted).child(`⎇ #${pr?.number ?? "?"}`));
  }

  prChipRaw(t, pr, href, key, line) {
    const st = prDotState(pr);
    const label = `${line.form === "session" ? "PR " : ""}#${pr.number}`;
    // Badge, the conflict mark only when the PR conflicts, the title right after: no width cell, so no column of titles.
    const first = h_flex().w_full().h(18).px(4).gap(4).items_center().rounded(4).text_size(10.5).font_medium()
      .text_color(t.muted)
      .child(h_flex().flex_none().items_center().child(prBadge(t, st, label)))
      .when(st.conflict, (el) => el.child(h_flex().flex_none().items_center().child(conflictMark(t))))
      .when(Boolean(line.title), (el) => el.child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.foreground).child(line.title)))
      .when(Boolean(prGateText(pr)), (el) => el.child(div().flex_none().text_color(pr.gate.state === "failed" ? t.blocked : t.dim).child(prGateText(pr))))
      .when(Boolean(line.tail), (el) => el.child(div().flex_none().max_w(120).truncate().text_size(10).text_color(t.dim).child(line.tail)))
      .when(Boolean(line.machine), (el) => el.child(machineTag(t, line.machine)));
    // A tagged line (`line.mark`: {tag, why}) is a column: the line above and the tag line under it, the dot absolute left of the badge.
    const chip = line.mark ? v_flex().w_full().flex_none().relative().child(newDot(t, line.mark.tag, -7, 6)).child(first).child(markLine(t, line.mark, 4)) : first;
    const id = `pr-${key}-${pr.number}`;
    // The pointer on the line tells where it is: the card goes below it, above it near the bottom, else beside it (never over it).
    const onMove = (e, cx) => guard(() => {
      // The size is the one render stored (this.vp); a live read from the handler refreshes it after a resize when the host allows it.
      const b = e?.bounds, pos = e?.position, loc = e?.local_position, vp = guard(() => globalThis.window?.viewport_size?.(), null) ?? this.vp;
      // The pointer rests on this line: its card is built by the render that follows (the line id is stable across data changes).
      let redraw = this.hotCard !== id;
      this.hotCard = id;
      if (b && pos && loc && vp) {
        const { anchor, maxH } = placeCardBox({ x: pos.x - loc.x, y: pos.y - loc.y, w: b.width, h: b.height }, { w: vp.width, h: vp.height }, { w: 300, h: prCardHeight(prCard(pr)) });
        this.cardAnchor ??= new Map();
        this.cardMaxH ??= new Map();
        if (this.cardAnchor.get(id) !== anchor || this.cardMaxH.get(id) !== maxH) { this.cardAnchor.set(id, anchor); this.cardMaxH.set(id, maxH); redraw = true; }
      }
      if (redraw) cx.notify?.();
    }, undefined);
    const trigger = chip.id(id).tooltip(prTooltip(pr)).on_mouse_move(onMove)
      .when(this.view === "watch", (el) => noDrag(el))
      .when(Boolean(href), (el) => el.cursor_pointer()
        .hover((x) => x.bg(t.hover))
        .on_click((_e, cx) => { cx.stop_propagation?.(); this.press(id, cx); this.openUrl(href, cx); }))
      .when(!href, (el) => el.on_click((_e, cx) => {
        cx.stop_propagation?.();
        guard(() => notify({ title: "No link for this pull request", body: `#${pr.number} has no page address yet.`, level: "info" }));
      }));
    this.seenChips?.add(id);
    // The id carries a short key of the card's content (prCardKey): a card is not reused when its content changed.
    // Only the hot line builds its card (cardView is about 15 elements, each one host call); the others hold an empty element.
    return HoverCard.new(`card-${key}-${pr.number}-${hashOf(prCardKey(pr))}`).open_delay(300).close_delay(200)
      .anchor(this.cardAnchor?.get(id) ?? "top_center")
      .trigger(trigger).content(this.hotCard === id ? (this.prGuard(() => this.cardView(t, prCard(pr), this.cardMaxH?.get(id)), null) ?? div()) : div());
  }

  // The hover card of a PR: title, description excerpt, conflict line, the jobs grouped failed / running / passed.
  // `maxH` bounds the card to the room on its side of the chip; what does not fit is clipped (gpui-kit style.rs:95 max_h, gpui `overflow_hidden`).
  cardView(t, c, maxH = 0) {
    const color = tones(t);
    const tone = { failed: color.red, running: color.amber, waiting: color.amber, passed: color.green, gate: color.amber, ignored: t.dim }; // Gate: amber, Not counted: grey
    const shell = v_flex().w(300).p(10).gap(7).bg(t.popover).border(1).border_color(t.border).rounded(8)
      .text_size(11).text_color(t.muted)
      .when(maxH > 0, (el) => el.max_h(maxH).overflow_hidden());
    const title = div().text_size(12).font_semibold().text_color(t.foreground).child(c.title);
    const excerpt = div().text_color(t.muted).child(c.excerpt);
    const conflict = h_flex().gap(5).items_center().text_color(t.blocked).child(conflictMark(t)).child(c.conflict);
    const jobs = v_flex().gap(5)
      .children(c.groups.map((g) => v_flex().gap(2)
        .child(h_flex().gap(5).items_center().font_semibold().text_color(tone[g.key])
          .child(div().flex_none().size(6).rounded(3).bg(tone[g.key])).child(`${g.label} (${g.count})`))
        .children(g.names.map((n) => div().pl(11).truncate().child(n)))
        .when(g.more > 0, (el) => el.child(div().pl(11).text_color(t.dim).child(`+${g.more} more`)))))
      .when(Boolean(c.status), (el) => el.child(div().text_color(t.foreground).child(c.status)))
      .when(Boolean(c.note), (el) => el.child(div().text_color(t.dim).child(c.note)))
      .when(c.groups.length === 0 && !c.status && !c.note, (el) => el.child(div().text_color(t.dim).child("no job data")));
    const state = div().text_color(c.gate?.tone === "red" ? color.red : t.foreground).child(c.state); // a failed gate colours the line red
    return shell.child(title).child(state).when(Boolean(c.excerpt), (el) => el.child(excerpt))
      .when(Boolean(c.conflict), (el) => el.child(conflict)).child(jobs);
  }

  // Session PRs with the title, description and job names of their twin in radar's open-PRs list.
  enrich(prs) {
    return this.prGuard(() => enrichPrs(prs, this.feed), prs);
  }

  // The PRs of a session row: one line each (number badge, conflict mark, title), in sorted order, indented like the row's sub-rows. Hover and click are the line's.
  prLines(t, item, below, ind) {
    const lines = this.enrich(below);
    return v_flex().flex_none().pl(ind + 20).pr(8).gap(1)
      .children(lines.map((p) => this.prChip(t, p, prUrl(item.node, p), item.id, { title: p.title ?? "", form: "session" })));
  }

  // The one tree below a paned agent: its own agents (radar runs, hc records), its child sessions (radar children and joined
  // pane-less hc terminals) and theirs, all through sessionTree. `f` is the joined radar node or null; `live` the
  // hc child items of the agent.
  agentItems(f, hcStatus, recs, skip, live, skipKeys, recsOf = null, remoteOf = null) {
    if (!f) return { root: null, items: bareChildren(recs, live) };
    const root = sessionTree(f, { hcStatus, recs, recsOf, remoteOf, skip, skipKeys, extra: live });
    return { root, items: root ? root.children : [] };
  }

  // The fold slot of a row with children: an svg chevron. A caller whose own row takes the click passes `state` ({folded}): the chevron
  // then only shows that state. Without it the slot toggles `this.folded` on its own click.
  foldSlot(t, id, kids, state = null) {
    const folded = state ? state.folded : this.folded.has(id);
    return h_flex().flex_none().size(16).items_center().justify_center().rounded(4)
      .when(kids && !state, (el) => el.id(`fold:${id}`).cursor_pointer().hover((x) => x.bg(t.hover))
        .on_click((_e, cx) => { cx.stop_propagation?.(); if (this.folded.has(id)) this.folded.delete(id); else this.folded.add(id); cx.notify(); }))
      .when(kids, (el) => el.child(svg(folded ? CHEVRON.closed : CHEVRON.open).size(11).text_color(t.dim)));
  }

  // The children of a row in their container, every child wrapped with its drawn connector cells.
  childBody(t, items, ml) {
    return v_flex().flex_none().ml(ml + 2).children(items.map((c, i) => this.link(t, c, i === items.length - 1)));
  }

  // A child with its connector column. The head cell is as tall as the row (tee: line through plus the stub to the icon;
  // elbow: line to the middle, rounded corner, stub); below it, the pass cell carries the line past the child's own extras and
  // descendants when later siblings follow. Drawn with divs: the lines stay 1px and meet the next row, no stretched svg.
  link(t, item, last, carded = false) {
    const h = item.type === "session" ? 26 + CARD : 20; // a session's row sits in its card: CARD of margin, border and padding above it
    const mid = item.type === "session" ? CARD + 13 : 10;
    const ink = t.dim + "66";
    const head = div().id(`conn:${last ? "elbow" : "tee"}:${item.id}`).relative().flex_none().w(LINE).h(h)
      .when(!last, (el) => el.child(div().absolute().top(0).left(6).w(1).h(h).bg(ink)).child(div().absolute().top(mid).left(7).w(LINE - 7).h(1).bg(ink)))
      .when(last, (el) => el.child(div().absolute().top(0).left(6).w(LINE - 6).h(mid + 1).border_l(1).border_b(1).border_color(ink).rounded_bl(4)));
    const pass = div().id(`conn:pass:${item.id}`).relative().flex_1().w(LINE)
      .child(div().absolute().top(0).bottom(0).left(6).w(1).bg(ink));
    const column = v_flex().flex_none().w(LINE).self_stretch().child(head).when(!last, (el) => el.child(pass));
    return h_flex().flex_none().items_stretch().child(column).child(this.node(t, item, 0, carded).flex_1().min_w(0));
  }

  // Under a session row of a card with a show dir: a fixed second line (22 px): left the first PR row (the further PR rows stay below as sub-lines), else the
  // status or waits text, else the newest page ("Plan · title · new" or "· 3d"), else "no pages yet"; right the page group. A card without a show dir keeps the
  // PR rows and the status line as before. `x` is the left of the connector line when children follow (see rail): every extras row then carries it, so the line
  // runs unbroken from the row's chevron through these rows to the first child. `own`: the agent row that carries the root's extras (its terminal owns the clicks).
  extras(t, item, ind, x = null, own = null) {
    if (item.type !== "session") return [];
    const detail = detailLine(item.node, item.recs);
    const line = statusLine(detail);
    const blocked = detail.blocked;
    const ref = this.sessionRef(item, own);
    const grp = ref ? this.pageGroup(t, item, ref) : null;
    const below = splitPrs(item.prs ?? []).below;
    const prOn2 = grp !== null && below.length > 0;
    const statusOn2 = grp !== null && !prOn2 && line.text !== "";
    const prSlot = (list) => (list.length ? this.prGuard(() => this.prLines(t, item, list, ind), div()) : null);
    const prRows = [prSlot(prOn2 ? below.slice(1) : below)].filter((r) => r !== null);
    const statusEl = () => (detail.waits ? this.waitsRow(t, item, detail.waits, ind) : div().truncate().pl(ind + 20).text_size(line.icon ? 10 : 11.5).text_color(blocked ? t.blocked : t.dim).child(line.icon ? `${line.icon} ${line.text}` : line.text));
    const infoEl = () => {
      const pages = this.pagesOf(ref.mk, ref.dir);
      const info = pageInfo(pages[0] ?? null, seenOfDir(this.seenObj(), ref.machine, ref.dir), Date.now());
      if (!pages[0]) return div().truncate().pl(ind + 20).text_size(11.5).text_color(t.dim).child(info.text);
      if (!info.fresh && pages[0].at) this.clock(`page:${item.id}`, (n) => pageInfo(pages[0], seenOfDir(this.seenObj(), ref.machine, ref.dir), n).text, Date.now());
      return h_flex().id(`pginfo:${item.id}`).min_w(0).overflow_hidden().items_center().gap(4).ml(ind + 14).pl(6).pr(6).h(18).rounded(4).text_size(11.5).text_color(t.dim)
        .cursor_pointer().hover((el) => el.bg(t.hover).text_color(t.foreground)).tooltip("Open this page")
        .on_click((_e, cx) => { cx.stop_propagation?.(); this.openFrom(ref, pages[0], cx); })
        .child(div().min_w(0).truncate().child(info.fresh ? `${info.head} ·` : info.text))
        .when(info.fresh, (el) => el.child(div().flex_none().font_semibold().text_color(t.accent).child("new")));
    };
    const line2 = grp === null ? [] : [h_flex().id(`l2:${item.id}`).flex_none().h(22).pr(8).items_center()
      .child(div().flex_1().min_w(0).overflow_hidden().child(prOn2 ? (prSlot(below.slice(0, 1)) ?? div()) : statusOn2 ? statusEl() : infoEl()))
      .child(grp)];
    const rows = [
      ...line2,
      ...prRows,
      ...(line.text && !statusOn2 ? [detail.waits ? this.waitsRow(t, item, detail.waits, ind) : h_flex().pl(ind + 20).pr(8).h(line.icon ? 16 : 20).flex_none().items_center().gap(6)
        .child(div().flex_1().min_w(0).truncate().text_size(line.icon ? 10 : 11.5).text_color(blocked ? t.blocked : t.dim).child(line.icon ? `${line.icon} ${line.text}` : line.text))] : []),
    ];
    return x === null ? rows : rows.map((r, i) => div().relative().flex_none().child(r).child(this.rail(t, `${item.id}/x${i}`, x)));
  }

  // What a click on a page of this session needs: the machine key and name (null: this computer), the show dir, a label and the terminal that owns the click
  // (the agent row's, else the card's own); null for a card without a show dir.
  sessionRef(item, own) {
    const dir = item.node?.show?.dir;
    if (typeof dir !== "string" || !dir) return null;
    const mk = this.machineOf?.get(item.node) ?? "local";
    const address = termId((own ?? item).address);
    const remoteMachine = item.node.machine || (mk === "local" ? null : mk);
    const target = { address, pane: (own ?? item).pane ?? null, tab: own?.tab ?? null, remote: remoteMachine !== null,
      ...(remoteMachine ? { machine: remoteMachine, hcTerminal: termId(item.node.hcTerminal) ?? address, attach: termId(item.node.attach) } : {}) };
    return { mk, machine: mk === "local" ? null : mk, dir, label: String(item.node?.title ?? item.node?.name ?? "session"), address, target };
  }

  // The clicked session, not its tab's browser owner, identifies the request.
  openFrom(ref, page, cx) {
    this.openPage({ ...page, machine: ref.machine, dir: ref.dir, session: ref.label, target: { ...ref.target, address: termId(ref.target?.address ?? ref.address) } }, cx);
  }

  // The rows the pointer rests on (its card or its agent box; a card and the agent box inside it can both be hovered): the page group shows on them and on the shown
  // session; other rows keep the info text only. A set, not one id: with one id two hovered regions overwrite each other, and a host that fires both handlers again
  // after every re-render would flip them forever (each flip a notify, each notify a render). A handler notifies only when its own row's state changes.
  hoverFn(id) {
    return (hovered, cx) => {
      this.hovering ??= new Set();
      if (hovered === this.hovering.has(id)) return;
      if (hovered) this.hovering.add(id); else this.hovering.delete(id);
      cx?.notify?.();
    };
  }

  // The sessions under `items` (item trees, children followed) with unread pages: [{machine, dir, label, address, n}], one per show dir.
  unreadSessions(items) {
    const seen = this.seenObj();
    const out = new Map();
    const visited = new Set(); // an item tree is a tree; a node reached twice (a shared child, a cycle through a parent link) is walked once
    const walk = (it) => {
      if (!it || visited.has(it)) return;
      visited.add(it);
      const ref = it.type === "session" ? this.sessionRef(it) : null;
      if (ref && !out.has(`${ref.mk}|${ref.dir}`)) {
        const n = unreadPages(this.pagesOf(ref.mk, ref.dir), seenOfDir(seen, ref.machine, ref.dir)).length;
        out.set(`${ref.mk}|${ref.dir}`, { ...ref, n });
      }
      for (const c of it.children ?? []) walk(c);
    };
    for (const it of items) walk(it);
    return [...out.values()].filter((e) => e.n > 0);
  }

  // The page group on line 2, right: one bordered chip of three buttons split by 1 px dividers: the plan (accent icon, a dot while unread), the newest note
  // (icon and the note count), the list window. A button with nothing behind it is dimmed to 0.55 and not clickable, with a "No plan/note/pages yet" tooltip.
  // Shown on the hovered row and on the shown session; other rows draw it invisible at the same width so line 2 never jumps. Every element is built here, once.
  pageGroup(t, item, ref) {
    const pages = this.pagesOf(ref.mk, ref.dir);
    const g = groupOf(pages, seenOfDir(this.seenObj(), ref.machine, ref.dir));
    const icon = (name) => `mods/workspace-chrome/${name}.svg`;
    const visible = this.hovering?.has(item.id) === true || sameTerminal(item.address, this.shown) || sameTerminal(ref.address, this.shown);
    const seg = (id, path, on, fn, tip, color, ...more) => h_flex().id(`${id}:${item.id}`).flex_none().h_full().px(6).gap(3).items_center()
      .text_color(on ? t.muted : t.dim)
      .when(!on, (el) => el.opacity(0.55).tooltip(tip))
      .when(on, (el) => el.cursor_pointer().hover((e) => e.bg(t.hover).text_color(t.foreground)).tooltip(tip).on_click((_e, cx) => { cx.stop_propagation?.(); fn(cx); }))
      .child(svg(path).flex_none().size(12).when(on && color, (el) => el.text_color(color)))
      .children(more);
    const divider = (k) => div().id(`${k}:${item.id}`).flex_none().w(1).h_full().bg(t.border);
    return h_flex().id(`pg:${item.id}`).flex_none().h(20).ml(3).rounded(5).border(1).border_color(t.border).bg(t.raised).overflow_hidden().items_center()
      .when(!visible, (el) => el.opacity(0))
      .child(seg("pg-plan", icon("file-text"), g.plan !== null, (cx) => this.openFrom(ref, g.plan, cx), g.plan ? `Plan: ${g.plan.title || g.plan.id}${g.planUnseen ? " (new)" : ""}` : "No plan yet", t.accent,
        ...(g.planUnseen ? [div().flex_none().size(5).rounded(3).bg(t.accent)] : [])))
      .child(divider("pg-d1"))
      .child(seg("pg-note", icon("square-pen"), g.note !== null, (cx) => this.openFrom(ref, g.note, cx), g.note ? `Note: ${g.note.title || g.note.id}` : "No note yet", null,
        ...(g.notes > 0 ? [div().flex_none().text_size(11).text_color(t.dim).child(String(g.notes))] : [])))
      .child(divider("pg-d2"))
      .child(seg("pg-list", icon("files"), g.list, () => this.openList([ref], ref.label, false, `pi-foreman.pages:${ref.mk}|${ref.dir}`), g.list ? "All pages" : "No pages yet", null));
  }

  close() {
    if (checking()) return;
    if (this.view === "child-page-bar") guard(() => this.floats.close(this.given, this.closeByButton));
    else guard(() => this._floats?.closeCaller());
  }

  renderChildBar() {
    const t = theme();
    return h_flex().id("child-page-bar").size_full().px(10).gap(8).items_center().bg(t.chrome).text_color(t.foreground)
      .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().child(this.given.title || "Child session"))
      .child(noDrag(div().id("child-page-close").size(22).flex_none().items_center().justify_center().rounded(4).cursor_pointer().tooltip("Close window")
        .hover((el) => el.bg(t.hover)).on_click(() => { this.closeByButton = true; guard(() => closeOverlay(this.overlayId)); }).child("×")));
  }

  // The list shows the sidebar's snapshot. A row click resolves its own session and owner against live placements without using keyboard focus.
  renderPages() {
    const t = theme();
    const pages = Array.isArray(this.given.pages) ? this.given.pages.filter((p) => isObjLike(p) && typeof p.dir === "string") : [];
    const unreadMode = this.given.unread === true;
    const seen = this.seenObj();
    return v_flex().id("pages-win").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      .child(h_flex().h(40).flex_none().px(12).gap(6).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().font_semibold().child(`${unreadMode ? "New pages" : "Pages"}: ${this.given.label ?? ""}`))
        .child(noDrag(div().id("pages-close").flex_none().w(22).h(22).items_center().justify_center().rounded(4).cursor_pointer().text_color(t.muted)
          .hover((el) => el.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => { guard(() => closeOverlay(this.overlayId)); cx?.notify?.(); }).child("×"))))
      .child(div().id("pages-body").flex_1().min_h(0).overflow_y_scrollbar().p(8).children(pages.length ? pages.map((p, i) => {
        const un = pageUnseen(p, seenOfDir(seen, p.machine ?? null, p.dir));
        return noDrag(h_flex().id(`pw-${i}-${p.id}`).w_full().flex_none().gap(8).px(8).py(6).items_center().rounded(6).cursor_pointer().hover((el) => el.bg(t.hover))
          .on_click((_e, cx) => { cx.stop_propagation?.(); this.openPage(p, cx); })
          .child(div().flex_none().w(10).text_color(t.accent).child(un ? "●" : ""))
          .child(div().flex_1().min_w(0).truncate().child(unreadMode && p.session ? `${p.session} · ${p.title || p.id}` : (p.title || p.id)))
          .child(div().flex_none().text_size(10).text_color(t.muted).child(chipText(p))));
      }) : [div().p(8).text_color(t.dim).child(unreadMode ? "No new pages" : "No pages")]));
  }

  // The wait row of a session with several waits: a count pill, `next: <note>` (cut with an ellipsis), the time left as its own dim right-aligned
  // element and a chevron. It is a hover card: resting on the row lists every wait (waitsCard). Pointer cursor and the hover fill tell it is live.
  waitsRow(t, item, w, ind) {
    const id = `waits:${item.id}`;
    const row = h_flex().id(id).flex_none().h(20).ml(ind + 14).mr(6).px(6).gap(6).items_center().rounded(4).cursor_pointer().text_size(10.5)
      .hover((el) => el.bg(t.hover))
      .child(div().flex_none().px(6).h(14).items_center().rounded(7).bg(t.hover).text_size(10).font_medium().text_color(t.foreground).child(w.pill))
      .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`next: ${w.note}`))
      .when(Boolean(w.left), (el) => el.child(h_flex().flex_none().justify_end().text_color(t.dim).child(`in ${w.left}`)))
      .child(svg(CHEVRON.closed).flex_none().size(10).text_color(t.dim));
    return HoverCard.new(`waits-card-${item.id}`).open_delay(200).close_delay(200).anchor("top_left")
      .trigger(row).content(this.waitsCard(t, id, w));
  }

  // The popover of the wait row: a header (`N waits`) and a grid row per wait: kind icon, the note (ellipsis, full text as its tooltip) and the time
  // right-aligned. The soonest is in the accent colour, a wait without an end is dim. Same shell as the PR card (popover colour, border, rounded, shadow).
  waitsCard(t, id, w) {
    return v_flex().w(300).p(10).gap(4).bg(t.popover).border(1).border_color(t.border).rounded(8).shadow_md().text_size(11).text_color(t.muted)
      .child(div().text_size(12).font_semibold().text_color(t.foreground).child(w.pill))
      .children(w.items.map((x, i) => {
        const ink = x.soonest ? t.accent : x.dim ? t.dim : t.foreground;
        return h_flex().gap(8).items_center().h(18).text_color(ink)
          .child(div().flex_none().w(14).text_size(11).child(x.icon))
          .child(div().id(`${id}:${i}`).flex_1().min_w(0).truncate().tooltip(x.note).child(x.note))
          .child(h_flex().flex_none().w(64).justify_end().when(x.soonest, (el) => el.font_semibold()).child(x.time));
      }));
  }

  // The vertical connector: a 1px line `x` from the left, from `top` to the bottom of its (relatively placed) parent.
  rail(t, id, x, top = 0) {
    return div().id(`rail:${id}`).absolute().top(top).bottom(0).left(x).w(1).bg(t.dim + "66");
  }

  // One tree row: fold slot (svg chevron), label, cost, PR chips, status glyph; folded, the glyph is the most urgent below.
  // `x` (left of the connector line) is set when the children below are shown: the line starts under the chevron.
  nodeRow(t, item, ind, x = null, carded = false) {
    const root = item.top === true;
    const kids = item.children.length > 0;
    const slot = this.foldSlot(t, item.id, kids);
    const session = item.type === "session";
    const rowH = session ? (root ? 22 : 26) : 20;
    const row = h_flex().id(`row:${item.id}`).flex_none().h(rowH).pl(ind).pr(8).gap(3).items_center()
      .text_size(session ? 12.5 : 11)
      .child(slot);
    if (item.type === "more") return row.child(div().flex_1().truncate().text_color(t.dim).child(item.label));
    if (!session) { // in a card the card's header row shows the state; an agent outside one (under the root) keeps its glyph
      return row.child(div().flex_none().text_size(11).child(AGENT_GLYPH))
        .child(div().flex_1().min_w(0).truncate().text_color(item.status === "blocked" ? t.blocked : t.muted).child(item.label))
        .when(!carded, (el) => el.child(statusGlyph(t, displayStatus(item, this.folded))));
    }
    const glyphRight = statusGlyph(t, displayStatus(item, this.folded));
    const active = sameTerminal(item.address, this.shown);
    const nameId = `name:${item.id}`;
    const nameOn = this.pressing(nameId);
    // A click anywhere on the row opens the session (the fold slot and the PR lines keep their own clicks); the name's own handler stops it there.
    const open = termId(item.address) ? (_e, cx) => { this.press(nameId, cx); return item.pane === undefined ? run("terminal.peek", { terminal: item.address }) : run("pane.focus", { pane: item.pane }); }
      : item.node?.machine && item.node?.hcTerminal ? (_e, cx) => { this.press(nameId, cx); this.openRemote(item.node, cx); } : null;
    const name = div().id(nameId).flex_1().min_w(0).truncate().text_color(nameOn ? t.working : item.dim ? t.dim : active ? t.foreground : root ? t.foreground : t.muted).child(nameOn ? `${stripPi(item.label)} …` : stripPi(item.label));
    return row
      .when(active && root, (el) => el.bg(t.raised).rounded(6)) // a card carries the selection itself (see node)
      .when(open !== null, (el) => el.cursor_pointer().on_click(open))
      .child(open !== null ? name.cursor_pointer().on_click((e, cx) => { cx.stop_propagation?.(); return open(e, cx); }) : name)
      .when(Boolean(item.elsewhere), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(item.elsewhere)))
      .when(Boolean(item.restart), (el) => el.child(div().id(`restart:${item.id}`).flex_none().cursor_pointer().text_size(10.5).text_color(t.working).child(this.pressing(`restart:${item.id}`) ? "Restart …" : "Restart")
        .on_click((_e, cx) => { cx.stop_propagation?.(); this.press(`restart:${item.id}`, cx); this.restartChild(item.restart, cx); })))
      .when(Boolean(item.tier), (el) => el.child(div().text_size(10.5).text_color(t.dim).child(item.tier)))
      .when(Boolean(item.costText), (el) => el.child(div().mr(3).text_size(11).text_color(root ? t.muted : t.dim).child(item.costText)))
      .when(root && item.sessions > 1, (el) => el.child(div().text_size(10.5).text_color(t.dim).child(`${item.sessions} sessions`)))
      .child(glyphRight)
      .when(x !== null, (el) => el.relative().child(this.rail(t, `${item.id}/row`, x, Math.floor((rowH + 16) / 2))));
  }

  // A tree node: a session is a small bordered card holding its row, extras and its own agent rows (connector inside the card);
  // its child sessions follow the card in a Collapsible, outside: a card inside a card would cost the nested rows another inset
  // of width per level in a narrow sidebar. With child sessions shown, the connector runs on through the card's bottom border
  // via a stub below it, and their connector column sits CARD further right to stay on the chevron's line.
  node(t, item, ind, carded = false) {
    const kids = item.children.length > 0;
    const open = kids && !this.folded.has(item.id);
    const x = open ? ind + 8 : null;
    const node = Collapsible.new().flex().flex_col().flex_none().open(open);
    if (item.type !== "session") return node.child(this.nodeRow(t, item, ind, null, carded)).when(kids, (el) => el.content(this.childBody(t, item.children, ind)));
    const agents = item.children.filter((c) => c.type !== "session");
    const sessions = item.children.filter((c) => c.type === "session");
    const after = open && sessions.length > 0; // the line leaves the card at the bottom
    const active = sameTerminal(item.address, this.shown);
    const card = v_flex().id(`card:${item.id}`).flex_none().mx(4).mt(2).mb(after ? 0 : 2).pt(2).pb(after ? 0 : 2).rounded(6).border(1).border_color(active ? t.working : t.border)
      .when(active, (el) => el.bg(t.raised))
      .on_hover(this.hoverFn(item.id))
      .child(this.nodeRow(t, item, ind, x)).children(this.extras(t, item, ind, x))
      .when(open && agents.length > 0, (el) => el.child(v_flex().flex_none().ml(ind + 2).children(agents.map((c, i) => this.link(t, c, !after && i === agents.length - 1, true)))));
    return node.child(card)
      // top -1: the stub overlaps the card's 1px bottom border, so the line has no gap there
      .when(after, (el) => el.child(div().relative().flex_none().h(2).child(this.rail(t, `${item.id}/gap`, x + CARD, -1))))
      .when(sessions.length > 0, (el) => el.content(this.childBody(t, sessions, ind + CARD)));
  }

  // One agent of the list: name, machine tag, time in this status, status.
  agentLine(t, a, now, status, items = [], root = null, drawn = items) {
    const kids = drawn.length > 0;
    const fid = `agent:${a.address}`;
    const host = a.address.includes("/") ? a.address.slice(0, a.address.indexOf("/")) : "";
    const since = this.changed[a.address]?.at;
    const quiet = a.status === "idle" && !a.focused;
    const name = stripPi(agentLabel(a, this.clashes)) || a.program?.name || a.address;
    const focusPane = (_e, cx) => { this.press(fid, cx); run("pane.focus", { pane: a.pane }); };
    const row = h_flex().id(`agent:${a.address}`).flex_none().h(30).px(8).gap(5).items_center().rounded(8).cursor_pointer();
    const shownStatus = kids && this.folded.has(fid) ? urgentStatus([status, ...items.map((c) => c.urgent)]) : status;
    return row
      .when(kids && !this.folded.has(fid), (el) => el.relative().child(this.rail(t, `${fid}/row`, 16, 23)))
      .child(this.foldSlot(t, fid, kids))
      .when(a.focused === true || this.pressing(fid), (el) => el.bg(t.selected))
      .hover((el) => el.bg(t.hover))
      .on_click(focusPane)
      .child(div().flex_1().min_w(0).truncate().text_color(quiet ? t.muted : t.foreground).child(name))
      .when(Boolean(root?.tier), (el) => el.child(div().text_size(10.5).text_color(t.dim).child(root.tier)))
      .when(Boolean(root?.costText), (el) => el.child(div().text_size(11).text_color(t.muted).child(root.costText)))
      .when(root !== null && root.sessions > 1, (el) => el.child(div().text_size(10.5).text_color(t.dim).child(`${root.sessions} sessions`)))
      .when(host !== "", (el) => el.child(div().text_size(10).text_color(t.dim).child(host)))
      .when(Number.isFinite(since), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(this.clock(`since:${a.address}`, (n) => fmtSince(n - since), now))))
      .child(statusGlyph(t, shownStatus));
  }

  // An agent row with its tree: the children sit in a container under the row folded by the row's chevron.
  // A joined radar node is the agent's own row: its cost, tier, ask and PR lines sit on and under that row (no second session row).
  // `drawn`: the children to draw (the Needs-me filter prunes them); the row's status and counts come from all of `items`.
  agentBlock(t, a, now, status, items, root = null, drawn = items) {
    const kids = drawn.length > 0;
    // The block's row and its line 2 sit in one box that owns the root's hover, so a move between them is no leave (the page group stays up).
    const box = v_flex().id(`agentbox:${a.address}`).flex_none().when(root !== null, (el) => el.on_hover(this.hoverFn(root.id)))
      .child(this.agentLine(t, a, now, status, items, root, drawn))
      .children(root ? this.extras(t, root, 8, kids && !this.folded.has(`agent:${a.address}`) ? 16 : null, a) : []);
    return Collapsible.new().flex().flex_col().flex_none().open(kids && !this.folded.has(`agent:${a.address}`))
      .child(box)
      .when(kids, (el) => el.content(this.childBody(t, drawn, 8)));
  }

  // "Open PRs": PRs no agent works on, one foldable group per repository (openPrGroup). Groups with a failing check or a conflict come
  // first and start open, drawing OPEN_PR_GROUP_LINES lines at most (the problem ones first) and then a "+N more" line; with more than
  // OPEN_PR_FOLD_AT PRs the others start folded. Folding by hand (`this.folded`, `this.unfolded`) lasts while Herdr is open. A group that fails to build is replaced by a plain row (its name and count), so one repository does not
  // take the section down.
  openPrRows(t, groups, age = "", stale = "", marks = new Map()) {
    if (!groups.length) return [];
    this.folded ??= new Set();
    this.unfolded ??= new Set();
    const rows = [sectionHead(t, "op-head", "Open PRs", { rule: true })
      .when(this.view === "watch", (el) => el.child(div().text_size(10).text_color(t.dim).child("not tracked by a session")))
      .when(age !== "", (el) => el.child(div().text_size(10).text_color(t.dim).child(age)))
      .when(stale !== "", (el) => el.child(div().ml(6).text_size(10).text_color(tones(t).amber).child(stale)))
      .when(this.view === "watch", (el) => noDrag(el))];
    const info = groups.map((g) => guard(() => openPrInfo(g), { g, prs: null, failing: 0, conflicts: 0 }));
    const total = info.reduce((n, i) => n + (i.prs?.length ?? 0), 0);
    const attention = (i) => i.failing > 0 || i.conflicts > 0;
    for (const i of [...info.filter(attention), ...info.filter((x) => !attention(x))]) {
      const auto = total > OPEN_PR_FOLD_AT && !attention(i);
      rows.push(this.prGuard(() => this.openPrGroup(t, i, auto, marks), null) ?? this.openPrRowFallback(t, i.g));
    }
    return rows;
  }

  // One repository of Open PRs: a heading (chevron, name, "N PRs" with " · k failing" and " · c conflicts" when there are some) and, unless
  // folded, one line per PR. The heading row is the click target; the group's element keeps the id `op-<repo>` with its lines inside.
  openPrGroup(t, { g, prs, failing, conflicts }, auto, marks = new Map()) {
    const fid = `opg:${g.repo}`;
    this.expanded ??= new Set();
    const folded = this.folded.has(fid) || (auto && !this.unfolded.has(fid));
    const n = prs.length; // throws for a group without a PR list: the caller's fallback row takes it
    const toggle = (_e, cx) => {
      if (folded) { this.folded.delete(fid); this.unfolded.add(fid); } else { this.folded.add(fid); this.unfolded.delete(fid); this.expanded.delete(g.repo); }
      cx.notify();
    };
    const counts = h_flex().flex_none().text_size(10).text_color(t.dim).child(`${n} ${n === 1 ? "PR" : "PRs"}`)
      .when(failing > 0, (el) => el.child(div().text_color(t.blocked).child(` · ${failing} failing`)))
      .when(conflicts > 0, (el) => el.child(div().text_color(t.blocked).child(` · ${conflicts} ${conflicts === 1 ? "conflict" : "conflicts"}`)))
      .when(folded, (el) => el.children(markCounts(t, prs.map((p) => marks.get(prWatchKey(p))))));
    const head = h_flex().id(`oph-${g.repo}`).pl(8).pr(8).h(22).flex_none().gap(4).items_center().cursor_pointer()
      .hover((x) => x.bg(t.hover)).on_click(toggle)
      .child(this.foldSlot(t, fid, true, { folded }))
      .child(div().flex_1().min_w(0).truncate().text_size(11).font_medium().text_color(t.foreground).child(g.repo))
      .child(counts)
      .when(this.view === "watch", (el) => noDrag(el));
    const group = v_flex().id(`op-${g.repo}`).flex_none().mt(5).pt(3).border_t(1).border_color(t.border).child(head);
    if (folded) return group;
    // A group open for a failing check or a conflict is capped: the conflicting PRs first (they are few and sort among the quiet ones), then the
    // failing, then the rest in order, then "+N more" until a click shows all.
    const capped = (failing > 0 || conflicts > 0) && n > OPEN_PR_GROUP_LINES && !this.expanded.has(g.repo);
    const shown = capped ? [...prs.filter(prConflict), ...prs.filter((p) => !prConflict(p) && prFailing(p)), ...prs.filter((p) => !prConflict(p) && !prFailing(p))].slice(0, OPEN_PR_GROUP_LINES) : prs;
    const more = (_e, cx) => { this.expanded.add(g.repo); cx.notify(); };
    return group.child(v_flex().flex_none().pl(20).pr(8).gap(1)
      .children(shown.map((p) => this.prChip(t, p, p.href, `op-${g.repo}`, { title: p.title ?? "", form: "list", machine: p.machine, mark: marks.get(prWatchKey(p)) })))
      .when(capped, (el) => el.child(h_flex().id(`opm-${g.repo}`).flex_none().h(18).px(4).items_center().rounded(4).cursor_pointer().text_size(10.5).text_color(t.dim)
        .hover((x) => x.bg(t.hover)).on_click(more).when(this.view === "watch", (el) => noDrag(el)).child(`+${n - shown.length} more`)
        .children(markCounts(t, prs.filter((p) => !shown.includes(p)).map((p) => marks.get(prWatchKey(p))))))));
  }

  // The status strip above the list (local radar's `strip`): one header row (chevron; the load dot, level and reasons, folded the summary) and, unfolded,
  // one grid row per CPU, memory, swap, disk and usage row in a Collapsible: name, bar (or sparkline), percent, one extra text. The names and the cells are two stacks of the same rows, so every row lines up.
  // Tones: a neutral measured value is the PR green, other neutral text is muted, the rest from the PR palette. No strip, no element.
  statusStrip(t, now) {
    const strip = this.radar.get("local")?.ok ? this.radar.get("local").strip : null;
    const model = guard(() => (strip ? stripRows(strip, now) : null), null);
    if (!model) return null;
    // Data older than STRIP_STALE_MS is not drawn as current: the head says "stale <age>" (a clock, so the age counts up and the flip redraws), no rows.
    // It wins over the radar's own `strip.stale` head, which describes data that is old too.
    const staleText = this.clock("strip-stale", (n) => stripStale(this.radar.get("local"), n), now);
    const { head: top } = model;
    const rows = staleText ? [] : model.rows;
    const fid = "strip";
    const folded = this.folded.has(fid);
    const color = { ...tones(t), neutral: t.muted };
    const inkOf = (tone, measured) => (measured && tone === "neutral" ? color.green : color[tone] ?? t.muted);
    // Bars are boxes: a dim track, a fill in the tone, and for usage a thin pace marker.
    const bar = (b, ink) => {
      const track = div().relative().flex_1().min_w(STRIP_BAR_MIN).h(6).rounded(3).bg(t.dim + "44")
        .child(div().absolute().top(0).left(0).h(6).w(`${Math.round(b.frac * 100)}%`).rounded(3).bg(ink));
      return b.marker === null ? track : track.child(div().absolute().top(-2).left(`${Math.round(b.marker * 100)}%`).w(2).h(10).bg(t.foreground));
    };
    const spark = (heights, ink) => h_flex().flex_1().min_w(STRIP_BAR_MIN).h(12).gap(1).items_end().children(heights.map((px) => div().flex_1().min_w(1).h(px).bg(ink)));
    const cell = (text, ink) => div().flex_none().whitespace_nowrap().text_color(ink).child(text);
    // The names: a stack whose width is the widest name's (no fixed width), at least STRIP_NAME_MIN_W. Each name fills its 16 px row and ends in an ellipsis.
    const nameRow = (r) => h_flex().h(16).min_w(0).items_center()
      .child(div().id(`strip-name-${r.id}`).flex_1().min_w(0).truncate().whitespace_nowrap().child(r.name));
    // The cells: the bar (or sparkline, or an empty bar cell), the value and the extra text, in a 16 px row with the row's id.
    const cellRow = (r) => {
      const ink = inkOf(r.value.tone, r.value.measured);
      const extra = div().flex_none().w(STRIP_EXTRA_W).truncate().whitespace_nowrap();
      return h_flex().id(`strip-${r.id}`).flex_none().min_w(0).overflow_hidden().h(16).gap(STRIP_GAP).items_center().text_size(10.5).text_color(t.muted)
        .child(r.bar ? bar(r.bar, ink) : r.spark ? spark(r.spark, ink) : div().flex_1().min_w(STRIP_BAR_MIN))
        .child(div().flex_none().w(STRIP_VALUE_W).flex().justify_end().whitespace_nowrap().text_color(ink).child(r.value.text))
        .child((r.extraTone ? extra.text_color(inkOf(r.extraTone, true)) : extra).child(r.extra));
    };
    // The two stacks side by side, one STRIP_GAP apart: the names take the widest name and shrink to their floor, the cells take the rest.
    const names = () => v_flex().id("strip-names").min_w(STRIP_NAME_MIN_W).gap(3).text_size(10.5).text_color(t.muted).children(rows.map(nameRow));
    const cellStack = () => v_flex().id("strip-cells").flex_1().min_w(STRIP_CELLS_MIN_W).gap(3).children(rows.map(cellRow));
    const summary = () => h_flex().id("strip-line").flex_1().min_w(0).items_center().overflow_hidden().text_size(10.5).text_color(t.muted)
      .children(staleText ? [cell(`● ${staleText}`, t.muted)] : stripSummary(strip).map((g) => cell(g.text, inkOf(g.tone, g.value === true))));
    const label = () => {
      if (staleText) return h_flex().id("strip-level").flex_1().min_w(0).items_center().gap(6).text_size(10.5).child(div().flex_none().whitespace_nowrap().text_color(t.muted).child(`● ${staleText}`));
      const lv = top.level;
      if (!lv) return div().flex_none().text_color(t.muted).child("Status");
      return h_flex().id("strip-level").flex_1().min_w(0).items_center().gap(6).text_size(10.5)
        .child(div().flex_none().whitespace_nowrap().text_color(top.stale ? t.muted : inkOf(lv.tone, true)).child(lv.text))
        .when(Boolean(top.reasons), (el) => el.child(div().flex_1().min_w(0).truncate().whitespace_nowrap().text_color(inkOf(lv.tone, true)).child(top.reasons)));
    };
    const toggle = (_e, cx) => { if (this.folded.has(fid)) this.folded.delete(fid); else this.folded.add(fid); cx.notify(); };
    const head = h_flex().id("strip-head").pl(8).pr(8).min_h(20).flex_none().gap(4).items_center().cursor_pointer()
      .hover((x) => x.bg(t.hover)).on_click(toggle)
      .child(this.foldSlot(t, fid, true, { folded }))
      .child(folded ? summary() : label());
    const open = !folded && rows.length > 0;
    return Collapsible.new().id("strip").flex().flex_col().flex_none().px(6).pb(4).open(open).child(head)
      .when(open, (el) => el.content(h_flex().id("strip-grid").flex_none().pl(16).pr(8).gap(STRIP_GAP).min_w(0).overflow_hidden().child(names()).child(cellStack())));
  }

  // The plain row of a repository whose row failed to build: its name and how many PRs it has.
  openPrRowFallback(t, g) {
    const n = Array.isArray(g?.prs) ? g.prs.length : 0;
    return h_flex().id(`op-${g?.repo}`).pl(8).pr(8).py(2).flex_none().items_center().gap_x(5).text_size(11)
      .child(div().text_color(t.dim).truncate().max_w(140).child(String(g?.repo ?? "")))
      .child(div().text_color(t.dim).child(`${n} ${n === 1 ? "PR" : "PRs"}`));
  }

  // The legend: a "?" in the title bar; resting on it lists every PR dot with its words. The content is built only while the pointer rests there.
  legend(t) {
    const trigger = this.pill(t, "legend-open").w(22).mr(4).justify_center()
      .on_hover((hovered, cx) => this.legendOver("trigger", hovered, cx))
      .child("?");
    return HoverCard.new("legend-card").open_delay(200).close_delay(200).anchor("top_center")
      .trigger(trigger).content(this.legendHot ? this.legendView(t).on_hover((hovered, cx) => this.legendOver("card", hovered, cx)) : div());
  }

  // The pointer is on the "?" or on the open card: the content stays while it is on either, and goes LEGEND_LEAVE_MS after it left both.
  legendOver(part, hovered, cx) {
    this.legendIn ??= new Set();
    if (hovered) this.legendIn.add(part); else this.legendIn.delete(part);
    if (this.legendIn.size > 0) { this.legendLeft = null; if (!this.legendHot) { this.legendHot = true; cx?.notify?.(); } } else this.legendLeft = Date.now();
  }

  legendView(t) {
    const rows = PR_LEGEND.map((e) => {
      const st = prDotState(e.sample);
      return h_flex().gap(6).items_center()
        .child(h_flex().flex_none().w(98).gap(4).items_center().child(e.key === "pr-conflict" ? conflictMark(t) : div().flex_none().size(11)).child(prBadge(t, st, "PR #12")))
        .child(div().flex_1().min_w(0).child(e.words));
    });
    return v_flex().w(300).p(10).gap(4).bg(t.popover).border(1).border_color(t.border).rounded(8).text_size(11).text_color(t.muted)
      .child(div().text_size(12).font_semibold().text_color(t.foreground).child("Pull request badges"))
      .children(rows)
      .child(div().text_color(t.dim).child(PR_STALE_WORDS));
  }

  // The window copy's body: a fixed header (title, age of the PR list, ×) and one scrolling list with three sections: CI failures (per source),
  // Bot PRs and Open PRs (the sidebar's former section, same rows). Reads only the published doc; nothing here starts a process or writes.
  renderWatch() {
    const t = theme();
    const now = Date.now();
    this.seenChips = new Set();
    this.clocks = new Map();
    this.vp = guard(() => globalThis.window?.viewport_size?.(), null) ?? this.vp;
    const doc = this.watchDoc ?? null;
    const marks = this.marks ?? new Map();
    const prs = listOfArr(doc?.prs);
    const clockDoc = this.clockDoc;
    const machines = isObjLike(clockDoc?.machines) ? Object.values(clockDoc.machines) : [];
    const listedAt = Math.max(0, ...machines.map((m) => (Number.isFinite(m?.listedAt) ? m.listedAt : 0)));
    const stale = machines.some((m) => m?.stale === true) ? "stale" : "";
    const age = listedAt ? this.clock("open-prs-age", (n) => openPrsAge(listedAt, n), now) : "";
    const down = !isObjLike(clockDoc) || !Number.isFinite(clockDoc.at) || now - clockDoc.at > WATCH_STALE_MS;
    const closeIt = (_e, cx) => { guard(() => closeOverlay(this.overlayId)); cx?.notify?.(); };
    const head = h_flex().id("watch-head").flex_none().h(36).px(12).gap(8).items_center().border_b(1).border_color(t.border)
      .child(div().text_size(13).font_semibold().text_color(t.foreground).child("Watch"))
      .child(down
        ? div().id("watch-down").min_w(0).truncate().text_size(10).text_color(tones(t).amber).child(`sidebar not running${Number.isFinite(clockDoc?.at) ? ` · data from ${fmtSince(Math.max(0, now - clockDoc.at))}` : ""}`)
        : div().text_size(10).text_color(t.dim).child(age))
      .child(div().flex_1())
      .child(noDrag(div().id("watch-close").flex_none().w(22).h(22).items_center().justify_center().rounded(4).cursor_pointer().text_color(t.muted)
        .hover((el) => el.bg(t.hover).text_color(t.foreground)).on_click(closeIt).child("×")));
    const rows = [];
    const sources = listOfArr(doc?.sources);
    const itemsOf = (src) => listOfArr(doc?.watch).filter((i) => i.source === src.source && (i.machine ?? null) === (src.machine ?? null));
    const jobSources = sources.filter((s) => s?.kind !== "issues");
    const issueSources = sources.filter((s) => s?.kind === "issues");
    if (jobSources.length > 0) {
      rows.push(this.watchSection(t, "watch-ci", "CI failures", jobSources.reduce((n, s) => n + itemsOf(s).filter((i) => i?.state === "fail").length, 0)));
      for (const src of jobSources) rows.push(...this.watchSource(t, src, itemsOf(src), marks, now));
    }
    if (issueSources.length > 0) {
      rows.push(this.watchSection(t, "watch-issues", "Issues", issueSources.reduce((n, s) => n + itemsOf(s).length, 0), jobSources.length > 0));
      for (const src of issueSources) rows.push(...this.watchSource(t, src, itemsOf(src), marks, now));
    }
    const bots = prs.filter((p) => p.bot === true);
    if (bots.length > 0) {
      rows.push(this.watchSection(t, "watch-bots", "Bot PRs", bots.length));
      rows.push(v_flex().flex_none().pl(8).pr(8).gap(1).children(bots.map((p) => this.prChip(t, p, p.href, "bot", { title: p.title ?? "", form: "list", tail: p.author ?? "", machine: p.machine, mark: marks.get(prWatchKey(p)) }))));
    }
    const groups = [];
    for (const p of prs.filter((x) => x.bot !== true)) {
      let g = groups.find((x) => x.repo === p.group);
      if (!g) groups.push((g = { repo: p.group, prs: [] }));
      g.prs.push(p);
    }
    rows.push(...this.prGuard(() => this.openPrRows(t, groups, age, stale, marks), []));
    if (rows.length === 0) rows.push(div().px(14).h(22).flex_none().text_size(12).text_color(t.dim).child(doc ? "Nothing to show." : "Waiting for the sidebar."));
    if (this.hotCard !== null && !this.seenChips.has(this.hotCard)) this.hotCard = null;
    const list = v_flex().id("watch-list").flex_1().min_h(0).px(6).gap(1).overflow_y_scrollbar().mode("always").children(rows);
    // The summary under the title, only while something is tagged.
    const tagged = [...marks.values()];
    const summary = ["new", "changed"].map((tag) => [tag, tagged.filter((m) => m.tag === tag).length]).filter(([, n]) => n > 0).map(([tag, n]) => `${n} ${tag}`);
    const sum = summary.length > 0 ? h_flex().id("watch-summary").flex_none().h(20).px(12).items_center().text_size(10.5).text_color(t.dim).child(`Since your last look: ${summary.join(" · ")}`) : null;
    return v_flex().min_h(0).size_full().text_size(13).bg(t.chrome).child(head).when(sum !== null, (el) => el.child(sum)).child(list);
  }

  // A section heading of the window: label and count. A press on it does nothing and drags nothing.
  watchSection(t, id, label, count, rule = id !== "watch-ci") {
    return noDrag(sectionHead(t, id, label, { rule }).child(div().text_size(10).text_color(t.dim).child(String(count))));
  }

  // One source: a foldable heading (name, machine tag, "N failing" / "no failures" / the amber "no answer · reason"; an issues source: "N issues" / "no issues",
  // and when folded the count of its tagged rows) and its item rows.
  watchSource(t, src, items, marks, now) {
    const fid = `wsrc:${src.machine ?? ""}|${src.source}`;
    const folded = this.folded.has(fid);
    const issues = src.kind === "issues";
    const fails = items.filter((i) => i.state === "fail").length;
    const toggle = (_e, cx) => { if (this.folded.has(fid)) this.folded.delete(fid); else this.folded.add(fid); cx.notify(); };
    const none = issues ? "no issues" : "no failures";
    const status = !src.ok ? { text: `no answer · ${src.error ?? "no data"}`, ink: tones(t).amber }
      : issues ? { text: items.length > 0 ? `${items.length} ${items.length === 1 ? "issue" : "issues"}` : none, ink: t.dim }
        : fails > 0 ? { text: `${fails} failing`, ink: t.blocked } : { text: none, ink: t.dim };
    const head = noDrag(h_flex().id(`wsh:${fid}`).pl(8).pr(8).h(22).flex_none().gap(4).items_center().cursor_pointer().hover((x) => x.bg(t.hover)).on_click(toggle)
      .child(this.foldSlot(t, fid, items.length > 0, { folded }))
      .child(div().flex_none().text_size(11).font_medium().text_color(t.foreground).child(src.source))
      .when(Boolean(src.machine), (el) => el.child(machineTag(t, src.machine)))
      .child(div().flex_1().min_w(0).truncate().text_size(10).text_color(status.ink).child(status.text))
      .when(folded, (el) => el.children(markCounts(t, items.map((i) => marks.get(i.key))))));
    const out = [head];
    if (folded) return out;
    for (const i of items) out.push(this.watchItem(t, i, marks.get(i.key), now, issues));
    return out;
  }

  // One item: state mark (none on an issue), title, repository and the age of its run; a tagged one has its dot in the left padding and a second line with the tag and the reason.
  // A click opens its page when it has one.
  watchItem(t, i, mark, now, issue = false) {
    const [glyph, tone] = STATE_MARK[i.state] ?? STATE_MARK.info;
    const id = `wi:${i.key}`;
    const tail = [i.repo, typeof i.time === "number" ? this.clock(id, (n) => fmtSince(Math.max(0, n - i.time * 1000)), now) : ""].filter(Boolean).join(" · ");
    const line = h_flex().flex_none().h(20).pl(26).pr(8).gap(5).items_center().text_size(11)
      .when(!issue, (el) => el.child(div().flex_none().w(10).text_color(tone === "dim" ? t.dim : tone === "blocked" ? t.blocked : tones(t).amber).child(glyph)))
      .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(i.title))
      .when(Boolean(i.machine), (el) => el.child(machineTag(t, i.machine)))
      .when(tail !== "", (el) => el.child(div().flex_none().max_w(200).truncate().text_size(10).text_color(t.dim).child(tail)));
    const row = mark ? v_flex().flex_none().relative().child(newDot(t, mark.tag, 14, 7)).child(line).child(markLine(t, mark, 26)) : line;
    row.id(id);
    return noDrag(isSafeHttpsUrl(i.url) ? row.cursor_pointer().hover((x) => x.bg(t.hover)).on_click((_e, cx) => { cx.stop_propagation?.(); this.press(id, cx); this.openUrl(i.url, cx); }) : row);
  }

  // The bell right of the legend's ?: quiet at 0, a red-tinted pill with the count while something is new. A click opens the watch window.
  bellPill(t) {
    const n = this.bell;
    const red = n > 0;
    return this.pill(t, "watch-open").ml(4).px(7).gap(4)
      .tooltip(red ? `Watch: ${n} new since you last looked` : "Watch: nothing new")
      .when(red, (el) => el.bg(t.blocked + "2e").border_color(t.blocked + "55").text_color(t.blocked))
      .on_click(() => this.openWatch())
      .child(svg(BELL).flex_none().size(13))
      .when(red, (el) => el.child(div().font_semibold().child(n > 99 ? "99+" : String(n))));
  }

  render(cx) {
    if (this.view === "pages") return this.renderPages();
    if (this.view === "watch") return this.renderWatch();
    if (this.view === "child-page-bar") return this.renderChildBar();
    if (this.renderOpen) this.renderBroke = true; // the previous render never reached its end
    this.renderOpen = true;
    const renderStart = Date.now();
    const t = theme();
    // The feeds of all machines as one list, one entry per PR (a merge that fails falls back to the plain concatenation)
    const perMachine = [...this.radar.values()].map((r) => (r.ok ? r.openPrs : []));
    this.feed = this.prGuard(() => mergeFeeds(perMachine), perMachine.flat());
    const list = guard(() => (this.sample ? SAMPLE.agents : agents()).filter((a) => termId(a?.address)), []);
    const listedStatus = new Map(list.map((a) => [a.address, a.status]));
    const localTree = this.radar.get("local")?.ok ? this.radar.get("local").tree : [];
    const rawAll = guard(() => (this.sample ? SAMPLE.terminals : terminals()).filter((x) => termId(x?.address)), []);
    const all = guard(() => adoptOrphans(rawAll, localTree, list.map((a) => a.address)), rawAll);
    this.terms = all;
    const focus = guard(() => focused(), null);
    const shown = termId(focus?.agent);
    this.shown = shown;
    this.seenChips = new Set(); // the PR chips this render draws (see prChipRaw)
    this.clocks = new Map(); // the shown ages this render draws (see clock)
    const spaceList = guard(() => (this.sample ? SAMPLE.spaces : spaces()), []);
    // The window's measurements are legal from render by contract (typings.rs), so the hover-card placement reads the size here.
    this.vp = guard(() => globalThis.window?.viewport_size?.(), null) ?? this.vp;
    const now = Date.now();
    guard(() => this.track(list, now));
    this.clashes = guard(() => clashingTabs(list), new Set());
    // Deliberately app-global: the one order of the Agents list, the same from every copy.
    if (!this.sample) guard(() => setAgentOrder(list.map((a) => a.address)));

    // Join each machine's radar to its agents; the pid comes from the terminal record when it has one.
    const withPid = list.map((a) => ({ ...a, pid: all.find((x) => sameTerminal(x.address, a.address))?.foreground?.pid ?? null }));
    const joined = new Map();
    const tops = [];
    this.machineOf = new Map();
    // A local session whose hc terminal is live is never ended (a late heartbeat only dims it): isEnded reads this mark.
    const liveTerms = new Set([...all.filter((x) => x.state === "live"), ...list].map((x) => x.address));
    for (const [key, rec] of this.radar) {
      if (!rec.ok) continue;
      for (const n of allSessions(rec.tree)) {
        this.machineOf.set(n, key);
        n.liveHc = key === "local" && !n.machine && Boolean(termId(n.hcTerminal)) && liveTerms.has(n.hcTerminal);
      }
      tops.push(...rec.tree);
      for (const [addr, n] of joinAgents(withPid, rec.tree, key === "local" ? null : key)) joined.set(addr, n);
    }
    // Pane-less child terminals (`hc run` sessions) join radar nodes the same way; such a node is drawn under its child line only.
    // Only the child terminals that get drawn (those under a listed agent or ORPHANS) can join.
    const drawn = new Map([...list.map((a) => [a.address, childTerminals(all, a.address)]), [ORPHANS, childTerminals(all, ORPHANS)]]);
    const kids = [...new Map([...drawn.values()].flat().map((r) => [r.term.address, r.term])).values()]
      .filter((x) => !listedStatus.has(x.address));
    const childJoined = new Map();
    for (const [key, rec] of this.radar) {
      if (rec.ok) for (const [addr, n] of joinChildren(kids, rec.tree, key === "local" ? null : key, new Set([...joined.values(), ...childJoined.values()]))) childJoined.set(addr, n);
    }
    this.childPi = new Set(kids.filter((x) => x.app === "pi" || x.agent === "pi" || childJoined.has(x.address)).map((x) => x.address));
    this.labelSnapshot = { names: new Map([...joined, ...childJoined].map(([address, node]) => [address, node.name])), radar: new Map(this.radar) };
    const focusAddress = termId(focus?.shown) ?? termId(focus?.terminal);
    const focusNode = focusAddress && (joined.get(focusAddress) ?? childJoined.get(focusAddress));
    this.focusedSession = focusNode ? this.sessionRef({ node: focusNode, address: focusAddress }) : null;
    const skip = new Set([...joined.values(), ...childJoined.values()]);
    // A remote session the local registry draws as a row: its hc records come from the remote terminal, polled while the row is drawn
    // (whatever local mirror terminals exist), and that terminal and its local mirror are no rows of their own.
    const remoteNodes = guard(() => remoteNodesOf(localTree), []);
    this.remoteTargets = new Set(remoteNodes.map((x) => x.target));
    // The ended ones: their live mirror is a dimmed row (hcChildItems); they are not polled.
    const endedNodes = guard(() => endedRemoteNodesOf(localTree), []);
    const recsOfNode = (n) => { const target = termId(remoteTarget(n)); return target ? this.recs.get(target)?.recs ?? [] : []; };
    // The remote node joined to a registry node's remote terminal: its agents, runs and child sessions show under that node's row.
    const remoteOf = (n) => { const target = termId(remoteTarget(n)); return target ? joined.get(target) ?? null : null; };
    // Item 25: a session drawn as a joined row anywhere is not drawn again as a radar child (matched by key).
    const skipKeys = new Set([...skip].map((n) => n.key).filter(Boolean));
    // A listed agent that is an hc child of another one is drawn once, nested under its parent (see withRows), not as a top-level row.
    const nested = guard(() => nestedAgents(list, all), new Set());
    // A hand-made `hc attach` of a session radar shows (as a remote node) is no row of its own: that card is its row.
    const radarTargets = new Set();
    const knownMachines = new Set();
    for (const [key, rec] of this.radar) {
      if (!rec.ok) continue;
      for (const n of guard(() => allSessions(rec.tree), [])) {
        if (n.machine) knownMachines.add(n.machine);
        if (termId(n.hcTerminal) && (n.machine || key !== "local")) radarTargets.add(n.hcTerminal.includes("/") ? n.hcTerminal : `${n.machine || key}/${n.hcTerminal}`);
      }
    }
    for (const addr of guard(() => attachNests(list, all, radarTargets, (a) => this.recs.get(a)?.attach ?? ""), new Set())) nested.add(addr);
    // The local attach terminal a registry node stored (radar's `attach`) is that node's card, listed with a pane or not.
    for (const x of [...remoteNodes, ...endedNodes]) if (list.some((a) => sameTerminal(a.address, x.attach))) nested.add(x.attach);
    const twins = guard(() => remoteTwins(list, remoteNodes), new Set());
    const listedBy = new Map(list.map((a) => [a.address, a]));
    // `<machine>/<t>` targets already drawn as a session (radar nodes, listed agents): an attach of one is not drawn again.
    const drawnTargets = new Set(list.map((a) => a.address));
    for (const [key, rec] of this.radar) {
      if (!rec.ok) continue;
      for (const n of guard(() => allSessions(rec.tree), [])) {
        if (typeof n.hcTerminal !== "string" || !n.hcTerminal) continue;
        drawnTargets.add(key !== "local" && !n.hcTerminal.includes("/") ? `${key}/${n.hcTerminal}` : n.hcTerminal);
      }
    }
    const machineOf = (g) => spaceList.find((s) => s.id === g.space)?.machine ?? null;
    const header = (g, rule) => {
      const machine = machineOf(g);
      const rec = this.radar.get(machine ?? "local");
      // Unread pages across this section's sessions: an accent pill "N new" (hidden at 0); a click opens the list window with only those pages.
      const unread = g.members.flatMap((a) => {
        const tr = trees.get(a.address);
        return tr ? this.unreadSessions(tr.root ? [{ ...tr.root, address: a.address }] : tr.items) : [];
      });
      const total = unread.reduce((n, e) => n + e.n, 0);
      const out = [sectionHead(t, g.id, g.label, { rule })
        .when(total > 0, (el) => el.child(h_flex().id(`new:${g.id}`).flex_none().h(16).px(6).items_center().rounded(8).border(1).border_color(t.accent + "55").bg(t.accent + "2e")
          .cursor_pointer().text_size(10.5).font_medium().text_color(t.accent).tooltip("Show unread pages")
          .on_click((_e, cx) => { cx.stop_propagation?.(); this.openList(unread, String(g.label), true, `pi-foreman.pages-new:${g.id}`); }).child(`${total} new`)))];
      if (rec && !rec.ok && !(machine && knownMachines.has(machine))) out.push(div().px(8).h(18).flex_none().text_size(10.5).text_color(t.dim).child(`No foreman radar on ${machine ?? "this computer"} (set props.foreman)`));
      return out;
    };
    const recsOf = (a) => this.recs.get(a.address)?.recs ?? [];
    const statusOf = (a) => guard(() => agentStatus(a.status, joined.get(a.address) ?? null, recsOf(a)), a.status);
    const resolve = (term) => {
      const tabbed = listedBy.get(term.address);
      if (tabbed) {
        return { node: joined.get(tabbed.address) ?? null, recs: recsOf(tabbed), own: tabbed.status, status: statusOf(tabbed), pane: tabbed.pane, label: stripPi(agentLabel(tabbed, this.clashes)) };
      }
      const node = childJoined.get(term.address) ?? null;
      const recs = this.recs.get(term.address)?.recs ?? [];
      const own = workerStatus(term.status, listedStatus.get(term.address));
      return { node, recs, own, attach: this.recs.get(term.address)?.attach ?? "", status: guard(() => agentStatus(own, node, recs), own) };
    };
    const drawnItems = [];
    const trees = new Map(); // agent address -> {root, items} of its tree, for the Needs-me filter
    const withRows = (a) => {
      const f = joined.get(a.address);
      const live = guard(() => hcChildItems(all, a.address, resolve, { skip, skipKeys, drawnTargets, remoteNodes, endedNodes, recsOf: recsOfNode, remoteOf }), []);
      const { root, items } = guard(() => dropDrawnEndedMirrors(this.agentItems(f ?? null, listedStatus.get(a.address) ?? null, recsOf(a), skip, live, skipKeys, recsOfNode, remoteOf)), { root: null, items: [] });
      drawnItems.push(...(root ? [root] : []), ...items);
      trees.set(a.address, { root, items });
      const block = this.agentBlock(t, a, now, statusOf(a), items, root, this.needsMe === true ? needsYouItems(items) : items);
      return f ? [block, div().h(4).flex_none()] : [block];
    };
    const rawDetached = guard(() => hcChildItems(all, ORPHANS, resolve, { skip, skipKeys, drawnTargets, remoteNodes, endedNodes, recsOf: recsOfNode, remoteOf }), []);
    const detached = guard(() => dropDrawnEndedMirrors({ root: null, items: rawDetached }).items, [])
      .map((it) => ({ ...it, top: true, sessions: itemSessionCount(it) }));
    // A remote terminal that a drawn registry node follows is no row of its own: that node's row shows it. The rows of
    // everything else are drawn first, so what registry rows are drawn is known; a twin none of them carries keeps its row.
    const candidates = list.filter((x) => !nested.has(x.address));
    const blocks = new Map(candidates.filter((a) => !twins.has(a.address)).map((a) => [a.address, withRows(a)]));
    drawnItems.push(...detached);
    const drawnRemote = drawnRemoteTargets(drawnItems);
    const kept = candidates.filter((a) => !(twins.has(a.address) && drawnRemote.has(a.address)));
    for (const a of kept) if (!blocks.has(a.address)) blocks.set(a.address, withRows(a));
    guard(() => this.noteWatchShown(joined, drawnItems));
    // The Needs-me filter (on): a top-level block is shown when its status is not busy, or when an item in its tree is blocked. Its tree is
    // `root.children`, else the bare items. Hidden blocks still go through withRows, so their PRs stay in Open PRs.
    const on = this.needsMe === true;
    const treeOf = (a) => { const tr = trees.get(a.address); return tr?.root ? tr.root.children : tr?.items; };
    const needMe = new Set(kept.filter((a) => blockNeedsYou(statusOf(a), treeOf(a))).map((a) => a.address));
    const needMeDetached = detached.filter((it) => blockNeedsYou(it.status, it.children));
    // The Idle 1h+ filter (on): a block shows when idleHour says so (model.js); its children are drawn whole, as all of them are idle.
    const idleOn = !on && this.idleHour === true;
    const idleSet = new Set(idleOn ? kept.filter((a) => guard(() => idleHour(statusOf(a), joined.get(a.address) ?? null, treeOf(a)), false)).map((a) => a.address) : []);
    const idleDetached = idleOn ? detached.filter((it) => guard(() => idleHour(it.status, it.node, it.children), false)) : [];
    const shownDetached = idleOn ? idleDetached : on ? needMeDetached : detached;
    const hiddenCount = on ? (kept.length - needMe.size) + (detached.length - needMeDetached.length)
      : idleOn ? (kept.length - idleSet.size) + (detached.length - idleDetached.length) : 0;
    const showBlock = (a) => idleOn ? idleSet.has(a.address) : !on || needMe.has(a.address);
    // A space header is drawn only for a group with a shown member.
    const groups = spaceGroups(kept).map((g) => ({ ...g, members: g.members.filter(showBlock) })).filter((g) => g.members.length > 0);
    const rows = groups.flatMap((g, i) => [...header(g, i > 0), ...g.members.flatMap((a) => blocks.get(a.address))]);
    if (shownDetached.length > 0) {
      rows.push(sectionHead(t, "detached", "Detached", { rule: groups.length > 0 }));
      for (const it of shownDetached) rows.push(this.node(t, on ? { ...it, children: needsYouItems(it.children) } : it, 0));
    }
    if (idleOn && idleSet.size === 0 && idleDetached.length === 0 && hiddenCount > 0) rows.push(div().px(14).h(22).flex_none().text_size(12).text_color(t.dim).child(`Nothing idle 1h+ · ${hiddenCount} hidden`));
    if (on && needMe.size === 0 && needMeDetached.length === 0 && hiddenCount > 0) rows.push(div().px(14).h(22).flex_none().text_size(12).text_color(t.dim).child(`Nothing needs you · ${hiddenCount} busy hidden`));
    const totalAgents = list.length + detached.length;
    const needs = list.filter((a) => statusOf(a) === "blocked").length + detached.filter((it) => it.status === "blocked").length;
    const idleChip = this.pill(t, "idle-hour", idleOn).px(8).on_click((_e, cx) => this.setIdleHour(!idleOn, cx)).child(idleOn ? "● Idle 1h+" : "○ Idle 1h+");

    const filterChip = this.pill(t, "needs-me", on).px(8).on_click((_e, cx) => this.setNeedsMe(!on, cx)).child(on ? "● Needs me" : "○ Needs me");
    const title = h_flex().flex_none().items_end().h(38).px(14).pb(6)
      .child(div().text_size(12).font_semibold().text_color(t.dim).child("Agents"))
      .child(div().flex_1())
      .child(filterChip)
      .child(div().w(4).flex_none())
      .child(idleChip)
      .child(this.prGuard(() => this.legend(t), div()))
      .when(typeof this.bell === "number", (el) => el.child(this.bellPill(t)));
    const empty = div().px(14).pb(4).text_size(12).text_color(t.dim).child("No agent status yet.");
    const scroller = v_flex().id("foreman-list").flex_1().min_h(0).px(6).gap(1)
      .overflow_y_scrollbar().mode("always").children(rows);
    const hiddenNote = hiddenCount > 0 ? ` · ${hiddenCount} busy hidden` : "";
    const footer = h_flex().flex_none().items_center().h(26).px(14).text_size(10.5).text_color(t.dim)
      .child(idleOn ? `${totalAgents} agents · ${idleSet.size + idleDetached.length} idle 1h+${hiddenCount > 0 ? ` · ${hiddenCount} hidden` : ""}` : `${totalAgents} agents · ${needs} need you${hiddenNote}`);

    // A hot chip this render did not draw is no longer hot: its card is not built any more.
    if (this.hotCard !== null && !this.seenChips.has(this.hotCard)) this.hotCard = null;
    const body = [title];
    // The age line under the title (D3: the local radar data only). A clock: it reads the record when the tick asks, so a good read clears it.
    const updated = this.clock("last-update", (n) => lastUpdateText(this.radar.get("local"), n), now);
    if (updated) body.push(div().id("last-update").flex_none().px(14).pb(4).text_size(10).text_color(t.dim).child(updated));
    body.push(...guard(() => this.updateLines(t), []));
    if (totalAgents === 0) body.push(empty);
    const strip = this.prGuard(() => this.statusStrip(t, now), null);
    if (strip) body.push(strip);
    body.push(scroller, footer);
    const view = v_flex().min_h(0).size_full().text_size(13).bg(t.chrome).border_t(1).border_color(t.border).children(body);
    this.renderOpen = false; // the render reached its end
    this.retryDue = false;
    const took = Date.now() - renderStart;
    if (took > SLOW_RENDER_MS) this.slowRenders = { n: (this.slowRenders?.n ?? 0) + 1, max: Math.max(this.slowRenders?.max ?? 0, took), agents: list.length };
    return view;
  }
}
