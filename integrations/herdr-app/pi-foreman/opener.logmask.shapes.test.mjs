// Shapes: bracketed IPv6, parens/quotes/brackets, file://, bare ids. Invariant: no 12+ character run of a page root id reaches opener.log or a notice, whatever the URL's base length, base segments or root offset.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
await import("./stubs.mjs");
const { createLinkHandler } = await import("./link.js");
const { createOpener } = await import("./opener.js");
const { maskSecret } = await import("./model.js");
const { servedRoot } = await import("./logic.js");

const ROOT = "a2c4e6g7iajbkclddemfngpqrs";
const LOG = "/app/mods/pi-foreman/cache/opener.log";

function host(execOf) {
  const h = { files: new Map(), notices: [] };
  h.exec = async (cmd, args) => (args[0] === "--version" ? { code: 0 } : execOf ? execOf(cmd, args) : { code: 0 });
  h.readTextFile = async (p) => h.files.get(p) ?? null;
  h.writeTextFile = async (p, t) => { h.files.set(p, t); return null; };
  h.shared = () => undefined;
  h.setShared = () => null;
  h.notify = (n) => { h.notices.push(n); return "n"; };
  h.window = () => ({ platform: "linux" });
  h.appHome = () => "/app";
  h.home = () => "/home/u";
  h.terminals = () => [{ address: "t1" }];
  h.panes = () => [{ pane: "p1", terminal: "t1", tab: "tab1" }];
  h.spaces = () => [{ id: "s", machine: null, tabs: [{ id: "tab1" }] }];
  return h;
}
const everything = (h) => `${h.files.get(LOG) ?? ""}\n${h.notices.map((n) => `${n.title} ${n.body}`).join("\n")}`;
const leaked = (text) => { for (let n = ROOT.length; n >= 12; n--) for (let i = 0; i + n <= ROOT.length; i++) if (text.includes(ROOT.slice(i, i + n))) return n; return 0; };


const hosts = ["my-host.example", "[::1]:7777", "[fe80::1]", "127.0.0.1:80"];
const wrap = [["", ""], ["(", ")"], ["'", "'"], ['"', '"'], ["[", "]"], ["<", ">"]];
const bases = ["", "team(1)/", "o'brien/", 'q"x/', "a]b/", "x)y/"];
const urls = [];
for (const hst of hosts) for (const b of bases) for (const [l, r] of wrap) {
  urls.push(`${l}http://${hst}/${b}${ROOT}/plan.html${r}`, `${l}https://${hst}/${b}${ROOT}${r}`);
}
for (const [l, r] of wrap) urls.push(`${l}file:///tmp/${ROOT}/plan.html${r}`, `${l}${ROOT}${r}`, `id=${ROOT}`, `see ${ROOT}.`);

test("maskSecret leaves no run of the root id in any shaped text", () => {
  for (const u of urls) assert.equal(leaked(maskSecret(u)), 0, maskSecret(u));
});

test("no opener.log line or notice holds the root id for any shape", async () => {
  for (const url of urls) {
    for (const source of [{ terminal: "m/t9", machine: "m", tab: "m/tab" }, { terminal: "nowhere", tab: "none" }]) {
      const h = host();
      await createLinkHandler(h)({ link: { kind: "url", url, raw: url }, source });
      assert.equal(leaked(everything(h)), 0, `link ${url}`);
    }
    const h = host();
    await createOpener(h).log({ route: "system", url, reason: url });
    assert.equal(leaked(everything(h)), 0, `log ${url}`);
    const f = host(() => ({ code: 3, stderr: `cannot open ${url}\n` }));
    await createOpener(f).openUrl(url, { owner: null, remote: false, session: "s" });
    assert.equal(leaked(everything(f)), 0, `openUrl ${url}`);
    const t = host(() => { throw new Error(`boom ${url}`); });
    await createOpener(t).openUrl(url, { owner: null, remote: false, session: "s" });
    assert.equal(leaked(everything(t)), 0, `openUrl throw ${url}`);
    const e = host();
    e.panes = () => { throw new Error(`panes ${url}`); };
    await createLinkHandler(e)({ link: { kind: "url", url, raw: url }, source: { terminal: "t1", tab: "tab1" } });
    assert.equal(leaked(everything(e)), 0, `link-error ${url}`);
  }
});

for (const [name, url] of Object.entries({
  B1: `http://[::1]:7777/${ROOT}/plan.html`, B2: `https://my-host.example/team(1)/${ROOT}/plan.html`, B3: `https://my-host.example/o'brien/${ROOT}/plan.html` })) {
  test(`${name}: system open writes opener.log without the root`, async () => {
    const h = host();
    await createOpener(h).openUrl(url, { owner: null, remote: false, session: "s" });
    assert.match(h.files.get(LOG) ?? "", /"route"/);
    assert.ok(!(h.files.get(LOG) ?? "").includes(ROOT));
  });
}
