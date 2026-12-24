// Model layer of the pi-foreman herdr-app mod: pure functions over `foreman radar --json` output.
// No herdr import, no I/O, ESM. Every function accepts bad input and answers with an empty value; none throws.

const MAX_DEPTH = 40;
const MAX_NODES = 2000;
const INLINE_MAX = 2; // the chips `chipPrs` gives

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v) => (typeof v === "string" ? v : "");
const int = (v) => (typeof v === "number" && Number.isInteger(v) ? v : null);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

// ---- URLs and the opener -------------------------------------------------------------------------------------

// https only, then URL characters only: no whitespace, no & | ^ < > " ' backtick backslash, no control characters.
const SAFE_URL = /^https:\/\/[A-Za-z0-9][A-Za-z0-9\-._~:/?#[\]@!$()*+,;=%]*$/;

export function isSafeHttpsUrl(url) {
  return typeof url === "string" && url.length <= 2048 && SAFE_URL.test(url);
}

/** The argv that opens `url` with the platform opener; never through cmd or a shell. null for an unsafe URL or an unknown platform. */
export function openerArgv(platform, url) {
  if (!isSafeHttpsUrl(url)) return null;
  if (platform === "darwin") return ["open", url];
  if (platform === "linux") return ["xdg-open", url];
  if (platform === "win32") return ["rundll32", "url.dll,FileProtocolHandler", url];
  return null;
}

/** One short line for a failed URL opener: `exit <code>: <first stderr line>` for a result with a non-zero code, the message
 *  of a thrown error, `""` for a clean exit. Control characters and ANSI escapes are dropped; capped at 160 characters. */
export function openFailure(resultOrError) {
  try {
    const r = resultOrError;
    let text;
    if (r instanceof Error) text = r.message;
    else if (r !== null && typeof r === "object" && "code" in r) {
      if (r.code === 0) return "";
      const first = (typeof r.stderr === "string" ? r.stderr : "").split(/\r?\n/).map(plainLine).find(Boolean) ?? "";
      text = `exit ${typeof r.code === "number" || typeof r.code === "string" ? r.code : "?"}${first ? `: ${first}` : ""}`;
    } else text = typeof r === "string" ? r : r?.message ?? "";
    const line = maskSecret(plainLine(text));
    return line.length > 160 ? `${line.slice(0, 159)}…` : line;
  } catch { return ""; }
}
/** Hides every standalone 26-character [a-z2-7] token (the root id shape), URL-agnostic; may also hide an unrelated 26-char token in a log line, accepted. Used before any cut. */
export const maskSecret = (v) => String(v).replace(/(?<![A-Za-z0-9])[a-z2-7]{26}(?![A-Za-z0-9])/gi, "<secret>");
const plainLine = (s) => String(s ?? "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-_]/g, "").replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();

/** The foreman binary for a machine from the `foreman` prop: a string (local only) or an object keyed by machine name
 *  (`local` for this computer). A missing entry is plain `foreman`. */
export function radarBinary(prop, machine, fallback = "foreman") {
  if (typeof prop === "string" && prop.trim() && !machine) return prop.trim();
  if (isObj(prop)) {
    const v = prop[machine || "local"];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return fallback;
}

/** The argv that starts foreman on a machine (`machine` null = this computer): the `foreman` prop's object entry for the machine
 *  (`local` for this computer) > the string prop (this computer only) > `localMachines[machine].foremanArgv`, the list this
 *  computer's radar reports from `sessions.machines` (remote machines only) > `["foreman"]`. */
export function foremanArgvFor(prop, machine, localMachines) {
  const entry = radarBinary(prop, machine, null);
  if (entry) return [entry];
  const listed = machine && isObj(localMachines) ? localMachines[machine]?.foremanArgv : null;
  return validArgv(listed) ? [...listed] : ["foreman"];
}

/** True when the `foreman` prop names a binary for the machine (so the radar's `machines` list is not needed for it). */
export const hasForemanProp = (prop, machine) => radarBinary(prop, machine, null) !== null;

// An argv hc passes without a shell: 1-8 words of A-Z a-z 0-9 . _ : / \ space -, the first not starting with a dash (as the python side).
const ARGV_WORD = /^[A-Za-z0-9._:/\\ -]{1,200}$/;
const validArgv = (a) => Array.isArray(a) && a.length >= 1 && a.length <= 8 && a.every((w) => typeof w === "string" && ARGV_WORD.test(w) && w.trim())
  && !a[0].trim().startsWith("-");
const MACHINE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const parseMachines = (v) => {
  const out = {};
  if (!isObj(v)) return out;
  for (const [name, e] of Object.entries(v)) {
    if (MACHINE_NAME.test(name) && isObj(e) && validArgv(e.foremanArgv)) out[name] = { foremanArgv: [...e.foremanArgv] };
  }
  return out;
};

// ---- parse ---------------------------------------------------------------------------------------------------

const CHECK = { fail: "fail", run: "pending", ok: "ok", none: "none" };
const MERGEABLE = ["MERGEABLE", "CONFLICTING", "UNKNOWN"];

// Fields a PR may carry beyond its checks: the radar `openPrs` entry has them; `baseRefName` is read from that entry only.
const prExtras = (p) => ({
  title: str(p.title), bodyText: str(p.bodyText), branch: str(p.headRefName),
  baseRef: str(p.baseRefName), mergeable: MERGEABLE.includes(p.mergeable) ? p.mergeable : "",
  // set by the poll while a pass is not settled yet (the watch's settle rule): the checks seen may be a partial set
  ...(p.unsettled === true ? { unsettled: true } : {}),
  // the host's head sha and merge state of a tracked entry (the pill's inputs); absent in an older feed
  ...(typeof p.head === "string" && p.head ? { head: p.head } : {}), ...(typeof p.mergeState === "string" && p.mergeState ? { mergeState: p.mergeState } : {}),
  // the required checks a passed PR still waits on (the tracker's list, set without `unsettled`); anything else is dropped
  ...(waitingNames(p.waiting).length ? { waiting: waitingNames(p.waiting) } : {}),
  // the tracker's phases (tools.prPhases): the gate state, a gated repository (merge state blocked counts as ready), a repository with rules
  ...(gateOf(p.gate) ? { gate: gateOf(p.gate) } : {}), ...(p.gated === true ? { gated: true } : {}), ...(p.ruled === true ? { ruled: true } : {}),
});

const GATE_STATES = ["waiting", "running", "failed", "passed"];
// The gate info of a feed entry: a known state and at most 10 waiting names; anything else is dropped.
const gateOf = (g) => (isObj(g) && GATE_STATES.includes(g.state) ? { state: g.state, ...(waitingNames(g.waiting).length ? { waiting: waitingNames(g.waiting) } : {}) } : null);

// Names of the checks a PR waits on: non-empty strings, at most 10, each cut to 120 characters.
const waitingNames = (v) => (Array.isArray(v) ? v.filter((s) => typeof s === "string" && s.trim()).slice(0, 10).map((s) => s.trim().slice(0, 120)) : []);

function cleanRepoUrl(v) {
  const s = str(v).replace(/\.git$/, "").replace(/\/+$/, "");
  return isSafeHttpsUrl(s) && !/[?#]/.test(s) ? s : "";
}

function normDots(raw, repoUrl) {
  const byN = new Map();
  if (!Array.isArray(raw)) return [];
  for (const d of raw) {
    if (!isObj(d) || d.src !== "pr" || int(d.n) === null || !Object.hasOwn(CHECK, d.state)) continue;
    const id = `${cleanRepoUrl(d.repo) || repoUrl}#${d.n}`; // one PR per repository and number
    let pr = byN.get(id);
    if (!pr) {
      pr = { number: d.n, checks: [], jobs: [], url: "", repo: "", ...prExtras(d) };
      byN.set(id, pr);
    }
    const state = CHECK[d.state];
    pr.checks.push(state);
    pr.jobs.push({ name: str(d.name), state });
    if (!pr.url && isSafeHttpsUrl(d.url)) pr.url = d.url;
    if (!pr.repo) pr.repo = cleanRepoUrl(d.repo) || repoUrl;
  }
  return [...byN.values()];
}

// The live file's `show` pointer (the folder with plan.json / note.json and the version hints), or null.
function normShow(raw) {
  if (!isObj(raw) || typeof raw.dir !== "string" || !raw.dir || raw.dir.length > 1024) return null;
  return { dir: raw.dir, ...(int(raw.plan) !== null ? { plan: raw.plan } : {}), ...(int(raw.note) !== null ? { note: raw.note } : {}) };
}

function normNode(raw, depth, budget) {
  if (!isObj(raw) || depth > MAX_DEPTH || budget.left-- <= 0) return null;
  const repoUrl = cleanRepoUrl(raw.repoUrl) || cleanRepoUrl(raw.repo);
  const waits = Array.isArray(raw.waits) ? raw.waits.filter(isObj).map((w) => ({
    kind: str(w.kind), note: str(w.note), ageS: num(w.age_s), leftS: num(w.left_s),
    prs: Array.isArray(w.prs) ? w.prs.slice(0, 50).map(int).filter((x) => x !== null) : [],
    // the watched PRs whose head moved past the session's last reviewer PASS (livestate.ts LiveWait.unreviewed)
    ...(Array.isArray(w.unreviewed) ? { unreviewed: w.unreviewed.slice(0, 50).filter((u) => isObj(u) && int(u.n) !== null).map((u) => ({ n: u.n, repo: str(u.repo), host: str(u.host) })) } : {}),
    // the session's review facts of its owned PRs (livestate.ts LiveWait.review); absent in an older live file
    ...(Array.isArray(w.review) ? { review: w.review.slice(0, 50).filter((u) => isObj(u) && int(u.n) !== null && typeof u.head === "string" && ["ok", "wip", "unreviewed"].includes(u.state)).map((u) => ({ n: u.n, repo: str(u.repo), host: str(u.host), head: u.head, state: u.state, ...(u.noChecks === true ? { noChecks: true } : {}) })) } : {}),
    // the watched PRs with their repository (livestate.ts LiveWait.prRefs); absent in an older live file
    ...(Array.isArray(w.prRefs) ? { prRefs: w.prRefs.slice(0, 50).filter((u) => isObj(u) && int(u.n) !== null && str(u.repo)).map((u) => ({ n: u.n, repo: str(u.repo), host: str(u.host) })) } : {}),
  })) : [];
  const tasks = Array.isArray(raw.tasks) ? raw.tasks.filter(isObj).map((t) => ({ id: str(t.id), label: str(t.label), ageS: num(t.ageSeconds) })) : [];
  const asks = Array.isArray(raw.asks) ? raw.asks.filter((a) => isObj(a) && int(a.n) !== null).map((a) => ({ n: a.n, topic: str(a.topic) })) : [];
  const own = isObj(raw.own) ? num(raw.own.cost) : 0;
  const children = [];
  if (Array.isArray(raw.children)) {
    for (const c of raw.children) {
      const n = normNode(c, depth + 1, budget);
      if (n) children.push(n);
    }
  }
  return {
    key: str(raw.key), kind: str(raw.kind) || "session", name: str(raw.name), role: str(raw.role), rung: str(raw.rung),
    tier: str(raw.tier), model: str(raw.model), state: str(raw.state), glyph: str(raw.glyph), sym: str(raw.sym),
    hcTerminal: str(raw.hcTerminal), attach: str(raw.attach), regOpen: raw.regOpen === true, restartable: raw.restartable === true, child: str(raw.child), pid: int(raw.pid), machine: str(raw.machine), remoteStale: int(raw.remoteStale) ?? 0, parent: str(raw.parent),
    blockedS: int(raw.blocked_s), idleS: int(raw.idle_s), ended: raw.ended_s !== null && raw.ended_s !== undefined,
    cost: own, waits, tasks, asks, prs: normDots(raw.dots, repoUrl), repoUrl, children,
    repo: nameOf(raw.repo), branch: str(raw.branch),
    ...(normShow(raw.show) ? { show: normShow(raw.show) } : {}),
  };
}

const STATE_ALIAS = { pending: "run", running: "run", in_progress: "run", queued: "run", success: "ok", passed: "ok", pass: "ok", failure: "fail", failed: "fail", error: "fail" };

/** One check of a feed entry in either shape: a state string ("ok") or an object {n|name, state, label}. null when it has no known state. */
export function jobOf(c) {
  const raw = isObj(c) ? c.state : c;
  const key = typeof raw === "string" ? raw.toLowerCase() : "";
  const state = CHECK[STATE_ALIAS[key] ?? key];
  if (!state) return null;
  // `phase` (the tracker's tools.prPhases): 2 is a gate check, "ignore" a check that does not count; absent: phase 1
  return { name: isObj(c) ? str(c.n) || str(c.name) || str(c.label) : "", state, ...(isObj(c) && (c.phase === 2 || c.phase === "ignore") ? { phase: c.phase } : {}) };
}

function normOpenPrs(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const p of raw.slice(0, 300)) {
    if (!isObj(p) || int(p.number) === null) continue;
    const jobs = (Array.isArray(p.checks) ? p.checks : Array.isArray(p.jobs) ? p.jobs : []).map(jobOf).filter(Boolean);
    // `checks` holds the phase-1 states only: the dot, pill and counts read them
    out.push({
      number: p.number, checks: jobs.filter((j) => !j.phase).map((j) => j.state), jobs, url: isSafeHttpsUrl(p.url) ? p.url : "", repo: str(p.repo),
      state: str(p.state), headRepo: str(p.headRepo), ...prExtras(p), ...(p.tracked === true ? { tracked: true } : {}),
      ...(p.hiddenRepo === true ? { hiddenRepo: true } : {}), ...(str(p.author) ? { author: str(p.author).slice(0, 60) } : {}),
    });
  }
  return out;
}

// host with its port, as the watch key spells it (`host:8443`); URL.host is lowercase and drops a default port
const hostOf = (u) => { try { return new URL(u).host.toLowerCase(); } catch { return ""; } };
const keyHost = (h) => (h ? hostOf(`https://${h}`) : "");

/** Flags `unreviewed` on the PRs of a session node that its watch reported past the last reviewer PASS (`waits[].unreviewed`),
 *  matched by number, repository and host (an unknown repository or host on either side matches). Followed-only PRs have no entry. */
function markUnreviewed(n) {
  const marks = listOf(n.waits).flatMap((w) => listOf(w?.unreviewed));
  const facts = listOf(n.waits).flatMap((w) => listOf(w?.review));
  if (!marks.length && !facts.length) return;
  n.prs = listOf(n.prs).map((pr) => {
    const repo = nameOf(pr.repo || n.repoUrl).toLowerCase();
    const host = hostOf(pr.url) || hostOf(pr.repo) || hostOf(n.repoUrl);
    const same = (u) => u.n === pr.number && (!repo || !u.repo || repo === u.repo.toLowerCase()) && (!host || !u.host || host === keyHost(u.host));
    const hit = marks.some(same);
    const fact = facts.find(same);
    return hit || fact ? { ...pr, ...(hit ? { unreviewed: true } : {}), ...(fact ? { review: { state: fact.state, head: fact.head, ...(fact.noChecks ? { noChecks: true } : {}) } } : {}) } : pr;
  });
}

/** Puts each open feed PR on the sessions with the same repository and head branch (`node.repo`, `node.branch` from the live
 *  file), and on the session whose `waits[].prs` lists its number when the repository (or head repository) is the session's,
 *  whatever branch the session is on now; a PR a `waits[].prRefs` entry names (number and repository, host when both know
 *  one) attaches whatever the session's repository is; a PR already on the node (same number) is not added twice. Mutates
 *  the nodes `parseRadarDoc` just built. */
export function matchPrs(nodes, feed, depth = 0) {
  if (depth > MAX_DEPTH) return;
  for (const n of listOf(nodes)) {
    if (!isObj(n)) continue;
    const refs = listOf(n.waits).flatMap((w) => listOf(w?.prRefs));
    if (n.kind === "session" && (n.repo || refs.length > 0)) {
      const repo = n.repo.toLowerCase();
      const watched = new Set(listOf(n.waits).flatMap((w) => listOf(w?.prs)));
      for (const p of listOf(feed)) {
        if (!isObj(p) || p.state === "merged" || p.state === "closed") continue;
        const byBranch = Boolean(repo) && Boolean(n.branch) && p.branch === n.branch && nameOf(p.headRepo || p.repo).toLowerCase() === repo;
        const byWatch = Boolean(repo) && watched.has(p.number) && [p.repo, p.headRepo].some((r) => nameOf(r).toLowerCase() === repo);
        const byRef = refs.some((u) => u.n === p.number && nameOf(p.repo).toLowerCase() === u.repo.toLowerCase() && (!u.host || !(hostOf(p.url) || hostOf(p.repo)) || keyHost(u.host) === (hostOf(p.url) || hostOf(p.repo))));
        if (!byBranch && !byWatch && !byRef) continue;
        if (!n.prs.some((x) => x.number === p.number && (!x.repo || !p.repo || nameOf(x.repo) === nameOf(p.repo)))) n.prs.push({ ...p });
      }
    }
    markUnreviewed(n);
    matchPrs(n.children, feed, depth + 1);
  }
}

const FEED_FRESH_MS = 30 * 60 * 1000;

/** Drops from every node the PRs that are not open any more: a PR whose feed twin says merged or closed, and, while the feed is
 *  fresh (`at` within 30 minutes of `now`, both ms), a PR with a known repository that the feed covers (has an entry of) but
 *  does not list. A PR without a known repository, a stale feed or an uncovered repository leaves the chip. Mutates the nodes. */
export function dropClosedPrs(nodes, feed, at, now, depth = 0) {
  if (depth > MAX_DEPTH) return;
  const fresh = Number.isFinite(at) && Number.isFinite(now) && now - at <= FEED_FRESH_MS;
  const covered = new Set(listOf(feed).filter((f) => isObj(f) && f.tracked !== true).map((f) => nameOf(f.repo).toLowerCase()).filter(Boolean));
  for (const n of listOf(nodes)) {
    if (!isObj(n)) continue;
    n.prs = listOf(n.prs).filter((p) => {
      const twin = twinOf(p, feed, n.repoUrl);
      if (twin) return twin.state !== "merged" && twin.state !== "closed";
      const repo = (nameOf(p.repo || n.repoUrl) || nameOf(str(p.url).replace(/\/pull\/\d+\/?$/, ""))).toLowerCase();
      return !(fresh && repo && covered.has(repo));
    });
    dropClosedPrs(n.children, feed, at, now, depth + 1);
  }
}

/** `{nodes, openPrs}` from the text of `foreman radar --json`, or null when the text is not a radar document. */
export function parseRadarDoc(text, machine = null) {
  let doc;
  try { doc = JSON.parse(text); } catch { return null; }
  if (!isObj(doc) || !Array.isArray(doc.roots)) return null;
  const budget = { left: MAX_NODES };
  const nodes = doc.roots.map((r) => normNode(r, 0, budget)).filter(Boolean);
  const at = typeof doc.openPrsAt === "string" ? Date.parse(doc.openPrsAt) : NaN;
  const openPrs = normOpenPrs(doc.openPrs);
  if (machine) { // a remote machine's own tree: its nodes are that machine's local sessions (no Restart from here)
    const mark = (n) => { n.remoteTree = true; n.children.forEach(mark); };
    nodes.forEach(mark);
  }
  matchPrs(nodes, openPrs);
  dropClosedPrs(nodes, openPrs, at, Date.parse(doc.now));
  const trackedAt = typeof doc.trackedAt === "string" ? Date.parse(doc.trackedAt) : NaN;
  const trackedN = Number.isInteger(doc.trackedN) && doc.trackedN > 0 ? doc.trackedN : 0;
  const strip = machine ? null : parseStrip(doc.strip); // only this computer's strip is drawn
  const watch = normWatch(doc.watch);
  const watchSources = int(doc.watchSources) > 0 ? doc.watchSources : 0;
  const prAuthors = (Array.isArray(doc.prAuthors) ? doc.prAuthors : []).filter((a) => typeof a === "string" && a.trim()).slice(0, 50).map((a) => a.slice(0, 80));
  const machines = parseMachines(doc.machines);
  const updates = normUpdates(doc.updates);
  return { nodes, openPrs, ...(updates.length ? { updates } : {}), ...(doc.updatesBlocked === true ? { updatesBlocked: true } : {}), ...(Object.keys(machines).length ? { machines } : {}), ...(Object.keys(watch).length ? { watch } : {}), ...(watchSources ? { watchSources } : {}), ...(prAuthors.length ? { prAuthors } : {}), ...(Number.isFinite(at) ? { openPrsAt: at } : {}), ...(trackedN ? { trackedN } : {}), ...(doc.trackedOff === true ? { trackedOff: true } : {}), ...(Number.isFinite(trackedAt) ? { trackedAt } : {}), ...(strip ? { strip } : {}) };
}

/** The root nodes of the radar document, normalized; [] for anything else. */
export function parseRadar(text) {
  return parseRadarDoc(text)?.nodes ?? [];
}

// ---- package updates -----------------------------------------------------------------------------------------
// `updates` and `updatesBlocked` of the radar document (docs/herdr.md "Package updates"): the waiting updates of a machine's own Pi packages and its
// update runs that stopped halfway. Names, versions and branches come from registries and git servers: data to show, checked here again.

const MAX_UPDATES = 20;
const MAX_UNDO = 4000;
const PACKAGE_NAME = /^(?:@[a-z0-9~][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*$/i;

function normUpdates(v) {
  return listOf(v).filter(isObj).slice(0, MAX_UPDATES).flatMap((u) => {
    if (u.interrupted === true) {
      const undo = str(u.undoLine);
      // a cut or altered command must never be shown as one to run
      const undoLine = undo.length <= MAX_UNDO && !/[\u0000-\u001f\u007f-\u009f]/.test(undo) ? undo : "";
      return [{ name: label(u.name, 214) || "a package", interrupted: true, undoLine }];
    }
    if (typeof u.name !== "string" || u.name.length > 214 || !PACKAGE_NAME.test(u.name)) return [];
    const branch = label(u.branch, 200);
    const latest = label(u.latest, 64);
    return branch || latest ? [{ name: u.name, installed: label(u.installed, 64), latest, ...(branch ? { branch } : {}) }] : [];
  });
}

/** The line of one waiting update. */
export function updateText(u) {
  const installed = u.installed ? ` (installed ${u.installed})` : "";
  return u.branch ? `${u.name}: new commits on ${u.branch}${installed}` : `${u.name} ${u.latest}${installed}`;
}

/** What the sidebar draws, from the radar records ([key, record] pairs): one group per machine with entries. `title` is "" when only this computer
 *  has some. `handOver`: the entry may start an agent; only on this computer, and never while an update run there is interrupted or running. */
export function updateGroups(records) {
  const groups = [...records].filter(([, rec]) => isObj(rec) && rec.ok && listOf(rec.updates).length > 0)
    .map(([key, rec]) => ({ key, entries: rec.updates.map((u) => ({ ...u, handOver: key === "local" && rec.updatesBlocked !== true && u.interrupted !== true })) }));
  const titled = groups.length > 1 || groups.some((g) => g.key !== "local");
  return groups.map((g) => ({ ...g, title: !titled ? "" : g.key === "local" ? "This computer" : g.key }));
}

/** The arguments of `hc run` for the start `foreman update-check --hand-over --json` printed, or null for anything else. A kept terminal without a
 *  parent; its name comes from the update folder (`<slug>-<6 hex>-<stamp>`) and has at most 32 characters. */
export function handOverRun(text) {
  let doc;
  try { doc = JSON.parse(text); } catch { return null; }
  const word = (v) => typeof v === "string" && v !== "" && !v.includes("\0");
  if (!isObj(doc) || !word(doc.cwd) || !isObj(doc.env) || !word(doc.env.PATH) || !word(doc.env.PI_CODING_AGENT_DIR)) return null;
  if (!Array.isArray(doc.argv) || doc.argv.length < 2 || !doc.argv.every(word)) return null;
  const m = /([a-z0-9-]+)-([0-9a-f]{6})-[0-9TZ]+$/.exec(doc.cwd);
  if (!m) return null;
  return ["run", "--json", "--bg", "--no-notify", "--keep", "--no-parent", "--cwd", doc.cwd, "--name", `update-${m[1].slice(0, 18)}-${m[2]}`,
    "--", "env", "-u", "HERDR_ENV", "-u", "HERDR_PANE_ID", `PATH=${doc.env.PATH}`, `PI_CODING_AGENT_DIR=${doc.env.PI_CODING_AGENT_DIR}`, ...doc.argv];
}

/** Why a hand-over gave no start: the refusal foreman printed, else what `openFailure` says. */
export function handOverRefusal(r) {
  let error;
  try { error = JSON.parse(r?.stdout)?.error; } catch { /* no JSON: an older foreman, or it did not run */ }
  return (typeof error === "string" ? plainLine(error).slice(0, 600) : "") || openFailure(r) || "foreman gave no usable answer";
}

// ---- status strip --------------------------------------------------------------------------------------------
// `strip` of the local radar document (docs/herdr.md "Status strip"): validated here, drawn by main.js from the lines below.

const STRIP_MAX_HISTORY = 60;
const STRIP_MAX_DISKS = 8;
const STRIP_MAX_QUOTAS = 12;
const STRIP_MAX_REASONS = 6;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const finite = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const tone = (v, allowed) => (typeof v === "string" && allowed.includes(v) ? v : "neutral");
const LOAD_TONES = ["neutral", "amber", "red"];
const QUOTA_TONES = ["neutral", "green", "amber", "red"];
const label = (v, max = 40) => str(v).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);

const STRIP_DISK_LABEL = 200;
const diskLabel = (v) => cutMiddle(label(v, Infinity), STRIP_DISK_LABEL); // a path keeps its real end

/** The strip of a radar document, validated: null (nothing to draw), `{stale: true}`, or
 *  `{at, cpu, mem, level, disks, quotas}` (a part that is off is null / []). Lists are bounded, percentages clamped, an unknown tone is neutral. */
export function parseStrip(raw) {
  if (!isObj(raw)) return null;
  if (raw.stale === true) return { stale: true };
  if (raw.version !== 1) return null;
  const pct = (v) => { const n = finite(v); return n === null ? null : clamp(n, 0, 100); };
  const cpu = isObj(raw.cpu)
    ? { pct: pct(raw.cpu.pct), history: listOf(raw.cpu.history).map(finite).filter((v) => v !== null).slice(-STRIP_MAX_HISTORY).map((v) => clamp(v, 0, 100)), tone: tone(raw.cpu.tone, LOAD_TONES) }
    : null;
  const mb = (v) => { const n = finite(v); return n === null ? null : Math.max(0, n); };
  const mem = isObj(raw.mem) ? { pct: pct(raw.mem.pct), usedMB: mb(raw.mem.usedMB), totalMB: mb(raw.mem.totalMB), tone: tone(raw.mem.tone, LOAD_TONES) } : null;
  if (mem && mem.totalMB > 0) {
    const used = finite(raw.mem.swapUsedMB);
    if (used !== null && used >= 0 && LOAD_TONES.includes(raw.mem.swapTone)) {
      mem.swapUsedMB = used;
      mem.swapTone = raw.mem.swapTone;
    }
  }
  const level = isObj(raw.level)
    ? { level: label(raw.level.level, 12) || "ok", reasons: listOf(raw.level.reasons).filter((r) => typeof r === "string").map((r) => label(r, 40)).filter(Boolean).slice(0, STRIP_MAX_REASONS) }
    : null;
  const disks = listOf(raw.disks).filter(isObj).slice(0, STRIP_MAX_DISKS).map((d) => (d.missing === true
    ? { label: diskLabel(d.label), missing: true, auto: d.auto === true }
    : { label: diskLabel(d.label), missing: false, auto: d.auto === true, usedPct: pct(d.usedPct), freeGB: finite(d.freeGB) === null ? null : Math.max(0, d.freeGB), tone: tone(d.tone, LOAD_TONES) }));
  const quotas = listOf(raw.quotas).filter(isObj).slice(0, STRIP_MAX_QUOTAS).map((q) => {
    const used = finite(q.used);
    const reset = typeof q.resetsAt === "string" ? Date.parse(q.resetsAt) : NaN;
    const amount = finite(q.amount) !== null && Math.abs(q.amount) < 1e9 ? Math.round(q.amount * 100) / 100 : null;
    return {
      label: label(q.label) || label(q.key),
      amount,
      unit: amount === null ? "" : label(q.unit, 4),
      used: used === null ? null : clamp(used, 0, 2),
      pace: finite(q.pace) === null ? null : clamp(q.pace, 0, 1),
      resetsAt: Number.isFinite(reset) ? reset : null,
      tone: tone(q.tone, QUOTA_TONES),
    };
  });
  const at = typeof raw.at === "string" ? Date.parse(raw.at) : NaN;
  return { at: Number.isFinite(at) ? at : null, cpu, mem, level, disks, quotas };
}

/** Height in px (1 to `max`) of one sparkline bar per value (0 to 100), oldest first; at most the last `count` values. A flat or zero history keeps 1 px bars. */
export function sparkHeights(values, max = 12, count = 16) {
  return listOf(values).slice(-count).map((v) => clamp(Math.round((clamp(num(v), 0, 100) / 100) * max), 1, max));
}

/** The filled share (0 to 1) of a bar for `pct` (0 to 100), or of a usage bar for `used` (0 to 2 as a fraction; over 1 fills the track). */
export function fillFraction(value, scale = 100) {
  return clamp(num(value) / scale, 0, 1);
}

/** The position (0 to 1) of the pace marker on a usage track; null without a pace. */
export function markerFraction(pace) {
  return typeof pace === "number" && Number.isFinite(pace) ? clamp(pace, 0, 1) : null;
}

/** "Thu 21:00" within 7 days of `now` (local time), else "1 Dec"; "" without a reset time. */
export function resetText(resetsAt, now) {
  if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt)) return "";
  const d = new Date(resetsAt);
  if (resetsAt - now <= 7 * 86400000) return `${WEEKDAYS[d.getDay()]} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

const pctText = (v) => (v === null || v === undefined ? "—" : `${Math.round(v)}%`);
/** `s` cut to `w` chars with "…" in the middle, the larger share kept at the end (the end of a path names it); shorter text stays. */
export const cutMiddle = (s, w) => {
  if (s.length <= w) return s;
  const tail = Math.ceil((w - 1) * 0.6);
  return `${s.slice(0, w - 1 - tail)}…${s.slice(s.length - tail)}`;
};

/** The short name of a disk (the row reads "Disk" plus this): "" for the default disk (`auto`), "C:" for a drive form (`c:`, `C:\`, `C:/`) or a WSL drive mount
 *  (`/mnt/c`), "/" for the root, else the last folder (UNC `\\server\share` gives `share`). */
export function diskName(raw, auto = false) {
  if (auto) return "";
  const text = str(raw).trim();
  const drive = /^([A-Za-z]):[\\/]?$/.exec(text) ?? /^\/mnt\/([A-Za-z])\/?$/.exec(text);
  if (drive) return `${drive[1].toUpperCase()}:`;
  if (/^[\\/]+$/.test(text)) return text.startsWith("/") ? "/" : "\\";
  const trimmed = text.replace(/[\\/]+$/, "");
  return trimmed.split(/[\\/]/).pop() || trimmed;
}
const diskRowName = (d) => { const n = diskName(d.label, d.auto); return n ? `Disk ${n}` : "Disk"; };

const STALE_TEXT = "● no session measuring";
const levelTone = (level) => (level.level === "critical" ? "red" : level.level === "high" ? "amber" : "neutral");
const gbText = (mb) => `${Math.round(mb / 1024)}`;
const swapText = (mb) => `${mb < 10240 ? (mb / 1024).toFixed(1) : gbText(mb)} GB`;

/** The unfolded strip as `{head, rows}`; null draws nothing.
 *  `head`: `{level: {text, tone} | null, reasons, stale}` (level off: null, the head reads "Status"; stale: the "no session measuring" level, no rows).
 *  `rows`: `{id, kind: "cpu" | "mem" | "swap" | "disk" | "quota", name, bar: {frac, marker} | null, spark: [heights in px] | null, value: {text, tone, measured}, extra, extraTone?}`:
 *  the columns name, bar (or spark), percent, one extra text ("" for none). A dash row has no bar; `measured` is false for a dash, so it stays dim. */
export function stripRows(strip, now = Date.now()) {
  if (!isObj(strip)) return null;
  if (strip.stale) return { head: { level: { text: STALE_TEXT, tone: "neutral" }, reasons: "", stale: true }, rows: [] };
  const rows = [];
  const value = (text, toneName, measured) => ({ text, tone: measured ? toneName : "neutral", measured });
  if (strip.cpu) {
    const c = strip.cpu;
    rows.push({ id: "cpu", kind: "cpu", name: "CPU", bar: null, spark: c.history.length ? sparkHeights(c.history) : null, value: value(pctText(c.pct), c.tone, c.pct !== null), extra: "" });
  }
  if (strip.mem) {
    const m = strip.mem;
    const sized = m.usedMB !== null && m.usedMB !== undefined && m.totalMB !== null && m.totalMB !== undefined;
    rows.push({ id: "mem", kind: "mem", name: "Memory", bar: m.pct === null ? null : { frac: fillFraction(m.pct), marker: null }, spark: null, value: value(pctText(m.pct), m.tone, m.pct !== null), extra: sized ? `${gbText(m.usedMB)} / ${gbText(m.totalMB)} GB` : "" });
    if (m.swapUsedMB !== undefined) {
      const pct = 100 * (m.swapUsedMB / m.totalMB);
      rows.push({ id: "swap", kind: "swap", name: "Swap", bar: { frac: fillFraction(pct), marker: null }, spark: null,
        value: value(pctText(pct), m.swapTone, true), extra: swapText(m.swapUsedMB), extraTone: m.swapTone });
    }
  }
  strip.disks.forEach((d, i) => {
    const dash = d.missing || d.usedPct === null;
    rows.push({
      id: `disk:${i}`, kind: "disk", name: diskRowName(d), spark: null,
      bar: dash ? null : { frac: fillFraction(d.usedPct), marker: null },
      value: dash ? value("—", "neutral", false) : value(pctText(d.usedPct), d.tone, true),
      extra: d.missing ? "not found" : d.freeGB === null ? "" : `${Math.round(d.freeGB)} GB free`,
    });
  });
  strip.quotas.forEach((q, i) => {
    const money = q.amount !== null && q.amount !== undefined;
    const dash = q.used === null && !money; // an amount-only row is a balance, not a dash
    const extra = money ? `${q.amount.toFixed(2)} ${q.unit ?? ""}`.trim() : dash || q.used === null ? "" : resetText(q.resetsAt, now);
    rows.push({
      id: `quota:${i}`, kind: "quota", name: q.label, spark: null,
      bar: q.used === null ? null : { frac: fillFraction(q.used, 1), marker: markerFraction(q.pace) },
      value: q.used === null ? (dash ? value("—", "neutral", false) : value("", "neutral", false)) : value(`${Math.round(q.used * 100)}%`, q.tone, true),
      extra,
    });
  });
  const level = strip.level ? { text: `● ${strip.level.level}`, tone: levelTone(strip.level) } : null;
  if (!level && rows.length === 0) return null;
  const reasons = strip.level && strip.level.level !== "ok" ? strip.level.reasons.join(", ") : "";
  return { head: { level, reasons, stale: false }, rows };
}

/** The folded strip: level, CPU, Mem, amber/red Swap and the first disk, when present; "Status" for none of them. */
export function stripSummary(strip) {
  if (!isObj(strip)) return [];
  if (strip.stale) return [{ text: STALE_TEXT, tone: "neutral" }];
  const segs = [];
  const lead = () => (segs.length ? "  " : "");
  if (strip.level) {
    const toneOf = levelTone(strip.level);
    segs.push({ text: `● ${strip.level.level}`, tone: toneOf, group: "level", value: true });
  }
  const add = (group, name, pct, toneName) => {
    segs.push({ text: `${lead()}${name} `, tone: "neutral", group }, { text: pctText(pct), tone: toneName, group, ...(pct !== null && pct !== undefined ? { value: true } : {}) });
  };
  if (strip.cpu) add("cpu", "CPU", strip.cpu.pct, strip.cpu.tone);
  if (strip.mem) {
    const m = strip.mem;
    add("mem", "Mem", m.pct, m.tone);
    if (m.swapUsedMB !== undefined && (m.swapTone === "amber" || m.swapTone === "red")) {
      segs.push({ text: `${lead()}Swap `, tone: "neutral", group: "swap" }, { text: swapText(m.swapUsedMB), tone: m.swapTone, group: "swap", value: true });
    }
  }
  const d = strip.disks[0];
  if (d) add("disk", "Disk", d.missing ? null : d.usedPct, d.tone ?? "neutral");
  return segs.length ? segs : [{ text: "Status", tone: "neutral" }];
}

// ---- tree ----------------------------------------------------------------------------------------------------

/** Fresh node copies with `sessions` and `workers` lists. A `parent` key that names another node in the set links it
 *  there (radar nests children already); top-most sessions are the session nodes that have no parent. Returns them. */
export function buildTree(nodes) {
  const copies = new Map();
  const all = [];
  const up = new Map();
  const walk = (n, depth) => {
    if (copies.has(n) || depth > MAX_DEPTH || all.length > MAX_NODES) return copies.get(n) ?? null;
    const c = { ...n, children: [] };
    copies.set(n, c);
    all.push(c);
    for (const k of Array.isArray(n.children) ? n.children : []) {
      if (!isObj(k)) continue;
      const kc = walk(k, depth + 1);
      if (kc && !up.has(kc)) { up.set(kc, c); c.children.push(kc); }
    }
    return c;
  };
  for (const n of Array.isArray(nodes) ? nodes : []) if (isObj(n)) walk(n, 0);
  const byKey = new Map(all.filter((n) => n.kind === "session" && n.key).map((n) => [n.key, n]));
  for (const n of all) {
    if (n.kind !== "session" || !n.parent || up.has(n)) continue;
    const p = byKey.get(n.parent);
    if (!p || p === n) continue;
    let a = p;
    while (a && a !== n) a = up.get(a);
    if (a === n) continue; // cycle
    up.set(n, p);
    p.children.push(n);
  }
  for (const n of all) {
    n.sessions = n.children.filter((c) => c.kind === "session");
    n.workers = n.children.filter((c) => c.kind !== "session");
  }
  return all.filter((n) => n.kind === "session" && !up.has(n));
}

/** Every session node of the trees, depth first. */
export function allSessions(tops) {
  const out = [];
  const visit = (n, d) => {
    if (!n || d > MAX_DEPTH) return;
    if (n.kind === "session") out.push(n);
    for (const c of n.sessions ?? []) visit(c, d + 1);
  };
  for (const t of Array.isArray(tops) ? tops : []) visit(t, 0);
  return out;
}

const pidOf = (a) => int(a?.pid) ?? int(a?.foreground?.pid);

/** Map agent address -> session node. Join on `hcTerminal` == the agent's terminal address (`machine/` prefix for an agent of
 *  a remote space: pass that machine), only nodes that are not done and not themselves remote; when both sides have a pid
 *  they must match, unless the node is live (not lost, stale or ended): a resumed session's terminal pid is its shell's, so a
 *  live node joins by the address alone. An agent without a `hcTerminal` match joins the live local node with the same pid (a session started by hand
 *  in an hc terminal); a node matched by `hcTerminal` or in `taken` is never used for that. */
export function joinAgents(agents, tree, machine = null, taken = new Set()) {
  const out = new Map();
  if (!Array.isArray(agents)) return out;
  const prefix = machine ? `${machine}/` : "";
  const byTerminal = new Map();
  for (const n of allSessions(tree)) {
    if (!n.hcTerminal || n.state === "done" || n.machine) continue;
    const prev = byTerminal.get(n.hcTerminal);
    const live = !isEnded(n) && n.state !== "lost" && n.state !== "stale";
    if (!prev || (isEnded(prev) && !isEnded(n)) || (live && (prev.state === "lost" || prev.state === "stale"))) byTerminal.set(n.hcTerminal, n);
  }
  for (const a of agents) {
    const addr = str(a?.address);
    if (!addr || (machine ? !addr.startsWith(prefix) : addr.includes("/"))) continue;
    const n = byTerminal.get(addr.slice(prefix.length));
    if (!n) continue;
    const pid = pidOf(a);
    const live = !isEnded(n) && n.state !== "lost" && n.state !== "stale";
    if (!live && pid !== null && n.pid !== null && pid !== n.pid) continue;
    out.set(addr, n);
  }
  if (machine) return out;
  const used = new Set([...out.values(), ...taken]);
  const byPid = new Map();
  for (const n of allSessions(tree)) {
    if (n.pid !== null && n.state !== "done" && !isEnded(n) && !n.machine && !used.has(n) && !byPid.has(n.pid)) byPid.set(n.pid, n);
  }
  for (const a of agents) {
    const addr = str(a?.address);
    const pid = pidOf(a);
    if (!addr || addr.includes("/") || out.has(addr) || pid === null) continue;
    const n = byPid.get(pid);
    if (!n || used.has(n)) continue;
    used.add(n);
    out.set(addr, n);
  }
  return out;
}

/** Map pane-less child terminal address -> session node. `kids` are terminal records (herdr `terminals()`), joined like agents on
 *  `hcTerminal` == the address (`machine/` prefix: pass that machine). Nodes in `taken` (already shown under a paned agent) are
 *  not used; a node joins one terminal only. A live node (not lost or stale, not ended) joins its terminal by the address alone: a
 *  pane-less child's pid is its launch shell's, not the session's. The other records go through joinAgents (its pid rules). */
export function joinChildren(kids, tree, machine = null, taken = new Set()) {
  const out = new Map();
  const used = new Set(taken);
  const prefix = machine ? `${machine}/` : "";
  const byTerminal = new Map();
  for (const n of allSessions(tree)) {
    if (!n.hcTerminal || n.state === "done" || isEnded(n) || n.machine || n.state === "lost" || n.state === "stale") continue;
    byTerminal.set(n.hcTerminal, [...(byTerminal.get(n.hcTerminal) ?? []), n]);
  }
  for (const k of Array.isArray(kids) ? kids : []) {
    const addr = str(k?.address);
    if (!addr || (machine ? !addr.startsWith(prefix) : addr.includes("/"))) continue;
    const n = (byTerminal.get(addr.slice(prefix.length)) ?? []).find((x) => !used.has(x));
    if (!n) continue;
    used.add(n);
    out.set(addr, n);
  }
  for (const [addr, n] of joinAgents(kids, tree, machine, taken)) {
    if (out.has(addr) || used.has(n)) continue;
    used.add(n);
    out.set(addr, n);
  }
  // The first seconds of a session: its node has no `hcTerminal` yet (no live file) but its terminal is listed, named by the node's key
  // (the hc name of the registry child). A local node without `hcTerminal` that is not ended joins the terminal of that name.
  if (!machine) {
    const byKey = new Map();
    for (const n of allSessions(tree)) if (!n.hcTerminal && n.key && n.state !== "done" && !isEnded(n) && !n.machine) byKey.set(n.key, n);
    for (const k of Array.isArray(kids) ? kids : []) {
      const addr = str(k?.address);
      const n = byKey.get(str(k?.name));
      if (!addr || addr.includes("/") || out.has(addr) || !n || used.has(n) || taken.has(n)) continue;
      used.add(n);
      out.set(addr, n);
    }
  }
  return out;
}

// ---- rows ----------------------------------------------------------------------------------------------------

/** Cost as the TUI sidebar prints it. */
export function fmtCost(c) {
  const v = num(c);
  return v >= 100 ? `$${v.toFixed(0)}` : `$${v.toFixed(2)}`;
}

export function fmtAge(s) {
  const v = Math.max(0, Math.floor(num(s)));
  if (v < 60) return `${v}s`;
  if (v < 3600) return `${Math.floor(v / 60)}m`;
  if (v < 86400) return `${Math.floor(v / 3600)}h`;
  return `${Math.floor(v / 86400)}d`;
}

const STRIP_STALE_MS = 20000; // the local radar record older than this no longer shows its strip values

/** "stale <age>" when the local radar record `rec` was last read good more than STRIP_STALE_MS before `now` (the age in s, then m, h, d), else "".
 *  A record without `okAt` (sample mode) or a failed one is never stale: it says nothing about an age. */
export function stripStale(rec, now = Date.now()) {
  if (!rec?.ok || !Number.isFinite(rec.okAt) || now - rec.okAt <= STRIP_STALE_MS) return "";
  return `stale ${fmtAge((now - rec.okAt) / 1000)}`;
}

const LAST_UPDATE_MS = 10000; // the local radar data older than this (about three missed 3 s rounds) shows the time of its last good read (D2: a constant, no setting)

/** "last update HH:MM:SS" (the local time of the last good read) when the local radar record `rec` was read good more than LAST_UPDATE_MS before `now`,
 *  else "". A failed record, a record without okAt (sample mode) or fresh data has no line. */
export function lastUpdateText(rec, now = Date.now()) {
  if (!rec?.ok || !Number.isFinite(rec.okAt) || now - rec.okAt <= LAST_UPDATE_MS) return "";
  const d = new Date(rec.okAt);
  const p = (n) => String(n).padStart(2, "0");
  return `last update ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** A gap in milliseconds as "<1m", minutes, hours or days. */
export function fmtSince(ms) {
  const mins = Math.floor(Math.max(0, num(ms)) / 60000);
  const steps = [[1440, "d"], [60, "h"], [1, "m"]];
  const hit = steps.find(([size]) => mins >= size);
  return hit ? `${Math.floor(mins / hit[0])}${hit[1]}` : "<1m";
}

/** What a radar record shows, as a string: its parsed document with every age replaced by the label the sidebar draws for it (`fmtAge`), plus
 *  `ok`, the open PRs and their time, the strip and the package updates. Two polls with an equal key draw the same, so the second one needs no redraw. */
export function radarKey(rec) {
  if (!isObj(rec) || !rec.ok) return "off";
  return JSON.stringify([stripNodes(rec), rec.openPrs ?? null, rec.openPrsAt ?? null, rec.strip ?? null, rec.updates ?? [], rec.updatesBlocked === true]);
}

/** The nodes of a radar record as `radarKey` has them (every age as its `fmtAge` label, ended runs left out: the mod draws only runs
 *  that have not ended, so 400 finished runs cost the key nothing and a run that ends changes it). */
function stripNodes(rec) {
  const age = (v) => (v === null || v === undefined ? null : fmtAge(v));
  const live = (c) => !(isObj(c) && c.kind === "run" && c.ended); // an ended run is not drawn, so it is not in the key
  const strip = (n) => (isObj(n)
    ? { ...n, blockedS: age(n.blockedS), waits: listOf(n.waits).map((w) => ({ ...w, ageS: age(w?.ageS), leftS: age(w?.leftS) })), tasks: listOf(n.tasks).map((t) => ({ ...t, ageS: age(t?.ageS) })), children: listOf(n.children).filter(live).map(strip) }
    : n);
  return listOf(rec.nodes).map(strip);
}

/** The session part of `radarKey`: what the sessions of a record draw, without the open PRs, the strip, `watch` and `prAuthors`. A change of it
 *  always changes `radarKey` too. The watch window's PR list is valid for the render that had an equal key. */
export function sessionsKey(rec) {
  return !isObj(rec) || !rec.ok ? "off" : JSON.stringify(stripNodes(rec));
}

/** Status shown for an hc child terminal: the agent list wins over the terminal's own status. */
export function workerStatus(own, listed) {
  const map = { error: "blocked", done: "idle" };
  const s = listed ?? own;
  return map[s] ?? s;
}

const GLYPHS = {
  working: { kind: "spin", tone: "working", hollow: false },
  blocked: { kind: "pill", tone: "blocked", hollow: false },
  idle: { kind: "dot", tone: "idle", hollow: true },
  done: { kind: "dot", tone: "done", hollow: false },
  agents: { kind: "spin", tone: "working", hollow: false },
  bg: { kind: "square", tone: "working", hollow: false },
  waiting: { kind: "dot", tone: "muted", hollow: true },
};

/** How a status is drawn: {kind: "spin"|"pill"|"dot", tone: theme colour name, hollow}; unknown statuses are a dim filled dot. */
export function glyphSpec(status) {
  const hit = typeof status === "string" && Object.hasOwn(GLYPHS, status) ? GLYPHS[status] : null;
  return { ...(hit ?? { kind: "dot", tone: "dim", hollow: false }) };
}

/** Live hc children below an address as flat rows {term, depth, last}; last[i] is true when the ancestor at level i was the final sibling. */
export function childTerminals(all, address) {
  if (!Array.isArray(all)) return [];
  const out = [];
  const seen = new Set([address]);
  const walk = (parent, last) => {
    const kids = all.filter((k) => isObj(k) && k.parent === parent && k.state === "live");
    kids.forEach((term, i) => {
      if (seen.has(term.address)) return;
      seen.add(term.address);
      const flags = [...last, i === kids.length - 1];
      out.push({ term, depth: flags.length, last: flags });
      walk(term.address, flags);
    });
  };
  walk(address, []);
  return out;
}

/** Colours of the PR dot fill and the card groups from a theme `t`. Green is the ANSI green (the theme `done` is blue), amber the ANSI yellow. */
export function prTones(t) {
  return { green: t.ansi2 ?? t.ansi10 ?? t.done ?? t.working, red: t.blocked, amber: t.ansi3 ?? t.ansi11 ?? t.working, dim: t.dim, blue: t.ansi4 ?? t.ansi12 ?? t.done ?? t.working, violet: t.ansi5 ?? t.ansi13 ?? t.muted ?? t.dim };
}

/** Colour role of a PR check dot: green ok, red fail, amber (warning) pending, dim otherwise. */
export function checkTone(state) {
  return state === "ok" ? "ok" : state === "fail" ? "fail" : state === "pending" ? "warning" : "dim";
}

export function shortModel(m) {
  return str(m).replace(/^.*\//, "").replace(/^claude-/, "").replace(/-\d{8}$/, "");
}

/** Own cost plus every nested session's. */
export function totalCost(node) {
  let sum = 0;
  for (const s of allSessions([node])) sum += num(s.cost);
  return sum;
}

/** A session that is over without the "done" mark: closed by its owner, finished (its remote terminal ended), or lost (its process vanished).
 *  A lost or stale one (heartbeat long silent) with a live hc terminal (`liveHc`, set by the render) or an open registry entry
 *  (`regOpen`) is only late, not over. */
export const isEnded = (n) => n.state === "closed" || n.state === "finished" || ((n.state === "lost" || n.state === "stale") && !n.liveHc && !n.regOpen);
/** The child id that `foreman session restart` takes for an ended node radar flagged `restartable` (radar decides; never a node of a remote machine's own tree, `remoteTree`; the mod only
 *  checks the node is drawn as ended), else "". A lost remote node with a live terminal or an open entry is not ended. */
export const restartChild = (n) => (isObj(n) && n.restartable === true && !n.remoteTree && n.child && isEnded(n) ? n.child : "");

export function sessionCount(node) {
  return allSessions([node]).filter((s) => !isEnded(s)).length;
}

/** The one state of a PR that the chip colour, the sort and the summary share: "fail" (red chip), "pending" (a job runs or the merge
 *  is blocked or behind, and none failed), "ok" (green) or "none" (no checks known). */
export function prState(pr) {
  const d = prDotState(pr);
  return d.fill === "red" ? "fail" : d.fill === "violet" ? "wip" : d.pulse || d.fill === "amber" ? "pending" : d.fill === "blue" ? "unreviewed" : d.fill === "green" ? "ok" : "none";
}

const urgency = (pr) => ({ fail: 0, pending: 1, unreviewed: 2, wip: 4 })[prState(pr)] ?? 3;

/** The open PRs of a list, each once (its URL, else repo and number): a merged or closed one and a repeat are dropped. */
function openOnce(prs) {
  const seen = new Set();
  return (Array.isArray(prs) ? prs : []).filter((p) => {
    if (!isObj(p) || p.state === "merged" || p.state === "closed") return false;
    const id = urlKey(p.url) || `${str(p.repo)}#${p.number}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/** Failing first, then pending, then green; newest (highest number) first inside each. */
export function sortPrs(prs) {
  return openOnce(prs)
    .slice().sort((a, b) => urgency(a) - urgency(b) || num(b.number) - num(a.number));
}

/** "N PRs · k failing · m pending", "N PRs · all green" (every PR ok), or just "N PRs" (no CI data); "" for none. Merged and closed PRs are not counted. */
export function prSummary(prs) {
  const list = openOnce(prs);
  if (!list.length) return "";
  const noun = `${list.length} PR${list.length === 1 ? "" : "s"}`;
  if (list.every((p) => prState(p) === "none")) return noun;
  const failing = list.filter((p) => urgency(p) === 0).length;
  const pending = list.filter((p) => urgency(p) === 1).length;
  const unrev = list.filter((p) => prState(p) === "unreviewed").length;
  const wip = list.filter((p) => prState(p) === "wip").length;
  const parts = [failing && `${failing} failing`, pending && `${pending} pending`, unrev && `${unrev} not reviewed`, wip && `${wip} in progress`].filter(Boolean);
  const rest = parts.length ? parts : list.every((p) => prState(p) === "ok") ? ["all green"] : [];
  return [noun, ...rest].join(" · ");
}

/** A session's PRs are lines below its row, whatever their number (`inline` stays empty). */
export function splitPrs(prs) {
  return { inline: [], below: sortPrs(prs) };
}

/** The chips of a session row's title row, the same for every row: up to INLINE_MAX PRs as chips; more are one chip of the most
 *  urgent PR with `more` (the others, in order) for its "+N". */
export function chipPrs(prs) {
  const s = sortPrs(prs);
  return s.length > INLINE_MAX ? { chips: [s[0]], more: s.slice(1) } : { chips: s, more: [] };
}

/** The state a PR's dot shows, in words (the chip's hover card names it): the colours are not explained anywhere else. */
export function prStateText(pr) {
  const d = prDotState(pr);
  const base = baseDot(pr);
  const p = pillOf(pr, base);
  if (p.state === "wip") return d.pulse ? "work in progress, CI running" : "work in progress";
  if (p.state === "unreviewed") return "CI passing, not reviewed";
  if (p.state === "ready") return p.reviewed ? "ready to merge" : "ready to merge (CI passing, no review claim)";
  if (p.state === "required") return "checks passed, waiting on required checks";
  if (p.state === "waiting") return `${base.fill === "green" ? "CI passing" : "no CI checks"}, ${p.merge === "behind" ? "branch behind" : "merge blocked"}`;
  return d.fill === "red" ? (d.pulse ? "CI failing, still running" : "CI failing") : d.pulse ? "CI running" : d.fill === "green" ? "CI passing" : "no CI checks";
}

/** The gate state of a PR in words (`gate waiting|running|failed|passed`, from the tracker's `gate`); "" without a gate. The text only: the dot and pill never read it. */
export function prGateText(pr) {
  return isObj(pr?.gate) && GATE_STATES.includes(pr.gate.state) ? `gate ${pr.gate.state}` : "";
}

const LEGEND_HEAD = "1111111111111111111111111111111111111111";
const legendPr = (over = {}) => ({ number: 1, head: LEGEND_HEAD, mergeState: "clean", mergeable: "UNKNOWN", checks: ["ok"], ...over });
const noChecks = { checks: [], review: { state: "ok", head: LEGEND_HEAD, noChecks: true } };

/** Every state of a PR dot with its words, for the legend: `sample` is a PR whose `prDotState` is the dot and whose `prStateText` is `words`
 *  (the conflict entry names the mark beside the dot instead). `key` is the row key of the legend table in docs/herdr.md where it has one. */
export const PR_LEGEND = [
  { key: "pr-running", sample: legendPr({ checks: ["run"] }), words: "CI running" },
  { key: "pr-failed", sample: legendPr({ checks: ["fail"] }), words: "CI failing" },
  { key: "pr-failed-running", sample: legendPr({ checks: ["fail", "run"] }), words: "CI failing, still running" },
  { key: "pr-ci-passing", sample: legendPr(), words: "CI passing" },
  { key: "pr-no-checks", sample: legendPr({ checks: [] }), words: "no CI checks" },
  { key: "pr-draft", sample: legendPr({ state: "draft" }), words: "work in progress" },
  { key: "pr-draft-running", sample: legendPr({ state: "draft", checks: ["run"] }), words: "work in progress, CI running" },
  { key: "pr-merge-blocked", sample: legendPr({ mergeState: "blocked" }), words: "CI passing, merge blocked" },
  { key: "pr-behind", sample: legendPr({ mergeState: "behind" }), words: "CI passing, branch behind" },
  { key: "pr-no-checks-blocked", sample: legendPr({ ...noChecks, mergeState: "blocked" }), words: "no CI checks, merge blocked" },
  { key: "pr-no-checks-behind", sample: legendPr({ ...noChecks, mergeState: "behind" }), words: "no CI checks, branch behind" },
  { key: "pr-not-reviewed", sample: legendPr({ unreviewed: true }), words: "CI passing, not reviewed" },
  { key: "pr-required-wait", sample: legendPr({ mergeState: "blocked", waiting: ["required-check"] }), words: "checks passed, waiting on required checks" },
  { key: "pr-ready", sample: legendPr({ mergeable: "MERGEABLE", review: { state: "ok", head: LEGEND_HEAD } }), words: "ready to merge" },
  { key: "pr-ready-unclaimed", sample: legendPr({ mergeable: "MERGEABLE" }), words: "ready to merge (CI passing, no review claim)" },
  { key: "pr-conflict", sample: legendPr({ mergeable: "CONFLICTING", mergeState: "dirty" }), words: "conflicts with its base branch" },
];

/** The page of a PR: its own URL, else `<https repository URL>/pull/<number>`; "" when radar gives neither (not clickable). */
export function prUrl(node, pr) {
  if (!isObj(pr)) return "";
  if (isSafeHttpsUrl(pr.url)) return pr.url;
  const base = cleanRepoUrl(pr.repo) || cleanRepoUrl(node?.repoUrl);
  const n = int(pr.number);
  if (!base || n === null || n < 0) return "";
  const url = `${base}/pull/${n}`;
  return isSafeHttpsUrl(url) ? url : "";
}

const listOf = (x) => (Array.isArray(x) ? x : []);
const AGENT_ROOT = "background-agents/";
// record -> its `background-agents/` key segment (parseRecords output keeps its shape)
const AGENT_SEGMENTS = new WeakMap();
const isTaskRecord = (r) => r.app === "pi-foreman" && typeof r.id === "string" && r.id.startsWith("background-tasks/");
// The records that are agents: shell-task records are not (their gear line is the view), they only keep the session busy.
const agentRecs = (recs) => listOf(recs).filter((r) => !r.task);
const radarRuns = (n) => listOf(n?.children).filter((c) => c.kind === "run" && !c.ended && c.state === "working").map((c) => c.role || c.name);

/** The running async agents and background tasks from the text of `hc get <terminal> --json`: `[{title, state, msg}]` of the `pi-subagents`
 *  and `pi-foreman` records in state working or blocked; [] for anything else. A shell task (pi-foreman `background-tasks/<id>`) carries
 *  `task: true`: the gear line shows it, no agent row does. A pi-foreman `background-agents/<id>` record (an agent-marked task) is an agent. */
export function parseRecords(text) {
  let doc;
  try { doc = JSON.parse(text); } catch { return []; }
  if (!isObj(doc)) return [];
  // Real `hc get --json`: an object keyed by record id; an array is accepted too.
  const rows = Array.isArray(doc.records) ? doc.records : isObj(doc.records) ? Object.entries(doc.records).map(([id, r]) => (isObj(r) ? { id, ...r } : r)) : [];
  return rows
    .filter((r) => isObj(r) && (r.app === "pi-subagents" || r.app === "pi-foreman") && (r.state === "working" || r.state === "blocked"))
    .slice(0, 50).map((r) => {
      const rec = { title: str(r.title), state: r.state, msg: str(r.msg), ...(isTaskRecord(r) ? { task: true } : {}) };
      if (typeof r.id === "string" && r.id.startsWith(AGENT_ROOT)) AGENT_SEGMENTS.set(rec, r.id.slice(AGENT_ROOT.length));
      return rec;
    });
}

/** True when the stdout of `hc get <terminal> --json` is a JSON object or array, i.e. an answer (one with no records too); false for anything
 *  else: text that is not JSON, `null`, a bare number or string. parseRecords keeps its result for the callers that only read records. */
export function hcAnswerOk(text) {
  if (typeof text !== "string") return false;
  let doc;
  try { doc = JSON.parse(text); } catch { return false; }
  return doc !== null && typeof doc === "object";
}

/** What is shown of parsed records, as a string to compare: the records and the `background-agents/` segment bgText reads from the record id. */
export const recsKey = (recs) => JSON.stringify(listOf(recs).map((r) => [r, AGENT_SEGMENTS.get(r) ?? null]));

/** The `<machine>/<terminal>` a hand-made `hc attach` terminal follows, from the text of `hc get <terminal> --json` (its `argv`
 *  `["sh","-c","hc attach m/t"]` or its foreground `argv` `["hc","attach","m/t"]`); "" for any other terminal. */
export function parseAttachTarget(text) {
  let doc = text;
  if (typeof text === "string") { try { doc = JSON.parse(text); } catch { return ""; } }
  if (!isObj(doc)) return "";
  const lines = [doc.foreground?.argv, doc.argv].filter(Array.isArray).map((a) => a.filter((x) => typeof x === "string").join(" "));
  for (const line of lines) {
    const m = /(?:^|[\s/\\])hc(?:\.exe)?\s+attach\s+([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\s*$/.exec(line);
    if (m) return m[1];
  }
  return "";
}

/** The `hc run --name` of the local attach terminal of a remote child, as `hc_attach_name` in scripts/foreman_session.py:
 *  `fm-<machine>-<slug>-<hex4>`, at most 32 characters (slug cut first, then machine). */
export function attachName(machine, child) {
  const budget = 32 - 5 - 4;
  let mach = String(machine).toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, budget);
  let slug = (String(child).slice(3, -7).replace(/^-+|-+$/g, "") || "session").slice(0, Math.max(budget - mach.length, 0)).replace(/^-+|-+$/g, "");
  if (!slug) { mach = mach.slice(0, budget - 1); slug = "session".slice(0, budget - mach.length); }
  mach = mach.replace(/^-+|-+$/g, "") || "m";
  return `fm-${mach}-${slug}-${String(child).slice(-4)}`;
}

/** What a click on a remote session card does: focus the live local terminal that already follows `hc attach <machine>/<t>`
 *  (`{kind:"focus", address}`), else open one (`{kind:"open", target, name}`); null for a node that is not a remote session
 *  with a terminal. `all` are the local terminal records; `attachOf(address, record)` may add a target learned elsewhere (`hc get`). */
export function remoteClick(node, all, attachOf = () => "") {
  if (!isObj(node) || !node.machine || typeof node.hcTerminal !== "string" || !node.hcTerminal) return null;
  const target = node.hcTerminal.includes("/") ? node.hcTerminal : `${node.machine}/${node.hcTerminal}`;
  const shape = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._][A-Za-z0-9._-]*$/;
  if (typeof node.machine !== "string" || !shape.test(target) || !shape.test(`${node.machine}/${target.slice(target.indexOf("/") + 1)}`)) return null;
  const live = (Array.isArray(all) ? all : []).filter((k) => isObj(k) && k.state === "live" && typeof k.address === "string");
  // the terminal the registry stored for this session (radar's `attach`) is its attach, whatever its name or argv
  const have = live.find((k) => typeof node.attach === "string" && node.attach !== "" && k.address === node.attach)
    ?? live.find((k) => (parseAttachTarget(k) || attachOf(k.address, k) || "") === target);
  return have ? { kind: "focus", address: have.address } : { kind: "open", target, name: attachName(node.machine, node.key || node.name) };
}

/** Addresses of the listed agents that are a hand-made `hc attach <machine>/<t>` of a target in `targets` (the remote sessions a
 *  radar node represents): they are no row of their own, the session card is their row (a click on it focuses them).
 *  `attachOf(address, record)` may add a target learned elsewhere (`hc get`). */
export function attachNests(list, all, targets, attachOf = () => "") {
  const out = new Set();
  if (!Array.isArray(list) || !(targets instanceof Set)) return out;
  const recs = new Map((Array.isArray(all) ? all : []).filter((k) => isObj(k) && typeof k.address === "string").map((k) => [k.address, k]));
  for (const a of list) {
    if (!isObj(a) || typeof a.address !== "string") continue;
    const rec = recs.get(a.address);
    const target = (rec ? parseAttachTarget(rec) : "") || attachOf(a.address, rec) || "";
    if (target && targets.has(target)) out.add(a.address);
  }
  return out;
}

// Records radar does not show already: each working radar run cancels one record with the same title.
function extraRecords(n, recs) {
  const left = new Map();
  for (const t of radarRuns(n)) left.set(t, (left.get(t) ?? 0) + 1);
  return listOf(recs).filter((r) => {
    const k = left.get(r.title) ?? 0;
    if (k > 0) left.set(r.title, k - 1);
    return k === 0;
  });
}

/** Whole minutes (at least 1) a remote node was last heard from, when radar marked it `remoteStale`; 0 for any other node. */
export const staleMinutes = (n) => (isObj(n) && n.machine && num(n.remoteStale) > 0 ? Math.max(1, Math.floor(num(n.remoteStale) / 60)) : 0);

/** Status for the glyph, most urgent first: hidden (ended session), blocked, working, agents (own agents still run, also after
 *  the turn ended), done (hc: finished turn not yet seen, no agents running), bg, waiting or idle. `hcStatus` is the status of the joined hc terminal; without one the radar state decides. `recs` are the
 *  parseRecords of that terminal; `n` may be null for a terminal with no radar node. */
export function nodeStatus(n, hcStatus = null, recs = []) {
  if (!isObj(n)) {
    if (listOf(recs).length === 0) return "idle";
    n = {};
  }
  const extra = extraRecords(n, recs);
  if (n.state === "done") return "hidden";
  if (n.sym === "needs-you" || n.state === "ask" || listOf(n.asks).length > 0 || hcStatus === "blocked" || extra.some((r) => r.state === "blocked")) return "blocked";
  const running = radarRuns(n).length > 0 || extra.length > 0;
  // a remote child waiting on a person: the local attach terminal's own "working" (its pane never idles) does not hide that
  // a remote child the parent has not heard from for minutes: its last state is not shown as live (the row stays, the ask above still wins)
  if ((hcStatus === null || hcStatus === undefined) && staleMinutes(n) > 0) return "idle";
  if (hcStatus === "working") return n.machine && (n.state === "blocked" || n.sym === "blocked") ? "blocked" : "working";
  if (hcStatus === "done") return running ? "agents" : "done";
  if (hcStatus === null || hcStatus === undefined) {
    if (n.state === "blocked" || n.sym === "blocked") return "blocked";
    if (n.state === "working" || n.state === "starting" || n.sym === "working" || n.sym === "starting") return "working";
  }
  if (running) return "agents";
  if (listOf(n.tasks).length > 0) return "bg";
  if (n.sym === "waiting-external" || listOf(n.waits).length > 0) return "waiting";
  return "idle";
}

/** Status of an agent row: nodeStatus over the joined node (or none) and the records; the listed status stays when that
 *  finds nothing more than idle. */
export function agentStatus(listed, node, recs = []) {
  const s = nodeStatus(node, listed, recs);
  return s === "idle" || s === "hidden" ? listed : s;
}

function askText(node) {
  const age = node.blockedS !== null && (node.state === "blocked" || node.state === "ask") ? ` (${fmtAge(node.blockedS)})` : "";
  if (node.asks.length) {
    const a = node.asks[0];
    return `ask ${a.n}${a.topic ? `: ${a.topic}` : ""}${node.asks.length > 1 ? ` +${node.asks.length - 1}` : ""}${age}`;
  }
  const asking = (node.children ?? []).find((c) => c.state === "ask" && !c.ended);
  if (asking) return `ask: ${asking.role || asking.name}${age}`;
  return "";
}

/** Longest wait note in the one-row summary; the cut ends in an ellipsis, so the count and the time stay on the row. */
const WAIT_NOTE_MAX = 30;
const cutNote = (s) => (s.length > WAIT_NOTE_MAX ? `${s.slice(0, WAIT_NOTE_MAX - 1)}…` : s);

/** The waits in the order of their next end: timers by the time left, then the waits without an end (ci, child, pid, ...) by start (the oldest first). */
export function sortWaits(waits) {
  const timer = (w) => w.kind === "timer";
  return listOf(waits).filter(isObj).map((w, i) => [w, i]).sort(([a, i], [b, j]) => (timer(a) !== timer(b) ? (timer(a) ? -1 : 1)
    : timer(a) ? num(a.leftS) - num(b.leftS) || i - j : num(b.ageS) - num(a.ageS) || i - j)).map(([w]) => w);
}

/** The wait row of a session: `{text}`. One wait: `note age`. Several: `N waits · next: <note of the soonest> in <left>`
 *  (a soonest without an end has no ` in <left>`). The one place that words it: the sidebar row and its tests read it. */
export function waitSummary(waits) {
  const all = sortWaits(waits);
  if (!all.length) return { text: "" };
  const name = (w) => w.note || w.kind;
  if (all.length === 1) return { text: `${name(all[0])}${all[0].ageS ? ` ${fmtAge(all[0].ageS)}` : ""}` };
  const [next] = all;
  return { text: `${all.length} waits · next: ${cutNote(name(next))}${next.kind === "timer" ? ` in ${fmtAge(next.leftS)}` : ""}` };
}

/** The icon of a wait kind in the several-waits popover (an unknown kind gets the generic one). */
const WAIT_ICONS = { timer: "⏱", ci: "⚙", child: "⑂", pid: "▶", file: "▤" };

/** The several-waits row as data for the herdr-app view: `null` for none or one wait (that row stays the plain line).
 *  `{count, pill, note, left, items}`: `pill` is `N waits`, `note` the note of the soonest (the view truncates it), `left` its time left ("" without an end),
 *  `items` one `{icon, kind, note, time, soonest, dim}` per wait in the sorted order; `time` is `in <left>` for a timer, `open <age>` otherwise
 *  (`dim`: no end); only the first item is `soonest`. Wording and order come from waitSummary's sort. */
export function waitView(waits) {
  const all = sortWaits(waits);
  if (all.length < 2) return null;
  const name = (w) => w.note || w.kind;
  const [next] = all;
  return {
    count: all.length, pill: `${all.length} waits`, note: name(next), left: next.kind === "timer" ? fmtAge(next.leftS) : "",
    items: all.map((w, i) => ({
      icon: WAIT_ICONS[w.kind] ?? "◦", kind: w.kind || "wait", note: name(w),
      time: w.kind === "timer" ? `in ${fmtAge(w.leftS)}` : `open ${fmtAge(w.ageS)}`, soonest: i === 0, dim: w.kind !== "timer",
    })),
  };
}

function waitText(node) {
  const t = waitSummary(node.waits).text;
  return t ? `wait: ${t}` : "";
}

/** "N agents: titles" from radar's working runs plus the agent records radar does not show (shell tasks are not agents); "" for none. `node` may be null. */
export function agentsText(node, recs = []) {
  const roles = [...radarRuns(node), ...extraRecords(node, agentRecs(recs)).map((r) => r.title || "agent")];
  return roles.length ? `${roles.length} agent${roles.length === 1 ? "" : "s"}: ${roles.join(", ")}` : "";
}

const MAX_AGENT_LINES = 4;

/** One line per running async agent under a session or agent row: `[{glyph: "working"|"blocked"|"", text}]`, at most 4,
 *  then a `+N more` item (glyph ""). Only records without a live worker row (matched by title/role, with counts) get a
 *  line, `title · msg`; radar runs are drawn as worker rows already (the agent rows of `sessionTree`: sessions in
 *  `skip` and hidden ones are left out). Shell-task records (`task`) get no line. Finished records are not parsed in. `node` may be null. */
export function agentLines(node, recs = [], skip = new Set()) {
  const left = new Map();
  const count = (n, depth) => {
    if (!isObj(n) || depth > MAX_DEPTH) return;
    for (const w of listOf(n.workers)) if (!w.ended) left.set(w.role || w.name, (left.get(w.role || w.name) ?? 0) + 1);
    for (const s of listOf(n.sessions)) if (!skip.has(s) && nodeStatus(s) !== "hidden") count(s, depth + 1);
  };
  count(node, 0);
  const all = agentRecs(recs).filter((r) => {
    const k = left.get(r.title) ?? 0;
    if (k > 0) left.set(r.title, k - 1);
    return k === 0;
  }).map((r) => ({ glyph: r.state === "blocked" ? "blocked" : "working", text: [r.title || "agent", r.msg].filter(Boolean).join(" · ") }));
  const out = all.slice(0, MAX_AGENT_LINES);
  if (all.length > MAX_AGENT_LINES) out.push({ glyph: "", text: `+${all.length - MAX_AGENT_LINES} more` });
  return out;
}

// The record key segment of a task id, as extensions/core-adapter/bgrecords.ts forms it.
const idSegment = (id) => str(id).replace(/[^A-Za-z0-9_+-]/g, "-").slice(0, 12) || "task";

// The gear line is for shell tasks: a task with a `background-agents/<id>` record is a robot row already.
function bgText(node, recs = []) {
  const agents = new Set(listOf(recs).map((r) => AGENT_SEGMENTS.get(r)).filter((s) => s !== undefined));
  const tasks = listOf(node.tasks).filter((t) => !(t.id && agents.has(idSegment(t.id))));
  const t = tasks[0];
  return t ? `bg: ${t.label || "task"}${t.ageS ? ` ${fmtAge(t.ageS)}` : ""}${tasks.length > 1 ? ` +${tasks.length - 1}` : ""}` : "";
}

/** Data of the lines under a top-most session's agent row. `hcStatus` is the status of the joined hc terminal. */
export function sessionRows(node, hcStatus = null, recs = []) {
  if (!isObj(node)) return { label: "", tier: "", cost: 0, costText: "", sessions: 0, ask: "", blocked: false, prs: [], summary: "", status: "idle" };
  const ask = askText(node);
  const status = nodeStatus(node, hcStatus, recs);
  const total = totalCost(node);
  return {
    label: node.name, tier: node.tier || node.rung || "", cost: total, costText: total > 0 ? fmtCost(total) : "",
    sessions: sessionCount(node), ask: ask || agentsText(node, recs) || bgText(node, recs) || waitText(node), blocked: Boolean(ask),
    prs: sortPrs(node.prs), summary: prSummary(node.prs), status,
  };
}

// ---- open PRs ------------------------------------------------------------------------------------------------

function repoName(url, fallback) {
  const m = /^https:\/\/[^/]+\/(.+?)\/?$/.exec(str(url));
  return m ? m[1] : fallback;
}

// owner/name of a repository given as an https URL or already as owner/name; "" for none.
const nameOf = (v) => repoName(v, str(v));

// The identity of a page address for the twin match and the open-PR list: parsed (so the default port drops out, as a browser reads it),
// lower case; "" when it does not parse or radar gave none.
function urlKey(u) {
  try {
    const x = new URL(str(u));
    return `${x.protocol}//${x.host}${x.pathname}${x.search}${x.hash}`.toLowerCase();
  } catch { return ""; }
}

// The twin lookup index of a feed array: entries by number and by URL, in feed order. Built once per array and rebuilt when its
// length changed (the feeds are new arrays on every render, and nothing edits one in place); a non-array feed is an empty index,
// never a WeakMap key. NaN numbers are not indexed (NaN matches nothing with ===).
const TWIN_EMPTY = { len: 0, byNumber: new Map(), byUrl: new Map() };
const twinIdx = new WeakMap();
function twinIndex(feed) {
  if (!Array.isArray(feed)) return TWIN_EMPTY;
  let ix = twinIdx.get(feed);
  if (ix && ix.len === feed.length) return ix;
  ix = { len: feed.length, byNumber: new Map(), byUrl: new Map() };
  feed.forEach((f, i) => {
    if (!isObj(f)) return;
    // repository and URL compare in lower case, as GitHub does (see urlKey)
    const rec = { f, i, url: urlKey(prUrl(null, { url: f.url })), repo: nameOf(f.repo).toLowerCase() };
    const push = (m, k) => { const l = m.get(k); if (l) l.push(rec); else m.set(k, [rec]); };
    if (f.number === f.number) push(ix.byNumber, f.number);
    if (rec.url) push(ix.byUrl, rec.url);
  });
  twinIdx.set(feed, ix);
  return ix;
}

/** The feed entry a PR is: same URL when both have one; else same number and repository when both know it; else the same
 *  number when exactly one feed entry has it. null when none (the PR is its own entry). The repository and the URL are compared
 *  in lower case. */
export function twinOf(pr, feed, fallbackRepo = "") {
  const repo = nameOf(pr.repo || fallbackRepo).toLowerCase();
  const url = urlKey(prUrl(null, { url: pr.url }));
  const number = pr.number;
  const ix = twinIndex(feed);
  const same = number === number ? ix.byNumber.get(number) ?? [] : [];
  // Only entries with the same URL or the same number can be the twin; in feed order, the first one that passes wins.
  const cand = [...new Set([...same, ...(url ? ix.byUrl.get(url) ?? [] : [])])].sort((a, b) => a.i - b.i);
  return cand.find((r) => {
    if (url && r.url) return url === r.url;
    if (r.f.number !== number) return false;
    return repo && r.repo ? repo === r.repo : same.length === 1;
  })?.f ?? null;
}

// The identity of a feed entry for the merge: its repository (own name, else the part of its page address before `/pull/<n>`) in
// lower case, and its number. null when it has no repository or no number: such an entry has no identity and is kept as it is.
const feedKey = (p) => {
  const repo = (nameOf(p.repo) || nameOf(str(p.url).replace(/\/pull\/\d+\/?$/, ""))).toLowerCase();
  const number = int(p.number);
  return repo && number !== null ? `${repo}#${number}` : null;
};
const hostOfEntry = (p) => hostOf(p.url) || hostOf(p.repo);
const gap = (v) => v === undefined || v === null || v === "";
// Plain fields a later copy fills in where the first entry has none
const FILL = ["url", "repo", "headRepo", "author", "title", "bodyText", "branch", "baseRef", "state", "mergeable", "head", "mergeState"];
// The check block: taken as one, never mixed
const BLOCK = ["checks", "jobs", "unsettled", "waiting", "gate", "gated", "ruled"];

// The first entry, with the gaps of `later` filled in and its check block replaced when it has no jobs and `later` has some. A new object.
function mergeEntry(first, later) {
  const m = { ...first };
  for (const f of FILL) if (gap(m[f]) && !gap(later[f])) m[f] = later[f];
  if (!listOf(first.jobs).length && listOf(later.jobs).length) {
    for (const b of BLOCK) delete m[b];
    for (const b of BLOCK) if (later[b] !== undefined) m[b] = later[b];
  }
  if (later.hiddenRepo === true) m.hiddenRepo = true;
  if (later.bot === true) m.bot = true;
  return m;
}

/** One open-PR list from the feeds of all machines (`this.radar` order): one entry per PR, in first-seen order. Two entries are one PR
 *  when their repository (lower case) and number match and their hosts are equal or one of them is unknown; the first entry stays,
 *  filled by the later copies (see mergeEntry). Entries without an identity are kept as they are; non-array feeds are skipped. */
export function mergeFeeds(feeds) {
  const out = [];
  const at = new Map(); // feedKey -> indexes in `out`
  for (const feed of Array.isArray(feeds) ? feeds : []) {
    for (const p of Array.isArray(feed) ? feed : []) {
      const key = isObj(p) ? feedKey(p) : null;
      if (key === null) { out.push(p); continue; }
      const list = at.get(key) ?? [];
      const same = list.find((i) => {
        const a = hostOfEntry(out[i]), b = hostOfEntry(p);
        return !a || !b || a === b;
      });
      if (same === undefined) { at.set(key, [...list, out.length]); out.push(p); }
      else out[same] = mergeEntry(out[same], p);
    }
  }
  return out;
}

/** The "Open PRs" section. A PR is listed once, at the first place of: (a) the row of a shown session (then not here at all),
 *  (b) a session that is not shown (the first one owning it), (c) the radar `openPrs` feed. `shown` holds the nodes and/or the
 *  node keys drawn in the tree. One group per repo, `[{repo, prs: [{...pr, href, title}]}]`. Empty when there is nothing.
 *  A repo with a feed entry marked `hiddenRepo` (radar.openPrs.hideRepos, any machine's feed) is skipped in (b) and (c); a (b) PR of a repo
 *  the feed does not list stays. */
export function openPrGroups(openPrs, tops, shown = new Set()) {
  const groups = new Map();
  const feed = (Array.isArray(openPrs) ? openPrs : []).filter(isObj);
  const hiddenRepos = new Set(feed.filter((p) => p.hiddenRepo === true).map((p) => nameOf(p.repo).toLowerCase()));
  const hides = (repo) => nameOf(repo) !== "" && hiddenRepos.has(nameOf(repo).toLowerCase());
  // A PR counts once, as the feed entry it is, else by its URL, else by repo#number; with none of them it is its own entry.
  const claimed = new Set();
  const idOf = (s, pr) => {
    const twin = twinOf(pr, feed, s?.repoUrl);
    if (twin) return `f:${feed.indexOf(twin)}`;
    const url = urlKey(prUrl(s, pr));
    if (url) return `u:${url}`;
    const repo = nameOf(pr.repo || s?.repoUrl).toLowerCase();
    return repo ? `r:${repo}#${pr.number}` : "";
  };
  const sessions = allSessions(tops);
  const isShown = (s) => shown.has(s) || Boolean(s.key && shown.has(s.key));
  // (a) PRs on the row of a shown session
  for (const s of sessions) if (isShown(s)) for (const pr of s.prs) claimed.add(idOf(s, pr));
  const add = (repo, pr, href, id) => {
    if (id && claimed.has(id)) return;
    if (id) claimed.add(id);
    if (!groups.has(repo)) groups.set(repo, []);
    groups.get(repo).push({ ...pr, href, title: str(pr.title) });
  };
  // (b) sessions that are not shown, the first owner wins
  for (const s of sessions) {
    if (isShown(s)) continue;
    for (const own of s.prs) {
      if (/^(merged|closed)$/.test(twinOf(own, feed, s.repoUrl)?.state ?? "")) continue;
      if (hides(own.repo || s.repoUrl)) continue;
      const pr = enrichPrs([own], feed, s.repoUrl)[0];
      add(repoName(pr.repo || s.repoUrl, s.name || "other"), pr, prUrl(s, pr), idOf(s, own));
    }
  }
  // (c) the feed, under its repo
  feed.forEach((p) => {
    if (p.state === "merged" || p.state === "closed" || hides(p.repo)) return;
    add(repoName(p.repo, p.repo || "") || "other", p, prUrl(null, p), idOf(null, p));
  });
  return [...groups].map(([repo, prs]) => ({ repo, prs: sortPrs(prs) }));
}

/** The tracked PR state is stale after 3 min. `trackedAt` is stamped when a poll run starts and the next run starts 30 s after one ends, so a
 *  run of a minute or more is normal and a mark at three plain poll rounds (90 s) would be false. */
export const PRS_STALE_MS = 180_000;
/** The words the legend gives the "stale" mark on the Open PRs header. */
export const PR_STALE_WORDS = "stale: the tracked PR poll has not run for 3 min, so the PR states may be old";

/** "stale" when a radar record has tracked PRs (`trackedN`) and its tracked state time (`trackedAt`, ms) is missing or older than PRS_STALE_MS at `now` (ms); else "" (also while the tracker is `off`).
 *  `recs` is the list of radar records; one stale record is enough. */
export function prsStaleText(recs, now) {
  return Number.isFinite(now) && listOf(recs).some((r) => isObj(r) && r.ok && !r.trackedOff && r.trackedN > 0 && !(Number.isFinite(r.trackedAt) && now - r.trackedAt <= PRS_STALE_MS)) ? "stale" : "";
}

/** "updated 12m ago" ("updated <1m ago" under a minute) for the Open PRs header from the `openPrsAt` time (ms) and now (ms); "" when the time is unknown. */
export function openPrsAge(at, now) {
  return Number.isFinite(at) && Number.isFinite(now) ? `updated ${fmtSince(Math.max(0, now - at))} ago` : "";
}

/** Nodes displayed under joined agents: each joined node, its workers and its nested sessions. */
export function shownNodes(joined) {
  const out = new Set();
  const add = (n, d) => {
    if (!n || d > MAX_DEPTH || out.has(n)) return;
    out.add(n);
    for (const c of n.children ?? []) add(c, d + 1);
  };
  for (const n of joined.values()) add(n, 0);
  return out;
}

/** What counts as shown for `openPrGroups`: the joined nodes and the keys of every radar node in the rows actually drawn.
 *  A session dropped from the tree (closed) is not in it, so its open PRs go back to the Open PRs section. */
export function shownSet(joinedNodes, drawnItems) {
  return new Set([...joinedNodes, ...shownKeys(drawnItems)]);
}

/** Keys of the radar nodes drawn in the given tree items (from `sessionTree` / `hcChildItems`) and below them. */
export function shownKeys(items) {
  const out = new Set();
  const walk = (it, d) => {
    if (!isObj(it) || d > MAX_DEPTH) return;
    if (isObj(it.node) && it.node.key) out.add(it.node.key);
    for (const c of listOf(it.children)) walk(c, d + 1);
  };
  for (const it of listOf(items)) walk(it, 0);
  return out;
}

// ---- session tree (items 21, 22) -----------------------------------------------------------------------------

/** Glyph priority, most urgent first. */
export const STATUS_RANK = ["hidden", "blocked", "working", "agents", "done", "bg", "waiting", "idle"];
const rankOf = (s) => {
  const i = STATUS_RANK.indexOf(s);
  return i < 0 ? STATUS_RANK.length : i;
};

/** The most urgent of the statuses; "idle" for none. */
export function urgentStatus(list) {
  return listOf(list).reduce((best, s) => (rankOf(s) < rankOf(best) ? s : best), "idle");
}

/** A detail line as drawn in the card: "wait: x 29s" / "bg: x 3m" become `{icon: "⏳"|"⚙", text: "x · 29s"}`; an ask or
 *  any other line keeps its text and has no icon. */
export function statusLine(line) {
  const m = /^(wait|bg): (.*)$/.exec(line?.text ?? "");
  if (!m || line.blocked) return { icon: "", text: line?.text ?? "" };
  if (m[1] === "wait" && /^\d+ waits · next: /.test(m[2])) return { icon: "⏳", text: m[2] }; // the several-waits summary has its own words
  return { icon: m[1] === "wait" ? "⏳" : "⚙", text: m[2].replace(/ (\d+[smhd])\b/g, " · $1") };
}

/** The line under a top-most session's name: the open ask, else the background task, else the waits. */
export function detailLine(node, recs = []) {
  if (!isObj(node)) return { text: "", blocked: false };
  const ask = askText(node);
  const text = ask || bgText(node, recs) || waitText(node);
  const view = text.startsWith("wait: ") ? waitView(node.waits) : null; // the several-waits row: pill, next note, time, popover list
  return { text, blocked: Boolean(ask), ...(view ? { waits: view } : {}) };
}

/** Tree of one session: its own agents and its child sessions are siblings, each child session carrying its own agents and
 *  children. Item `{id, type: "session"|"agent"|"more", label, status, urgent, children, ...}`; `urgent` is the most urgent
 *  status of the item and everything below it. Siblings are sorted by `urgent`. Sessions in `skip` and ended ones are left out.
 *  `recs` are the hc records of the root; `recsOf(node)` gives those of a child session (a remote session's, fetched from its own
 *  terminal; none by default). `remoteOf(node)` gives the remote radar node joined to a child session's remote terminal (or null):
 *  that node's agents, runs, child sessions and PRs show beneath the child session, and its status counts too. null for a non-node. */
export function sessionTree(node, { hcStatus = null, recs = [], recsOf = null, remoteOf = null, skip = new Set(), skipKeys = new Set(), extra = [], top = true, id: rootId = "" } = {}) {
  if (!isObj(node)) return null;
  // A child session's status: its own, with the status of the remote node joined to it (a hidden one stays hidden).
  const childStatus = (s) => {
    const st = nodeStatus(s, null, recsOf ? listOf(recsOf(s)) : []);
    const rn = remoteOf ? remoteOf(s) : null;
    if (st === "hidden" || !isObj(rn)) return st;
    const rst = nodeStatus(rn, null, recsOf ? listOf(recsOf(s)) : []);
    return urgentStatus([st, rst === "hidden" ? "idle" : rst]);
  };
  const build = (n, status, id, depth, root) => {
    const kids = [];
    const closed = !root && isEnded(n);
    const rn = !root && !closed && remoteOf ? remoteOf(n) : null;
    const src = isObj(rn) ? joinedView(n, rn) : n;
    listOf(src.workers).forEach((w, i) => {
      if (w.ended || closed) return;
      const st = nodeStatus(w);
      kids.push({ id: `${id}/a${i}`, type: "agent", label: [w.role || w.name, shortModel(w.model)].filter(Boolean).join(" "), status: st, urgent: st, children: [] });
    });
    if (root) kids.push(...recItems(n, recs, skip, id));
    else if (!closed && recsOf) kids.push(...recItems(src, listOf(recsOf(n)), skip, id));
    if (root) kids.push(...listOf(extra));
    if (depth < MAX_DEPTH) {
      listOf(src.sessions).forEach((s, i) => {
        const st = childStatus(s);
        // A registry node of a remote session is the row of that session: a joined node of the remote machine's own radar that shares its key is drawn beneath it (remoteOf), not instead of it.
        if (skip.has(s) || (!s.machine && skipKeys.has(s.key)) || st === "hidden") return;
        const child = build(s, st, `${id}/s${i}`, depth + 1, false);
        if (child) kids.push(child);
      });
    }
    if (closed && kids.length === 0 && !restartChild(n)) return null; // a restartable ended child keeps its row
    const children = sortItems(kids);
    const isTop = root && top;
    const total = isTop ? totalCost(n) : num(n.cost);
    const prs = sortPrs(src.prs);
    return {
      id, type: "session", node: n, label: n.name, dim: closed, elsewhere: !isTop && (n.machine || !n.hcTerminal) ? [n.machine || "elsewhere", staleMinutes(n) > 0 && !closed ? `stale ${staleMinutes(n)}m` : ""].filter(Boolean).join(" · ") : "", tier: n.tier || n.rung || "", costText: total > 0 ? fmtCost(total) : "", top: isTop,
      sessions: isTop ? sessionCount(n) : 0, status: closed ? "idle" : status,
      urgent: urgentStatus([closed ? "idle" : status, ...children.map((c) => c.urgent)]), children,
      prs, summary: prSummary(prs), ...splitPrs(prs), recs: root ? listOf(recs) : recsOf ? listOf(recsOf(n)) : [],
      ...(closed && restartChild(n) ? { restart: restartChild(n) } : {}),
    };
  };
  return build(node, nodeStatus(node, hcStatus, recs), rootId || node.key || node.name || "root", 0, true);
}

// A registry node with the remote node joined to its remote terminal, as one node for its rows: the agents, runs and child
// sessions of both, and the PRs of both (one per number).
function joinedView(n, rn) {
  const prs = listOf(n.prs);
  return {
    ...n,
    workers: [...listOf(n.workers), ...listOf(rn.workers)],
    sessions: [...listOf(n.sessions), ...listOf(rn.sessions)],
    prs: [...prs, ...listOf(rn.prs).filter((p) => !prs.some((x) => x.number === p.number))],
  };
}

// Siblings by `urgent`; "+N more" items stay last.
function sortItems(kids) {
  const more = kids.filter((k) => k.type === "more");
  const rest = kids.filter((k) => k.type !== "more");
  const key = (k) => rankOf(k.urgent);
  return [...rest.map((k, i) => ({ k, i })).sort((a, b) => key(a.k) - key(b.k) || a.i - b.i).map((x) => x.k), ...more];
}

// The agent rows of hc records radar does not show (at most 4, then "+N more").
function recItems(n, recs, skip, id) {
  return agentLines(n, recs, skip).map((l, i) => {
    const st = l.glyph === "blocked" ? "blocked" : l.glyph ? "working" : "idle";
    return { id: `${id}/r${i}`, type: l.glyph ? "agent" : "more", label: l.text, status: st, urgent: st, children: [] };
  });
}

/** The pane-less hc child terminals below `address` (live ones, nested by `parent`) as tree items, to be siblings of the
 *  agent's own agents. `resolve(term)` gives `{node, recs, own, status}`: the joined radar node (or null), its hc records, the
 *  listed status of the terminal and the status to show. A joined child is a full session tree (its agents and children
 *  beneath it); one without a radar node is a bare session item with the agents of its records. Items carry `address` and
 *  `program` for the click and the logo. `endedNodes` (`endedRemoteNodesOf`) are the ended remote sessions: the live mirror of one
 *  is a dimmed row named as the session, with its machine chip, carrying its target as `ended` (see `dropDrawnEndedMirrors`). */
export function hcChildItems(all, address, resolve, { skip = new Set(), skipKeys = new Set(), drawnTargets = new Set(), remoteNodes = [], endedNodes = [], recsOf = null, remoteOf = null } = {}) {
  if (!Array.isArray(all)) return [];
  const seen = new Set([address]);
  // A named terminal (`hc run --name`) that follows the attach of a remote session in `list` (`remoteNodesOf` or `endedRemoteNodesOf`):
  // the entry of its target from its record (argv), else the polled one, else its `fm-<machine>-<slug>-<hex4>` name when exactly one
  // entry has that name; null otherwise. An entry whose `attach` address is the terminal's own wins before any of that.
  const matchOf = (list, term, polled) => {
    const exact = listOf(list).find((x) => typeof x?.attach === "string" && x.attach === term.address);
    if (exact) return exact;
    const target = parseAttachTarget(term) || (typeof polled === "string" ? polled : "");
    const hits = listOf(list).filter((x) => (target ? x.target === target : x.name === term.name));
    return new Set(hits.map((x) => x.target)).size === 1 ? hits[0] : null;
  };
  const mirrorOf = (term, polled) => Boolean(matchOf(remoteNodes, term, polled));
  // The exact local attach addresses the registry stored for the drawn remote sessions: the terminal at one is that card's, whatever its name or argv.
  const attachAddresses = new Set(listOf(remoteNodes).map((x) => x?.attach).filter((x) => typeof x === "string" && x));
  // A nameless terminal that follows `hc attach <machine>/<t>`: the attach of that remote session (named in `all`), else hidden.
  const attachLabel = (target) => {
    const m = /^fm-(.+)-[0-9a-f]{4,6}$/.exec(all.find((k) => isObj(k) && k.address === target)?.name ?? "");
    return m ? `${m[1]}@${target.slice(0, target.indexOf("/"))}` : "";
  };
  const walk = (parent, depth) => {
    if (depth > MAX_DEPTH) return [];
    const terms = all.filter((k) => isObj(k) && k.parent === parent && k.state === "live" && typeof k.address === "string" && !seen.has(k.address));
    terms.forEach((k) => seen.add(k.address));
    return terms.flatMap((term) => {
      const r = resolve(term) ?? {};
      const below = walk(term.address, depth + 1);
      const id = `hc:${term.address}`;
      if (attachAddresses.has(term.address)) return below; // the attach terminal of a drawn remote session: its row is the registry node's, its children stay
      const nameless = !(typeof r.label === "string" && r.label) && !(typeof term.name === "string" && term.name);
      // The attach target comes from the terminal record itself (also for a listed agent, whose label is the remote title), else from `hc get`.
      const own = !(typeof term.name === "string" && term.name) && !isObj(r.node) ? parseAttachTarget(term) : "";
      const attach = own || (nameless && !isObj(r.node) && typeof r.attach === "string" ? r.attach : "");
      if (typeof term.name === "string" && term.name && !isObj(r.node) && mirrorOf(term, r.attach)) return below; // the mirror of a drawn remote session: its row is the registry node's, its children stay
      // The mirror of a remote session that has ended (closed, finished, lost) while its terminal lives: one dimmed row named as the
      // session, with its machine chip, clicking it focuses the mirror; its children stay beneath it. The row goes with the terminal.
      const ended = typeof term.name === "string" && term.name && !isObj(r.node) ? matchOf(endedNodes, term, r.attach) : null;
      if (ended) {
        const children = sortItems([...recItems(null, r.recs ?? [], skip, id), ...below]);
        return [{ id, type: "session", node: null, ended: ended.target, label: ended.label, dim: true, elsewhere: ended.machine, tier: "", costText: "", top: false, sessions: 0, status: "idle", urgent: urgentStatus(["idle", ...children.map((c) => c.urgent)]), children, prs: [], summary: "", ...splitPrs([]), address: term.address, program: term.program ?? null, ...(r.pane === undefined ? {} : { pane: r.pane }) }];
      }
      if (attach && (!attachLabel(attach) || drawnTargets.has(attach))) return below; // an attach of nothing we know, or of a session already drawn: no row, its children stay
      const label = (attach && `${attachLabel(attach)}`) || (typeof r.label === "string" && r.label) || (typeof term.name === "string" && term.name) || term.program?.name || term.template || term.address;
      const status = r.status ?? "idle";
      let item;
      if (isObj(r.node)) {
        item = sessionTree(r.node, { hcStatus: r.own ?? null, recs: r.recs ?? [], recsOf, remoteOf, skip, skipKeys, extra: below, top: false, id });
        const ended = isEnded(r.node);
        if (ended && item.children.length === 0 && !restartChild(r.node)) return []; // an ended child with nothing live below leaves the tree
        if (ended) item.dim = true; // one that keeps live descendants stays, dimmed
        if (ended && restartChild(r.node)) item.restart = restartChild(r.node); // so does a restartable one: its row carries the Restart action
        item.status = ended ? "idle" : status;
        item.urgent = urgentStatus([status, ...item.children.map((c) => c.urgent)]);
      } else {
        const children = sortItems([...recItems(null, r.recs ?? [], skip, id), ...below]);
        item = {
          id, type: "session", node: null, label, dim: false, elsewhere: "", tier: "", costText: "", top: false, sessions: 0, status,
          urgent: urgentStatus([status, ...children.map((c) => c.urgent)]), children, prs: [], summary: "", ...splitPrs([]),
        };
      }
      return [{ ...item, elsewhere: "", address: term.address, program: term.program ?? null, ...(attach ? { attach: true } : {}), ...(r.pane === undefined ? {} : { pane: r.pane }) }];
    });
  };
  return walk(address, 0);
}

// `{attach}` for a node whose registry entry stored the address of its local `hc attach` terminal (`<t>` or `<machine>/<t>`); `{}` for none or a malformed one.
const ATTACH_ADDRESS = /^(?:[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/;
const attachField = (n) => (typeof n?.attach === "string" && ATTACH_ADDRESS.test(n.attach) ? { attach: n.attach } : {});

/** The live remote sessions a local registry tree draws as rows (`machine` set, an hc terminal, neither done nor ended), as
 *  `{target: "<machine>/<t>", name}`: `name` is the `hc run --name` of the attach terminal a click opens for it. */
export function remoteNodesOf(tree) {
  return allSessions(tree)
    .filter((n) => n.machine && n.hcTerminal && n.state !== "done" && !isEnded(n))
    .map((n) => ({ target: remoteTarget(n), name: attachName(n.machine, n.key || n.name), ...attachField(n) }));
}

/** The ended remote sessions a local registry tree has (`machine` set, an hc terminal, `isEnded`), as `{target, name, label, machine}`:
 *  `name` is the attach name of `remoteNodesOf`, `label` the row name `<label>@<machine>`. Not polled, unlike `remoteNodesOf`. */
export function endedRemoteNodesOf(tree) {
  return allSessions(tree)
    .filter((n) => n.machine && n.hcTerminal && isEnded(n))
    .map((n) => ({ target: remoteTarget(n), name: attachName(n.machine, n.key || n.name), label: str(n.name), machine: n.machine, ...attachField(n) }));
}

/** `{root, items}` of an agent's tree (`items` are the children of `root`, or the bare items without one) without the ended mirror
 *  items (`ended` = target) whose target a registry node drawn in the same tree has: that node's dimmed row is the one row, the
 *  mirror's children take its place among its siblings. A mirror whose node is not drawn stays. */
export function dropDrawnEndedMirrors({ root, items }) {
  const drawn = drawnRemoteTargets([...(root ? [root] : []), ...listOf(items)]);
  const rewrite = (list) => {
    let changed = false;
    const out = listOf(list).flatMap((it) => {
      const children = rewrite(it.children);
      if (it.ended && drawn.has(it.ended)) { changed = true; return children; }
      if (children === it.children) return [it];
      changed = true;
      return [{ ...it, children }];
    });
    return changed ? sortItems(out) : list;
  };
  const kids = rewrite(root ? root.children : items);
  if (kids === (root ? root.children : items)) return { root, items };
  return root ? { root: { ...root, children: kids }, items: kids } : { root, items: kids };
}

/** The `<machine>/<t>` a registry node with a remote terminal follows ("" for a node without one). */
export function remoteTarget(n) {
  if (!n?.machine || typeof n.hcTerminal !== "string" || !n.hcTerminal) return "";
  return n.hcTerminal.includes("/") ? n.hcTerminal : `${n.machine}/${n.hcTerminal}`;
}

/** The `<machine>/<t>` targets of the remote registry nodes drawn in the given tree items (and below them). */
export function drawnRemoteTargets(items) {
  const out = new Set();
  const walk = (it, d) => {
    if (!isObj(it) || d > MAX_DEPTH) return;
    const target = isObj(it.node) ? remoteTarget(it.node) : "";
    if (target) out.add(target);
    for (const c of listOf(it.children)) walk(c, d + 1);
  };
  for (const it of listOf(items)) walk(it, 0);
  return out;
}

/** Addresses of the listed agents that are the remote machine's own terminal of a session a local registry node draws
 *  (`machine/<t>` equals the node's target): that node is their row, they get none of their own. */
export function remoteTwins(list, remoteNodes) {
  const targets = new Set(listOf(remoteNodes).map((x) => x?.target));
  return new Set(listOf(list).map((a) => a?.address).filter((x) => typeof x === "string" && targets.has(x)));
}

/** Sentinel `parent` value placed by `adoptOrphans` on a live local terminal whose parent is gone and that has no reachable
 *  local radar ancestor. Never a real terminal address. */
export const ORPHANS = "<orphans>";

/** Copy of terminal records `all`, repairing `parent` for live local sessions whose parent terminal is gone.
 *  - Present = live terminal address in `all` or listed agent address in `listed`.
 *  - Reachable = a present address that is listed, or whose (adopted) parent chain reaches a listed agent or `ORPHANS`.
 *  - A live local terminal (no `/`) with a non-empty `parent` string not in `present` and a local radar node (`hcTerminal`
 *    match, not `done`/`closed`/`finished`; `lost`/`stale` match for placement) adopts the `hcTerminal` of its nearest local
 *    radar ancestor that is present and reachable without forming a parent cycle; if none, a non-listed terminal gets
 *    `parent: ORPHANS, orphan: true`, while a listed agent stays unchanged. Terminals without a local node, parentless,
 *    present-parent, non-live or remote stay unchanged. */
export function adoptOrphans(all, tree, listed = []) {
  if (!Array.isArray(all)) return [];
  const listedSet = new Set();
  if (Array.isArray(listed) || listed instanceof Set) {
    for (const a of listed) {
      const addr = typeof a === "string" ? a : str(a?.address);
      if (addr) listedSet.add(addr);
    }
  }
  const present = new Set(listedSet);
  const liveByAddr = new Map();
  for (const k of all) {
    if (!isObj(k) || k.state !== "live" || typeof k.address !== "string" || !k.address) continue;
    present.add(k.address);
    if (!k.address.includes("/") && !liveByAddr.has(k.address)) liveByAddr.set(k.address, k);
  }
  const allNodes = allSessions(tree);
  const parentNode = new Map();
  for (const n of allNodes) {
    for (const c of listOf(n.sessions)) if (isObj(c) && !parentNode.has(c)) parentNode.set(c, n);
  }
  const nodeByAddr = new Map();
  for (const n of allNodes) {
    if (n.machine || !n.hcTerminal || n.state === "done" || n.state === "closed" || n.state === "finished") continue;
    const prev = nodeByAddr.get(n.hcTerminal);
    const live = n.state !== "lost" && n.state !== "stale";
    if (!prev || (isEnded(prev) && !isEnded(n)) || (live && (prev.state === "lost" || prev.state === "stale"))) nodeByAddr.set(n.hcTerminal, n);
  }

  const adopted = new Map();
  const resolving = new Set();
  const effectiveParent = (addr) => {
    if (adopted.has(addr)) return adopted.get(addr).parent;
    const k = liveByAddr.get(addr);
    return k && typeof k.parent === "string" && k.parent ? k.parent : null;
  };
  const wouldCycle = (addr, parent) => {
    // Reachability stops at tabs, but a listed tab can itself have a terminal parent.
    const seen = new Set();
    for (let cur = parent; cur && !seen.has(cur); cur = effectiveParent(cur)) {
      if (cur === addr) return true;
      seen.add(cur);
    }
    return false;
  };
  const isReachable = (addr) => {
    let cur = addr;
    const seen = new Set();
    for (let d = 0; d <= MAX_DEPTH; d++) {
      if (!cur || seen.has(cur)) return false;
      if (cur === ORPHANS || listedSet.has(cur)) return true;
      seen.add(cur);
      if (!present.has(cur)) return false;
      if (liveByAddr.has(cur) && !adopted.has(cur)) resolveAddr(cur);
      cur = effectiveParent(cur);
    }
    return false;
  };
  const resolveAddr = (addr) => {
    if (adopted.has(addr) || resolving.has(addr)) return;
    const k = liveByAddr.get(addr);
    if (!k || typeof k.parent !== "string" || !k.parent || k.parent === ORPHANS || present.has(k.parent)) return;
    const node = nodeByAddr.get(addr);
    if (!node) return;
    resolving.add(addr);
    try {
      let newParent = null;
      const seenAnc = new Set([node]);
      for (let anc = parentNode.get(node), d = 0; anc && d < MAX_DEPTH && !seenAnc.has(anc); anc = parentNode.get(anc), d++) {
        seenAnc.add(anc);
        if (anc.machine || typeof anc.hcTerminal !== "string" || !anc.hcTerminal || anc.hcTerminal === addr) continue;
        if (!present.has(anc.hcTerminal) || resolving.has(anc.hcTerminal)) continue;
        if (isReachable(anc.hcTerminal) && !wouldCycle(addr, anc.hcTerminal)) { newParent = anc.hcTerminal; break; }
      }
      if (newParent) adopted.set(addr, { parent: newParent, orphan: false });
      else if (!listedSet.has(addr)) adopted.set(addr, { parent: ORPHANS, orphan: true });
    } finally {
      resolving.delete(addr);
    }
  };
  for (const addr of liveByAddr.keys()) resolveAddr(addr);

  return all.map((k) => {
    if (!isObj(k)) return k;
    if (k.state === "live" && typeof k.address === "string" && adopted.has(k.address)) {
      const { parent, orphan } = adopted.get(k.address);
      return orphan ? { ...k, parent, orphan: true } : { ...k, parent };
    }
    return { ...k };
  });
}

/** Number of live (non-dimmed) sessions in a tree item: the root item itself plus every non-dim `type: "session"` descendant
 *  recursively, counted before any filter so ended remote mirrors and hidden `done` children are not counted. */
export function itemSessionCount(item) {
  if (!isObj(item) || item.type !== "session") return 0;
  const countKids = (list, d) => {
    if (d > MAX_DEPTH) return 0;
    let n = 0;
    for (const c of listOf(list)) {
      if (!isObj(c) || c.type !== "session") continue;
      if (!c.dim) n += 1;
      n += countKids(c.children, d + 1);
    }
    return n;
  };
  return 1 + countKids(item.children, 0);
}

/** Addresses of the listed agents that are hc children (by `parent`, through any chain of terminals) of another listed agent
 *  or of `ORPHANS`: those are drawn once, nested under that parent by `hcChildItems`, not as top-level rows. */
export function nestedAgents(list, all) {
  const out = new Set();
  if (!Array.isArray(list) || !Array.isArray(all)) return out;
  const listed = new Set(list.map((a) => a?.address).filter((x) => typeof x === "string"));
  const parentOf = new Map(all.filter((k) => isObj(k) && typeof k.address === "string" && k.state === "live" && typeof k.parent === "string").map((k) => [k.address, k.parent]));
  for (const addr of listed) {
    const seen = new Set([addr]);
    for (let p = parentOf.get(addr); p !== undefined && !seen.has(p) && seen.size <= MAX_DEPTH + 1; p = parentOf.get(p)) {
      if (listed.has(p) || p === ORPHANS) { out.add(addr); break; }
      seen.add(p);
    }
  }
  return out;
}

/** Statuses that need the owner (idle, done, blocked) and the busy ones; any other status counts as needs-you (shown). */
export const NEEDS_YOU = ["blocked", "idle", "done"];
export const BUSY = ["working", "agents", "bg", "waiting"];

/** True unless the status is busy; an unknown status is shown. */
export const needsYou = (status) => !BUSY.includes(status);

/** A top-level block needs you when its own status is not busy, or when an item below it (children, recursive) is itself `blocked`.
 *  Reads each item's own `status`, not `urgent`: STATUS_RANK puts `hidden` above `blocked`, so `urgent` could mask a blocked sibling. */
export function blockNeedsYou(status, items) {
  const blocked = (list) => listOf(list).some((i) => isObj(i) && (i.status === "blocked" || blocked(i.children)));
  return needsYou(status) || blocked(items);
}

/** The Needs-me view of a child list: only the blocked items and the items on the way to one (copies, children pruned, order kept).
 *  An idle, done or busy child is dropped, as `blockNeedsYou` does not let it keep its parent. */
export function needsYouItems(items) {
  return listOf(items).flatMap((i) => {
    if (!isObj(i)) return [];
    const children = needsYouItems(i.children);
    return i.status === "blocked" || children.length > 0 ? [{ ...i, children }] : [];
  });
}

/** Seconds of no event after which a session counts as idle for the "Idle 1h+" filter. */
export const IDLE_HOUR_S = 3600;
const IDLE_OK = ["idle", "done", "hidden"];

/** The "Idle 1h+" filter: a top-level block shows when it is a live Pi session that did nothing for more than an hour. `status` is its row status
 *  (idle or done), `node` its radar node (state exactly `idle`, `idleS` over the hour, no wait, task or ask) and `items` its tree (children,
 *  runs, agent rows), all of them idle, done or hidden. A node without `idleS` (a non-Pi agent, an older radar) is never idle. */
export function idleHour(status, node, items) {
  if (status !== "idle" && status !== "done") return false;
  if (!isObj(node) || node.state !== "idle" || !(node.idleS > IDLE_HOUR_S)) return false;
  if (listOf(node.waits).length > 0 || listOf(node.tasks).length > 0 || listOf(node.asks).length > 0) return false;
  const calm = (list) => listOf(list).every((i) => isObj(i) && IDLE_OK.includes(i.status) && calm(i.children));
  return calm(items);
}

/** The children of a paned agent that has no radar node: its record agents and hc child items, as siblings. */
export function bareChildren(recs, extra) {
  return sortItems([...recItems(null, recs, new Set(), "rec"), ...listOf(extra)]);
}

/** The status an item's glyph shows: its own, or, when it is folded, the most urgent one below it. */
export function displayStatus(item, folded) {
  return isObj(item) && listOf(item.children).length > 0 && folded?.has(item.id) ? item.urgent : item?.status ?? "idle";
}

// ---- PR dot and hover card (items 17 d, 19) ------------------------------------------------------------------

/** The dot of a PR: `pulse` (the dot pulses) while a job runs or the checks are not settled, also after a finished job failed; `fill` is
 *  "violet" for a work-in-progress PR, "blue" unreviewed, "amber" whenever the dot pulses and no job failed, or the merge is blocked or
 *  behind (still), "red" once a finished job failed, "green" when every finished job passed, "dim" when unknown. `conflict` is independent.
 *  `mark: "check"` is set on a ready PR: a check mark replaces the dot, its fill stays green. A green dot without a mark says only "CI passing"
 *  (an older feed, or a PR not known to be mergeable). */
export function prDotState(pr) {
  const d = baseDot(pr);
  const p = pillOf(pr, d);
  const pulse = d.ring;
  if (p.state === "wip") return { pulse, fill: "violet", conflict: d.conflict };
  if (p.state === "unreviewed") return { pulse: false, fill: "blue", conflict: d.conflict };
  if (p.state === "required") return { pulse: false, fill: "amber", hollow: true, conflict: d.conflict }; // a still ring: waits on required checks
  if (p.state === "waiting") return { pulse: false, fill: "amber", conflict: d.conflict };
  if (p.state === "ready") return { pulse: false, fill: "green", mark: "check", conflict: d.conflict }; // checks passed, or none confirmed
  return { pulse, fill: d.fill === "red" ? "red" : pulse ? "amber" : d.fill, conflict: d.conflict }; // one look for "checks run": partly passed is amber too
}

/**
 * The pill state from the host's current head, draft flag, checks and merge state plus the session's review fact (`pr.review`, set from the live file's
 * `review` list), `d` being the checks' dot. `state` is red | wip | running | unreviewed | ready | required | waiting, or null for a PR the pill has nothing to add to (the plain green or grey dot):
 * an older feed without head and merge state and without a session fact, a PR without checks, a green PR that is not mergeable.
 *  - red: a failed check, on a draft or work-in-progress PR too; wip: a draft on the host, or the session fact for the host's head is `wip`;
 *    running: checks running or unsettled;
 *  - unreviewed: settled green (or no checks confirmed for the head) and the fact is `unreviewed` or about another head than the host's;
 *  - ready (the check mark, see prDotState): settled green, mergeable, merge state not blocked/behind/dirty/unknown, and the fact `ok` on the host's head; a PR without a fact is ready on host
 *    facts alone (`reviewed` false: no review claim);
 *  - required: the checks passed (green, at least one passed, none running or failed), the tracker's `waiting` names are set, `unsettled` is not,
 *    and the merge state is not behind: amber and still (a ring), the card lists the names;
 *  - waiting: settled (green, or no checks confirmed for the head) and the merge state is blocked or behind: amber and still;
 */
function pillOf(pr, d) {
  const rev = isObj(pr?.review) && typeof pr.review.head === "string" ? pr.review : null;
  const head = str(pr?.head);
  const ms = str(pr?.mergeState).toLowerCase();
  const flagged = pr?.unreviewed === true; // the session's watch reports the head past its last reviewer PASS
  if (!head && !ms && !rev && !flagged) return { state: null };
  const mine = rev && head && rev.head === head ? rev : null;
  if (d.fill === "red") return { state: "red" };
  if (pr?.state === "draft" || mine?.state === "wip") return { state: "wip" };
  if (d.ring || d.fill === "amber") return { state: "running" };
  const settled = d.fill === "green" || (d.fill === "dim" && mine?.noChecks === true);
  if (!settled) return { state: null };
  if (flagged || (rev && (!mine || mine.state === "unreviewed"))) return { state: "unreviewed" };
  // a gated repository (tools.prPhases gate or merge label): the host blocks the merge until the gate and reviews are in, so blocked is ready
  const stops = pr?.gated === true ? ["behind", "dirty", "unknown", "draft"] : ["blocked", "behind", "dirty", "unknown", "draft"];
  if (pr?.mergeable === "MERGEABLE" && !stops.includes(ms)) return { state: "ready", reviewed: Boolean(mine) };
  if (waitingOf(pr).length && d.fill === "green" && ms !== "behind") return { state: "required" };
  if (ms === "blocked" || ms === "behind") return { state: "waiting", merge: ms };
  return { state: null };
}

// The waiting check names as the card lists them: non-empty strings only.
const waitingOf = (pr) => listOf(pr?.waiting).filter((s) => typeof s === "string" && s);

function baseDot(pr) {
  const checks = listOf(pr?.checks).map(jobOf).filter(Boolean).map((j) => j.state);
  const count = (s) => checks.filter((c) => c === s).length;
  const fail = count("fail");
  const ok = count("ok");
  const run = count("pending");
  // not settled (a passed check may be a partial set): the pending state, until a check fails
  if (pr?.unsettled === true && !fail && ok) return { ring: true, fill: "amber", conflict: pr?.mergeable === "CONFLICTING" };
  return { ring: run > 0 || (pr?.unsettled === true && fail > 0), fill: fail ? "red" : ok ? "green" : run ? "amber" : "dim", conflict: pr?.mergeable === "CONFLICTING" };
}

/** The token of a PR whose head moved past the session's last reviewer PASS. */
export const UNREVIEWED = "unreviewed head";

const CARD_CAP = 5;
const EXCERPT_MAX = 200;

/** Copy of `prs` with the title, description, mergeable flag, base and per-job names of the feed entry (same URL, else same
 *  repository and number) filled in where the PR has none. */
export function enrichPrs(prs, feed, fallbackRepo = "") {
  const open = listOf(feed);
  return listOf(prs).map((pr) => {
    const twin = twinOf(pr, open, fallbackRepo);
    if (!twin) return pr;
    const named = listOf(pr.jobs).some((j) => isObj(j) && j.name);
    return {
      ...pr, url: pr.url || twin.url, title: pr.title || twin.title, bodyText: pr.bodyText || twin.bodyText, mergeable: pr.mergeable || twin.mergeable,
      baseRef: pr.baseRef || twin.baseRef, branch: pr.branch || twin.branch, state: pr.state || twin.state,
      ...(pr.head || twin.head ? { head: pr.head || twin.head } : {}), ...(pr.mergeState || twin.mergeState ? { mergeState: pr.mergeState || twin.mergeState } : {}),
      ...(!named && listOf(twin.jobs).length ? { jobs: twin.jobs, checks: twin.checks, ...(twin.unsettled ? { unsettled: true } : {}), ...(twin.waiting && !pr.waiting ? { waiting: twin.waiting } : {}) } : {}),
      ...(twin.gate && !pr.gate ? { gate: twin.gate } : {}), ...(twin.gated && !pr.gated ? { gated: true } : {}), ...(twin.ruled && !pr.ruled ? { ruled: true } : {}),
      ...(pr.unsettled ? { unsettled: true } : {}),
    };
  });
}

/** The tooltip of a PR line, the first line of its hover card (`prCard(pr).state`): "#n · <state words>", with " · unreviewed head" for a flagged PR. */
export function prTooltip(pr) {
  return `#${pr?.number ?? "?"} · ${prStateText(pr)}${pr?.unreviewed === true ? ` · ${UNREVIEWED}` : ""}`;
}

/** A short key of what the hover card of `pr` shows: part of the card's id, so changed data is a new card without a JSON dump of the card per line.
 *  The description counts by its length and first 40 characters. */
export function prCardKey(pr) {
  if (!isObj(pr)) return "";
  const body = str(pr.bodyText);
  const rev = isObj(pr.review) ? `${str(pr.review.state)}@${str(pr.review.head)}${pr.review.noChecks ? "!" : ""}` : "";
  const jobs = (listOf(pr.jobs).length ? pr.jobs : listOf(pr.checks)).map(jobOf).filter(Boolean).map((j) => `${j.name}:${j.state}${j.phase ? `:${j.phase}` : ""}`).join(",");
  const gate = isObj(pr.gate) ? `${str(pr.gate.state)}:${listOf(pr.gate.waiting).join(",")}` : "";
  return [pr.number, str(pr.title), body.length, body.slice(0, 40), str(pr.baseRef), str(pr.mergeable), str(pr.mergeState), str(pr.head), str(pr.state),
    pr.unreviewed === true ? 1 : 0, pr.unsettled === true ? 1 : 0, rev, jobs, waitingOf(pr).join(","), gate, pr.gated === true ? 1 : 0].join("|");
}

/** Data of the hover card: title, description excerpt, conflict line, counts, and the jobs grouped failed / running / waiting / passed,
 *  at most CARD_CAP names per group then `more`. The waiting group (the required checks a passed PR waits on) shows only in the `required` pill. */
export function prCard(pr) {
  const jobs = (listOf(pr?.jobs).length ? pr.jobs : listOf(pr?.checks)).map(jobOf).filter(Boolean);
  // A PR known only from its session dot (jobs without names, no feed twin) has no job list to show: no invented "job N".
  const dotOnly = jobs.length > 0 && listOf(pr?.jobs).length > 0 && !str(pr?.title) && jobs.every((j) => !j.name);
  const dot = prDotState(pr);
  const status = !dotOnly ? "" : dot.fill === "red" ? (dot.pulse ? "checks failed, still running" : "checks failed") : dot.pulse ? "checks running" : dot.fill === "green" ? "checks passed" : "";
  const named = jobs.map((j, i) => ({ name: j.name || `job ${i + 1}`, state: j.state, phase: j.phase }));
  const group = (key, label, state) => {
    const names = named.filter((j) => !j.phase && j.state === state).map((j) => j.name);
    return { key, label, count: names.length, names: names.slice(0, CARD_CAP), more: Math.max(0, names.length - CARD_CAP) };
  };
  const waitNames = pillOf(pr, baseDot(pr)).state === "required" ? waitingOf(pr) : [];
  const waitGroup = { key: "waiting", label: "waiting", count: waitNames.length, names: waitNames.slice(0, CARD_CAP), more: Math.max(0, waitNames.length - CARD_CAP) };
  const phased = (key, label, phase) => {
    const names = named.filter((j) => j.phase === phase).map((j) => (j.state === "fail" ? `${j.name} (failed)` : j.state === "pending" ? `${j.name} (running)` : j.name));
    return { key, label, count: names.length, names: names.slice(0, CARD_CAP), more: Math.max(0, names.length - CARD_CAP) };
  };
  const groups = [group("failed", "failed", "fail"), group("running", "running", "pending"), waitGroup, group("passed", "passed", "ok"), phased("gate", "Gate", 2), phased("ignored", "Not counted", "ignore")];
  const text = str(pr?.bodyText).replace(/\s+/g, " ").trim().replace(/^#{1,6}\s+/, "");
  return {
    title: str(pr?.title) || `PR #${pr?.number ?? "?"}`,
    state: prTooltip(pr) + (prGateText(pr) ? ` · ${prGateText(pr)}` : ""),
    ...(prGateText(pr) ? { gate: { text: prGateText(pr), tone: pr.gate.state === "failed" ? "red" : pr.gate.state === "passed" ? "green" : "amber" } } : {}),
    excerpt: text.length > EXCERPT_MAX ? `${text.slice(0, EXCERPT_MAX - 1).trimEnd()}…` : text,
    conflict: pr?.mergeable === "CONFLICTING" ? `conflicts with ${str(pr.baseRef) || "its base branch"}` : "",
    counts: { failed: groups[0].count, running: groups[1].count, passed: groups[3].count },
    groups: dotOnly ? [] : groups.filter((g) => g.count > 0),
    status,
    note: dotOnly ? "details after the next feed refresh" : "",
  };
}

const CARD_W = 300;
const CARD_MARGIN = 8; // the window margin the host keeps around an anchored surface

/** Estimated height in px of the hover card of `c` (a prCard result plus `more`): an overestimate, so a card placed by it fits. */
export function prCardHeight(c) {
  // Text wraps at the card's content width (300 - 2 * 10 padding): about 6.8 px a character at 12 px semibold (title), 6.1 at 11 px.
  const lines = (s, perLine) => Math.max(1, Math.ceil(String(s ?? "").length / perLine));
  const inner = CARD_W - 20;
  const wrapped = (s, fontPx, charPx) => lines(s, Math.floor(inner / (charPx * fontPx / 12)));
  const jobs = listOf(c?.groups).reduce((n, g) => n + 18 + 15 * (g.names?.length ?? 0) + (g.more > 0 ? 15 : 0) + 5, 0);
  return 20 + 16 * wrapped(c?.title, 12, 7) + 7 + 16 * wrapped(c?.state, 11, 7) + (c?.excerpt ? 7 + 15 * wrapped(c.excerpt, 11, 7) : 0)
    + (c?.conflict ? 7 + 16 * wrapped(c.conflict, 11, 7) : 0) + 7 + jobs + (c?.status ? 7 + 15 * wrapped(c.status, 11, 7) : 0)
    + (c?.note ? 7 + 15 * wrapped(c.note, 11, 7) : 0) + (c?.more ? 7 + 15 * wrapped(c.more, 11, 7) : 0)
    + (listOf(c?.groups).length === 0 && !c?.status && !c?.note ? 7 + 16 : 0);
}

/** Which anchor (a gpui-base HoverCard `anchor`) puts a card of `card` {w, h} next to the chip `rect` {x, y, w, h} inside the
 *  `view` {w, h} without covering the chip: "top_center" = below it, "bottom_center" = above it, else beside it
 *  ("left_center" = to its right, "right_center" = to its left). The host clamps a card into the window and has no flip
 *  or offset, so room is checked here: below, then above, then the side with the most room. */
export function placeCard(rect, view, card = { w: CARD_W, h: 200 }) {
  return placeCardBox(rect, view, card).anchor;
}

/** {anchor, maxH}: the anchor of placeCard plus the height the card is bounded to so it fits the chosen side (the room there
 *  minus the window margin). The estimate is only a guess, so below needs a clear margin (est * 1.5 or est + 120); else the
 *  vertical side with more room wins when the estimate fits there; beside only when neither does. */
export function placeCardBox(rect, view, card = { w: CARD_W, h: 200 }) {
  const m = CARD_MARGIN;
  if (!rect || !view || !(view.h > 0)) return { anchor: "top_center", maxH: 0 };
  const below = view.h - m - (rect.y + rect.h);
  const above = rect.y - m;
  if (below >= Math.min(card.h * 1.5, card.h + 120)) return { anchor: "top_center", maxH: Math.floor(below) };
  const best = Math.max(below, above);
  if (best >= card.h) return below >= above ? { anchor: "top_center", maxH: Math.floor(below) } : { anchor: "bottom_center", maxH: Math.floor(above) };
  const right = view.w - (rect.x + rect.w) - m;
  const left = rect.x - m;
  return { anchor: right >= card.w || right >= left ? "left_center" : "right_center", maxH: Math.floor(view.h - 2 * m) };
}

/** The path of the file `name` below `dir`, with the separator `dir` uses. */
export function joinPath(dir, name) {
  const sep = dir.includes("\\") && !dir.includes("/") ? "\\" : "/";
  return dir.replace(/[\\/]+$/, "") + sep + name;
}

/** Where the block of `mod` sits in a layout tree (`{block, stack, show}` ids), or null when the tree has no such block. The sidebar uses it to see
 *  whether a layout still lists the old pi-foreman-plan block. */
export function findPanelBlock(tree, mod) {
  const walk = (n, chain) => {
    if (!isObj(n)) return null;
    const here = [...chain, n];
    if (n.type === "block" && isObj(n.content) && n.content.mod === mod) return { block: n, chain };
    for (const c of Array.isArray(n.children) ? n.children : []) {
      const hit = walk(c, here);
      if (hit) return hit;
    }
    return null;
  };
  const hit = walk(tree, []);
  if (!hit || typeof hit.block.id !== "string") return null;
  const up = [...hit.chain].reverse();
  const si = up.findIndex((n) => n.type === "stack" && typeof n.id === "string");
  const stack = si >= 0 ? up[si] : null;
  const hidden = up.find((n) => n.hidden === true && typeof n.id === "string");
  const show = hidden ?? (si >= 0 ? up.slice(si + 1).find((n) => typeof n.id === "string") : null) ?? null;
  return { block: hit.block.id, stack: stack?.id ?? null, show: show?.id ?? null };
}

/** Agents grouped by space id: one group per id, groups in first-appearance order, members in list order. The key is the id
 *  (two spaces with the same name stay two groups); the label is the first member's space name. */
export function spaceGroups(list) {
  const out = [];
  const byId = new Map();
  for (const a of Array.isArray(list) ? list : []) {
    if (!isObj(a)) continue;
    const id = `sp-${a.space}`;
    let g = byId.get(id);
    if (!g) {
      g = { id, space: a.space, label: a.space_name || "", members: [] };
      byId.set(id, g);
      out.push(g);
    }
    g.members.push(a);
  }
  return out;
}

/** Tab name of an agent as a row label: empty when absent or just the tab's number. */
const tabNameOf = (a) => (typeof a?.tab_name === "string" && !/^\d+$/.test(a.tab_name) ? a.tab_name : "");
const tabKey = (a) => `${a?.space ?? ""}\u0000${tabNameOf(a)}`;

/** Keys (space + tab name) shared by two or more listed agents: rows under those tabs cannot be told apart by tab name. */
export function clashingTabs(list) {
  const seen = new Map();
  for (const a of Array.isArray(list) ? list : []) {
    if (!isObj(a) || !tabNameOf(a)) continue;
    seen.set(tabKey(a), (seen.get(tabKey(a)) ?? 0) + 1);
  }
  return new Set([...seen].filter(([, n]) => n > 1).map(([k]) => k));
}

/** The raw label of an agent row (before the caller strips a leading "π"): its tab name; when `clashes` (clashingTabs) holds
 *  its tab, the agent's own terminal title instead, falling back to the tab name. Empty when it has neither. */
export function agentLabel(a, clashes) {
  const tab = tabNameOf(a);
  const own = typeof a?.title === "string" ? a.title : "";
  return tab && clashes?.has(tabKey(a)) ? own || tab : tab || own;
}

// ---- watch window ----------------------------------------------------------------------------------------------
// The data of the floating window (docs/herdr.md "Watch window"): the CI items of the watch sources, the bot PRs, the open PRs,
// and what is new since the window was last opened. Pure functions over plain data; main.js reads and writes the shared keys.

const WATCH_STATES = ["fail", "warn", "run", "info"];
const WATCH_MAX_SOURCES = 10;
const WATCH_MAX_ITEMS = 50;
/** An entry of the seen list not shown for this long is dropped. */
export const WATCH_SEEN_MS = 7 * 86400000;
const WATCH_NAME = /^[a-z0-9._-]{1,40}$/;

const clean = (v, max) => str(v).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);

/** The `watch` of a radar document: `{<source>: {ok, error?, items}}`, bounded and validated; {} for anything else. */
export function normWatch(raw) {
  const out = {};
  if (!isObj(raw)) return out;
  for (const [name, s] of Object.entries(raw).slice(0, WATCH_MAX_SOURCES)) {
    if (!WATCH_NAME.test(name) || !isObj(s) || typeof s.ok !== "boolean") continue;
    const items = [];
    for (const i of listOf(s.items).slice(0, WATCH_MAX_ITEMS)) {
      const id = clean(i?.id, 200), title = clean(i?.title, 120);
      if (!id || !title) continue;
      items.push({
        id, title, state: WATCH_STATES.includes(i.state) ? i.state : "info", ...(isSafeHttpsUrl(i.url) ? { url: i.url } : {}),
        ...(typeof i.time === "number" && Number.isFinite(i.time) ? { time: i.time } : {}),
        ...(clean(i.repo, 140) ? { repo: clean(i.repo, 140) } : {}), ...(clean(i.name, 200) ? { name: clean(i.name, 200) } : {}),
        ...(clean(i.note, 80) ? { note: clean(i.note, 80) } : {}),
      });
    }
    out[name] = { ok: s.ok, ...(s.kind === "issues" ? { kind: "issues" } : {}), ...(s.ok === false && clean(s.error, 80) ? { error: clean(s.error, 80) } : {}), items };
  }
  return out;
}

const botName = (s) => str(s).replace(/\[bot\]\s*$/i, "").trim().toLowerCase();

/** True when the author of a feed entry is on the list `authors` (case-insensitive, a trailing "[bot]" ignored on both sides). */
export function isBotPr(entry, authors) {
  const a = botName(isObj(entry) ? entry.author : "");
  return a !== "" && listOf(authors).some((x) => botName(x) === a);
}

/** The watch items of all machines as one list, `docs` = `[{machine, watch}]` in machine order (machine null = this one). An item is keyed
 *  `w:<source>:<id>`; the same key from a later machine is dropped (the first copy wins whole). `sources`: `[{machine, source, ok, kind?, error?}]` (`kind` "issues" for an issues source). */
export function mergeWatch(docs) {
  const items = [];
  const sources = [];
  const seen = new Set();
  for (const d of listOf(docs)) {
    const machine = typeof d?.machine === "string" && d.machine ? d.machine : null;
    for (const [source, s] of Object.entries(isObj(d?.watch) ? d.watch : {})) {
      sources.push({ machine, source, ok: s.ok, ...(s.kind === "issues" ? { kind: "issues" } : {}), ...(s.error ? { error: s.error } : {}) });
      for (const i of listOf(s.items)) {
        const key = `w:${source}:${i.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({ key, source, machine, ...i });
      }
    }
  }
  return { items, sources };
}

/** `pr:<repo lowercased>#<number>` of a window PR entry. */
export const prWatchKey = (pr) => `pr:${(nameOf(pr?.repo) || str(pr?.group)).toLowerCase()}#${pr?.number}`;

/** The entries the "new" rules read, from a published watch doc: `{key, kind, red, counted, t, ...}`. `kind` is `job`, `pr`, `bot` or `issue`.
 *  Red: a job item in state `fail`, a PR with failed checks or a merge conflict (`fill`, `conflict` keep which). Counted: a red item or a bot PR.
 *  An item of an `issues` source (the source's `kind` in `doc.sources`) is never red and never `counted` by itself: `newKeys` decides it from the
 *  source's baseline (`src` = the source name, `note` = its reason line). */
export function watchEntries(doc) {
  const out = [];
  const keys = new Set();
  const add = (e) => { if (!keys.has(e.key)) { keys.add(e.key); out.push(e); } };
  const issueSources = new Set(listOf(doc?.sources).filter((s) => isObj(s) && s.kind === "issues").map((s) => `${s.machine ?? ""}|${s.source}`));
  for (const i of listOf(doc?.watch)) {
    const t = typeof i.time === "number" ? i.time : null;
    if (issueSources.has(`${i.machine ?? ""}|${i.source}`)) add({ key: i.key, kind: "issue", red: false, counted: false, t, src: i.source, note: str(i.note) });
    else add({ key: i.key, kind: "job", red: i.state === "fail", counted: i.state === "fail", t });
  }
  for (const p of listOf(doc?.prs)) {
    const d = prDotState(p);
    const red = d.fill === "red" || d.conflict === true;
    add({ key: prWatchKey(p), kind: p.bot === true ? "bot" : "pr", red, counted: red || p.bot === true, t: null, fill: d.fill, conflict: d.conflict === true });
  }
  return out;
}

/** The seen-list key of the baseline of an `issues` source: the time (unix seconds) it was first shown. */
export const watchBaseKey = (source) => `src:${source}`;

/** The source baselines a window writes with its seen list: the keys `src:<name>` of the `issues` sources of a published doc. */
export function watchBases(doc) {
  return [...new Set(listOf(doc?.sources).filter((s) => isObj(s) && s.kind === "issues").map((s) => watchBaseKey(s.source)))];
}

/** The keys of the counted entries that are new (the table in the plan): `seen` is `{key: {t, red, last}}` or null for no list yet;
 *  `cleared` is the set of keys seen red whose item turned not red or went away since. An issue counts only when its source has a baseline entry
 *  in `seen` (`src:<name>`, `t` in unix seconds): new when it has no entry and its time is after the baseline, changed when its time is newer than its entry's. */
export function newKeys(entries, seen, cleared = new Set()) {
  const out = new Set();
  for (const e of listOf(entries)) {
    const s = isObj(seen) ? seen[e.key] : undefined;
    const later = Number.isFinite(e.t) && isObj(s) && Number.isFinite(s.t) && e.t > s.t;
    if (e.kind === "issue") {
      const base = isObj(seen) ? seen[watchBaseKey(e.src)] : undefined;
      if (!isObj(base) || !Number.isFinite(e.t)) continue;
      if (isObj(s) ? later : e.t > num(base.t)) out.add(e.key);
      continue;
    }
    if (!e.counted) continue;
    if (!isObj(seen) || !isObj(s) || later || (e.red && s.red !== true) || (e.red && cleared.has(e.key))) out.add(e.key);
  }
  return out;
}

/** The tag and reason of every new item: `Map<key, {tag: "new" | "changed", why}>` over exactly the keys of `newKeys`, so the bell and the tags agree.
 *  Rules in order, the first that matches: no seen entry gives `new`; a key in `cleared` that is red now gives `changed` ("failed again", "checks turned red");
 *  a seen entry that was not red gives `changed` ("job failed", "checks turned red"); a red one with a newer time gives `changed` ("failed again, newer run").
 *  An issue is `new` or `changed` with its `note` as the reason, else "new issue" / "issue updated". */
export function watchMarks(entries, seen, cleared = new Set()) {
  const keys = newKeys(entries, seen, cleared);
  const out = new Map();
  for (const e of listOf(entries)) {
    if (!keys.has(e.key)) continue;
    const s = isObj(seen) ? seen[e.key] : undefined;
    const known = isObj(s);
    const prWhy = (again) => (e.conflict && e.fill !== "red" ? "conflict" : again ? "checks turned red" : "checks failing");
    if (e.kind === "issue") out.set(e.key, { tag: known ? "changed" : "new", why: e.note || (known ? "issue updated" : "new issue") });
    else if (!known) out.set(e.key, { tag: "new", why: e.kind === "job" ? "job failed" : e.kind === "bot" ? "new bot PR" : prWhy(false) });
    else if (e.red && cleared.has(e.key)) out.set(e.key, { tag: "changed", why: e.kind === "job" ? "failed again" : prWhy(true) });
    else if (e.red && s.red !== true) out.set(e.key, { tag: "changed", why: e.kind === "job" ? "job failed" : prWhy(true) });
    else out.set(e.key, { tag: "changed", why: "failed again, newer run" });
  }
  return out;
}

/** The seen list after a window shows `entries` at `now`: the old entries kept (those not shown for 7 days dropped, unless `partial`: a machine
 *  has not answered, so its entries stay), every shown entry written with `last` = now. `bases` are the baseline keys of the `issues` sources shown. */
export function nextSeen(old, entries, now, partial = false, bases = []) {
  const out = {};
  for (const [k, v] of Object.entries(isObj(old) ? old : {})) {
    if (isObj(v) && (partial || now - num(v.last) < WATCH_SEEN_MS)) out[k] = { t: Number.isFinite(v.t) ? v.t : null, red: v.red === true, last: num(v.last) };
  }
  for (const e of listOf(entries)) out[e.key] = { t: Number.isFinite(e.t) ? e.t : null, red: e.red === true, last: now };
  // A source baseline keeps the time it was first shown (unix seconds); a new one starts now.
  for (const k of listOf(bases)) out[k] = { t: Number.isFinite(out[k]?.t) ? out[k].t : Math.floor(now / 1000), red: false, last: now };
  return out;
}

/** The map `cleared` ({key: at}) after a poll: keys a window open showed since (`seen.last` later than the clearing) are dropped; a key seen red
 *  that is now not red is added, and so is one that went away when `complete` (every machine answered) and its source did not fail (`badSources`). */
export function updateCleared(cleared, seen, entries, now, { complete = false, badSources = new Set() } = {}) {
  const out = {};
  // A key stays until a later open showed it; one absent from the list (it went away for good) is dropped: `newKeys` takes a key without an entry as new anyway.
  for (const [k, at] of Object.entries(isObj(cleared) ? cleared : {})) if (isObj(seen) && isObj(seen[k]) && !(num(seen[k].last) > at)) out[k] = at;
  const byKey = new Map(listOf(entries).map((e) => [e.key, e]));
  for (const [k, s] of Object.entries(isObj(seen) ? seen : {})) {
    if (!isObj(s) || s.red !== true || k in out) continue;
    const e = byKey.get(k);
    const source = k.startsWith("w:") ? k.split(":")[1] : null;
    if (e ? !e.red : complete && !(source && badSources.has(source))) out[k] = now;
  }
  return out;
}
