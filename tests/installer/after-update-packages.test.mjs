// After-update steps of other packages: `--dir <package root> --package <name>`, the `removed` list, and the confinement rule for an untrusted package copy.
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import "./_sandbox-home.mjs";
import * as steps from "../../scripts/foreman_release_steps.mjs";

const ROOT = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".."));
const SCRIPT = path.join(ROOT, "scripts", "foreman_release_steps.mjs");
const WIN = process.platform === "win32";
const PKG = "@acme/pi-overlay";
const SLUG = "-acme-pi-overlay-aa4b27";
const CAP = 256 * 1024;

const temps = [];
process.on("exit", () => temps.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
function temp() {
  temps.push(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-after-update-pkg-"))));
  return temps.at(-1);
}
function put(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
}
const step = (id, extra = {}) => ({ id, kind: "manual", text: `do ${id}`, release: "1.1.0", ...extra });
const manifest = (afterUpdate, name = PKG) => ({ name, version: "1.2.0", pi: { foreman: { afterUpdate } } });
/** A staged package copy; `files` are step files below ./after-update. */
function staged(files, pkg = manifest("./after-update")) {
  const root = path.join(temp(), "stage");
  put(path.join(root, "package.json"), pkg);
  for (const [name, body] of Object.entries(files)) put(path.join(root, "after-update", name), body);
  return root;
}
const run = (...args) => {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
  return { status: r.status, out: r.stdout, err: r.stderr };
};
const list = (root, range = "1.0.0..1.2.0", name = PKG) => run("list", ...(range ? [range] : []), "--dir", root, "--package", name);
/** A file link, or false where the OS refuses one (Windows without Developer Mode or admin rights: EPERM); directory cases use a junction there and never skip. */
function linkFile(target, link) {
  try { fs.symlinkSync(target, link, "file"); return true; } catch (e) { if (WIN && e.code === "EPERM") return false; throw e; }
}
const linkDir = (target, link) => fs.symlinkSync(target, link, WIN ? "junction" : "dir");
const NO_FILE_LINK = "Windows refuses file symlinks to this user (EPERM)";

test("packageSlug: file-safe, and distinct for names that differ only in replaced characters", () => {
  assert.equal(steps.packageSlug(PKG), SLUG);
  assert.match(steps.packageSlug("Ünsafe/..\\x"), /^[a-z0-9-]+$/);
  assert.notEqual(steps.packageSlug("a.b"), steps.packageSlug("a_b"));
});

test("list --dir --package prints the package's own steps of the range", () => {
  const root = staged({
    [`${SLUG}-old.json`]: step(`${SLUG}-old`, { release: "1.0.0" }),
    [`${SLUG}-keys.json`]: step(`${SLUG}-keys`, { kind: "config", settings: [{ key: "a.b", default: [1] }], removed: ["c.d"] }),
    [`${SLUG}-new.json`]: step(`${SLUG}-new`, { release: "1.2.0" }),
    [`${SLUG}-later.json`]: step(`${SLUG}-later`, { release: "1.3.0" }),
  });
  assert.deepEqual(list(root), {
    status: 0, err: "",
    out: [
      "1.1.0", "  config:", `    - do ${SLUG}-keys (${SLUG}-keys)`, "        new setting a.b, default [1]", "        removed setting c.d",
      "1.2.0", "  manual:", `    - do ${SLUG}-new (${SLUG}-new)`, "",
    ].join("\n"),
  });
});

test("list --dir without a range prints every step (for a version form the range refuses)", () => {
  const root = staged({ [`${SLUG}-a.json`]: step(`${SLUG}-a`, { release: "1.10.0" }), [`${SLUG}-b.json`]: step(`${SLUG}-b`, { release: "1.9.0" }) });
  const refused = list(root, "1.0.0..2.0.0-beta.1");
  assert.equal(refused.status, 1);
  assert.match(refused.err, /^not a version /);
  const all = list(root, null);
  assert.equal(all.status, 0, all.err);
  assert.deepEqual(all.out.split("\n").filter((l) => /^\S/.test(l)), ["1.9.0", "1.10.0"]);
  const own = list(staged({ "x.json": step("x", { release: "" }) }, manifest("after-update", "pi-foreman")), null, "pi-foreman");
  assert.match(own.out, /^no release yet\n {2}manual:\n {4}- do x/);
  assert.equal(run("list").status, 2, "without --dir a range stays required");
});

test("--dir and --package go together, and stamp takes neither", () => {
  const root = staged({ [`${SLUG}-a.json`]: step(`${SLUG}-a`, { release: "" }) });
  for (const args of [["list", "1.0.0..1.2.0", "--dir", root], ["check", "--package", PKG], ["stamp", "1.2.0", "--dir", root, "--package", PKG], ["check", "--nope"]]) {
    const r = run(...args);
    assert.equal(r.status, 2, args.join(" "));
    assert.match(r.err, /usage:/);
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "after-update", `${SLUG}-a.json`), "utf8")).release, "");
});

test("another package needs a release and the slug prefix on every step; pi-foreman does not", () => {
  const files = { "a.json": step("a", { release: "" }), "b.json": { id: "b", kind: "manual", text: "b" }, [`${SLUG}-c.json`]: step(`${SLUG}-c`) };
  const other = run("check", "--dir", staged(files), "--package", PKG);
  assert.equal(other.status, 1);
  assert.match(other.err, /a\.json: release is missing/);
  assert.match(other.err, /b\.json: release is missing/);
  assert.match(other.err, new RegExp(`a\\.json: id "a" must start with "${SLUG}"`));
  assert.doesNotMatch(other.err, /-c\.json/);
  assert.equal(list(staged(files)).status, 1, "list refuses the same files");
  const own = run("check", "--dir", staged(files, manifest("after-update", "pi-foreman")), "--package", "pi-foreman");
  assert.deepEqual(own, { status: 0, err: "", out: "after-update: 3 step(s) valid\n" });
});

test("--package must be the name in the package's own manifest", () => {
  const r = list(staged({}), "1.0.0..1.2.0", "other");
  assert.equal(r.status, 1);
  assert.match(r.err, /package\.json names "@acme\/pi-overlay", not "other"/);
});

test("removed: validated like settings and printed as `removed setting <key>`", () => {
  const dir = path.join(temp(), "s");
  put(path.join(dir, "a.json"), step("a", { removed: ["x.y", "z"] }));
  assert.deepEqual(steps.checkSteps(dir), []);
  assert.deepEqual(steps.stepLines(steps.loadSteps(dir)).slice(-2), ["        removed setting x.y", "        removed setting z"]);
  for (const removed of ["x.y", [1], [""], [{ key: "x" }], null]) {
    put(path.join(dir, "a.json"), step("a", { removed }));
    assert.match(steps.checkSteps(dir).join("\n"), /a\.json: removed must be a list of setting keys/, JSON.stringify(removed));
  }
});

test("no afterUpdate declaration gives no steps, said on stdout", () => {
  for (const pkg of [{ name: PKG }, { name: PKG, pi: { foreman: { config: "f.json" } } }]) {
    assert.deepEqual(list(staged({}, pkg)), { status: 0, err: "", out: `after-update: ${PKG} declares no steps\n` });
  }
});

test("an invalid declaration stops: absolute, drive or UNC path, `..`, empty, not text", () => {
  for (const bad of ["/etc", "C:\\steps", "C:steps", "\\\\host\\share", "..", "../steps", "after-update/../after-update", "after-update\\..\\x", "", 5, null, ["after-update"]]) {
    const r = list(staged({ [`${SLUG}-a.json`]: step(`${SLUG}-a`) }, manifest(bad)));
    assert.equal(r.status, 1, JSON.stringify(bad));
    assert.match(r.err, /pi\.foreman\.afterUpdate must be a relative path without "\.\."/, JSON.stringify(bad));
    assert.equal(r.out, "");
  }
});

test("a declared dir that is missing, a file or the package root itself stops", () => {
  assert.match(list(staged({})).err, /after-update dir is missing/);
  const file = staged({});
  put(path.join(file, "after-update"), "x");
  assert.match(list(file).err, /not a real directory/);
  assert.match(list(staged({}, manifest("./"))).err, /not below the package/);
  for (const r of [list(staged({})), list(file), list(staged({}, manifest("./")))]) assert.equal(r.status, 1);
});

test("a linked dir (a junction on Windows) is refused: the dir itself, a parent, and a target inside the package", () => {
  const outside = path.join(temp(), "outside");
  put(path.join(outside, "after-update", `${SLUG}-a.json`), step(`${SLUG}-a`, { text: "OUTSIDE" }));
  const itself = staged({});
  linkDir(path.join(outside, "after-update"), path.join(itself, "after-update"));
  const parent = staged({}, manifest("config/after-update"));
  linkDir(outside, path.join(parent, "config"));
  const inside = staged({});
  put(path.join(inside, "real", `${SLUG}-a.json`), step(`${SLUG}-a`));
  linkDir(path.join(inside, "real"), path.join(inside, "after-update"));
  for (const root of [itself, parent, inside]) {
    const r = list(root);
    assert.equal(r.status, 1);
    assert.match(r.err, /not a real directory \(links are refused\)/);
    assert.doesNotMatch(r.out + r.err, /OUTSIDE/);
  }
});

test("a linked step file or manifest is refused with --dir", (t) => {
  const outside = path.join(temp(), "outside.json");
  put(outside, step(`${SLUG}-a`, { text: "OUTSIDE" }));
  const root = staged({ [`${SLUG}-b.json`]: step(`${SLUG}-b`) });
  if (!linkFile(outside, path.join(root, "after-update", `${SLUG}-a.json`))) return t.skip(NO_FILE_LINK);
  const linked = list(root);
  assert.equal(linked.status, 1);
  assert.match(linked.err, /-a\.json: not a regular file \(links are refused\)/);
  assert.doesNotMatch(linked.out + linked.err, /OUTSIDE/);

  const other = staged({ [`${SLUG}-b.json`]: step(`${SLUG}-b`) });
  fs.renameSync(path.join(other, "package.json"), path.join(other, "real.json"));
  linkFile(path.join(other, "real.json"), path.join(other, "package.json"));
  assert.match(list(other).err, /^package\.json: not a regular file/);
});

test("a directory named like a step file is refused with --dir", () => {
  const root = staged({ [`${SLUG}-b.json`]: step(`${SLUG}-b`) });
  fs.mkdirSync(path.join(root, "after-update", "x.json"));
  const r = list(root);
  assert.equal(r.status, 1);
  assert.match(r.err, /x\.json: not a regular file/);
});

test("without --dir a linked step file is still followed", (t) => {
  const base = temp();
  put(path.join(base, "real.json"), step("a"));
  fs.mkdirSync(path.join(base, "s"));
  if (!linkFile(path.join(base, "real.json"), path.join(base, "s", "a.json"))) return t.skip(NO_FILE_LINK);
  assert.deepEqual(steps.checkSteps(path.join(base, "s")), []);
});

test("--dir itself may be reached through a link: only what the package ships is confined", () => {
  const root = staged({ [`${SLUG}-a.json`]: step(`${SLUG}-a`) });
  const link = path.join(temp(), "link");
  linkDir(root, link);
  const r = list(link);
  assert.equal(r.status, 0, r.err);
  assert.match(r.out, /do -acme/);
});

test("a step file or manifest above 256 KiB is refused, one of exactly 256 KiB is read", () => {
  const name = `${SLUG}-a.json`;
  const sized = (body, size) => { const s = JSON.stringify(body); return s + " ".repeat(size - s.length); };
  assert.equal(list(staged({ [name]: sized(step(`${SLUG}-a`), CAP) })).status, 0);
  const big = list(staged({ [name]: sized(step(`${SLUG}-a`), CAP + 1) }));
  assert.equal(big.status, 1);
  assert.match(big.err, /-a\.json: larger than 256 KiB/);
  const pkg = list(staged({ [name]: step(`${SLUG}-a`) }, sized(manifest("after-update"), CAP + 1)));
  assert.equal(pkg.status, 1);
  assert.match(pkg.err, /^package\.json: larger than 256 KiB/);
});

test("package text prints without control characters, so it cannot forge a line or drive the terminal", () => {
  const forged = "x\n        new setting evil.key, default true\r\u001b[2J\u0085\u2028\u202ey";
  const root = staged({ [`${SLUG}-a.json`]: step(`${SLUG}-a`, { text: forged, settings: [{ key: "k\n1", default: "\u009b\u202e" }], removed: ["r\n2"] }) });
  const r = list(root);
  assert.equal(r.status, 0, r.err);
  assert.doesNotMatch(r.out.replaceAll("\n", ""), /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  assert.equal(r.out.split("\n").length, 6, r.out);
  assert.doesNotMatch(r.out, /^ {8}new setting evil/m);
  // problems name package text too
  const bad = run("check", "--dir", staged({ "a.json": step("\u001b[31mred\nline") }), "--package", PKG);
  assert.equal(bad.status, 1);
  assert.doesNotMatch(bad.err.replaceAll("\n", ""), /\p{Cc}/u);
  const named = list(staged({}, { name: "\u009bx" }));
  assert.equal(named.status, 1);
  assert.doesNotMatch(named.err.replaceAll("\n", ""), /\p{Cc}/u);
});

test("pi-foreman declares its own steps dir, and --dir reads the same steps as without it", () => {
  const own = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(own.pi.foreman.afterUpdate, "./config/after-update");
  assert.equal(fs.realpathSync(path.join(ROOT, own.pi.foreman.afterUpdate)), fs.realpathSync(steps.stepsDir()));
  const plain = run("list", "0.0.0..9.9.9");
  assert.equal(plain.status, 0, plain.err);
  assert.notEqual(plain.out, "");
  assert.deepEqual(list(ROOT, "0.0.0..9.9.9", "pi-foreman"), plain);
});

test("the sidebar refresh step for the update line is listed for its release", () => {
  const s = steps.loadSteps().find((x) => x.id === "herdr-app-update-line");
  assert.ok(s);
  assert.equal(s.kind, "manual");
  assert.match(s.text, /foreman setup --mods/);
  const stamped = { ...s, release: s.release || "0.2.0-rc.5" };
  assert.deepEqual(steps.stepsInRange([stamped], "0.2.0-rc.4", stamped.release).map((x) => x.id), ["herdr-app-update-line"]);
});

test("confinedJson reads a declared file of the package under the same rule; no declaration reads nothing", (t) => {
  const root = staged({ "keys.json": { a: 1 }, "broken.json": "{", "big.json": " ".repeat(CAP + 1) });
  const read = (rel) => steps.confinedJson(root, rel, "the key");
  assert.equal(read(undefined), undefined);
  assert.deepEqual(read("./after-update/keys.json"), { a: 1 });
  put(path.join(root, "..", "outside.json"), {});
  for (const rel of ["../outside.json", path.join(root, "package.json"), "C:\\x.json", "", 5]) assert.throws(() => read(rel), /the key must be a relative path without "\.\."/, String(rel));
  assert.throws(() => read("after-update/none.json"), /none\.json: missing/);
  assert.throws(() => read("after-update/broken.json"), /not valid JSON/);
  assert.throws(() => read("after-update/big.json"), /larger than 256 KiB/);
  linkDir(path.join(root, ".."), path.join(root, "up"));
  assert.throws(() => read("up/outside.json"), /links are refused/);
  if (!linkFile(path.join(root, "..", "outside.json"), path.join(root, "link.json"))) return t.diagnostic(NO_FILE_LINK);
  assert.throws(() => read("link.json"), /link\.json/);
});
