// skills/adding-allow-sentences/scripts/add-allow-sentences.sh: the template the foreman fills, proposes through foreman_script and the harness runs with `--dry-run`, nothing or `undo`.
// Runs it with a temp HOME and PI_CODING_AGENT_DIR; skipped where no POSIX sh exists.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";
import { bashPath } from "./_bashpath.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TEMPLATE = path.join(REPO, "skills", "adding-allow-sentences", "scripts", "add-allow-sentences.sh");
const PLACEHOLDER = "Replace this line with the first sentence.";
const win = process.platform === "win32";
// Windows CI may have only Git's cmd directory on PATH, not the directory with sh and cat.
const gitBins = win ? [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]
  .flatMap((dir) => dir ? [path.join(dir, "Git", "usr", "bin")] : []) : [];
const candidates = win ? ["sh.exe", ...gitBins.map((dir) => path.join(dir, "sh.exe"))] : ["/bin/sh", "sh"];
const SH = candidates.find((candidate) => spawnSync(candidate, ["-c", "exit 0"]).status === 0);
const skip = SH ? false : "no POSIX sh";

let tmp = "";
let agent = "";
beforeEach(() => {
  tmp = fs.realpathSync(mkTestTmp("allow-sentences-"));
  fs.mkdirSync(path.join(tmp, "home"), { recursive: true });
  agent = path.join(tmp, "agent");
});
afterEach(() => rmTestTmp(tmp));

const userFile = (): string => path.join(agent, "pi-foreman", "permissions.json");
const readPermissions = (f = userFile()) => JSON.parse(fs.readFileSync(f, "utf8"));
const readAllow = (f = userFile()): string[] => readPermissions(f).classifier.allow;

/** A filled copy of the template (the way the agent fills it), run as the harness runs it: from a temp file, one optional argument. */
function run(sentences: string[], arg?: string, opts: { target?: string; kind?: "allow" | "deny"; env?: Record<string, string> } = {}) {
  assert.ok(SH);
  // TARGET takes an absolute shell path. Git sh converts /c/... back to a native path when passing FILE to Node.
  const target = bashPath(opts.target ?? "user").replace(/^([a-z]):\//i, "/$1/").replaceAll("'", "'\\''");
  const text = fs.readFileSync(TEMPLATE, "utf8").replace(PLACEHOLDER, sentences.join("\n")).replace("TARGET=user", () => `TARGET='${target}'`).replace("KIND=allow", `KIND=${opts.kind ?? "allow"}`);
  const copy = path.join(tmp, "copy.sh");
  fs.writeFileSync(copy, text);
  const env = { PATH: [path.dirname(process.execPath), ...gitBins, process.env.PATH ?? ""].join(path.delimiter), HOME: bashPath(path.join(tmp, "home")), PI_CODING_AGENT_DIR: bashPath(agent), ...opts.env };
  const args = [bashPath(copy), ...(arg === undefined ? [] : [arg])];
  const r = spawnSync(SH, args, { env, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test("the template carries the undo marker as a whole line and uses LF only", () => {
  const text = fs.readFileSync(TEMPLATE, "utf8");
  assert.ok(text.split("\n").includes("# foreman-undo: supported"));
  assert.ok(!text.includes("\r"));
  assert.ok(text.includes("--dry-run") && text.includes("DRY_RUN"));
  assert.match(fs.readFileSync(path.join(REPO, ".gitattributes"), "utf8"), /^skills\/\*\*\/\*\.sh text eol=lf$/m);
});

test("dry run prints what it would add and changes nothing", { skip }, () => {
  for (const r of [run(["Alpha is fine."], "--dry-run"), run(["Alpha is fine."], undefined, { env: { DRY_RUN: "1" } })]) {
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /would add: Alpha is fine\./);
  }
  assert.equal(fs.existsSync(path.join(agent)), false);
});

test("a real run creates the user file when missing; undo removes the file and its record", { skip }, () => {
  const sentences = ["Alpha is fine.", "Beta is fine."];
  const r = run(sentences);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(readAllow(), sentences);
  assert.equal(fs.readdirSync(path.dirname(userFile())).length, 2);
  const u = run(sentences, "undo");
  assert.equal(u.code, 0, u.err);
  assert.deepEqual(fs.readdirSync(path.dirname(userFile())), []);
});

test("a real run keeps the other keys and appends; undo removes its addition", { skip }, () => {
  fs.mkdirSync(path.dirname(userFile()), { recursive: true });
  const before = { protected: [{ host: "x.example" }], classifier: { allow: ["Old one."], deny: ["No."] } };
  fs.writeFileSync(userFile(), JSON.stringify(before, null, 2) + "\n");
  const r = run(["New one."]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(readPermissions(), { ...before, classifier: { ...before.classifier, allow: ["Old one.", "New one."] } });
  assert.equal(fs.readdirSync(path.dirname(userFile())).length, 2);
  assert.equal(run(["New one."], "undo").code, 0);
  assert.deepEqual(readPermissions(), before);
  assert.deepEqual(fs.readdirSync(path.dirname(userFile())), ["permissions.json"]);
});

test("interleaved allow and deny: undo allow first, keeping the later deny", { skip }, () => {
  const sentence = ["Alpha is fine."];
  const deny = { kind: "deny" } as const;
  assert.equal(run(sentence).code, 0);
  assert.equal(run(sentence, undefined, deny).code, 0);
  assert.equal(run(sentence, "undo").code, 0);
  assert.deepEqual(readPermissions().classifier, { allow: [], deny: sentence });
  assert.equal(run(sentence, "undo", deny).code, 0);
  assert.deepEqual(readPermissions().classifier, { allow: [], deny: [] });
});

test("interleaved allow and deny: undo deny first, then undo allow and remove its created file", { skip }, () => {
  const allow = ["Alpha is fine."];
  const deny = { kind: "deny" } as const;
  assert.equal(run(allow).code, 0);
  assert.equal(run(["No beta."], undefined, deny).code, 0);
  assert.equal(run(["No beta."], "undo", deny).code, 0);
  assert.deepEqual(readPermissions().classifier.deny ?? [], []);
  assert.deepEqual(readAllow(), allow);
  assert.equal(run(allow, "undo").code, 0);
  assert.equal(fs.existsSync(userFile()), false);
});

test("interleaved same-kind runs undo only the sentences each added", { skip }, () => {
  const a = ["Shared.", "Alpha."];
  const b = ["Shared.", "Beta."];
  assert.equal(run(a).code, 0);
  assert.equal(run(b).code, 0);
  assert.deepEqual(readAllow(), ["Shared.", "Alpha.", "Beta."]);
  assert.equal(run(a, "undo").code, 0);
  assert.deepEqual(readAllow(), ["Beta."]);
  assert.equal(run(b, "undo").code, 0);
  assert.deepEqual(readAllow(), []);
});

test("undo keeps a pre-existing requested sentence and later edits when an addition is already gone", { skip }, () => {
  fs.mkdirSync(path.dirname(userFile()), { recursive: true });
  fs.writeFileSync(userFile(), JSON.stringify({ classifier: { allow: ["Keep me."] } }));
  const sentences = ["Keep me.", "Already removed.", "Remove me too."];
  assert.equal(run(sentences).code, 0);
  assert.deepEqual(readAllow(), sentences);
  const edited = { classifier: { allow: ["Keep me.", "Remove me too.", "Later."], deny: ["No beta."] }, protected: [{ host: "x.example" }] };
  fs.writeFileSync(userFile(), JSON.stringify(edited));
  assert.equal(run(sentences, "undo").code, 0);
  assert.deepEqual(readPermissions(), { ...edited, classifier: { ...edited.classifier, allow: ["Keep me.", "Later."] } });
});

test("deny dry run is read-only, append keeps allow and existing deny, undo removes only the addition", { skip }, () => {
  fs.mkdirSync(path.dirname(userFile()), { recursive: true });
  const before = '{"classifier":{"allow":["Keep allow."],"deny":["Keep deny."]}}\n';
  fs.writeFileSync(userFile(), before);
  const opts = { kind: "deny" } as const;
  const dry = run(["New deny."], "--dry-run", opts);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /\(classifier\.deny\)/);
  assert.match(dry.out, /would add: New deny\./);
  assert.equal(fs.readFileSync(userFile(), "utf8"), before);
  assert.deepEqual(fs.readdirSync(path.dirname(userFile())), ["permissions.json"]);
  const added = run(["New deny."], undefined, opts);
  assert.equal(added.code, 0, added.err);
  assert.deepEqual(JSON.parse(fs.readFileSync(userFile(), "utf8")).classifier, { allow: ["Keep allow."], deny: ["Keep deny.", "New deny."] });
  assert.equal(run(["New deny."], "undo", opts).code, 0);
  assert.deepEqual(readPermissions(), JSON.parse(before));
});

test("deny accepts 300 characters and refuses 301 without writing", { skip }, () => {
  const opts = { kind: "deny" } as const;
  const refused = run(["A".repeat(301)], undefined, opts);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /301 characters/);
  assert.equal(fs.existsSync(agent), false);
  const exact = "B".repeat(300);
  assert.equal(run([exact], undefined, opts).code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(userFile(), "utf8")).classifier, { deny: [exact] });
});

test("a sentence already in the file is skipped and nothing is written", { skip }, () => {
  assert.equal(run(["Alpha is fine."]).code, 0);
  const first = fs.readFileSync(userFile(), "utf8");
  const r = run(["Alpha is fine.", "Alpha is fine."]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /already there, skipped: Alpha is fine\./);
  assert.match(r.out, /nothing to add/);
  assert.equal(fs.readFileSync(userFile(), "utf8"), first);
  const u = run(["Alpha is fine.", "Alpha is fine."], "undo");
  assert.equal(u.code, 0, u.err);
  assert.match(u.out, /no record/);
  assert.equal(fs.readFileSync(userFile(), "utf8"), first);
  // The second run left the first run's record alone.
  assert.equal(run(["Alpha is fine."], "undo").code, 0);
  assert.equal(fs.existsSync(userFile()), false);
});

test("a sentence over 300 characters is refused and no file is touched", { skip }, () => {
  const r = run(["A".repeat(301)]);
  assert.equal(r.code, 1);
  assert.match(r.err, /301 characters/);
  assert.equal(fs.existsSync(agent), false);
  assert.equal(run(["B".repeat(300)]).code, 0);
});

test("a sentence with an invisible or direction-changing character is refused", { skip }, () => {
  for (const ch of ["\u200b", "\u202e", "\u0007", "\u2028", "\ufeff"]) {
    const r = run([`Alpha${ch}is fine.`]);
    assert.equal(r.code, 1, JSON.stringify(ch));
    assert.match(r.err, /invisible or direction-changing/);
  }
  assert.equal(fs.existsSync(agent), false);
});

test("a refused run after a good one leaves the file and the record as they were", { skip }, () => {
  assert.equal(run(["Alpha is fine."]).code, 0);
  const first = fs.readFileSync(userFile(), "utf8");
  assert.equal(run(["Beta\u200bis fine."]).code, 1);
  assert.equal(fs.readFileSync(userFile(), "utf8"), first);
  assert.equal(run(["Alpha is fine."], "undo").code, 0);
  assert.equal(fs.existsSync(userFile()), false);
});

test("undo with no record changes nothing and exits 0", { skip }, () => {
  fs.mkdirSync(path.dirname(userFile()), { recursive: true });
  fs.writeFileSync(userFile(), '{"classifier":{"allow":["Keep me."]}}\n');
  const u = run(["x"], "undo");
  assert.equal(u.code, 0, u.err);
  assert.match(u.out, /no record/);
  assert.deepEqual(readAllow(), ["Keep me."]);
  // and with no file at all
  fs.rmSync(userFile());
  assert.equal(run(["x"], "undo").code, 0);
  assert.equal(fs.existsSync(userFile()), false);
});

test("undo removes its record, so a second undo does nothing", { skip }, () => {
  const sentences = ["Alpha is fine."];
  assert.equal(run(sentences).code, 0);
  assert.equal(run(sentences, "undo").code, 0);
  fs.mkdirSync(path.dirname(userFile()), { recursive: true });
  fs.writeFileSync(userFile(), '{"classifier":{"allow":["Later."]}}\n');
  const u = run(sentences, "undo");
  assert.equal(u.code, 0, u.err);
  assert.match(u.out, /no record/);
  assert.deepEqual(readAllow(), ["Later."]);
});

test("TARGET can be an absolute project permissions.json; any other value is refused", { skip }, () => {
  const proj = path.join(tmp, "main", ".workflow", "permissions.json");
  const r = run(["Alpha is fine."], undefined, { target: proj });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(readAllow(proj), ["Alpha is fine."]);
  assert.equal(fs.existsSync(agent), false);
  for (const bad of ["relative/permissions.json", "/etc/passwd"]) {
    const b = run(["Alpha is fine."], undefined, { target: bad });
    assert.equal(b.code, 1, bad);
  }
});

test("a file that is not valid JSON or has a wrong shape is refused untouched", { skip }, () => {
  fs.mkdirSync(path.dirname(userFile()), { recursive: true });
  for (const content of ["{not json", "[]", '{"classifier":{"allow":"x"}}', '{"classifier":[]}']) {
    fs.writeFileSync(userFile(), content);
    const r = run(["Alpha is fine."]);
    assert.equal(r.code, 1, content);
    assert.equal(fs.readFileSync(userFile(), "utf8"), content);
  }
});
