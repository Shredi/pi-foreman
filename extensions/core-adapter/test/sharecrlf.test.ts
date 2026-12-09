// A Windows checkout (core.autocrlf) gives the sources CRLF line ends. `Function.prototype.toString` keeps them, so the anchor snippet is built with CR
// unless the builder normalises it; the shell files are served as read from disk. The served bytes must be the same on every OS: no CR in either.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { mkRig, readShellFile } from "./_shareharness.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const pkg = path.join(import.meta.dirname, "..");
const toCrlf = (s: string): string => s.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");

test("the anchor snippet has no CR when shareanchor.ts is read from a CRLF checkout, and is the same bytes as from an LF one", async () => {
  const tmp = mkTestTmp("pf-crlf-anchor-");
  try {
    const text = fs.readFileSync(path.join(pkg, "shareanchor.ts"), "utf8").replace(/\r\n/g, "\n");
    const lf = path.join(tmp, "lf");
    const crlf = path.join(tmp, "crlf");
    for (const d of [lf, crlf]) {
      fs.mkdirSync(d);
      fs.writeFileSync(path.join(d, "package.json"), '{"type":"module"}');
    }
    fs.writeFileSync(path.join(lf, "shareanchor.ts"), text);
    fs.writeFileSync(path.join(crlf, "shareanchor.ts"), toCrlf(text));
    const a = (await import(pathToFileURL(path.join(lf, "shareanchor.ts")).href)) as { anchorScript: string };
    const b = (await import(pathToFileURL(path.join(crlf, "shareanchor.ts")).href)) as { anchorScript: string };
    assert.equal(b.anchorScript.includes("\r"), false, "no CR in the snippet");
    assert.equal(b.anchorScript, a.anchorScript);
  } finally {
    rmTestTmp(tmp);
  }
});

test("the shell files are served without CR when the share-app files come from a CRLF checkout", async () => {
  const tmp = mkTestTmp("pf-crlf-shell-");
  const appDir = path.join(tmp, "share-app");
  fs.mkdirSync(appDir);
  const names = ["index.html", "app.js", "app.css"];
  for (const n of names) fs.writeFileSync(path.join(appDir, n), toCrlf(fs.readFileSync(path.join(pkg, "share-app", n), "utf8")));
  const rig = await mkRig({ appDir });
  try {
    const { shareId } = await rig.open();
    for (const n of names) {
      const r = await rig.pub("GET", `/s/${shareId}/${n}`);
      assert.equal(r.status, 200, n);
      assert.equal(r.body.includes("\r"), false, `${n}: no CR`);
      assert.equal(r.body, readShellFile(path.join(pkg, "share-app", n)), n);
    }
  } finally {
    rig.close();
    rmTestTmp(tmp);
  }
});
