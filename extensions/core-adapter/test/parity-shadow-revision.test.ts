// N4 revision: bad volatile patterns, test-seam gating, the tmp sweep age, the newest-by-clock skip and the shadow-one self-exit.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import { main } from "../parity-cli.ts";
import { PORTS, loadInjectedPorts, moduleData, testSeamsOn } from "../parity-ports.ts";
import { corpusDir, shadowDir } from "../paritycorpus.ts";
import { scriptOf, shadowRecord } from "../parityreplay.ts";
import { SWEEP_AGE_MS, loadState, recordTime, scanQueue, skipToNewest, sweepTmp } from "../paritywork.ts";
import type { PortMain } from "../paritykit.ts";
import { needPython } from "./_parity.ts";
import { cleanup, mk, record, TOY_ECHO, world, writeScript } from "./_shadow-world.ts";

after(cleanup);

const errorLines = (pdir: string): string[] => {
  try {
    return fs.readFileSync(path.join(pdir, "hook-errors.log"), "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
};

describe("a volatile pattern one side cannot compile", () => {
  test("JavaScript-invalid: moduleData names it", () => {
    const dir = mk("pd-");
    fs.mkdirSync(path.join(dir, "toyecho"));
    fs.writeFileSync(path.join(dir, "toyecho", "parity-volatile.json"), JSON.stringify([{ field: "broken", pattern: "(unclosed", reason: "x" }, { field: "fine", pattern: "\\d+" }]));
    const d = moduleData("toyecho", dir);
    assert.deepEqual(d.badVolatile, ["broken"]);
    assert.deepEqual(d.volatile.map((v) => v.name), ["fine"]);
  });
  for (const [label, pattern] of [
    ["JavaScript-invalid", "(unclosed"],
    ["Python-invalid (valid in JavaScript)", "(?<=a+)b"],
  ] as const) {
    test(`${label}: the record is skipped bad-volatile and the rule is logged once`, async (t) => {
      const py = await needPython(t as never);
      if (!py) return;
      const w = world();
      writeScript(w, "toyecho", TOY_ECHO);
      process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR = w.scripts;
      const data = mk("pd-");
      fs.mkdirSync(path.join(data, "toyecho"));
      fs.writeFileSync(path.join(data, "toyecho", "parity-volatile.json"), JSON.stringify([{ field: `rule-${label.length}`, pattern }]));
      const ref = record(py, w, "toyecho", ["a"]);
      const a = await shadowRecord({ parityDir: w.pdir, ref, tmpDir: mk("pt-"), python: py as never, dataDir: data });
      const b = await shadowRecord({ parityDir: w.pdir, ref, tmpDir: mk("pt-"), python: py as never, dataDir: data });
      for (const l of [a, b]) {
        assert.equal(l.outcome, "skipped", JSON.stringify(l));
        assert.equal(l.reason, "bad-volatile");
      }
      assert.equal(errorLines(w.pdir).filter((l) => /bad-volatile/.test(l)).length, 1, errorLines(w.pdir).join("\n"));
    });
  }
});

describe("test seams load code only under a test run", () => {
  const keep = { c: process.env.NODE_TEST_CONTEXT, t: process.env.PI_FOREMAN_TEST };
  after(() => {
    if (keep.c === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = keep.c;
    if (keep.t === undefined) delete process.env.PI_FOREMAN_TEST;
    else process.env.PI_FOREMAN_TEST = keep.t;
  });
  test("testSeamsOn", () => {
    assert.equal(testSeamsOn({}), false);
    assert.equal(testSeamsOn({ NODE_TEST_CONTEXT: "child-v8" }), true);
    assert.equal(testSeamsOn({ PI_FOREMAN_TEST: "1" }), true);
    assert.equal(testSeamsOn({ PI_FOREMAN_TEST: "0" }), false);
  });
  test("PI_FOREMAN_PARITY_PORTS: ignored in production, imported under the flag", async () => {
    const env = { PI_FOREMAN_PARITY_PORTS: path.join(mk("pp-"), "missing.mjs") };
    await loadInjectedPorts(env); // no flag: nothing is imported, nothing throws
    await assert.rejects(loadInjectedPorts({ ...env, PI_FOREMAN_TEST: "1" }), "with the flag the file is imported (and is missing)");
  });
  test("PI_FOREMAN_PARITY_SCRIPTS_DIR: ignored in production, used under the flag", () => {
    const w = world();
    writeScript(w, "seamtoy", "print(1)\n");
    process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR = w.scripts;
    const root = mk("pr-");
    delete process.env.NODE_TEST_CONTEXT;
    delete process.env.PI_FOREMAN_TEST;
    assert.equal(scriptOf("seamtoy", root), undefined);
    process.env.PI_FOREMAN_TEST = "1";
    assert.equal(scriptOf("seamtoy", root), path.join(w.scripts, "seamtoy.py"));
  });
});

describe("tmp sweep, newest skip, shadow-one limit", () => {
  test("sweepTmp keeps a folder younger than 10 minutes and removes an older one; the own token stays", () => {
    const w = world();
    const root = path.join(shadowDir(w.pdir), "tmp");
    const now = Date.now();
    for (const n of ["old", "fresh", "mine"]) fs.mkdirSync(path.join(root, n), { recursive: true });
    const past = new Date(now - SWEEP_AGE_MS - 60_000);
    fs.utimesSync(path.join(root, "old"), past, past);
    fs.utimesSync(path.join(root, "mine"), past, past);
    sweepTmp(w.pdir, "mine", now);
    assert.deepEqual(fs.readdirSync(root).sort(), ["fresh", "mine"]);
  });
  test("skipToNewest keeps the newest by record clock, not the last in list order", () => {
    const w = world();
    const hexId = (n: number): string => n.toString(16).padStart(64, "0");
    // module order puts module b (older records) last in the list
    const plant = (day: string, module: string, ids: number[], clocks: string[]): void => {
      const dir = path.join(corpusDir(w.pdir), module, day);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "index.jsonl"), ids.map((i) => JSON.stringify({ id: hexId(i), count: 1, new: true })).join("\n") + "\n");
      ids.forEach((i, k) => fs.writeFileSync(path.join(dir, `${hexId(i)}.json`), JSON.stringify({ clock: clocks[k] })));
    };
    plant("20261207", "a", [1, 2], ["2026-12-07T10:00:00.000Z", "2026-12-07T12:00:00.000Z"]);
    plant("20261207", "b", [3, 4], ["2026-12-07T09:00:00.000Z", "2026-12-07T09:30:00.000Z"]);
    const state = loadState(w.pdir);
    const { items, ends } = scanQueue(w.pdir, state);
    assert.equal(items.length, 4);
    const last = items[items.length - 1]!.ref.id;
    const { kept } = skipToNewest(items, ends, state, 3, (it) => recordTime(w.pdir, it.ref));
    assert.equal(kept[0]!.ref.id, hexId(2));
    assert.notEqual(kept[0]!.ref.id, last, "the list's last item is not the newest here");
    assert.equal(state.skipped, 3);
  });
  test("shadow-one ends itself after its own limit when the port run hangs", async (t) => {
    const py = await needPython(t as never);
    if (!py) return;
    const w = world();
    writeScript(w, "toyecho", TOY_ECHO);
    process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR = w.scripts;
    const ref = record(py, w, "toyecho", ["a"]);
    const hang: PortMain = () => new Promise(() => undefined);
    PORTS.toyecho = { load: async () => hang, files: [], ops: ["a"] } as never;
    try {
      let out = "";
      let exited: number | undefined;
      const started = Date.now();
      const code = await main(
        ["shadow-one", "--dir", w.pdir, "--module", ref.module, "--day", ref.day, "--id", ref.id, "--tmp", mk("pt-")],
        (s) => (out += s),
        () => undefined,
        () => ({ agentDir: w.agent, now: new Date(), selfExitMs: 3000, exit: (c) => (exited = c) }),
      );
      assert.equal(code, 0);
      assert.equal(exited, 0, "the child asked to exit");
      assert.ok(Date.now() - started < 20_000);
      const line = JSON.parse(out.trim().split("\n").pop()!);
      assert.equal(line.outcome, "skipped");
      assert.equal(line.reason, "timeout");
    } finally {
      delete PORTS.toyecho;
    }
  });
});
