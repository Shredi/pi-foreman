import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { pyPurePath, pyPathFor } from "../pypath.ts";
import { needPython } from "./_parity.ts";

const operands = ["", ".", "./x", "x/", "x/.", "x//y", "missing/../x", "..", "//", "//x", "///x", "/x//./y/", "a\\b", "C:", "C:./x", "c:/x", "D:rel", "./C:rel", "\\x", "\\\\server\\share", "\\\\server\\share\\a\\..", "//?/UNC/server/share", "//?/C:/x/.", "//./C:/", "//?/", "//server", "//server//share/."];

test("Python 3.13 join and PurePath composition agree on both path flavours", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const cases = operands.flatMap((a) => [[a], ...operands.flatMap((b) => [[a, b], [a, b, "leaf/."], [a, b, "/leaf"], [a, b, ""]])]);
  const r = spawnSync(py.executable, ["-X", "utf8", "-E", "-s", "-c", `
import json, sys, posixpath, ntpath
from pathlib import PurePosixPath, PureWindowsPath
cases = json.load(sys.stdin)
print(json.dumps([[(m.join(*c), str(p(*c))) for c in cases] for m,p in [(posixpath,PurePosixPath),(ntpath,PureWindowsPath)]]))
`], { input: JSON.stringify(cases), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const expected: [string, string][][] = JSON.parse(r.stdout);
  for (const [i, platform] of ["linux", "win32"].entries()) for (const [j, [a, ...more]] of cases.entries()) {
    assert.deepEqual([pyPathFor(platform).join(a!, ...more), pyPurePath(platform, a!, ...more)], expected[i]![j], `${platform}: ${JSON.stringify(cases[j])}`);
  }
});
