// The sample view's feed (props `{"sample": true}`, docs/development.md): host lists, one radar document and nothing else, drawn by the
// real render path with no exec and no poll. One row per key of the legend table in docs/herdr.md; `ROWS` names the key of each.
// All names, repositories and numbers are invented.

import { attachName, prDotState, prWatchKey, watchBaseKey } from "./model.js";

const NOW = Math.floor(Date.now() / 1000);
const ENDED = "fm-ended-a1b2c3";
const H = "1111111111111111111111111111111111111111";
const own = { cost: 0, in: 0, out: 0, uncached: null };
const session = (key, name, over = {}) => ({ key, kind: "session", name, state: "idle", sym: "idle", own, age_s: 120, children: [], waits: [], dots: [], ...over });
const agent = (address, tab, status) => ({ address, pane: `p-${address}`, space: 1, space_name: "Sample", tab_name: tab, status, program: { name: "pi" }, app: "pi" });
const pr = (number, over = {}) => ({
  number, repo: "acme/widgets", title: `Sample change ${number}`, url: `https://example.test/acme/widgets/pull/${number}`, state: "open", head: H,
  mergeState: "clean", mergeable: "MERGEABLE", headRefName: `sample-${number}`, checks: [{ n: "ci", state: "ok" }], ...over,
});

/** `{key, label}` of an agent or session row (its name), `{key, pr}` of a PR line (its number) and `{key, legend}` of the title bar's "?": every key of the legend table appears once. */
export const ROWS = [
  { key: "agent-working", label: "sample working" },
  { key: "agent-needs-you", label: "sample needs you" },
  { key: "agent-own-agents", label: "sample own agents" },
  { key: "agent-done", label: "sample done" },
  { key: "agent-background", label: "sample background" },
  { key: "agent-waiting", label: "sample waiting" },
  { key: "agent-idle", label: "sample idle" },
  { key: "session-ended", label: "ended-one" },
  { key: "session-remote", label: "remote-one" },
  { key: "pr-draft", pr: 101 },
  { key: "pr-draft-running", pr: 102 },
  { key: "pr-running", pr: 103 },
  { key: "pr-failed", pr: 104 },
  { key: "pr-failed-running", pr: 112 },
  { key: "pr-not-reviewed", pr: 105 },
  { key: "pr-ready", pr: 106 },
  { key: "pr-ci-passing", pr: 111 },
  { key: "pr-conflict", pr: 107 },
  { key: "pr-no-checks", pr: 108 },
  { key: "pr-draft-failed", pr: 109 },
  { key: "pr-merge-blocked", pr: 110 },
  { key: "pr-required-wait", pr: 116 },
  { key: "pr-legend", legend: true },
];

export const SAMPLE = {
  agents: [
    agent("t1", "sample working", "working"),
    agent("t2", "sample needs you", "blocked"),
    agent("t3", "sample own agents", "done"),
    agent("t4", "sample done", "done"),
    agent("t5", "sample background", "idle"),
    agent("t6", "sample waiting", "idle"),
    agent("t7", "sample idle", "idle"),
    agent("t8", "sample fleet", "idle"),
    agent("t9", "sample review", "idle"),
    agent("t10", "sample three prs", "idle"),
    // busy parents for the Needs-me filter: one with a blocked child session, one with an idle child session
    agent("t11", "sample busy asks", "working"),
    agent("t12", "sample busy calm", "working"),
  ],
  terminals: [
    ...[303, 305, 306, 307, 308, 309, 310, 311, 312].map((pid, i) => ({ address: ["t3", "t5", "t6", "t7", "t8", "t9", "t10", "t11", "t12"][i], state: "live", foreground: { pid } })),
    // the live mirror of the ended remote session: its dimmed row stays while this terminal lives
    { address: "t20", state: "live", name: attachName("box1", ENDED), parent: "t8", agent: "pi", status: "done", argv: ["hc", "attach", "box1/t71"] },
  ],
  spaces: [{ id: 1, machine: null }],
  radar: {
    v: 1,
    updates: [{ name: "pi-foreman", installed: "0.2.0", latest: "0.3.0" }, { name: "sample-overlay", installed: "1.4.0", latest: "", branch: "main" }],
    roots: [
      session("s-own", "sample own agents", { pid: 303, hcTerminal: "t3", children: [{ key: "run:s-own:1", kind: "run", name: "builder", role: "builder", state: "working", sym: "working", own, age_s: 30, children: [] }] }),
      session("s-bg", "sample background", { pid: 305, hcTerminal: "t5", tasks: [{ id: "task-1", label: "npm test", ageSeconds: 90 }] }),
      session("s-wait", "sample waiting", { pid: 306, hcTerminal: "t6", waits: [{ kind: "ci", note: "1 pr watch", age_s: 60, prs: [] }] }),
      session("s-fleet", "sample fleet", {
        pid: 308, hcTerminal: "t8",
        children: [
          session("s-remote", "remote-one", { machine: "box1", hcTerminal: "t70", state: "working", sym: "working", parent: "s-fleet" }),
          session(ENDED, "ended-one", { machine: "box1", hcTerminal: "t71", state: "closed", sym: "closed", ended_s: 600, parent: "s-fleet" }),
        ],
      }),
      // The Idle 1h+ filter (docs/herdr.md): `sample idle` did nothing for 2 h and shows; `sample three prs` for 30 min and hides.
      session("s-idle", "sample idle", { pid: 307, hcTerminal: "t7", idle_s: 7200 }),
      // A session with more PRs than fit in its title row: one line per PR, red, ready and merge-blocked.
      session("s-lines", "sample three prs", {
        pid: 310, hcTerminal: "t10", idle_s: 1800,
        dots: [113, 114, 115].map((n) => ({ n, state: n === 113 ? "fail" : "ok", label: `#${n}`, src: "pr", url: `https://example.test/acme/widgets/pull/${n}` })),
      }),
      // a working parent whose child session asks you, and one whose child session is idle
      session("s-busy-asks", "sample busy asks", {
        pid: 311, hcTerminal: "t11", state: "working", sym: "working",
        children: [session("s-asks-child", "asks you", { hcTerminal: "t80", state: "ask", sym: "needs-you", parent: "s-busy-asks", asks: [{ q: "Merge it?" }] })],
      }),
      session("s-busy-calm", "sample busy calm", {
        pid: 312, hcTerminal: "t12", state: "working", sym: "working",
        children: [session("s-calm-child", "idle child", { hcTerminal: "t81", parent: "s-busy-calm" })],
      }),
      session("s-review", "sample review", {
        pid: 309, hcTerminal: "t9", repo: "acme/gadgets",
        waits: [{ kind: "pr", note: "1 pr watch", age_s: 5, prs: [105], prRefs: [{ n: 105, repo: "acme/gadgets" }], unreviewed: [{ n: 105, repo: "acme/gadgets" }], review: [{ n: 105, repo: "acme/gadgets", head: H, state: "unreviewed" }] }],
      }),
    ],
    openPrs: [
      pr(101, { state: "draft" }),
      pr(102, { state: "draft", checks: [{ n: "ci", state: "pending" }] }),
      pr(103, { checks: [{ n: "lint", state: "ok" }, { n: "ci", state: "pending" }] }),
      pr(104, { checks: [{ n: "ci", state: "fail" }] }),
      pr(105, { repo: "acme/gadgets" }),
      // Open PRs draws every PR as a line of its repository's group: the sample spreads its PRs over three repositories.
      pr(106, { repo: "acme/gadgets" }),
      pr(107, { repo: "acme/gadgets", mergeable: "CONFLICTING", mergeState: "dirty" }),
      pr(108, { repo: "acme/tools", checks: [] }),
      pr(109, { repo: "acme/tools", state: "draft", checks: [{ n: "ci", state: "fail" }] }),
      pr(110, { repo: "acme/tools", mergeState: "blocked" }),
      pr(111, { repo: "acme/tools", mergeable: "UNKNOWN", mergeState: "unknown" }),
      pr(112, { checks: [{ n: "lint", state: "fail" }, { n: "ci", state: "pending" }] }),
      pr(113, { checks: [{ n: "ci", state: "fail" }] }),
      pr(114),
      pr(115, { mergeState: "blocked" }),
      // checks passed, the merge waits on two required checks the tracker names: the still ring and the card's waiting group
      pr(116, { repo: "acme/tools", mergeState: "blocked", waiting: ["security-scan", "license-check"] }),
      // Bot PRs (authors on `prAuthors`) and a PR of the owner: the watch window's Bot PRs and Open PRs parts.
      pr(812, { repo: "example-org/widgets", title: "chore(deps): update dependency typescript to v6", author: "renovate", url: "https://example.org/example-org/widgets/pull/812" }),
      pr(807, { repo: "example-org/widgets", title: "Bump actions/checkout from 5 to 6", author: "dependabot[bot]", url: "https://example.org/example-org/widgets/pull/807" }),
      pr(441, { repo: "example-org/widgets", title: "Retry the upload when the token expired", author: "sample-owner", checks: [{ n: "ci", state: "fail" }], url: "https://example.org/example-org/widgets/pull/441" }),
      pr(435, { repo: "example-org/widgets", title: "Fix the date parser for leap years", author: "sample-owner", url: "https://example.org/example-org/widgets/pull/435" }),
    ],
    // The watch window (docs/herdr.md#watch-window): CI failures of three invented sources (one gives no answer) and the bot list. With no seen
    // list every failing item is new, so the bell shows a count until the window is opened once.
    watchSources: 4,
    prAuthors: ["renovate", "dependabot"],
    watch: {
      "github-ci": { ok: true, items: [
        { id: "example-org/widgets/nightly/test (windows)", title: "nightly / test (windows)", state: "fail", url: "https://example.org/example-org/widgets/actions/runs/1", time: NOW - 14 * 60, repo: "example-org/widgets", name: "nightly / test (windows)" },
        { id: "example-org/widgets/release/build-docs", title: "release / build-docs", state: "fail", url: "https://example.org/example-org/widgets/actions/runs/2", time: NOW - 7200, repo: "example-org/widgets", name: "build-docs" },
      ] },
      zuul: { ok: true, items: [
        { id: "acme/service/tox-py313", title: "periodic / tox-py313", state: "fail", url: "https://logs.example.org/3/", time: NOW - 6 * 3600, repo: "acme/service", name: "tox-py313" },
      ] },
      "status-page": { ok: false, error: "exit 1", items: [] },
      // An issues source (kind "issues"): its items go to the Issues section; the reason is the item's note.
      "gh-issues": { ok: true, kind: "issues", items: [
        { id: "example-org/widgets#97", title: "#97 Export fails for empty reports", state: "info", url: "https://example.org/example-org/widgets/issues/97", time: NOW - 20 * 60, repo: "example-org/widgets", name: "Export fails for empty reports", note: "opened, label bug" },
        { id: "example-org/widgets#88", title: "#88 Support proxy settings", state: "info", url: "https://example.org/example-org/widgets/issues/88", time: NOW - 3600, repo: "example-org/widgets", name: "Support proxy settings", note: "updated, 3 comments" },
      ] },
    },
  },
};

/** The seen list the sample view starts with (written by the sidebar copy at every start), so the window shows tags: `{v: 1, entries}`.
 *  New (no entry): the nightly job, the bot PR 812 and issue #97. Changed: build-docs (seen red earlier, newer run), PR 441 (seen not red, now red) and
 *  issue #88 (older time). Everything else is seen as it is, so it carries no tag. The issues source has its baseline entry. */
export function sampleSeen(now = Date.now()) {
  const entries = {};
  const put = (key, t, red) => { entries[key] = { t, red, last: now }; };
  for (const p of SAMPLE.radar.openPrs) {
    if (p.number === 812) continue;
    const d = prDotState(p);
    put(prWatchKey(p), null, p.number === 441 ? false : d.fill === "red" || d.conflict === true);
  }
  put("pr:sample three prs#113", null, true); // the failing PR of a session row the window lists by the session's name
  const jobs = SAMPLE.radar.watch;
  put("w:github-ci:example-org/widgets/release/build-docs", NOW - 86400, true);
  put("w:zuul:acme/service/tox-py313", jobs.zuul.items[0].time, true);
  put("w:gh-issues:example-org/widgets#88", NOW - 86400, false);
  put(watchBaseKey("gh-issues"), NOW - 86400, false);
  return { v: 1, entries };
}

// The ~50-PR feed (props `{"sample": true, "manyPrs": true}`): 52 PRs (numbers 201 to 252) over 18 neutral repositories, each entry of
// MANY_PRS is [repository, state]. Its states: a failing check, a conflict, ready to merge, a running check, a draft. One PR (206) is
// unreviewed: a session of the sample (`sample review`) watches it, as a session's watch is the only source of that fact. #211 has no
// title and #219 no page address.
const MANY_REPOS = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet", "kilo", "lima", "mike", "november", "oscar", "papa", "quebec", "romeo"];
const MANY_PRS = [
  ["alpha", "fail"], ["alpha", "ready"], ["alpha", "run"], ["bravo", "conflict"], ["bravo", "ready"], ["bravo", "unreviewed"],
  ["charlie", "ready"], ["charlie", "ready"], ["delta", "fail"], ["delta", "draft"], ["echo", "ready"], ["echo", "ready"],
  ["foxtrot", "run"], ["foxtrot", "run"], ["golf", "ready"], ["golf", "ready"], ["hotel", "conflict"], ["hotel", "ready"],
  ["india", "fail"], ["juliet", "ready"], ["juliet", "run"], ["kilo", "ready"], ["kilo", "run"], ["lima", "ready"],
  ["mike", "ready"], ["mike", "run"], ["november", "draft"], ["november", "ready"], ["oscar", "ready"], ["oscar", "run"],
  ["papa", "ready"], ["papa", "run"], ["quebec", "ready"], ["quebec", "ready"], ["alpha", "ready"], ["bravo", "ready"],
  ["golf", "run"], ["hotel", "draft"], ["juliet", "ready"], ["kilo", "ready"],
  // one repository with many failing PRs, to see the capped group and its "+N more" line: 12 PRs, 9 failing, 1 conflicting
  ...Array.from({ length: 9 }, () => ["romeo", "fail"]), ["romeo", "conflict"], ["romeo", "ready"], ["romeo", "ready"],
];
const MANY_STATE = {
  fail: { checks: [{ n: "ci", state: "fail" }] },
  conflict: { mergeable: "CONFLICTING", mergeState: "dirty" },
  run: { checks: [{ n: "ci", state: "pending" }] },
  draft: { state: "draft" },
  ready: {},
  unreviewed: {},
};
const watchedPr = { number: 206, repo: "acme/bravo" };
export const SAMPLE_MANY = {
  radar: {
    v: 1,
    roots: [session("s-many-review", "sample review", {
      repo: watchedPr.repo, repoUrl: `https://example.test/${watchedPr.repo}`,
      dots: [{ n: watchedPr.number, state: "ok", label: `#${watchedPr.number}`, src: "pr", url: `https://example.test/${watchedPr.repo}/pull/${watchedPr.number}` }],
      waits: [{ kind: "pr", note: "1 pr watch", age_s: 5, prs: [watchedPr.number], prRefs: [{ n: watchedPr.number, repo: watchedPr.repo }], unreviewed: [{ n: watchedPr.number, repo: watchedPr.repo }], review: [{ n: watchedPr.number, repo: watchedPr.repo, head: H, state: "unreviewed" }] }],
    })],
    openPrs: MANY_PRS.map(([repo, kind], i) => pr(201 + i, {
      repo: `acme/${repo}`, url: `https://example.test/acme/${repo}/pull/${201 + i}`, ...MANY_STATE[kind],
      ...(201 + i === 211 ? { title: "" } : {}), ...(201 + i === 219 ? { url: "" } : {}),
    })),
  },
};
