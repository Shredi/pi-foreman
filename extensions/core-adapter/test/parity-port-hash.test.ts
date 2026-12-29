import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { PACKAGE_ROOT, PORTS, portHash } from "../parity-ports.ts";
import { corpusDir } from "../paritycorpus.ts";
import { buildReport, evaluateGate } from "../parityreport.ts";
import { appendOutcome } from "../paritywork.ts";
import { trackedTmp } from "./_tmpbase.ts";

const allFiles = [...new Set(Object.values(PORTS).flatMap((port) => port.files))];

function writeFile(root: string, file: string, bytes: string | Buffer): void {
  const dest = path.join(root, file);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, bytes);
}

function withFileHash(check: (hash: (bytes: string | Buffer) => string) => void): void {
  const module = "port_hash_fixture";
  const root = trackedTmp("port-hash-");
  PORTS[module] = { files: ["port.ts"], ops: [], load: async () => async () => ({ exit: 0, stdout: "", stderr: "" }) };
  try {
    check((bytes) => {
      writeFile(root, "port.ts", bytes);
      return portHash(module, root);
    });
  } finally {
    delete PORTS[module];
  }
}

function copyPortFiles(files: string[], ending: "\n" | "\r\n"): string {
  const root = trackedTmp("port-hash-copy-");
  for (const file of files) {
    const lf = fs.readFileSync(path.join(PACKAGE_ROOT, file)).toString("latin1").replaceAll("\r\n", "\n");
    writeFile(root, file, Buffer.from(lf.replaceAll("\n", ending), "latin1"));
  }
  return root;
}

test("LF and CRLF copies of a port have one hash", () => {
  withFileHash((hash) => assert.equal(hash("a\nb\n"), hash("a\r\nb\r\n")));
});

test("mixed endings hash like all LF", () => {
  withFileHash((hash) => assert.equal(hash("a\r\nb\nc\r\n"), hash("a\nb\nc\n")));
});

test("lone CR stays significant, including immediately before CRLF", () => {
  withFileHash((hash) => {
    const lone = hash("a\rb");
    assert.notEqual(lone, hash("a\nb"));
    assert.notEqual(lone, hash("ab"));
    assert.notEqual(hash("a\r\r\nb"), hash("a\r\nb"));
  });
});

test("a changed character, added blank line and distinct invalid UTF-8 bytes change the hash", () => {
  withFileHash((hash) => {
    for (const eol of ["\n", "\r\n"]) {
      const original = hash(`a${eol}b${eol}`);
      assert.notEqual(original, hash(`a${eol}c${eol}`));
      assert.notEqual(original, hash(`a${eol}${eol}b${eol}`));
    }
    assert.notEqual(hash(Buffer.from([0x80, 0x0d, 0x0a])), hash(Buffer.from([0x81, 0x0d, 0x0a])));
  });
});

test("every registered port retains its former raw-byte hash on an LF copy", () => {
  const root = copyPortFiles(allFiles, "\n");
  for (const [module, { files }] of Object.entries(PORTS)) {
    const former = createHash("sha256");
    for (const rel of files.map((f) => f.replaceAll("\\", "/")).sort()) {
      former.update(rel);
      former.update("\0");
      former.update(fs.readFileSync(path.join(root, rel)));
      former.update("\0");
    }
    assert.equal(portHash(module, root), former.digest("hex"), module);
  }
});

test("real git autocrlf=true and false checkouts match every package port hash", (t) => {
  const pkgGit = (args: string[]) => spawnSync("git", args, { cwd: PACKAGE_ROOT, encoding: "utf8" });
  const checkout = pkgGit(["rev-parse", "--is-inside-work-tree"]);
  let autocrlf = "no git checkout";
  if (checkout.status === 0 && checkout.stdout.trim() === "true") {
    const config = pkgGit(["config", "--get", "core.autocrlf"]);
    assert.ok(config.status === 0 || config.status === 1, config.stderr);
    autocrlf = config.status === 1 ? "unset" : config.stdout.trim();
  }
  const crlfCount = allFiles.filter((file) => fs.readFileSync(path.join(PACKAGE_ROOT, file)).includes("\r\n")).length;
  t.diagnostic(`Package checkout core.autocrlf: ${autocrlf}; port files with CRLF: ${crlfCount}/${allFiles.length}`);

  const root = copyPortFiles(allFiles, "\r\n");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, ".no-such-config"), GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, stdio: "pipe" });
  git("init", "--template=", "--quiet");
  git("-c", "core.autocrlf=input", "add", "--", ...allFiles);
  for (const autocrlf of [false, true]) {
    for (const file of allFiles) fs.unlinkSync(path.join(root, file));
    git("-c", `core.autocrlf=${String(autocrlf)}`, "checkout-index", "--all");
    for (const file of allFiles) {
      const bytes = fs.readFileSync(path.join(root, file));
      assert.equal(bytes.includes(autocrlf ? "\r\n" : "\r"), autocrlf, file);
    }
    for (const module of Object.keys(PORTS)) assert.equal(portHash(module, root), portHash(module), module);
  }
});

function ledgerGate(hash: string) {
  const module = "ledger";
  const parityDir = trackedTmp("port-hash-gate-");
  const id = "1".repeat(64);
  const day = "2026-03-01";
  writeFile(corpusDir(parityDir), `${module}/20260301/index.jsonl`, `${JSON.stringify({ id, new: true })}\n`);
  appendOutcome(parityDir, {
    v: 1, at: `${day}T12:00:00Z`, id, idNoHash: "h1", module, op: "status", recordDay: day, os: "darwin",
    scriptHash: "s", portHash: hash, pkgVersion: "0", outcome: "equal", faithful: true, ms: 1,
  });
  return evaluateGate({ module, parityDir, since: day, local: buildReport(parityDir, [module]), withReports: [], head: "a".repeat(40) });
}

test("the ledger gate counts outcomes from a CRLF copy of the current port", () => {
  const root = copyPortFiles(PORTS.ledger!.files, "\r\n");
  const rows = ledgerGate(portHash("ledger", root));
  assert.equal(rows.find((r) => r.name === "port-version")?.met, true);
  assert.match(rows.find((r) => r.name === "compared-calls")!.text, /^compared calls: 1 of /);
});

test("the ledger gate excludes outcomes from a changed LF or CRLF port", () => {
  const files = PORTS.ledger!.files;
  for (const eol of ["\n", "\r\n"] as const) {
    const root = copyPortFiles(files, eol);
    const file = path.join(root, files[0]!);
    const bytes = fs.readFileSync(file);
    bytes[0] = 0x21;
    fs.writeFileSync(file, bytes);
    const rows = ledgerGate(portHash("ledger", root));
    const version = rows.find((r) => r.name === "port-version")!;
    assert.equal(version.met, false);
    assert.match(version.text, /: 1 stored records still need replay$/);
    assert.match(rows.find((r) => r.name === "compared-calls")!.text, /^compared calls: 0 of /);
  }
});
