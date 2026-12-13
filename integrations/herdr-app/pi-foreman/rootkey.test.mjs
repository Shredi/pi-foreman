// The page root id is a secret: pi-foreman.pageRoots holds a digest of it, and opener.log masks it at any path position.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const { createLinkHandler } = await import("./link.js");
const { createOpener } = await import("./opener.js");
const { rootKey, dropRawRoots, withRoot, servedRoot } = await import("./logic.js");
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");

const SECRET = "abcdefghijklmnopqrstuvwxyz";
const SECRET2 = "a2c4e6g7iajbkclddemfngpqrs";
const sha = (id) => createHash("sha256").update(id).digest("hex");

test("rootKey is the SHA-256 hex of the id, and null for no id, a bad id or no hash function", () => {
  assert.equal(rootKey(SECRET), sha(SECRET));
  assert.notEqual(rootKey(SECRET), SECRET);
  assert.equal(rootKey("short"), null);
  assert.equal(rootKey(null), null);
  assert.equal(rootKey(SECRET, undefined), sha(SECRET), "the host default");
  assert.equal(rootKey(SECRET, null), null);
  assert.equal(rootKey(SECRET, () => { throw new Error("x"); }), null);
});

test("dropRawRoots removes keys shaped like a root id and keeps digests; the same object when none", () => {
  const clean = { [sha(SECRET)]: "/s/a" };
  assert.equal(dropRawRoots(clean), clean);
  assert.deepEqual(dropRawRoots({ ...clean, [SECRET]: "/s/a", [SECRET2]: "/s/b" }), clean);
  assert.equal(dropRawRoots(undefined), undefined);
});

function host(sh) {
  const h = { sh, files: new Map(), calls: [] };
  h.exec = async (c, a) => { h.calls.push([c, a]); if (a[0] === "--version") { if (c === "herdr-web-browser") return { code: 0 }; throw new Error("nf"); } return { code: 0 }; };
  h.readTextFile = async (p) => h.files.get(p) ?? null;
  h.writeTextFile = async (p, t) => { h.files.set(p, t); return null; };
  h.shared = (k) => h.sh[k];
  h.setShared = (k, v) => { h.sh[k] = v; return null; };
  h.notify = () => "n";
  h.window = () => ({ platform: "linux" });
  h.appHome = () => "/app";
  h.home = () => "/home/u";
  h.terminals = () => [{ address: "t1" }];
  h.panes = () => [{ pane: "p1", terminal: "t1", tab: "tab1" }];
  h.spaces = () => [{ id: "s", machine: null, tabs: [{ id: "tab1" }] }];
  h.handle = createLinkHandler(h);
  return h;
}

test("link lookup goes by the digest of the clicked URL's root: marks seen", async () => {
  const INDEX = JSON.stringify({ v: 1, pages: [{ file: "plan.html", title: "P", state: "draft", version: 1, at: "2026-01-01T00:00:00.000Z" }] });
  const h = host({ "pi-foreman.pageRoots": { [sha(SECRET)]: "/s/a" } });
  h.files.set("/s/a/pages/pages.json", INDEX);
  const url = `http://127.0.0.1:8123/${SECRET}/plan.html`;
  assert.equal(await h.handle({ link: { kind: "url", raw: url, url }, source: { terminal: "t1", machine: null, cwd: "/w", tab: "tab1", space: "s" } }), "handled");
  assert.ok(h.sh["pi-foreman.seen"]?.["local:/s/a|plan"], "found by digest");
  const h2 = host({ "pi-foreman.pageRoots": { [SECRET]: "/s/a" } });
  h2.files.set("/s/a/pages/pages.json", INDEX);
  await h2.handle({ link: { kind: "url", raw: url, url }, source: { terminal: "t1", machine: null, cwd: "/w", tab: "tab1", space: "s" } });
  assert.equal(h2.sh["pi-foreman.seen"], undefined, "a raw key is no longer a match");
});

test("noteRoot stores a digest, never the root id", () => {
  const { world } = stubs;
  world.shared = {};
  const m = Object.create(Mod.prototype);
  m.noteRoot("/s/a", `http://127.0.0.1:8123/${SECRET}/plan.html`);
  const keys = Object.keys(world.shared["pi-foreman.pageRoots"]);
  assert.deepEqual(keys, [sha(SECRET)]);
  assert.ok(!JSON.stringify(world.shared).includes(SECRET));
});

test("init drops the raw root id keys an older version stored, and keeps digests", () => {
  const { world } = stubs;
  world.shared = { "pi-foreman.pageRoots": { [SECRET]: "/s/a", [SECRET2]: "/s/b", [sha(SECRET)]: "/s/a" } };
  const m = Object.create(Mod.prototype);
  try { m.init({}, { timer: { every() {} }, spawn() {}, notify() {}, sleep: () => new Promise(() => {}) }); } catch { /* the cleanup runs before the rest */ }
  assert.deepEqual(world.shared["pi-foreman.pageRoots"], { [sha(SECRET)]: "/s/a" });
});

test("opener.log masks the root id at any path position and in every URL of a field", async () => {
  for (const [url, want] of [
    [`https://my-host.tailnet.example/pages/${SECRET}/plan.html`, "https://my-host.tailnet.example/pages/<secret>/plan.html"],
    [`https://proxy.example/foreman/pages/${SECRET}/note-1.html`, "https://proxy.example/foreman/pages/<secret>/note-1.html"],
    [`http://127.0.0.1:8123/${SECRET}/plan.html`, "http://127.0.0.1:8123/<secret>/plan.html"],
  ]) {
    const files = new Map();
    const o = createOpener({ exec: async () => ({ code: 0 }), window: () => ({ platform: "linux" }), notify() {}, readTextFile: async (p) => files.get(p) ?? null, writeTextFile: async (p, t) => { files.set(p, t); }, appHome: () => "/app", home: () => "/h" });
    await o.log({ route: "x", url });
    const raw = files.get("/app/mods/pi-foreman/cache/opener.log");
    assert.ok(!raw.includes(SECRET), raw);
    assert.ok(raw.includes(want), raw);
  }
  const files = new Map();
  const o = createOpener({ exec: async () => ({ code: 0 }), window: () => ({ platform: "linux" }), notify() {}, readTextFile: async (p) => files.get(p) ?? null, writeTextFile: async (p, t) => { files.set(p, t); }, appHome: () => "/app", home: () => "/h" });
  await o.log({ route: "x", reason: `a https://h.example/p/${SECRET}/a.html and http://127.0.0.1:1/${SECRET2}/b.html failed` });
  const raw = files.get("/app/mods/pi-foreman/cache/opener.log");
  assert.ok(!raw.includes(SECRET) && !raw.includes(SECRET2), raw);
});
