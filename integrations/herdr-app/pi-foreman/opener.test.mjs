import test from "node:test";
import assert from "node:assert/strict";
import { createOpener, pageUrlArgv, pluginPaths, platformOf, fileUrl, slotPath } from "./opener.js";

// A host with scripted exec answers: `plugin` is the set of binaries that answer `--version`, `pluginOpen` the exit code of an open.
function host(over = {}) {
  const calls = [];
  const notices = [];
  const files = new Map();
  let t = 1_000_000;
  const h = {
    calls, notices, files,
    advance: (ms) => { t += ms; },
    plugin: over.plugin ?? [],
    pluginOpen: over.pluginOpen ?? { code: 0 },
    systemOpen: over.systemOpen ?? { code: 0 },
    exec: async (cmd, args, opts) => {
      calls.push([cmd, args, opts]);
      if (args[0] === "--version") { if (h.plugin.includes(cmd)) return { code: 0, stdout: "herdr-web-browser 1" }; throw new Error(`cannot start ${cmd}: program not found`); }
      if (cmd.endsWith("herdr-web-browser")) { const r = h.pluginOpen; if (r instanceof Error) throw r; return r; }
      const r = h.systemOpen;
      if (r instanceof Error) throw r;
      return r;
    },
    window: () => ({ platform: over.platform ?? "linux" }),
    notify: (n) => { notices.push(n); return "n"; },
    readTextFile: async (p) => files.get(p) ?? null,
    writeTextFile: async (p, text) => { files.set(p, text); return null; },
    appHome: () => over.app ?? "/home/u/.config/herdr-app",
    home: () => over.home ?? "/home/u",
    now: () => t,
  };
  return h;
}
const pluginCalls = (h) => h.calls.filter(([c, a]) => c.endsWith("herdr-web-browser") && a[0] !== "--version");
const systemCalls = (h) => h.calls.filter(([c]) => !c.endsWith("herdr-web-browser"));
const URL1 = "http://127.0.0.1:8123/a2c4e6g7iajbkclddemfngpqrs/plan.html";
const logOf = (h) => [...h.files.entries()].filter(([p]) => p.endsWith("/mods/pi-foreman/cache/opener.log")).flatMap(([, t]) => t.trim().split("\n")).map((l) => JSON.parse(l));

test("plugin found: one call with --owner, --show and the URL, and no system opener", async () => {
  const h = host({ plugin: ["herdr-web-browser"] });
  const o = createOpener(h);
  assert.equal(await o.openUrl(URL1, { owner: "t7", remote: false, session: "s1" }), true);
  assert.deepEqual(pluginCalls(h).map(([c, a, opts]) => [c, a, opts.timeout]), [["herdr-web-browser", ["--owner", "t7", "open", URL1, "--show"], 10000]]);
  assert.equal(systemCalls(h).filter(([, a]) => a[0] !== "--version").length, 0);
  assert.equal(h.notices.length, 0);
  assert.equal(logOf(h).length, 0, "an open in the pane writes no fallback line");
});

test("the plugin is never called without an owner: no owner goes to the system opener with a notice", async () => {
  for (const owner of [undefined, null, ""]) {
    const h = host({ plugin: ["herdr-web-browser"] });
    assert.equal(await createOpener(h).openUrl(URL1, { owner, session: "s1" }), true);
    assert.equal(pluginCalls(h).length, 0, JSON.stringify(owner));
    assert.deepEqual(systemCalls(h).filter(([, a]) => a[0] !== "--version").map(([c, a]) => [c, a]), [["xdg-open", [URL1]]]);
    assert.match(h.notices[0].body, /no owner/);
  }
});

test("the plugin fails: the system opener opens it, one notice per session and one log line each time", async () => {
  const h = host({ plugin: ["herdr-web-browser"], pluginOpen: { code: 1, stderr: "herdr-app do: {" } });
  const o = createOpener(h);
  assert.equal(await o.openUrl(URL1, { owner: "t7", session: "s1" }), true);
  assert.equal(await o.openUrl(URL1, { owner: "t7", session: "s1" }), true);
  assert.equal(await o.openUrl(URL1, { owner: "t7", session: "s2" }), true);
  assert.equal(h.notices.length, 2, "one notice per session");
  assert.match(h.notices[0].body, /browser pane: exit 1: herdr-app do: \{/);
  const log = logOf(h);
  assert.equal(log.length, 3);
  assert.deepEqual([log[0].route, log[0].owner, log[0].url], ["system", "t7", "http://127.0.0.1:8123/<secret>/plan.html"]);
  assert.match(log[0].reason, /exit 1/);
  assert.equal(systemCalls(h).filter(([, a]) => a[0] !== "--version").length, 3);
});

test("a plugin that throws on the open falls back too", async () => {
  const h = host({ plugin: ["herdr-web-browser"], pluginOpen: new Error("spawn failed") });
  assert.equal(await createOpener(h).openUrl(URL1, { owner: "t7", session: "s1" }), true);
  assert.match(h.notices[0].body, /browser pane: spawn failed/);
});

test("no plugin: the system opener, a notice and a log line", async () => {
  const h = host();
  assert.equal(await createOpener(h).openUrl(URL1, { owner: "t7", session: "s1" }), true);
  assert.equal(pluginCalls(h).length, 0);
  assert.deepEqual(systemCalls(h).filter(([, a]) => a[0] !== "--version").map(([c, a, o]) => [c, a, o.timeout]), [["xdg-open", [URL1], 10000]]);
  assert.match(h.notices[0].body, /plugin not found/);
  assert.equal(logOf(h)[0].route, "system");
});

test("a tab of another computer skips the plugin (it would fail there): system opener, one notice naming the reason", async () => {
  const h = host({ plugin: ["herdr-web-browser"] });
  const o = createOpener(h);
  assert.equal(await o.openUrl(URL1, { owner: "box/t7", remote: true, session: "s1" }), true);
  assert.equal(h.calls.some(([, a]) => a[0] === "--version"), false, "the plugin is not even looked up");
  assert.equal(pluginCalls(h).length, 0);
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0].body, /tabs of this computer only/);
  assert.match(logOf(h)[0].reason, /this computer only/);
  await o.openUrl(URL1, { owner: "box/t7", remote: true, session: "s1" });
  assert.equal(h.notices.length, 1, "the same session is told once");
});

test("an unsafe or oversized URL is refused: no exec at all, an error notice and a log line", async () => {
  for (const bad of ["javascript:alert(1)", "http://x/\n", "ftp://x/a", "http://", `http://x/${"a".repeat(2100)}`, undefined, 5, "http://a b/", "file://", "-o /etc"]) {
    const h = host({ plugin: ["herdr-web-browser"] });
    assert.equal(await createOpener(h).openUrl(bad, { owner: "t7" }), false, String(bad).slice(0, 30));
    assert.equal(h.calls.length, 0);
    assert.equal(h.notices[0].level, "error");
    assert.equal(logOf(h)[0].route, "refused");
  }
});

test("a file: URL goes to the plugin only; without the plugin the system opener is not used for it and the open fails visibly", async () => {
  const h = host({ plugin: ["herdr-web-browser"] });
  assert.equal(await createOpener(h).openUrl("file:///w/show/x/pages/plan.html", { owner: "t7" }), true);
  assert.equal(pluginCalls(h)[0][1][3], "file:///w/show/x/pages/plan.html");
  const none = host();
  assert.equal(await createOpener(none).openUrl("file:///w/show/x/pages/plan.html", { owner: "t7" }), false);
  assert.equal(none.notices[0].level, "error");
  assert.equal(logOf(none)[0].route, "failed");
});

test("a failing or throwing system opener raises an error notice, returns false, logs it", async () => {
  for (const systemOpen of [{ code: 3, stderr: "boom\nmore" }, new Error("cannot run xdg-open: program not found")]) {
    const h = host({ systemOpen });
    assert.equal(await createOpener(h).openUrl(URL1, { owner: "t7", session: "s1" }), false);
    const err = h.notices.filter((n) => n.level === "error");
    assert.equal(err.length, 1);
    assert.match(err[0].body, /system browser: /);
    assert.equal(logOf(h).at(-1).route, "failed");
  }
});

test("discovery: PATH first, then <home>/.local/bin; the first that answers wins and is kept for the run", async () => {
  const h = host({ plugin: ["/home/u/.local/bin/herdr-web-browser"] });
  const o = createOpener(h);
  assert.deepEqual(await o.pluginBinary(), { bin: "/home/u/.local/bin/herdr-web-browser", why: "" });
  assert.deepEqual(h.calls.map(([c]) => c), ["herdr-web-browser", "/home/u/.local/bin/herdr-web-browser"], "PATH name first");
  const before = h.calls.length;
  await o.pluginBinary();
  assert.equal(h.calls.length, before, "a hit is cached");
  const onPath = host({ plugin: ["herdr-web-browser", "/home/u/.local/bin/herdr-web-browser"] });
  assert.equal((await createOpener(onPath).pluginBinary()).bin, "herdr-web-browser");
  assert.equal(onPath.calls.length, 1);
});

test("discovery: a miss is looked up again after one minute, not before", async () => {
  const h = host();
  const o = createOpener(h);
  assert.equal((await o.pluginBinary()).bin, null);
  const first = h.calls.length;
  assert.ok(first >= 2);
  h.advance(59_000);
  await o.pluginBinary();
  assert.equal(h.calls.length, first, "inside the minute: no lookup");
  h.plugin.push("/home/u/.local/bin/herdr-web-browser");
  h.advance(2_000);
  assert.equal((await o.pluginBinary()).bin, "/home/u/.local/bin/herdr-web-browser", "after the minute the plugin that appeared is found");
});

test("a copy goes into the next slot and opens by path (system) or as a file: URL (plugin)", async () => {
  const h = host({ plugin: ["herdr-web-browser"] });
  const o = createOpener(h);
  assert.equal(await o.openCopy("<p>hi</p>", { owner: "t7", session: "s" }), true);
  const slot0 = slotPath("/home/u/.config/herdr-app", 0);
  assert.equal(h.files.get(slot0), "<p>hi</p>");
  assert.equal(pluginCalls(h)[0][1][3], "file:///home/u/.config/herdr-app/mods/pi-foreman/cache/pages/slot-0.html");
  const sys = host();
  const so = createOpener(sys);
  for (let i = 0; i < 9; i++) await so.openCopy(`<p>${i}</p>`, { owner: "t7", session: `s${i}` });
  assert.equal(sys.files.get(slotPath("/home/u/.config/herdr-app", 0)), "<p>8</p>", "round robin over eight slots");
  assert.deepEqual(systemCalls(sys).filter(([, a]) => a[0] !== "--version").slice(0, 2).map(([c, a]) => [c, a]), [["xdg-open", [slot0]], ["xdg-open", [slotPath("/home/u/.config/herdr-app", 1)]]]);
});

test("a copy that cannot be written fails with a notice and opens nothing", async () => {
  const h = host({ plugin: ["herdr-web-browser"] });
  h.writeTextFile = async () => { throw new Error("stale"); };
  assert.equal(await createOpener(h).openCopy("x", { owner: "t7" }), false);
  assert.equal(h.notices[0].level, "error");
  assert.equal(h.calls.length, 0);
});

test("the log keeps the newest lines and cuts long fields", async () => {
  const h = host({ pluginOpen: { code: 1 } });
  const o = createOpener(h);
  for (let i = 0; i < 400; i++) await o.log({ route: "system", url: "x".repeat(900), reason: `r${i}` });
  const text = [...h.files.values()][0];
  assert.ok(text.length <= 64000);
  const last = JSON.parse(text.trim().split("\n").at(-1));
  assert.equal(last.reason, "r399");
  assert.equal(last.url.length, 300);
});

test("pageUrlArgv takes served http(s) addresses only", () => {
  assert.deepEqual(pageUrlArgv("darwin", URL1), ["open", URL1]);
  assert.deepEqual(pageUrlArgv("linux", URL1), ["xdg-open", URL1]);
  assert.deepEqual(pageUrlArgv("win32", URL1), ["rundll32", "url.dll,FileProtocolHandler", URL1]);
  for (const bad of ["file:///x", "javascript:1", "http://", "http://a b", undefined, `http://x/${"a".repeat(2100)}`]) assert.equal(pageUrlArgv("linux", bad), null);
  assert.equal(pageUrlArgv("freebsd", URL1), null);
});

test("plugin paths: <home>/.local/bin, and on Windows the .exe copy first", () => {
  assert.deepEqual(pluginPaths("/home/u", "linux"), ["/home/u/.local/bin/herdr-web-browser"]);
  assert.deepEqual(pluginPaths("/home/u/", "darwin"), ["/home/u/.local/bin/herdr-web-browser"]);
  assert.deepEqual(pluginPaths("C:\\Users\\u", "win32"), ["C:\\Users\\u\\.local\\bin\\herdr-web-browser.exe", "C:\\Users\\u\\.local\\bin\\herdr-web-browser"]);
  assert.deepEqual(pluginPaths("", "linux"), []);
  assert.deepEqual(pluginPaths(undefined, "linux"), []);
});

test("platform names and file URLs of copies", () => {
  assert.equal(platformOf(() => ({ platform: "macos" })), "darwin");
  assert.equal(platformOf(() => ({ platform: "windows" })), "win32");
  assert.equal(platformOf(() => ({ platform: "linux" })), "linux");
  assert.equal(platformOf(() => { throw new Error("no window"); }), "linux");
  assert.equal(fileUrl("/a b/c.html"), "file:///a%20b/c.html");
  assert.equal(fileUrl("C:\\h\\x.html"), "file:///C:/h/x.html");
  assert.equal(fileUrl("rel/x.html"), null);
});

test("an owner that is placed in no tab of this computer never reaches the plugin: system opener, notice and log say why", async () => {
  const h = host({ plugin: ["herdr-web-browser"] });
  h.placed = (a) => a === "t7";
  const o = createOpener(h);
  assert.equal(await o.openUrl(URL1, { owner: "t1k2", remote: false, session: "s1" }), true);
  assert.equal(pluginCalls(h).length, 0);
  assert.equal(systemCalls(h).length, 1);
  assert.match(h.notices[0].body, /sits in no tab of this computer/);
  assert.equal(await o.openUrl(URL1, { owner: "t7", remote: false, session: "s2" }), true);
  assert.equal(pluginCalls(h).length, 1);
});

test("the log never holds the root secret of a served URL, in any field", async () => {
  const h = host({ plugin: ["herdr-web-browser"], pluginOpen: { code: 1, stderr: `cannot open ${URL1}` } });
  const o = createOpener(h);
  await o.openUrl(URL1, { owner: "t7", session: "s1" });
  await o.log({ route: "link-error", url: URL1, reason: `failed ${URL1} twice` });
  const raw = [...h.files.entries()].filter(([p]) => p.endsWith("opener.log")).map(([, t]) => t).join("");
  assert.ok(raw.length > 0);
  assert.ok(!raw.includes("a2c4e6g7iajbkclddemfngpqrs"), raw);
  assert.match(raw, /127\.0\.0\.1:8123\/<secret>\/plan\.html/);
});
