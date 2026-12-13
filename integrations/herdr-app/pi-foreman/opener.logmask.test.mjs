// Invariant: no 12+ character run of a page root id reaches opener.log or a notice, whatever the URL's base length, base segments or root offset.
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

// base lengths up to 400 characters, with and without root-shaped base segments, the root at many offsets
const urls = [];
for (const len of [0, 5, 50, 150, 250, 275, 280, 290, 300, 310, 399]) {
  for (const shaped of [0, 1, 2]) {
    const seg = "b".repeat(26);
    const pre = Array.from({ length: shaped }, () => seg).join("/");
    const fill = Math.max(0, len - pre.length - 1);
    const base = `https://my-host.example/${pre ? `${pre}/` : ""}${"p".repeat(fill)}${fill ? "/" : ""}`;
    urls.push(`${base}${ROOT}/plan.html`, `${base}${ROOT}`, `${base}${ROOT}/plan.html?x=1#y`);
  }
}

test("the generated URLs are served page URLs", () => {
  assert.ok(urls.length > 50);
  for (const u of urls.filter((x) => x.endsWith("plan.html"))) assert.equal(servedRoot(u), ROOT, u);
});

test("maskSecret leaves no run of the root id in any generated URL", () => {
  for (const u of urls) assert.equal(leaked(maskSecret(u)), 0, maskSecret(u));
});

test("no opener.log line or notice holds the root id: link clicks, log(), failed and system opens", async () => {
  for (const url of urls) {
    for (const source of [{ terminal: "m/t9", machine: "m", tab: "m/tab" }, { terminal: "nowhere", tab: "none" }]) {
      const h = host();
      await createLinkHandler(h)({ link: { kind: "url", url, raw: url }, source });
      assert.equal(leaked(everything(h)), 0, `link ${url}`);
    }
    const h = host();
    const o = createOpener(h);
    await o.log({ route: "system", url, reason: url });
    assert.equal(leaked(everything(h)), 0, `log ${url}`);
    const f = host((cmd) => ({ code: 3, stderr: `cannot open ${url}\n` }));
    await createOpener(f).openUrl(url, { owner: null, remote: false, session: "s" });
    assert.equal(leaked(everything(f)), 0, `openUrl ${url}`);
    const t = host((cmd) => { throw new Error(`boom ${url}`); });
    await createOpener(t).openUrl(url, { owner: null, remote: false, session: "s" });
    assert.equal(leaked(everything(t)), 0, `openUrl throw ${url}`);
    const e = host();
    e.panes = () => { throw new Error(`panes ${url}`); };
    await createLinkHandler(e)({ link: { kind: "url", url, raw: url }, source: { terminal: "t1", tab: "tab1" } });
    assert.equal(leaked(everything(e)), 0, `link-error ${url}`);
  }
});
