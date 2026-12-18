import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { buildSvg, main } from "../make-banner.ts";
import { createFileRoot, guardedIo } from "../paritykit.ts";
import { pyRepr } from "../pytext.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const REPO = path.resolve(import.meta.dirname, "../../..");
const eol = process.platform === "win32" ? "\r\n" : "\n";

function fixture(t: TestContext) {
  const root = fs.realpathSync.native(mkTestTmp("pf-banner-twins-"));
  t.after(() => rmTestTmp(root));
  const io = guardedIo(root, { packageRoot: root });
  return { root, io };
}

test("test_banner_current: buildSvg matches repo banner.svg and has LF endings", () => {
  const svg = buildSvg();
  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1100 300"'));
  assert.ok(svg.endsWith("</svg>\n"));
  assert.equal(svg.includes("\r"), false);
  for (const token of ["pi-", "foreman", "explorer", "builder", "reviewer", "LEDGER"]) {
    assert.ok(svg.includes(token), `missing ${token}`);
  }
  assert.deepEqual(fs.readFileSync(path.join(REPO, "banner.svg")), Buffer.from(svg, "utf8"));
});

test("generate writes UTF-8 LF banner.svg and prints wrote path", async (t) => {
  const { root, io } = fixture(t);
  const res = await main([], io);
  const banner = path.join(root, "banner.svg");
  assert.deepEqual(res, { exit: 0, stdout: `wrote ${banner}${eol}`, stderr: "" });
  assert.deepEqual(fs.readFileSync(banner), Buffer.from(buildSvg(), "utf8"));
});

test("--check passes when current", async (t) => {
  const { io } = fixture(t);
  assert.equal((await main([], io)).exit, 0);
  assert.deepEqual(await main(["--check"], io), { exit: 0, stdout: "", stderr: "" });
});

test("--check fails when missing", async (t) => {
  const { io } = fixture(t);
  assert.deepEqual(await main(["--check"], io), {
    exit: 1,
    stdout: "",
    stderr: `banner.svg is stale; run: python scripts/make_banner.py${eol}`,
  });
});

test("--check fails when stale or CRLF", async (t) => {
  const { io } = fixture(t);
  io.fs.writeFile("banner.svg", "<svg>stale</svg>\n");
  assert.deepEqual(await main(["--check"], io), {
    exit: 1,
    stdout: "",
    stderr: `banner.svg is stale; run: python scripts/make_banner.py${eol}`,
  });
  io.fs.writeFile("banner.svg", buildSvg().replace(/\n/g, "\r\n"));
  assert.deepEqual(await main(["--check"], io), {
    exit: 1,
    stdout: "",
    stderr: `banner.svg is stale; run: python scripts/make_banner.py${eol}`,
  });
});

test("default packageRoot checks real repo banner.svg when omitted", async (t) => {
  const { io } = fixture(t);
  const res = await main(["--check"], { ...io, packageRoot: undefined, fs: createFileRoot(REPO, { cwd: REPO }) });
  assert.deepEqual(res, { exit: 0, stdout: "", stderr: "" });
});

for (const argv of [[], ["--check"]]) {
  test(`directory at banner.svg produces a Python open error (${argv[0] ?? "generate"})`, async (t) => {
    const { io } = fixture(t);
    io.fs.mkdir("banner.svg");
    const error = process.platform === "win32"
      ? "PermissionError: [Errno 13] Permission denied"
      : "IsADirectoryError: [Errno 21] Is a directory";
    assert.deepEqual(await main(argv, io), {
      exit: 1, stdout: "", stderr: `${error}: ${pyRepr(io.fs.resolve("banner.svg"))}${eol}`,
    });
  });
}
