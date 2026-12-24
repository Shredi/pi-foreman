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
const readAllow = (f = userFile()): string[] => JSON.parse(fs.readFileSync(f, "utf8")).classifier.allow;

/** A filled copy of the template (the way the agent fills it), run as the harness runs it: from a temp file, one optional argument. */
const quote = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;
const gitShPath = (file: string): string => bashPath(file).replace(/^([a-z]):\//i, "/$1/");

function run(sentences: string[], arg?: string, opts: { target?: string; literalTarget?: string; shellSetup?: string; env?: Record<string, string> } = {}) {
  assert.ok(SH, "POSIX sh is required (Git for Windows on win32)");
  const target = quote(opts.literalTarget ?? gitShPath(opts.target ?? "user"));
  const text = fs.readFileSync(TEMPLATE, "utf8").replace(/\r\n/g, "\n")
    .replaceAll(PLACEHOLDER, () => sentences.join("\n")).replace("\nTARGET=user\n", () => `\nTARGET=${target}\n${opts.shellSetup ?? ""}\n`);
  const copy = path.join(tmp, "copy.sh");
  fs.writeFileSync(copy, text);
  const env = { PATH: [path.dirname(process.execPath), ...gitBins, process.env.PATH ?? ""].join(path.delimiter), HOME: bashPath(path.join(tmp, "home")), PI_CODING_AGENT_DIR: bashPath(agent), ...opts.env };
  const args = [bashPath(copy), ...(arg === undefined ? [] : [arg])];
  const r = spawnSync(SH, args, { env, encoding: "utf8", windowsHide: true });
  return { code: r.status, out: r.stdout, err: r.error?.message ?? r.stderr };
}

function checkTarget(file: string, literalTarget: string, shellSetup = ""): void {
  const before = '{"classifier":{"allow":["Keep me."]}}\n';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, before);
  const args = { literalTarget, shellSetup };
  const dry = run(["Added sentence."], "--dry-run", args);
  assert.equal(dry.code, 0, dry.err);
  const nodeFile = /^file: (.+)\r?$/m.exec(dry.out)?.[1];
  assert.ok(nodeFile, dry.out);
  if (win) assert.match(nodeFile, /^[a-z]:[/\\]/i, "Node receives an absolute drive path, not a Git Bash mount path");
  assert.equal(fs.realpathSync(nodeFile), fs.realpathSync(file));
  assert.match(dry.out, /would add: Added sentence\./);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.equal(fs.existsSync(file + ".before-allow-sentences"), false);
  const added = run(["Added sentence."], undefined, args);
  assert.equal(added.code, 0, added.err);
  assert.deepEqual(readAllow(file), ["Keep me.", "Added sentence."]);
  const undo = run(["Added sentence."], "undo", args);
  assert.equal(undo.code, 0, undo.err);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.equal(fs.existsSync(file + ".before-allow-sentences"), false);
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

test("the filled template keeps dollar replacement syntax in a sentence literal", () => {
  const sentence = "Build output may contain $& literally.";
  const dry = run([sentence], "--dry-run");
  assert.equal(dry.code, 0, dry.err);
  assert.ok(dry.out.includes(`would add: ${sentence}`), dry.out);
});

test("a real run creates the user file when missing and writes an absent marker; undo removes the file again", { skip }, () => {
  const r = run(["Alpha is fine.", "Beta is fine."]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(readAllow(), ["Alpha is fine.", "Beta is fine."]);
  assert.ok(fs.existsSync(userFile() + ".before-allow-sentences.absent"));
  const u = run(["Alpha is fine."], "undo");
  assert.equal(u.code, 0, u.err);
  assert.equal(fs.existsSync(userFile()), false);
  assert.equal(fs.existsSync(userFile() + ".before-allow-sentences.absent"), false);
});

test("a real run keeps the other keys, appends, backs the old file up and undo restores it", { skip }, () => {
  fs.mkdirSync(path.dirname(userFile()), { recursive: true });
  const before = JSON.stringify({ protected: [{ host: "x.example" }], classifier: { allow: ["Old one."], deny: ["No."] } }, null, 2) + "\n";
  fs.writeFileSync(userFile(), before);
  const r = run(["New one."]);
  assert.equal(r.code, 0, r.err);
  const doc = JSON.parse(fs.readFileSync(userFile(), "utf8"));
  assert.deepEqual(doc.classifier.allow, ["Old one.", "New one."]);
  assert.deepEqual(doc.classifier.deny, ["No."]);
  assert.deepEqual(doc.protected, [{ host: "x.example" }]);
  assert.equal(fs.readFileSync(userFile() + ".before-allow-sentences", "utf8"), before);
  assert.equal(run(["x"], "undo").code, 0);
  assert.equal(fs.readFileSync(userFile(), "utf8"), before);
  assert.equal(fs.existsSync(userFile() + ".before-allow-sentences"), false);
});

test("a sentence already in the file is skipped and nothing is written", { skip }, () => {
  assert.equal(run(["Alpha is fine."]).code, 0);
  const first = fs.readFileSync(userFile(), "utf8");
  const r = run(["Alpha is fine.", "Alpha is fine."]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /already there, skipped: Alpha is fine\./);
  assert.match(r.out, /nothing to add/);
  assert.equal(fs.readFileSync(userFile(), "utf8"), first);
  // the second run left the first run's record alone: undo still removes the file the first run created
  assert.equal(run(["x"], "undo").code, 0);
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
  assert.equal(run(["x"], "undo").code, 0);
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
  assert.equal(run(["Alpha is fine."]).code, 0);
  assert.equal(run(["x"], "undo").code, 0);
  fs.mkdirSync(path.dirname(userFile()), { recursive: true });
  fs.writeFileSync(userFile(), '{"classifier":{"allow":["Later."]}}\n');
  assert.equal(run(["x"], "undo").code, 0);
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

test("TARGET uses the real native path for dry run, run and undo", () => {
  const file = path.join(tmp, "main checkout", "permissions.json");
  checkTarget(file, file);
});

test("TARGET accepts slash-rooted and both Windows drive spellings for dry run, run and undo", () => {
  const file = path.join(tmp, "main checkout", "permissions.json");
  checkTarget(file, gitShPath(file));
  const forward = win ? bashPath(file) : "C:/main checkout/permissions.json";
  for (const drive of [forward, forward.replaceAll("/", "\\")]) {
    // On POSIX, model the Git Bash mount using the real temp path; check the input byte for byte.
    const setup = win ? "" : `uname() { printf '%s\\n' MINGW64_NT; }
cygpath() { [ "$1" = -u ] && [ "$2" = -- ] && [ "$3" = ${quote(drive)} ] && printf '%s\\n' ${quote(file)}; }`;
    checkTarget(file, drive, setup);
  }
});

test("TARGET refuses relative paths, drive-relative paths, UNC and a different basename", () => {
  const unix = "uname() { printf '%s\\n' Linux; }";
  const windows = "uname() { printf '%s\\n' MINGW64_NT; }";
  const wrongName = gitShPath(path.join(tmp, "not-permissions.json"));
  const absences = [wrongName, "relative/permissions.json", "C:permissions.json", "//host/share/permissions.json", String.raw`\\host\share\permissions.json`];
  for (const [shellSetup, targets] of [[windows, absences], [unix, [...absences, "C:/main/permissions.json", String.raw`C:\main\permissions.json`]]] as const) {
    for (const literalTarget of targets) {
      const denied = run(["Added sentence."], "--dry-run", { literalTarget, shellSetup });
      assert.equal(denied.code, 1, literalTarget);
      assert.match(denied.err, /TARGET must be user or an absolute path ending in permissions\.json/);
      assert.ok(denied.err.includes("C:/") && denied.err.includes("C:\\"), denied.err);
    }
  }
});

test("the owner template and skill show how to quote a backslash TARGET", () => {
  const template = fs.readFileSync(TEMPLATE, "utf8");
  const skill = fs.readFileSync(path.resolve(path.dirname(TEMPLATE), "..", "SKILL.md"), "utf8");
  for (const text of [template, skill]) {
    assert.match(text, /single.quotes/i);
    assert.match(text, /TARGET='C:\\[^'\r\n]+\\permissions\.json'/);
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
