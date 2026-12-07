// N4 revision 3: a replay refused only for a ctypes load or a multiprocessing start is `skipped` (reason ctypes | multiprocessing), not unfaithful.
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { shadowRecord } from "../parityreplay.ts";
import { cleanup, mk, record, world, writeScript } from "./_shadow-world.ts";
import { needPython } from "./_parity.ts";

after(cleanup);

const CTYPES = "try:\n    import ctypes\n    print('loaded')\nexcept PermissionError:\n    print('refused')\n";
const MP = "import multiprocessing\nif __name__ == '__main__':\n    try:\n        p = multiprocessing.get_context('spawn').Process(target=print)\n        p.start()\n        p.join(20)\n        print('started')\n    except PermissionError:\n        print('refused')\n";

describe("skip reasons of a refused replay", () => {
  for (const [name, body, reason] of [
    ["ctypes", CTYPES, "ctypes"],
    ["multiprocessing", MP, "multiprocessing"],
  ] as const) {
    test(`${name}: outcome skipped, reason ${reason}`, async (t) => {
      if (name === "multiprocessing" && process.platform === "win32") return;
      const py = await needPython(t);
      if (!py) return;
      const w = world();
      writeScript(w, `toy${name}`, body);
      process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR = w.scripts;
      const ref = record(py, w, `toy${name}`, []);
      const line = await shadowRecord({ parityDir: w.pdir, ref, tmpDir: mk("pt-"), python: py as never });
      assert.equal(line.outcome, "skipped", JSON.stringify(line));
      assert.equal(line.reason, reason);
    });
  }
});
