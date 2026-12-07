// Step N4 (ts move), B3: `foreman parity export`: the privacy rewrite (roots, made-up names, whole names only, short names, the public list), the
// greedy set cover over replay coverage, the deny list, binary records, the re-replay of every rewritten record and the CLI. Toy scripts are
// written at test time; the toy package root (a copy of the hook above a `scripts/` folder) makes the hook's line coverage see the toy script.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { needPython } from "./_parity.ts";
import { cleanup, mk, record, world, writeScript, type World } from "./_shadow-world.ts";
import { HOOK_PATH } from "../parityflag.mjs";
import { shadowDir, type RecordRef } from "../paritycorpus.ts";
import { blobText, emptyRecord, type ParityRecord } from "../paritykit.ts";
import { denyHit, exportCorpus, hasBinary, pickNext, pseudonym, rewriteRecord, type ExportResult } from "../parityexport.ts";
import { main } from "../parity-cli.ts";
import type { PythonInfo } from "../python.ts";

after(cleanup);

const KEY = Buffer.alloc(32, 7);
const KEY2 = Buffer.alloc(32, 9);
const ctx = (key = KEY, hostname = "build-box-7.lan") => ({ key, hostname });

function posixRecord(over: Partial<ParityRecord> = {}): ParityRecord {
  const r = emptyRecord();
  r.module = "toy";
  r.os = "darwin";
  r.roots = {
    home: "/people/alice_t",
    agentDir: "/people/alice_t/.pi/agent",
    cwd: "/people/alice_t/code/pi-foreman/sub",
    repoTop: "/people/alice_t/code/pi-foreman",
    tmp: "/var/folders/ab/cdefghijklmnopqrstuvwxyz0123/T/",
  };
  r.cwd = r.roots.cwd;
  return Object.assign(r, over);
}

const ok = (r: ReturnType<typeof rewriteRecord>): ParityRecord => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return (r as { ok: true; record: ParityRecord }).record;
};

describe("privacy rewrite: roots", () => {
  test("POSIX roots become placeholders, longest root first, in every string field and text blob", () => {
    const r = posixRecord({
      argv: ["/people/alice_t/code/pi-foreman/sub/x.txt", "--cfg=/people/alice_t/.pi/agent/cfg.json"],
      env: { TMPDIR: "/var/folders/ab/cdefghijklmnopqrstuvwxyz0123/T/", HOME: "/people/alice_t" },
      stdout: "wrote /people/alice_t/.pi/agent/out and /var/folders/ab/cdefghijklmnopqrstuvwxyz0123/T/x1\n",
      reads: [{ path: "/people/alice_t/notes.txt", blob: "see /people/alice_t/code/pi-foreman/README.md" }],
      effects: [{ op: "write", path: "/people/alice_t/code/pi-foreman/sub/o", blob: "/people/alice_t" }],
    });
    const w = ok(rewriteRecord(r, ctx()));
    assert.deepEqual(w.roots, { home: "/HOME", agentDir: "/AGENT", cwd: "/REPO/sub", repoTop: "/REPO", tmp: "/TMP/" });
    assert.deepEqual(w.argv, ["/REPO/sub/x.txt", "--cfg=/AGENT/cfg.json"]);
    assert.equal(w.env.TMPDIR, "/TMP/");
    assert.equal(w.env.HOME, "/HOME");
    assert.equal(w.stdout, "wrote /AGENT/out and /TMP/x1\n");
    assert.equal(w.reads[0]!.path, "/HOME/notes.txt");
    assert.equal(w.reads[0]!.blob, "see /REPO/README.md");
    assert.equal(w.cwd, "/REPO/sub");
    const text = JSON.stringify(w);
    assert.ok(!text.includes("alice_t") && !text.includes("cdefghijkl"), text);
  });
  test("a macOS /private spelling of a root is replaced as well", () => {
    const r = posixRecord({ stdout: "/private/var/folders/ab/cdefghijklmnopqrstuvwxyz0123/T/y and /var/folders/ab/cdefghijklmnopqrstuvwxyz0123/T/z" });
    const w = ok(rewriteRecord(r, ctx()));
    assert.equal(w.stdout, "/TMP/y and /TMP/z");
  });
  test("Windows drive roots become drive placeholders (backslash, forward slash and JSON-escaped spellings)", () => {
    const r = emptyRecord();
    r.module = "toy";
    r.os = "win32";
    r.roots = {
      home: "C:\\People\\Bob_W",
      agentDir: "C:\\People\\Bob_W\\.pi\\agent",
      cwd: "C:\\People\\Bob_W\\src\\proj",
      repoTop: "C:\\People\\Bob_W\\src\\proj",
      tmp: "C:\\People\\Bob_W\\AppData\\Local\\Temp",
    };
    r.cwd = r.roots.cwd;
    r.argv = ["C:\\People\\Bob_W\\src\\proj\\a.txt", "c:/people/bob_w/src/proj/b.txt"];
    r.stdout = '{"p":"C:\\\\People\\\\Bob_W\\\\.pi\\\\agent\\\\x"} and C:\\People\\Bob_W\\AppData\\Local\\Temp\\t1';
    const w = ok(rewriteRecord(r, ctx()));
    assert.deepEqual(w.roots, { home: "C:\\HOME", agentDir: "C:\\AGENT", cwd: "C:\\REPO", repoTop: "C:\\REPO", tmp: "C:\\TMP" });
    assert.equal(w.argv[0], "C:\\REPO\\a.txt");
    assert.equal(w.argv[1], "C:/REPO/b.txt");
    assert.equal(w.stdout, '{"p":"C:\\\\AGENT\\\\x"} and C:\\TMP\\t1');
    assert.ok(!/bob_w/i.test(JSON.stringify(w)));
  });
});

describe("privacy rewrite: names", () => {
  test("made-up names are stable per key and differ between keys", () => {
    const r = posixRecord({ stdout: "hi alice_t on build-box-7.lan\n" });
    const a = ok(rewriteRecord(r, ctx(KEY)));
    const b = ok(rewriteRecord(r, ctx(KEY)));
    const c = ok(rewriteRecord(r, ctx(KEY2)));
    assert.equal(a.stdout, b.stdout);
    assert.notEqual(a.stdout, c.stdout);
    assert.match(a.stdout as string, /^hi user-[0-9a-f]{6} on host-[0-9a-f]{6}\n$/);
    assert.equal(a.stdout, `hi ${pseudonym(KEY, "user", "alice_t")} on ${pseudonym(KEY, "host", "build-box-7.lan")}\n`);
  });
  test("user, host, repository, branch, session and mail names all go; the public names stay", () => {
    const r = posixRecord({
      env: { PI_SESSION_ID: "sess-9f8e7d6c-1234", CLAUDE_CODE_SESSION_ID: "abcd-ef01-2345" },
      stdout: "contact carol@corp.example about sess-9f8e7d6c-1234 and abcd-ef01-2345; origin/main and master stay\n",
      children: [
        { argv: ["git", "remote", "-v"], cwd: "/people/alice_t/code/pi-foreman", stdin: "", env: {}, exit: 0, stdout: "origin\tgit@host.example:acme-corp/widgets.git (fetch)\norigin\tgit@host.example:acme-corp/widgets.git (push)\n", stderr: "" },
        { argv: ["git", "rev-parse", "--abbrev-ref", "HEAD"], cwd: "/people/alice_t/code/pi-foreman", stdin: "", env: {}, exit: 0, stdout: "feature/secret-thing\n", stderr: "" },
        { argv: ["git", "branch"], cwd: "/people/alice_t/code/pi-foreman", stdin: "", env: {}, exit: 0, stdout: "* main\n  feature/secret-thing\n  master\n  wip-two\n", stderr: "" },
        { argv: ["git", "symbolic-ref", "refs/remotes/origin/HEAD"], cwd: "/people/alice_t/code/pi-foreman", stdin: "", env: {}, exit: 0, stdout: "refs/remotes/origin/main\n", stderr: "" },
      ],
    });
    const w = ok(rewriteRecord(r, ctx()));
    const text = JSON.stringify(w);
    for (const secret of ["alice_t", "carol@corp.example", "sess-9f8e7d6c-1234", "abcd-ef01-2345", "acme-corp", "widgets", "secret-thing", "wip-two", "host.example:"]) {
      assert.ok(!text.includes(secret), `${secret} in ${text}`);
    }
    assert.match(w.env.PI_SESSION_ID!, /^session-[0-9a-f]{6}$/);
    assert.match(w.stdout as string, /mail-[0-9a-f]{6}@example\.invalid/);
    assert.match(w.stdout as string, /origin\/main and master stay/);
    assert.equal(w.children[2]!.stdout, `* main\n  ${pseudonym(KEY, "branch", "feature/secret-thing")}\n  master\n  ${pseudonym(KEY, "branch", "wip-two")}\n`);
    assert.match(w.children[0]!.stdout as string, /^origin\trepo-[0-9a-f]{6} \(fetch\)\n/);
    assert.equal(w.children[3]!.stdout, "refs/remotes/origin/main\n");
    assert.equal(w.children[3]!.argv[2], "refs/remotes/origin/HEAD");
  });
  test("a repository whose name is the public name keeps it", () => {
    const w = ok(rewriteRecord(posixRecord({ stdout: "pi-foreman main master origin\n" }), ctx()));
    assert.equal(w.stdout, "pi-foreman main master origin\n");
  });
  test("whole names only: the same letters inside another word are untouched", () => {
    const r = posixRecord({ stdout: "alice_t | malice_t alice_tx _alice_t alice_t-x 1alice_t | /alice_t/ (alice_t) alice_t.\n" });
    // the whole-name rule leaves the longer words alone; the safety net then drops the record
    assert.deepEqual(rewriteRecord(r, ctx()), { ok: false, reason: "private-residue" });
    const w = ok(rewriteRecord(posixRecord({ stdout: "alice_t | /alice_t/ (alice_t) alice_t.\n" }), ctx()));
    const u = pseudonym(KEY, "user", "alice_t");
    assert.equal(w.stdout, `${u} | /${u}/ (${u}) ${u}.\n`);
  });
  test("a private name shorter than 3 characters that occurs refuses (it is never guessed)", () => {
    const r = posixRecord({ stdout: "hello al\n" });
    r.roots.home = "/home/al";
    r.roots.agentDir = "/home/al/.pi/agent";
    r.roots.cwd = r.roots.repoTop = r.cwd = "/home/al/code/pi-foreman";
    const w = rewriteRecord(r, ctx());
    assert.deepEqual(w, { ok: false, reason: "short-name", kind: "user" });
    // the same short name only inside a root is gone with the root: no refusal
    const fine = rewriteRecord({ ...r, stdout: "at /home/al/x\n" }, ctx());
    assert.equal(fine.ok, true);
  });
  test("deny list: case-insensitive hit gives the line number", () => {
    const r = posixRecord({ stdout: "the Zebra-Secret\n" });
    assert.equal(denyHit(r, [{ text: "nope", line: 1 }, { text: "zebra-secret", line: 3 }]), 3);
    assert.equal(denyHit(r, [{ text: "nope", line: 1 }]), undefined);
    assert.equal(denyHit(r, []), undefined);
  });
  test("binary blobs are found anywhere in a record", () => {
    assert.equal(hasBinary(posixRecord()), false);
    assert.equal(hasBinary(posixRecord({ reads: [{ path: "/x", blob: { b64: "/+4=" } }] })), true);
    assert.equal(hasBinary(posixRecord({ stdout: { b64: "AA==" } })), true);
  });
});

describe("greedy set cover", () => {
  test("picks the fewest items that reach every line, ties by the smaller record", () => {
    const item = (id: string, size: number, ...lines: string[]) => ({ id, size, lines: new Set(lines) });
    const items = [item("a", 10, "1", "2"), item("b", 10, "2", "3"), item("c", 10, "3"), item("big", 99, "1", "2", "3", "4"), item("d", 5, "4")];
    const covered = new Set<string>();
    const picked: string[] = [];
    for (let p = pickNext(items, covered); p; p = pickNext(items, covered)) {
      picked.push(p.id);
      for (const l of p.lines) covered.add(l);
    }
    assert.deepEqual(picked, ["big"]);
    const small = [item("x", 3, "1", "2"), item("y", 2, "1", "2"), item("z", 1, "3")];
    const c2 = new Set<string>();
    assert.equal(pickNext(small, c2)!.id, "y");
    c2.add("1").add("2");
    assert.equal(pickNext(small, c2)!.id, "z");
    c2.add("3");
    assert.equal(pickNext(small, c2), undefined);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------
// end to end: a toy corpus
// ------------------------------------------------------------------------------------------------------------------------------

const TOY_BRANCHES = `import sys
args = sys.argv[1:]
if "a" in args:
    print("branch a")
if "b" in args:
    print("branch b")
if "c" in args:
    print("branch c")
`;

interface Toy {
  py: PythonInfo;
  w: World;
  hook: string;
  script: string;
}

async function toy(t: { skip: (m?: string) => void }, body: string, module = "toyexp"): Promise<Toy | undefined> {
  const py = await needPython(t as never);
  if (!py) return undefined;
  const w = world();
  // The toy package root is the agent folder: its scripts/ holds a copy of the hook, so the cover run sees the toy script's lines.
  const hook = path.join(w.scripts, "parity_hook.py");
  fs.copyFileSync(HOOK_PATH, hook);
  const script = writeScript(w, module, body);
  return { py, w, hook, script };
}

/** The shadow run's outcome line of a faithful record without a port. */
function markFaithful(x: Toy, ref: RecordRef, faithful = true): void {
  const line = { v: 1, at: new Date().toISOString(), id: ref.id, idNoHash: ref.id, module: ref.module, op: "other", recordDay: "2026-12-01", os: process.platform, scriptHash: "", portHash: "none", pkgVersion: "x", outcome: faithful ? "skipped" : "unfaithful", faithful, ms: 1 };
  fs.mkdirSync(shadowDir(x.w.pdir), { recursive: true });
  fs.appendFileSync(path.join(shadowDir(x.w.pdir), `${ref.module}.jsonl`), `${JSON.stringify(line)}\n`);
}

const run = (x: Toy, out: string, extra: Record<string, unknown> = {}): Promise<ExportResult> =>
  exportCorpus({ parityDir: x.w.pdir, module: "toyexp", outDir: out, python: x.py, hook: x.hook, script: x.script, tmpBase: mk("pe-"), ...extra });

const exported = (out: string): ParityRecord[] =>
  fs.existsSync(out) ? fs.readdirSync(out).sort().map((f) => JSON.parse(fs.readFileSync(path.join(out, f), "utf8")) as ParityRecord) : [];

describe("export of a toy corpus", () => {
  test("the greedy cover writes the smallest set that reaches every line", async (t) => {
    const x = await toy(t, TOY_BRANCHES);
    if (!x) return;
    const args = [["a"], ["b"], ["a", "b"], ["c"], ["b", "c"]];
    for (const a of args) markFaithful(x, record(x.py, x.w, "toyexp", a));
    const out = path.join(mk("po-"), "out");
    const r = await run(x, out);
    assert.equal(r.code, 0, r.message);
    const recs = exported(out);
    assert.equal(recs.length, 2, JSON.stringify(recs.map((q) => q.argv)));
    const printed = new Set(recs.flatMap((q) => blobText(q.stdout).split(/\r?\n/)).filter(Boolean));
    assert.deepEqual([...printed].sort(), ["branch a", "branch b", "branch c"]);
    if (r.code === 0) {
      assert.equal(r.summary.candidates, 5);
      assert.equal(r.summary.written, 2);
      assert.equal(r.summary.coveredLines, r.summary.lines);
      assert.ok(r.summary.lines > 0);
    }
  });
  test("candidates are faithful only: an unfaithful outcome keeps a record out", async (t) => {
    const x = await toy(t, TOY_BRANCHES);
    if (!x) return;
    markFaithful(x, record(x.py, x.w, "toyexp", ["a"]), false);
    const out = path.join(mk("po-"), "out");
    const r = await run(x, out);
    assert.equal(r.code, 0);
    assert.equal(exported(out).length, 0);
    assert.equal(r.code === 0 && r.summary.candidates, 0);
  });
  test("roots in an exported record are placeholders and the file replays faithful again", async (t) => {
    const x = await toy(t, "import os, sys\nprint(os.environ['HOME'], os.getcwd())\nprint(sys.argv[1])\n");
    if (!x) return;
    markFaithful(x, record(x.py, x.w, "toyexp", [path.join(x.w.home, "f.txt")]));
    const out = path.join(mk("po-"), "out");
    const r = await run(x, out);
    assert.equal(r.code, 0, r.message);
    const [rec] = exported(out);
    assert.ok(rec, "one record");
    const text = JSON.stringify(rec);
    assert.ok(!text.includes(x.w.agent) && !text.includes(x.w.home), text);
    // a Windows record holds `C:\HOME` (backslashes, a drive) and its stdout ends lines with CRLF: compare the shape
    const shape = (v: string): string => v.replace(/\r\n/g, "\n").replace(/\\/g, "/").replace(/(^|\s)C:/g, "$1");
    assert.equal(shape(rec!.roots.home), "/HOME");
    assert.equal(shape(rec!.argv[0]!), "/HOME/f.txt");
    assert.match(shape(blobText(rec!.stdout)), /^\/HOME \/REPO\n\/HOME\/f\.txt\n$/);
  });
  test("a record with a binary blob is left out and counted", async (t) => {
    const x = await toy(t, "import sys\nsys.stdout.buffer.write(b'\\xff\\xfe\\n')\n");
    if (!x) return;
    markFaithful(x, record(x.py, x.w, "toyexp", []));
    const out = path.join(mk("po-"), "out");
    const r = await run(x, out);
    assert.equal(r.code, 0, r.message);
    assert.equal(exported(out).length, 0);
    assert.equal(r.code === 0 && r.summary.binary, 1);
    assert.equal(r.code === 0 && r.summary.candidates, 0);
  });
  test("the deny list refuses the whole export and writes nothing", async (t) => {
    const x = await toy(t, TOY_BRANCHES.replace('"branch a"', '"zebra-secret-word"'));
    if (!x) return;
    markFaithful(x, record(x.py, x.w, "toyexp", ["a"]));
    markFaithful(x, record(x.py, x.w, "toyexp", ["b"]));
    fs.writeFileSync(path.join(x.w.pdir, "export-deny.txt"), "\nZEBRA-secret-WORD\n");
    const out = path.join(mk("po-"), "out");
    const r = await run(x, out);
    assert.equal(r.code, 3);
    assert.match(r.message, /line 2 of export-deny\.txt/);
    assert.match(r.message, /record [0-9a-f]{16,}/);
    assert.ok(!/zebra/i.test(r.message), "the string is never printed");
    assert.equal(fs.existsSync(out), false, "nothing written");
  });
  test("a short private name that occurs refuses", async (t) => {
    const x = await toy(t, TOY_BRANCHES);
    if (!x) return;
    markFaithful(x, record(x.py, x.w, "toyexp", ["a"]));
    const out = path.join(mk("po-"), "out");
    const r = await run(x, out, { hostname: "pc" });
    // the toy output holds no "pc": the short host name does not occur, so no refusal
    assert.equal(r.code, 0, r.message);
    const y = await toy(t, "print('pc rocks')\n", "toyexp");
    if (!y) return;
    markFaithful(y, record(y.py, y.w, "toyexp", []));
    const out2 = path.join(mk("po-"), "out");
    const r2 = await run(y, out2, { hostname: "pc" });
    assert.equal(r2.code, 3);
    assert.match(r2.message, /shorter than 3/);
    assert.equal(fs.existsSync(out2), false);
  });
  test("made-up names are the same on every run on one machine", async (t) => {
    const x = await toy(t, TOY_BRANCHES);
    if (!x) return;
    markFaithful(x, record(x.py, x.w, "toyexp", ["a"], { PI_SESSION_ID: "sess-9f8e7d6c-1234" }));
    const o1 = path.join(mk("po-"), "out");
    const o2 = path.join(mk("po-"), "out");
    assert.equal((await run(x, o1)).code, 0);
    assert.equal((await run(x, o2)).code, 0);
    const f1 = fs.readdirSync(o1);
    assert.deepEqual(f1, fs.readdirSync(o2));
    assert.equal(f1.length, 1);
    const a = fs.readFileSync(path.join(o1, f1[0]!), "utf8");
    assert.equal(a, fs.readFileSync(path.join(o2, f1[0]!), "utf8"));
    assert.match(JSON.parse(a).env.PI_SESSION_ID, /^session-[0-9a-f]{6}$/);
    assert.ok(!a.includes("sess-9f8e7d6c-1234"));
    // another machine's key: other names
    fs.writeFileSync(path.join(x.w.pdir, "mask.key"), KEY2);
    const o3 = path.join(mk("po-"), "out");
    assert.equal((await run(x, o3)).code, 0);
    assert.notEqual(JSON.parse(fs.readFileSync(path.join(o3, f1[0]!), "utf8")).env.PI_SESSION_ID, JSON.parse(a).env.PI_SESSION_ID);
  });
  test("a rewrite that breaks faithfulness is dropped and counted", async (t) => {
    const x = await toy(t, "import socket\nprint(socket.gethostname())\n");
    if (!x) return;
    markFaithful(x, record(x.py, x.w, "toyexp", []));
    const out = path.join(mk("po-"), "out");
    const r = await run(x, out, { hostname: os.hostname() });
    assert.equal(r.code, 0, r.message);
    assert.equal(exported(out).length, 0);
    assert.equal(r.code === 0 && r.summary.dropped, 1);
  });
});

describe("the command", () => {
  const cli = async (args: string[], agent: string) => {
    let o = "";
    let e = "";
    const code = await main(args, (s) => (o += s), (s) => (e += s), () => ({ agentDir: agent, now: new Date() }));
    return { code, o, e };
  };
  test("usage errors exit 2; an empty corpus exits 1 and writes nothing", async () => {
    const w = world();
    assert.equal((await cli(["export"], w.agent)).code, 2);
    assert.equal((await cli(["export", "--module", "m"], w.agent)).code, 2);
    assert.equal((await cli(["export", "--module", "../m", "--out", path.join(w.agent, "o")], w.agent)).code, 2);
    const out = path.join(w.agent, "o");
    const r = await cli(["export", "--module", "m", "--out", out], w.agent);
    assert.equal(r.code, 1);
    assert.match(r.e, /mask key/);
    assert.equal(fs.existsSync(out), false);
  });
  test("runs through the command (the real hook covers no line of a toy script)", async (t) => {
    const x = await toy(t, TOY_BRANCHES);
    if (!x) return;
    markFaithful(x, record(x.py, x.w, "toyexp", ["a"]));
    process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR = x.w.scripts;
    try {
      fs.writeFileSync(path.join(x.w.pdir, "export-deny.txt"), "branch a\n");
      const out = path.join(mk("po-"), "out");
      const r = await cli(["export", "--module", "toyexp", "--out", out], x.w.agent);
      // the real hook's cover sees no line of a toy script (it lies outside the package), so nothing is selected: no refusal, nothing written
      assert.equal(r.code, 0, r.e);
      assert.match(r.o, /exported 0 of 1 candidate records/);
      assert.equal(fs.existsSync(out), false);
    } finally {
      delete process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR;
    }
  });
});
