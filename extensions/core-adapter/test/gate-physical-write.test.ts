import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { getShellConfig } from "@earendil-works/pi-coding-agent";
import { shellWriteTargets } from "../defaults.ts";
import { lineFloors } from "../floors.ts";
import { gateEvaluate } from "../gate.ts";
import * as pathrules from "../pathrules.ts";
import { SELF_RULING_REASON, selfRulingRefusal } from "../ruling.ts";
import { parseShell } from "../shellast.ts";
import { trackedTmp } from "./_tmpbase.ts";

function rig() {
  const base = fs.realpathSync.native(trackedTmp("pf-physical-write-"));
  const wt = path.join(base, "wt");
  const outside = path.join(base, "outside");
  const scratch = path.join(base, "scratch");
  const install = path.join(base, "install");
  const handoff = path.join(base, "handoff");
  const link = (at: string, name: string, target: string): void => {
    fs.mkdirSync(target, { recursive: true });
    fs.symlinkSync(target, path.join(at, name), process.platform === "win32" ? "junction" : "dir");
  };
  fs.mkdirSync(wt);
  fs.mkdirSync(scratch);
  link(wt, "out", path.join(outside, "deep"));
  link(wt, "in", path.join(wt, "inner", "deep"));
  link(wt, "policy", path.join(wt, ".workflow", "deep"));
  link(wt, "settings", path.join(wt, ".pi", "deep"));
  link(wt, "gitdir", path.join(wt, ".git", "deep"));
  link(wt, "installed", path.join(install, "deep"));
  link(wt, "hand", path.join(handoff, "deep"));
  link(scratch, "back", path.join(wt, "inner", "deep"));
  link(scratch, "out", path.join(outside, "deep"));
  link(wt, "schema", path.join(install, "deep"));
  link(wt, "scratch-link", path.join(scratch, "deep"));
  const floorEnv = { cwd: wt, platform: process.platform, writeRoots: [wt, scratch], scratch: [scratch], pkgRoot: install };
  const gate = (command: string, role = "foreman", cwd = wt) => {
    const child = role !== "foreman";
    return gateEvaluate("bash", { command }, cwd, {
      env: () => ({ ...floorEnv, cwd, child }),
      roots: () => ({ worktree: wt, scratch: [scratch], tmp: [], owned: [], install: [install], roundFlow: [], handoffs: [], ownHandoff: handoff, child, role, roundReadOnly: role === "reviewer", tmpAccess: false }),
    }).result;
  };
  const parse = (line: string, cwd = wt) => parseShell(line, { cwd, platform: process.platform });
  return { base, wt, outside, scratch, install, handoff, floorEnv, gate, parse };
}

test("1: physicalTarget walks inward and outward links from a known cwd", () => {
  const { wt, outside } = rig();
  const physical = (cwd: string | null, word: string) => pathrules.physicalTarget(process.platform, cwd, word);
  assert.equal(physical(wt, "in/../new/leaf"), path.join(wt, "inner", "new", "leaf"));
  assert.equal(physical(wt, "out/../new"), path.join(outside, "new"));
  assert.equal(physical(path.join(wt, "out"), "../new"), path.join(outside, "new"));
  assert.equal(physical(wt, "out/../missing/../leaf"), null);
  assert.equal(physical(path.join(wt, "missing"), "../leaf"), null);
  assert.equal(physical(null, "out/../new"), null);
  assert.equal(physical(wt, "out/new"), null);
});

test("1: physicalTarget understands Windows drive, drive-less and UNC words", () => {
  const paths = new Map([
    ["C:\\wt", "C:\\wt"], ["C:\\", "C:\\"], ["C:\\wt\\out", "D:\\outside\\deep"],
    ["\\\\host\\share\\", "\\\\host\\share\\"], ["\\\\host\\share\\out", "\\\\host\\share\\deep\\inner"],
  ]);
  const physical = (cwd: string | null, word: string) => pathrules.physicalTarget("win32", cwd, word, (p) => paths.get(p) ?? null);
  assert.equal(physical("C:/wt", "out\\../f"), "D:\\outside\\f");
  assert.equal(physical("C:/wt", "/wt/out/../f"), "D:\\outside\\f");
  assert.equal(physical(null, "C:/wt/out/../f"), "D:\\outside\\f");
  assert.equal(physical(null, "//host/share/out/../f"), "\\\\host\\share\\deep\\f");
  assert.equal(physical("C:/wt", "C:out/../f"), null);
  assert.equal(physical(null, "/wt/out/../f"), null);
});

test("2: shellWriteTargets appends records and preserves their segment, tags and redirect mark", () => {
  const { wt, outside, parse } = rig();
  const segs = parse("cat input > out/../f; npm --prefix out/../pkg test; touch g");
  const rows = shellWriteTargets(segs, process.platform);
  assert.deepEqual(rows.map((r) => r.path), [path.join(wt, "f"), path.join(wt, "pkg"), path.join(wt, "g"), path.join(outside, "f"), path.join(outside, "pkg")]);
  assert.deepEqual(rows[3], { ...rows[0], path: path.join(outside, "f") });
  assert.deepEqual(rows[4], { ...rows[1], path: path.join(outside, "pkg") });
  assert.equal(rows[3].seg, segs[0]);
  assert.equal(rows[3].redirect, true);
  assert.equal(rows[4].redirect, false);
  assert.equal(rows[3].named, true);
  assert.equal(rows[4].named, false);
});

test("2: physical records reach self-modification, read-only, install and own-ruling guards", async (t: TestContext) => {
  const { gate, scratch, wt, handoff } = rig();
  await t.test("self-modification", () => assert.equal(gate("dd if=input of=settings/../settings.json", "builder")?.rule, "selfmod-project-settings"));
  await t.test("read-only role", () => assert.equal(gate("echo x | tee back/../f", "reviewer", scratch)?.rule, "child-readonly-write"));
  await t.test("install root", () => assert.equal(gate("cat input > installed/../f")?.rule, "install-root-write"));
  await t.test("child handoff ruling", () => assert.equal(selfRulingRefusal("bash", { command: "echo x > hand/../ruling.md" }, wt, [handoff]), SELF_RULING_REASON));
});

test("3: both shell spellings count for policy and config floors, not the file tool", async (t) => {
  const { gate, wt, floorEnv } = rig();
  await t.test("policy in main and child", () => {
    for (const role of ["foreman", "builder"]) {
      for (const line of ["echo x > policy/../permissions.json", "cp a policy/../permissions.json"]) {
        assert.equal(gate(line, role)?.rule, "floor-policy-file", `${role}: ${line}`);
      }
    }
  });
  await t.test("editable schema exemption requires both paths", () => {
    assert.equal(gate(`echo '{"gate":{}}' > schema/../foreman.schema.json`)?.rule, "floor-config-keys");
    assert.notEqual(gate(`echo '{"gate":{}}' > scratch-link/../foreman.schema.json`)?.rule, "floor-config-keys");
  });
  const p = "../scratch/out/../foreman.json";
  for (const [label, line, expected] of [
    ["own temp exemption requires both paths", `echo '{"gate":{}}' > '${p}'`, "floor-config-keys"],
    ["unparsed config word requires both paths for the exemption", `echo '${p}' gate.mode 'unterminated`, "floor-config-keys"],
    ["unparsed policy word checks the physical path", "echo policy/../permissions.json 'unterminated", "floor-policy-file"],
  ]) await t.test(label, () => assert.equal(lineFloors(line, parseShell(line, { cwd: wt }), floorEnv)?.rule, expected));
  await t.test("file tool keeps its lexical target", () => {
    const result = gateEvaluate("write", { path: "policy/../permissions.json", content: "x" }, wt, { env: () => floorEnv }).result;
    assert.notEqual(result?.rule, "floor-policy-file");
  });
});

test("3: a newly seen policy word cannot replace an existing owner ask with a judge hit", () => {
  const { floorEnv, parse } = rig();
  const old = "for f in plain; do sed -n 'w .workflow/permissions.json' input; done";
  const extra = old.replace("plain", "policy/../permissions.json");
  assert.equal(lineFloors(old, parse(old), floorEnv)?.kind, "ask");
  assert.equal(lineFloors(extra, parse(extra), floorEnv)?.kind, "ask");
});

test("4: delete, recursive overwrite and rsync floors see the outside spelling", async (t) => {
  const { gate } = rig();
  for (const [command, rule] of [
    ["rm -r out/../f", "floor-delete-outside"],
    ["cp -r a out/../f", "floor-overwrite-outside"],
    ["rsync --delete a out/../f", "floor-overwrite-outside"],
  ]) await t.test(command, () => assert.equal(gate(command)?.rule, rule));
});

test("4: literal PowerShell delete is judge-first for the outside spelling", () => {
  const { wt, floorEnv } = rig();
  const line = "Remove-Item -Recurse -LiteralPath 'out/../f'";
  const segs = [{ program: "powershell", argv: [], redirects: [], heredoc: false, cwd: wt, wrappers: [], opaque: "foreign_shell" as const }];
  assert.equal(lineFloors(line, segs, floorEnv)?.rule, "danger-delete-unknown-target");
});

test("4: PowerShell's literal delete floor keeps a quoted operand together for the physical spelling", () => {
  const { wt, outside, floorEnv } = rig();
  fs.symlinkSync(path.join(outside, "deep"), path.join(wt, "out link"), process.platform === "win32" ? "junction" : "dir");
  const segs = [{ program: "powershell", argv: [], redirects: [], heredoc: false, cwd: wt, wrappers: [], opaque: "foreign_shell" as const }];
  const floor = (line: string) => lineFloors(line, segs, floorEnv)?.rule;
  assert.equal(floor("Remove-Item -Recurse -LiteralPath 'plain file'"), undefined);
  assert.equal(floor("Remove-Item -Recurse -LiteralPath 'out link/../f'"), "danger-delete-unknown-target");
});

test("3: PowerShell physical policy and config targets follow the text floor and both exemptions", async (t) => {
  const { wt, outside, scratch, install, floorEnv } = rig();
  const link = (at: string, name: string, dir: string): void => {
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(dir, path.join(at, name), process.platform === "win32" ? "junction" : "dir");
  };
  link(wt, "policy link", path.join(wt, ".workflow", "deep"));
  link(scratch, "outside link", path.join(outside, "deep"));
  link(wt, "schema link", path.join(install, "deep"));
  link(scratch, "own-link", path.join(scratch, "deep"));
  link(wt, "schema-ok", path.join(wt, "inner", "deep"));
  link(wt, "secret link", path.join(outside, ".ssh", "deep"));
  const evaluate = (command: string, child: boolean) => gateEvaluate("powershell", { command }, wt, {
    env: () => ({ ...floorEnv, child }),
    roots: () => ({ worktree: wt, scratch: [scratch], tmp: [], owned: [], install: [], roundFlow: [], handoffs: [], child, role: child ? "builder" : "foreman", tmpAccess: false }),
  });
  const block = (command: string, child: boolean, rule: string): void => {
    const hit = evaluate(command, child).result;
    assert.equal(hit?.rule, rule, command);
    assert.ok(hit && "block" in hit && hit.block, command);
  };
  for (const child of [false, true]) {
    const role = child ? "child" : "main";
    for (const p of [".workflow/permissions.json", "policy/../permissions.json", "policy link/../permissions.json"]) {
      for (const verb of ["Set-Content -Value x", "Get-Content"]) await t.test(`${role}: ${verb} ${p}`, () => block(`${verb} -Path '${p}'`, child, "floor-policy-file"));
    }
    for (const p of ["foreman.json", "../scratch/out/../foreman.json", "../scratch/outside link/../foreman.json", "schema/../foreman.schema.json", "schema link/../foreman.schema.json"]) {
      await t.test(`${role}: config ${p}`, () => block(`Set-Content -Path '${p}' -Value 'gate.mode'`, child, "floor-config-keys"));
    }
    await t.test(`${role}: both paths qualify for the same exemption`, () => {
      for (const p of ["../scratch/own-link/../foreman.json", "schema-ok/../foreman.schema.json"]) {
        assert.equal(evaluate(`Set-Content -Path '${p}' -Value 'gate.mode'`, child).result, undefined, p);
      }
    });
    await t.test(`${role}: ordinary and secret read controls keep their verdict`, () => {
      for (const p of ["policy link/../notes.txt", "secret link/../notes.txt"]) {
        const { result, danger } = evaluate(`Get-Content -Path '${p}'`, child);
        assert.equal(result, undefined, p);
        assert.equal(danger, null, p);
      }
      block("Get-Content -Path 'id_rsa'", child, "floor-secret-path");
      assert.deepEqual(evaluate("Get-Content -Path 'secret link/../id_rsa'", child).result, evaluate("Get-Content -Path 'id_rsa'", child).result);
    });
    await t.test(`${role}: original deny wins over a physical hit`, () => {
      const old = "Set-Content -Path 'foreman.json' -Value 'gate.mode'";
      assert.deepEqual(evaluate(`Set-Content -Path 'policy link/../permissions.json'; ${old}`, child).result, evaluate(old, child).result);
    });
  }
});

test("2: PowerShell physical write candidates reach the own-ruling guard", () => {
  const { wt, handoff } = rig();
  fs.symlinkSync(path.join(handoff, "deep"), path.join(wt, "hand link"), process.platform === "win32" ? "junction" : "dir");
  const refusal = (p: string) => selfRulingRefusal("powershell", { command: `Set-Content -Path '${p}' -Value x` }, wt, [handoff]);
  assert.equal(refusal("../handoff/ruling.md"), SELF_RULING_REASON);
  assert.equal(refusal("hand link/../ruling.md"), SELF_RULING_REASON);
  assert.equal(refusal("hand link/../notes.md"), undefined);
});

test("5: child writes and tee require both spellings inside, including the .git fence", async (t) => {
  const { gate } = rig();
  for (const [command, role] of [
    ["cd out && touch ../f", "builder"],
    ["cd out && mkdir ../g", "builder"],
    ["cd out && echo x | tee ../f", "builder"],
    ["echo x | tee out/../f", "reviewer"],
  ]) await t.test(command, () => assert.equal(gate(command, role)?.rule, "child-write-outside"));
  // the physical spelling is `.git/config`, a secret path: that floor speaks first, for every role
  for (const role of ["builder", "foreman"]) await t.test(`${role}: .git/config`, () => assert.equal(gate("echo x | tee gitdir/../config", role)?.rule, "floor-secret-path"));
});

test("5: main shellSelfmod checks its own write words, including the source of ln", () => {
  const { gate } = rig();
  const r = gate("ln -s settings/../settings.json unprotected-link");
  assert.ok(r && "ask" in r && r.ask);
  assert.equal(r.rule, "selfmod-project-settings");
});

test("5: home spellings of named writes keep the physical parent", async (t) => {
  const { base: home, wt, floorEnv } = rig();
  const link = (name: string, dir: string): void => fs.symlinkSync(dir, path.join(home, name), process.platform === "win32" ? "junction" : "dir");
  link("protected-link", path.join(wt, ".pi", "deep"));
  link("ordinary-link", path.join(wt, "inner", "deep"));
  const evaluate = (command: string, child: boolean, tool = "bash") => gateEvaluate(tool, { command }, wt, {
    env: () => ({ ...floorEnv, home, child }),
    roots: () => ({ worktree: wt, home, scratch: [], tmp: [], owned: [], install: [], roundFlow: [], handoffs: [], child, role: child ? "builder" : "foreman", tmpAccess: false }),
  }).result;
  const forms: Array<[string, (p: string) => string]> = [
    ["sort -o", (p) => `sort -o ${p} input`],
    ["sed -i", (p) => `sed -i.bak s/a/b/ ${p}`],
    ["perl -i", (p) => `perl -pi -e s/a/b/ ${p}`],
    ["dd of=", (p) => `dd if=input of=${p}`],
    ["redirect", (p) => `echo x > ${p}`],
    ["tee", (p) => `/usr/bin/tee ${p}`],
    ["cp destination", (p) => `/bin/cp input ${p}`],
    ["mv destination", (p) => `/bin/mv input ${p}`],
    ["-t DIR", (p) => `/bin/cp -t ${p} input`],
  ];
  for (const [label, command] of forms) {
    for (const child of [true, false]) await t.test(`${label}: ${child ? "builder" : "main"}`, () => {
      const hit = evaluate(command("~/protected-link/../settings.json"), child);
      assert.equal(hit?.rule, "selfmod-project-settings");
      assert.ok(hit && (child ? "block" in hit && hit.block : "ask" in hit && hit.ask));
      assert.equal(evaluate(command("~/ordinary-link/../settings.json"), child)?.rule, evaluate(command("~/settings.json"), child)?.rule);
    });
  }
  await t.test("PowerShell word candidates preserve the physical spelling", () => {
    const hit = evaluate("Set-Content -Path '~/protected-link/../settings.json' -Value x", false, "powershell");
    assert.equal(hit?.rule, "selfmod-project-settings");
    assert.ok(hit && "ask" in hit && hit.ask);
  });
});

test("5: joining a copy or move into a directory keeps the physical destination", () => {
  const { wt, outside, gate } = rig();
  for (const root of [wt, outside]) fs.mkdirSync(path.join(root, "dest"));
  // A clobber redirect leaves this to the named-target checks, not the segment effect.
  for (const program of ["cp", "mv"]) assert.equal(gate(`${program} input out/../dest >| log`, "builder")?.rule, "child-write-outside", program);
});

test("6: shell writes on the real filesystem agree with the gate's outside and policy fences", async (t) => {
  const bash = process.platform === "win32" ? getShellConfig().shell : "bash";
  for (const [line, leaf, kind] of [
    ["cd out && touch ../f", "f", "outside"],
    ["cd out && mkdir ../g", "g", "outside"],
    ["cd out && echo x | tee ../f", "f", "outside"],
    ["echo x | tee out/../f", "f", "outside"],
    ["echo x > policy/../permissions.json", "permissions.json", "policy"],
    ["cp a policy/../permissions.json", "permissions.json", "policy"],
    ["echo x | tee in/../f", "f", "inside"],
  ]) await t.test(line, (row) => {
    const { wt, outside, gate } = rig();
    fs.writeFileSync(path.join(wt, "a"), "fixture\n");
    const verdict = gate(line, kind === "policy" ? "foreman" : "builder");
    execFileSync(bash, ["-c", line], { cwd: wt, stdio: "pipe", env: { ...process.env, BASH_ENV: "", CDPATH: "", MSYS_NO_PATHCONV: "1" } });
    // Windows may collapse .. before it traverses a junction. Inspect both candidate locations, not the shell's $PWD.
    const physicalDir = kind === "policy" ? path.join(wt, ".workflow") : kind === "inside" ? path.join(wt, "inner") : outside;
    const candidates = [wt, physicalDir].map((dir) => path.join(dir, leaf)).filter((p) => fs.existsSync(p));
    assert.equal(candidates.length, 1, "exactly one private fixture target was written");
    row.diagnostic(`wrote ${path.relative(wt, candidates[0])}; gate rule ${verdict?.rule ?? "none"}`);
    if (process.platform !== "win32") assert.equal(candidates[0], path.join(physicalDir, leaf));
    if (kind === "inside") assert.ok(!verdict || !("block" in verdict), "an inward link is not refused");
    else assert.equal(verdict?.rule, kind === "policy" ? "floor-policy-file" : "child-write-outside");
  });
});
