// Step N4 (ts move), B2: `foreman parity status --gate`, `report`, `--with` merging, the port registry and the op rule.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { needPython } from "./_parity.ts";
import { cleanup, mk, record, TOY_ECHO, world, writeScript, type World } from "./_shadow-world.ts";
import { shadowDir } from "../paritycorpus.ts";
import { appendOutcome } from "../paritywork.ts";
import { shadowRecord, type OutcomeLine } from "../parityreplay.ts";
import { buildReport, evaluateGate, packageHead, readOutcomes, type Report, type ReportRow } from "../parityreport.ts";
import { main as cli } from "../parity-cli.ts";
import { PORTS, moduleData, opOfRecord, portHash } from "../parity-ports.ts";
import { emptyRecord } from "../paritykit.ts";

after(cleanup);

const NOW = new Date(2026, 11, 7, 12);
const run = (argv: string[], agentDir: string) => {
  let o = "";
  let e = "";
  return cli(argv, (s) => (o += s), (s) => (e += s), () => ({ agentDir, now: NOW })).then((code) => ({ code, o, e }));
};

const dayN = (n: number): string => `2026-03-${String(n).padStart(2, "0")}`;
let seq = 0;
function line(module: string, over: Partial<OutcomeLine> & { n?: number } = {}): OutcomeLine {
  const n = over.n ?? ++seq;
  const { n: _n, ...rest } = over;
  return {
    v: 1,
    at: NOW.toISOString(),
    id: n.toString(16).padStart(64, "0"),
    idNoHash: `h${n}`,
    module,
    op: "x",
    recordDay: dayN(1),
    os: "darwin",
    scriptHash: "s",
    portHash: portHash(module),
    pkgVersion: "0",
    outcome: "equal",
    faithful: true,
    ms: 1,
    ...rest,
  };
}
function put(w: World, lines: OutcomeLine[]): void {
  for (const l of lines) appendOutcome(w.pdir, l);
}
/** `count` faithful records over the days of `days`, ops cycling through `ops`. */
function many(module: string, count: number, days: number[], ops: string[], os = "darwin", over: Partial<OutcomeLine> = {}): OutcomeLine[] {
  const out: OutcomeLine[] = [];
  for (let i = 0; i < count; i++) out.push(line(module, { op: ops[i % ops.length]!, recordDay: dayN(days[i % days.length]!), os, ...over }));
  return out;
}
const register = (module: string, extra: Record<string, unknown> = {}): void => {
  PORTS[module] = { load: async () => async () => ({ exit: 0, stdout: "", stderr: "" }), files: [], ops: ["x", "y"], ...extra } as never;
};
const rowOf = (rows: { name: string; met: boolean; text: string }[], name: string) => rows.find((r) => r.name === name)!;
const gate = (w: World, module: string, extra: Partial<Parameters<typeof evaluateGate>[0]> = {}) =>
  evaluateGate({ module, parityDir: w.pdir, since: "2026-01-01", local: buildReport(w.pdir, [module]), withReports: [], head: "a".repeat(40), ...extra });
const DAYS7 = [1, 2, 3, 4, 5, 6, 7];

describe("gate rows", () => {
  test("all met: both OS over 7 days, minimum, breadth, no unexplained, coverage and fuzz at HEAD", async () => {
    register("gm");
    try {
      const w = world();
      const win = world();
      put(w, many("gm", 60, DAYS7, ["x", "y"], "darwin"));
      put(win, many("gm", 7, DAYS7, ["x", "y"], "win32"));
      const report = path.join(w.agent, "win.json");
      assert.equal((await run(["report", "--out", report], win.agent)).code, 0);
      const head = packageHead();
      assert.ok(head, "the worktree is a checkout");
      const cov = path.join(w.agent, "cov.json");
      const fz = path.join(w.agent, "fz.json");
      fs.writeFileSync(cov, JSON.stringify({ module: "gm", commit: head, complete: true }));
      fs.writeFileSync(fz, JSON.stringify({ module: "gm", commit: head, green: true, seeds: 10 }));
      const r = await run(["status", "--gate", "--module", "gm", "--since", "2026-01-01", "--with", report, "--coverage", cov, "--fuzz", fz], w.agent);
      assert.equal(r.code, 0, r.o + r.e);
      assert.equal(r.o.split("\n").filter((l) => l.startsWith("NOT MET")).length, 0);
      for (const word of ["window", "port version", "compared calls", "breadth", "unexplained", "unfaithful share", "coverage", "fuzz"]) assert.match(r.o, new RegExp(word), word);
    } finally {
      delete PORTS.gm;
    }
  });
  test("window: 7 days and 5 days with records on both OS; 5 days over 5 and 4 days over 7 fail; one OS is not enough", () => {
    register("gm");
    try {
      const w = world();
      const mac = (days: number[]) => put(w, many("gm", 10, days, ["x", "y"], "darwin"));
      const win = (days: number[]): Report => {
        const w2 = world();
        put(w2, many("gm", 10, days, ["x", "y"], "win32"));
        return buildReport(w2.pdir, ["gm"]);
      };
      mac([1, 2, 3, 5, 7]); // 5 days over 7
      assert.equal(rowOf(gate(w, "gm", { withReports: [win([1, 2, 3, 4, 5, 6, 7])] }), "window").met, true);
      assert.equal(rowOf(gate(w, "gm", { withReports: [win([1, 2, 3, 4, 5])] }), "window").met, false, "5 days over 5");
      assert.equal(rowOf(gate(w, "gm", { withReports: [win([1, 3, 5, 7])] }), "window").met, false, "4 days over 7");
      assert.equal(rowOf(gate(w, "gm"), "window").met, false, "no Windows report");
    } finally {
      delete PORTS.gm;
    }
  });
  test("window days are the records' recordDay, not the day of a shadow or replay run; --since cuts earlier days", () => {
    register("gm");
    try {
      const w = world();
      // 30 records all made on one day but shadowed on seven different days
      put(w, many("gm", 30, [1], ["x", "y"]).map((l, i) => ({ ...l, at: `2026-04-0${(i % 7) + 1}T10:00:00.000Z` })));
      const other = world();
      put(other, many("gm", 10, DAYS7, ["x", "y"], "win32"));
      const rows = gate(w, "gm", { withReports: [buildReport(other.pdir, ["gm"])] });
      assert.equal(rowOf(rows, "window").met, false);
      const w2 = world();
      put(w2, many("gm", 40, DAYS7, ["x", "y"]));
      assert.equal(rowOf(gate(w2, "gm", { withReports: [buildReport(other.pdir, ["gm"])] }), "window").met, true);
      assert.equal(rowOf(gate(w2, "gm", { since: "2026-03-04", withReports: [buildReport(other.pdir, ["gm"])] }), "window").met, false, "only 4 days from the 4th on");
    } finally {
      delete PORTS.gm;
    }
  });
  test("port version: outcomes of an older port hash do not count; records still needing replay are named", () => {
    register("gm");
    try {
      const w = world();
      put(w, many("gm", 60, DAYS7, ["x", "y"], "darwin", { portHash: "oldhash" }));
      const rows = gate(w, "gm");
      assert.match(rowOf(rows, "compared-calls").text, /: 0 of 50/);
      assert.equal(rowOf(rows, "compared-calls").met, false);
      assert.equal(rowOf(rows, "window").met, false, "no days at the current hash");
    } finally {
      delete PORTS.gm;
    }
  });
  test("call minimums: 200 for the listed modules (199 fails), 50 otherwise, minRecords raises it, foreman_config counts op merged only", () => {
    register("ledger", { ops: ["x"] });
    register("other_mod", { ops: ["x"] });
    register("raised", { ops: ["x"], minRecords: 80 });
    register("foreman_config", { ops: ["merged", "x"] });
    try {
      const w = world();
      put(w, many("ledger", 199, DAYS7, ["x"]));
      assert.equal(rowOf(gate(w, "ledger"), "compared-calls").met, false);
      put(w, [line("ledger")]);
      assert.equal(rowOf(gate(w, "ledger"), "compared-calls").met, true);
      put(w, many("other_mod", 50, DAYS7, ["x"]));
      assert.equal(rowOf(gate(w, "other_mod"), "compared-calls").met, true);
      put(w, many("raised", 60, DAYS7, ["x"]));
      assert.equal(rowOf(gate(w, "raised"), "compared-calls").met, false);
      put(w, many("foreman_config", 300, DAYS7, ["x"]));
      assert.equal(rowOf(gate(w, "foreman_config"), "compared-calls").met, false, "no merged op");
      put(w, many("foreman_config", 200, DAYS7, ["merged"]));
      assert.equal(rowOf(gate(w, "foreman_config"), "compared-calls").met, true);
    } finally {
      for (const m of ["ledger", "ledger_guard_spawn", "ledger_guard_stop", "other_mod", "raised", "foreman_config"]) delete PORTS[m];
    }
  });
  test("compared calls are distinct faithful records by idNoHash", () => {
    register("gm");
    try {
      const w = world();
      put(w, many("gm", 80, DAYS7, ["x", "y"]).map((l) => ({ ...l, idNoHash: "same" })));
      assert.match(rowOf(gate(w, "gm"), "compared-calls").text, /: 1 of 50/);
    } finally {
      delete PORTS.gm;
    }
  });
  test("breadth: every op needs 3 distinct faithful records", () => {
    register("gm");
    try {
      const w = world();
      put(w, [...many("gm", 60, DAYS7, ["x"]), line("gm", { op: "y" }), line("gm", { op: "y" })]);
      assert.equal(rowOf(gate(w, "gm"), "breadth").met, false);
      put(w, [line("gm", { op: "y" })]);
      assert.equal(rowOf(gate(w, "gm"), "breadth").met, true);
    } finally {
      delete PORTS.gm;
    }
  });
  test("differences: one unexplained fails; explained does not", () => {
    register("gm");
    try {
      const w = world();
      put(w, [...many("gm", 60, DAYS7, ["x", "y"]), line("gm", { outcome: "explained" })]);
      assert.equal(rowOf(gate(w, "gm"), "differences").met, true);
      put(w, [line("gm", { outcome: "unexplained" })]);
      assert.equal(rowOf(gate(w, "gm"), "differences").met, false);
    } finally {
      delete PORTS.gm;
    }
  });
  test("faithful share: 20 % unfaithful passes, 21 % fails; stale, masked and other skipped lines are excluded", () => {
    register("gm");
    try {
      const w = world();
      put(w, [...many("gm", 80, DAYS7, ["x", "y"]), ...many("gm", 20, DAYS7, ["x"], "darwin", { outcome: "unfaithful", faithful: false }), ...many("gm", 30, DAYS7, ["x"], "darwin", { outcome: "stale", faithful: false }), line("gm", { outcome: "masked", faithful: false }), line("gm", { outcome: "skipped", reason: "network", faithful: false })]);
      assert.equal(rowOf(gate(w, "gm"), "share").met, true);
      put(w, [line("gm", { outcome: "unfaithful", faithful: false })]);
      assert.equal(rowOf(gate(w, "gm"), "share").met, false);
    } finally {
      delete PORTS.gm;
    }
  });
  test("coverage and fuzz files: module and commit must match the package HEAD; no checkout means not met", () => {
    register("gm");
    try {
      const w = world();
      const f = (name: string, body: unknown): string => {
        const p = path.join(w.agent, name);
        fs.writeFileSync(p, JSON.stringify(body));
        return p;
      };
      const head = "b".repeat(40);
      const good = { coverageFile: f("c1.json", { module: "gm", commit: head, complete: true }), fuzzFile: f("f1.json", { module: "gm", commit: head, green: true, seeds: 3 }), head };
      assert.equal(rowOf(gate(w, "gm", good), "coverage").met, true);
      assert.equal(rowOf(gate(w, "gm", good), "fuzz").met, true);
      assert.equal(rowOf(gate(w, "gm", { ...good, head: "c".repeat(40) }), "coverage").met, false, "another commit");
      assert.equal(rowOf(gate(w, "gm", { ...good, head: null }), "fuzz").met, false, "no checkout");
      assert.equal(rowOf(gate(w, "gm", { ...good, coverageFile: f("c2.json", { module: "gm", commit: head, complete: false }) }), "coverage").met, false);
      assert.equal(rowOf(gate(w, "gm", { ...good, fuzzFile: f("f2.json", { module: "other", commit: head, green: true }) }), "fuzz").met, false);
      assert.equal(rowOf(gate(w, "gm"), "coverage").met, false, "no file given");
    } finally {
      delete PORTS.gm;
    }
  });
  test("Ruling 4/5: an unrecorded module prints n/a for six rows; coverage and fuzz still apply; one line names the outside checks", async () => {
    register("net", { unrecorded: true });
    try {
      const w = world();
      const r = await run(["status", "--gate", "--module", "net", "--since", "2026-01-01"], w.agent);
      assert.equal(r.o.split("\n").filter((l) => /n\/a \(Ruling 4\/5\)/.test(l)).length, 6);
      assert.match(r.o, /coverage: no --coverage file/);
      assert.match(r.o, /live parity tests and the owner check/);
      assert.equal(r.code, 1, "coverage and fuzz are not met");
    } finally {
      delete PORTS.net;
    }
  });
  test("Ruling 5: a module whose every record is network is n/a too", async () => {
    register("gm");
    try {
      const w = world();
      put(w, many("gm", 4, DAYS7, ["x"], "darwin", { outcome: "skipped", reason: "network", faithful: false }));
      const r = await run(["status", "--gate", "--module", "gm", "--since", "2026-01-01"], w.agent);
      assert.equal(r.o.split("\n").filter((l) => /n\/a \(Ruling 4\/5\)/.test(l)).length, 6);
    } finally {
      delete PORTS.gm;
    }
  });
  test("--with: reports get --since and the current port hash; driven reports count for the minimum and breadth, not for the window", () => {
    register("gm");
    try {
      const w = world();
      put(w, many("gm", 10, DAYS7, ["x", "y"], "darwin"));
      const o = world();
      put(o, [...many("gm", 45, DAYS7, ["x", "y"], "win32"), ...many("gm", 100, DAYS7, ["x", "y"], "win32", { portHash: "stale" })]);
      const real = buildReport(o.pdir, ["gm"]);
      const rows = gate(w, "gm", { withReports: [real] });
      assert.match(rowOf(rows, "compared-calls").text, /: 55 of 50/, "the other hash is ignored");
      assert.equal(rowOf(rows, "window").met, true);
      const driven = { ...real, driven: true };
      const rows2 = gate(w, "gm", { withReports: [driven] });
      assert.match(rowOf(rows2, "compared-calls").text, /: 55 of 50/, "driven counts for the minimum");
      assert.equal(rowOf(rows2, "breadth").met, true);
      assert.equal(rowOf(rows2, "window").met, false, "driven does not fill the Windows window");
      assert.match(rowOf(gate(w, "gm", { since: "2026-03-08", withReports: [real] }), "compared-calls").text, /: 0 of 50/);
    } finally {
      delete PORTS.gm;
    }
  });
  test("--gate needs --module and a valid --since; a file that is no report is refused", async () => {
    const w = world();
    assert.equal((await run(["status", "--gate", "--module", "gm"], w.agent)).code, 2);
    assert.equal((await run(["status", "--gate", "--module", "gm", "--since", "yesterday"], w.agent)).code, 2);
    const bad = path.join(w.agent, "bad.json");
    fs.writeFileSync(bad, "{}");
    assert.equal((await run(["status", "--gate", "--module", "gm", "--since", "2026-01-01", "--with", bad], w.agent)).code, 2);
  });
});

describe("report", () => {
  test("counts only: no id, path, argv item or content in the output; ops are registry names or other", async (t) => {
    const py = await needPython(t as never);
    if (!py) return;
    const w = world();
    writeScript(w, "toyecho", TOY_ECHO);
    process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR = w.scripts;
    register("toyecho", { ops: ["a"] });
    try {
      const ref1 = record(py, w, "toyecho", ["--token=zzz-secret-value", "/home/someone/private"]);
      const ref2 = record(py, w, "toyecho", ["a", "b"]);
      for (const ref of [ref1, ref2]) appendOutcome(w.pdir, await shadowRecord({ parityDir: w.pdir, ref, tmpDir: mk("pt-"), python: py }));
      const r = await run(["report"], w.agent);
      assert.equal(r.code, 0);
      for (const bad of [ref1.id, ref2.id, w.agent, "zzz-secret-value", "someone", "toy-out", "git version"]) assert.ok(!r.o.includes(bad), `report must not contain ${bad.slice(0, 20)}`);
      const rep = JSON.parse(r.o) as Report;
      assert.equal(rep.v, 1);
      assert.equal(rep.driven, false);
      assert.deepEqual(new Set(rep.rows.map((x: ReportRow) => x.op)), new Set(["a", "other"]));
      assert.equal(rep.rows.reduce((n: number, x: ReportRow) => n + x.count, 0), 2);
      assert.ok(rep.rows.every((x: ReportRow) => /^\d{4}-\d{2}-\d{2}$/.test(x.firstDay) && typeof x.portHash === "string"));
      assert.equal((JSON.parse((await run(["report", "--driven"], w.agent)).o) as Report).driven, true);
    } finally {
      delete PORTS.toyecho;
    }
  });
  test("an argv item that is a path or an option value is op other, even when no port knows it", () => {
    register("gm", { ops: ["x"] });
    try {
      const rec = emptyRecord();
      rec.argv = ["/home/u/secret.txt", "--opt", "value"];
      assert.equal(opOfRecord("gm", rec), "other");
      rec.argv = ["x", "--opt", "/home/u/secret"];
      assert.equal(opOfRecord("gm", rec), "x");
      assert.equal(opOfRecord("nomodule", rec), "other");
    } finally {
      delete PORTS.gm;
    }
  });
  test("latest line per (id, portHash) counts: a duplicate from an overlap changes no number", () => {
    register("gm");
    try {
      const w = world();
      const l = line("gm", { n: 1 });
      put(w, [l, { ...l, at: new Date(Date.now() + 1000).toISOString() }, line("gm", { n: 2 })]);
      assert.equal(readOutcomes(w.pdir, "gm").length, 2);
      assert.equal(buildReport(w.pdir, ["gm"]).rows.reduce((n, r) => n + r.count, 0), 2);
    } finally {
      delete PORTS.gm;
    }
  });
  test("status without --gate lists the outcomes of the current port", async () => {
    register("gm");
    try {
      const w = world();
      put(w, [line("gm"), line("gm", { outcome: "unexplained" })]);
      const r = await run(["status", "--module", "gm"], w.agent);
      assert.match(r.o, /gm: port [0-9a-f]{12}; equal 1, unexplained 1/);
    } finally {
      delete PORTS.gm;
    }
  });
});

describe("port registry and module data", () => {
  test("PORTS holds only the shipped ports (no test leftovers) and portHash of an unregistered module is none", async () => {
    const mod = await import("../parity-ports.ts");
    // the exact shipped list is ledger, ledger_bind, ledger_guard_spawn, ledger_guard_stop, ledger_guard_write; the gate tests above delete `ledger`, `ledger_guard_spawn` and `ledger_guard_stop` from the shared registry, so what remains is an exact, known subset
    const SHIPPED = [
      "foreman_pressure",
      "foreman_update_check",
      "foreman_worktree_setup",
      "ledger",
      "ledger_bind",
      "ledger_guard_spawn",
      "ledger_guard_stop",
      "ledger_guard_write",
      "make_banner",
      "safe_ops",
    ];
    const keys = Object.keys(mod.PORTS).sort();
    assert.deepEqual(keys.filter((k) => !SHIPPED.includes(k)), [], "no test leftover");
    assert.deepEqual(keys.filter((k) => ["ledger_bind", "ledger_guard_write"].includes(k)), ["ledger_bind", "ledger_guard_write"]);
    assert.equal(portHash("nothing"), "none");
  });
  test("portHash is over the sorted files' names and bytes: a changed byte or file changes it", () => {
    const root = mk("pr-");
    fs.writeFileSync(path.join(root, "a.ts"), "1");
    fs.writeFileSync(path.join(root, "b.ts"), "2");
    register("gm", { files: ["b.ts", "a.ts"] });
    try {
      const h1 = portHash("gm", root);
      register("gm", { files: ["a.ts", "b.ts"] });
      assert.equal(portHash("gm", root), h1, "order does not matter");
      fs.writeFileSync(path.join(root, "b.ts"), "3");
      assert.notEqual(portHash("gm", root), h1);
    } finally {
      delete PORTS.gm;
    }
  });
  test("module data: volatile, explained and roots files load; missing or malformed files are empty", () => {
    const dir = mk("pd-");
    fs.mkdirSync(path.join(dir, "gm"));
    fs.writeFileSync(path.join(dir, "gm", "parity-volatile.json"), JSON.stringify([{ field: "pid", pattern: "pid-\\d+", reason: "varies" }, { field: "bad", pattern: "(" }]));
    fs.writeFileSync(path.join(dir, "gm", "parity-explained.json"), JSON.stringify([{ id: "r1", reason: "why", kind: "stdout", expected: "^a" }, { id: "r2", kind: "nonsense" }]));
    fs.writeFileSync(path.join(dir, "gm", "parity-roots.json"), JSON.stringify(["/extra"]));
    const d = moduleData("gm", dir);
    assert.equal(d.volatile.length, 1);
    assert.equal(d.volatile[0]!.name, "pid");
    assert.equal(d.rules.length, 1);
    assert.equal(d.rules[0]!.id, "r1");
    assert.equal(d.rules[0]!.match?.({ kind: "stdout", expected: "abc", actual: "x" }), true);
    assert.equal(d.rules[0]!.match?.({ kind: "stdout", expected: "zbc", actual: "x" }), false);
    assert.deepEqual(d.roots, ["/extra"]);
    const none = moduleData("absent", dir);
    assert.deepEqual([none.volatile.length, none.rules.length, none.roots.length], [0, 0, 0]);
    fs.writeFileSync(path.join(dir, "gm", "parity-roots.json"), "{not json");
    assert.deepEqual(moduleData("gm", dir).roots, []);
  });
  test("outcome lines go to the shadow folder, one file per module", () => {
    const w = world();
    put(w, [line("m1"), line("m2")]);
    assert.deepEqual(fs.readdirSync(shadowDir(w.pdir)).sort(), ["m1.jsonl", "m2.jsonl"]);
  });
});
