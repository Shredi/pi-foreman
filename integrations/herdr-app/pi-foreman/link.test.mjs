import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
await import("./stubs.mjs");
const { createLinkHandler } = await import("./link.js");
const { rawPath, remoteFilePath, remotePage } = await import("./linkpath.js");
const { pageStamp } = await import("./pages.js");

import { createHash } from "node:crypto";
const ROOT = "a2c4e6g7iajbkclddemfngpqrs";
const sha = (id) => createHash("sha256").update(id).digest("hex");
const URL1 = `http://127.0.0.1:8123/${ROOT}/plan.html`;
const INDEX = JSON.stringify({ v: 1, pages: [{ file: "plan.html", title: "P", state: "draft", version: 1, at: "2026-01-01T00:00:00.000Z" }] });
const STAMP = pageStamp({ at: Date.parse("2026-01-01T00:00:00.000Z"), version: 1, state: "draft" });

function setup({ plugin = true, pluginOpen = { code: 0 }, files = {}, sh = {} } = {}) {
  const h = { calls: [], notices: [], files: new Map(Object.entries(files)), sh: { ...sh }, reads: [] };
  h.exec = async (cmd, args) => {
    h.calls.push([cmd, args]);
    if (args[0] === "--version") { if (plugin && cmd === "herdr-web-browser") return { code: 0 }; throw new Error("not found"); }
    return cmd.endsWith("herdr-web-browser") ? pluginOpen : { code: 0 };
  };
  h.readTextFile = async (p, o) => { h.reads.push([p, o?.on ?? null]); return h.files.get(p) ?? null; };
  h.writeTextFile = async (p, t) => { h.files.set(p, t); return null; };
  h.shared = (k) => h.sh[k];
  h.setShared = (k, v) => { h.sh[k] = v; return null; };
  h.notify = (n) => { h.notices.push(n); return "n"; };
  h.window = () => ({ platform: "linux" });
  h.appHome = () => "/app";
  h.home = () => "/home/u";
  h.terminals = () => [{ address: "t1" }];
  h.panes = () => [{ pane: "p1", terminal: "t1", tab: "tab1" }];
  h.spaces = () => [{ id: "s", machine: null, tabs: [{ id: "tab1" }] }];
  h.handle = createLinkHandler(h);
  h.plugged = () => h.calls.filter(([c, a]) => c === "herdr-web-browser" && a[0] === "--owner");
  return h;
}
const src = (o = {}) => ({ terminal: "t1", machine: null, cwd: "/w", pane: "p", tab: "tab1", space: "s", ...o });
const url = (u) => ({ kind: "url", raw: u, url: u });

test("a URL that is no served page, and a file outside a show folder, pass", async () => {
  const h = setup();
  assert.equal(await h.handle({ link: url("https://example.org/x.html"), source: src() }), "pass");
  assert.equal(await h.handle({ link: { kind: "file", raw: "/w/notes/a.html", path: "/w/notes/a.html" }, source: src() }), "pass");
  assert.equal(h.plugged().length, 0);
});

test("a served URL opens with the clicked terminal as owner and marks the page seen when the root id is known", async () => {
  const h = setup({ files: { "/s/a/pages/pages.json": INDEX }, sh: { "pi-foreman.pageRoots": { [sha(ROOT)]: "/s/a" } } });
  assert.equal(await h.handle({ link: url(URL1), source: src() }), "handled");
  assert.deepEqual(h.plugged()[0][1], ["--owner", "t1", "open", URL1, "--show"]);
  assert.deepEqual(h.sh["pi-foreman.seen"], { "local:/s/a|plan": STAMP });
  assert.deepEqual(h.sh["pi-foreman.browserOwner"], { tab1: "t1" });
});

test("a served URL with an unknown root id opens and is not marked", async () => {
  const h = setup();
  assert.equal(await h.handle({ link: url(URL1), source: src() }), "handled");
  assert.equal(h.plugged().length, 1);
  assert.equal(h.sh["pi-foreman.seen"], undefined);
});

test("no plugin: a URL passes; the plugin present with a remote terminal: pass and one log line", async () => {
  const none = setup({ plugin: false });
  assert.equal(await none.handle({ link: url(URL1), source: src() }), "pass");
  const h = setup();
  assert.equal(await h.handle({ link: url(URL1), source: src({ machine: "box", terminal: "box/t1" }) }), "pass");
  assert.equal(h.plugged().length, 0);
  const log = [...h.files.entries()].find(([p]) => p.endsWith("opener.log"));
  assert.match(log[1], /this computer only/);
});

test("a local file link with the plugin opens the file: URL and marks it; without the plugin it passes; a null path passes", async () => {
  const path = "/w/.pi/show/abc-1/pages/plan.html";
  const h = setup({ files: { "/w/.pi/show/abc-1/pages/pages.json": INDEX } });
  assert.equal(await h.handle({ link: { kind: "file", raw: path, path }, source: src() }), "handled");
  assert.equal(h.plugged()[0][1][3], `file://${path}`);
  assert.ok(h.sh["pi-foreman.seen"]["local:/w/.pi/show/abc-1|plan"]);
  assert.equal(await setup({ plugin: false }).handle({ link: { kind: "file", raw: path, path }, source: src() }), "pass");
  assert.equal(await h.handle({ link: { kind: "file", raw: path, path: null }, source: src() }), "pass");
});

test("a file link of a remote terminal: path derived, shape checked, read over the machine, slot copy opened by the system opener", async () => {
  const dir = "/w/.pi/show/abc-1";
  const h = setup({ files: { [`${dir}/pages/plan.html`]: "<p>x</p>", [`${dir}/pages/pages.json`]: INDEX } });
  const click = (raw, extra = {}, srcOver = {}) => ({ link: { kind: "file", raw, path: null, ...extra }, source: src({ machine: "box", terminal: "box/t1", ...srcOver }) });
  assert.equal(await h.handle(click(`file://${dir}/pages/plan.html`)), "handled");
  assert.deepEqual(h.reads[0], [`${dir}/pages/plan.html`, "box"]);
  assert.equal(h.files.get("/app/mods/pi-foreman/cache/pages/slot-l0.html"), "<p>x</p>");
  assert.equal(h.plugged().length, 0);
  assert.ok(h.calls.some(([c]) => c === "xdg-open"));
  assert.ok(h.sh["pi-foreman.seen"][`box:${dir}|plan`]);
  assert.equal(await h.handle(click("pages/plan.html:3", { line: 3 }, { cwd: dir })), "handled", "relative to cwd, suffix cut via link.line");
  assert.equal(await h.handle(click("pages/plan.html", {}, { cwd: null })), "pass", "cwd null");
  assert.equal(await h.handle(click("/w/other/plan.html")), "pass", "no show shape");
  const gone = setup();
  assert.equal(await gone.handle({ link: { kind: "file", raw: `${dir}/pages/plan.html`, path: null }, source: src({ machine: "box" }) }), "handled");
  assert.equal(gone.notices.filter((n) => n.level === "error").length, 1, "unreadable: one notice");
});

test("a thrown error passes and writes one log line", async () => {
  const h = setup();
  h.shared = () => { throw new Error("boom"); };
  h.handle = createLinkHandler(h);
  assert.equal(await h.handle({ link: url(URL1), source: src() }), "pass");
  const log = [...h.files.entries()].find(([p]) => p.endsWith("opener.log"));
  assert.equal(log[1].trim().split("\n").length, 1);
  assert.equal(await h.handle(undefined), "pass");
});

test("an open that returns another root id after rotate: the sidebar replaces the mapping (withRoot)", async () => {
  const { withRoot } = await import("./logic.js");
  assert.deepEqual(withRoot({ old: "/s/a" }, ROOT, "/s/a"), { old: "/s/a", [ROOT]: "/s/a" });
});

test("linkpath: file URI decode, suffix only via line, relative join, no cwd", () => {
  assert.equal(rawPath("file:///w/a%20b/x.html"), "/w/a b/x.html");
  assert.equal(rawPath("file://other/x"), null);
  assert.equal(rawPath("file:///C:/w/x.html"), "C:/w/x.html");
  assert.equal(rawPath("/w/x.html:12:3", 12, 3), "/w/x.html");
  assert.equal(rawPath("/w/x.html:12", undefined), "/w/x.html:12", "a literal name stays when Herdr reported no line");
  assert.equal(rawPath("/w/x.html#L5-L9", 5), "/w/x.html");
  assert.equal(remoteFilePath({ raw: "./a/../b", cwd: "/w" }), "/w/a/../b");
  assert.equal(remoteFilePath({ raw: "rel.html", cwd: null }), null);
  assert.equal(remotePage({ raw: "show/abc/pages/result.html", cwd: "/w" }).showDir, "/w/show/abc");
  assert.equal(remotePage({ raw: "show/../pages/result.html", cwd: "/w" }), null);
});

test("the handler works with no setTimeout at all, and its source holds no timer", async () => {
  const { readFileSync } = await import("node:fs");
  const code = readFileSync(new URL("./link.js", import.meta.url), "utf8");
  assert.ok(!/setTimeout|setInterval/.test(code), "no timer in link.js");
  const saved = globalThis.setTimeout;
  globalThis.setTimeout = undefined;
  try {
    const dir = "/w/.pi/show/abc-1";
    const h = setup({ files: { [`${dir}/pages/plan.html`]: "<p>x</p>", [`${dir}/pages/pages.json`]: INDEX, "/s/a/pages/pages.json": INDEX }, sh: { "pi-foreman.pageRoots": { [sha(ROOT)]: "/s/a" } } });
    assert.equal(await h.handle({ link: url(URL1), source: src() }), "handled");
    assert.ok(h.sh["pi-foreman.seen"]);
    assert.equal(await h.handle({ link: { kind: "file", raw: `${dir}/pages/plan.html`, path: null }, source: src({ machine: "box" }) }), "handled");
  } finally { globalThis.setTimeout = saved; }
});

test("a failed open leaves the page unread (served URL, local file link, remote copy)", async () => {
  const dir = "/w/.pi/show/abc-1";
  const files = { "/s/a/pages/pages.json": INDEX, [`${dir}/pages/pages.json`]: INDEX, [`${dir}/pages/plan.html`]: "<p>x</p>" };
  const sh = { "pi-foreman.pageRoots": { [sha(ROOT)]: "/s/a" } };
  // plugin refuses and the system opener fails
  const bad = (h) => { const e = h.exec; h.exec = async (c, a) => (c === "xdg-open" ? { code: 1 } : e(c, a)); h.handle = createLinkHandler(h); return h; };
  const a = bad(setup({ pluginOpen: { code: 1 }, files, sh }));
  assert.equal(await a.handle({ link: url(URL1), source: src() }), "handled");
  assert.equal(a.sh["pi-foreman.seen"], undefined, "served URL");
  const b = bad(setup({ pluginOpen: { code: 1 }, files }));
  const path = `${dir}/pages/plan.html`;
  assert.equal(await b.handle({ link: { kind: "file", raw: path, path }, source: src() }), "handled");
  assert.equal(b.sh["pi-foreman.seen"], undefined, "local file link");
  const note = b.notices.find((n) => n.level === "error");
  assert.ok(note && !/no opener for this platform/.test(note.body), `real reason, got: ${note?.body}`);
  assert.match(note.body, /browser pane/);
  const c = bad(setup({ files }));
  c.writeTextFile = async () => { throw new Error("disk"); };
  c.handle = createLinkHandler(c);
  assert.equal(await c.handle({ link: { kind: "file", raw: path, path: null }, source: src({ machine: "box" }) }), "handled");
  assert.equal(c.sh["pi-foreman.seen"], undefined, "remote copy");
});

test("a clicked popup terminal (in no tab) is no owner: no plugin call, no split of the focused pane, a log line says why", async () => {
  const h = setup();
  h.terminals = () => [{ address: "t1k2" }];
  const dir = "/s/a";
  h.files.set(`${dir}/pages/pages.json`, INDEX);
  assert.equal(await h.handle({ link: url(URL1), source: src({ terminal: "t1k2", tab: "" }) }), "pass");
  assert.equal(h.plugged().length, 0);
  assert.equal(h.sh["pi-foreman.browserOwner"], undefined);
  assert.match([...h.files.values()].join(""), /sits in no tab of this computer/);
});

test("a clicked terminal placed in a local tab is the owner", async () => {
  const h = setup();
  h.sh["pi-foreman.pageRoots"] = { [sha(ROOT)]: "/s/a" };
  assert.equal(await h.handle({ link: url(URL1), source: src() }), "handled");
  assert.deepEqual(h.plugged().map(([, a]) => a[1]), ["t1"]);
});

test("the clicked terminal sits in a tab of a remote space: no owner, no plugin call", async () => {
  const h = setup();
  h.spaces = () => [{ id: "s", machine: "box", tabs: [{ id: "tab1" }] }];
  assert.equal(await h.handle({ link: url(URL1), source: src() }), "pass");
  assert.equal(h.plugged().length, 0);
});

test("a clicked popup terminal whose parent sits in a local tab opens beside the parent", async () => {
  const h = setup();
  h.terminals = () => [{ address: "t1k2", parent: "t1" }, { address: "t1" }];
  h.sh["pi-foreman.pageRoots"] = { [sha(ROOT)]: "/s/a" };
  assert.equal(await h.handle({ link: url(URL1), source: src({ terminal: "t1k2", tab: "" }) }), "handled");
  assert.deepEqual(h.plugged().map(([, a]) => a[1]), ["t1"]);
});

test("a plugin open beside a terminal in a hidden tab selects that tab once; a shown tab gets no call; a throwing run keeps the open", async () => {
  const mk = (tabActive, run) => { const h = setup(); h.spaces = () => [{ id: "s", machine: null, active: true, tabs: [{ id: "tab1", active: tabActive }] }]; h.run = run; h.handle = createLinkHandler(h); return h; };
  const calls = [];
  const h = mk(false, (...c) => calls.push(c));
  await h.handle({ link: url(URL1), source: src() });
  assert.equal(h.plugged().length, 1);
  assert.deepEqual(calls, [["tab.select", { id: "tab1" }]]);
  const none = [];
  await mk(true, (...c) => none.push(c)).handle({ link: url(URL1), source: src() });
  assert.deepEqual(none, []);
  const t = mk(false, () => { throw new Error("boom"); });
  assert.equal(await t.handle({ link: url(URL1), source: src() }), "handled");
  assert.match([...t.files.entries()].find(([p]) => p.endsWith("opener.log"))[1], /could not show the owner's tab/);
});

test("the production host has every call the handler uses, run included", async () => {
  const { readFileSync } = await import("node:fs");
  const { linkHost } = await import("./link.js");
  const code = readFileSync(new URL("./link.js", import.meta.url), "utf8");
  const used = new Set([...code.matchAll(/\bhost\.(\w+)/g)].map((m) => m[1]));
  assert.ok(used.has("run"));
  for (const k of used) assert.equal(typeof linkHost[k], "function", `production host lacks ${k}`);
});

test("a pass logs the clicked URL without its root secret", async () => {
  const h = setup();
  assert.equal(await h.handle({ link: url(URL1), source: src({ machine: "box", terminal: "box/t1" }) }), "pass");
  const log = [...h.files.entries()].find(([p]) => p.endsWith("opener.log"));
  assert.ok(!log[1].includes(ROOT), log[1]);
  assert.match(log[1], /<secret>\/plan\.html/);
});
