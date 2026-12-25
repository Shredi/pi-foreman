// Every segment's write redirects are checked, whatever its command is: a computed argument, a builtin, `>|` and `<>`, a brace list, or no command at all.
// A bare redirect (`> f`) gets the verdict of its twin with a command (`: > f`). The gate only reads the lines; nothing runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { gateEvaluate } from "../gate.ts";
import { SELF_RULING_REASON, selfRulingRefusal } from "../ruling.ts";
import { trackedTmp } from "./_tmpbase.ts";

type Mode = "allow" | "judge";
const slash = (p: string): string => p.replace(/\\/g, "/");

function rig() {
  const base = fs.realpathSync.native(trackedTmp("pf-redirect-forms-"));
  const p = (...a: string[]): string => slash(path.join(base, ...a));
  for (const d of ["wt/sub", "wt/pkg", "scratch", "install", "home/.pi/agent", "handoff", "other"]) fs.mkdirSync(p(d), { recursive: true });
  const wt = path.join(base, "wt");
  const scratch = path.join(base, "scratch");
  const install = [path.join(base, "install"), path.join(wt, "pkg")];
  const verdict = (command: string, role: string, mode: Mode = "allow"): string => {
    const child = role !== "foreman";
    const o = gateEvaluate("bash", { command }, wt, {
      unclassified: mode,
      env: () => ({ cwd: wt, home: path.join(base, "home"), agentDir: path.join(base, "home", ".pi", "agent"), platform: process.platform, writeRoots: [wt, scratch], scratch: [scratch], child }),
      roots: () => ({ worktree: wt, scratch: [scratch], tmp: [], owned: [], install, roundFlow: [], handoffs: [], home: path.join(base, "home"), agentDir: path.join(base, "home", ".pi", "agent"), child, role, roundReadOnly: role === "reviewer", tmpAccess: false }),
    });
    const r = o.result;
    const kind = !r ? "none" : "ask" in r && r.ask ? "ask" : "block" in r && r.block ? "block" : "allow";
    return `${kind}/${r?.rule ?? "-"}/${o.danger?.name ?? "-"}`;
  };
  return { p, wt, base, verdict };
}

/** Command forms whose redirect the outside check skipped; `@` is the target. */
const FORMS = [
  "echo $(cd sub; echo x) > @", "echo $(date) > @", 'echo "$X" > @', "(echo $(date)) > @", "{ echo $(date); } > @", "[[ -n x ]] > @", "(( 1 )) > @", "cat <(echo x) > @", "echo {a,b} > @", "echo *.md > @",
  "$X > @", "f() { echo x; } > @; f", "for i in $(ls); do echo $i; done > @", 'bash -c "$X" > @', "echo `date` > @", "echo $(date) >> @", "echo $(date) &> @",
  "> @", ">> @", "A=1 > @", "A=$(date) > @", "echo $(> @)", "> @ 2>&1", "echo hi >| @", "echo hi <> @", "echo $(date) >| @", ">| @", "exec > @",
];

test("a child's redirect to a readable place outside is refused in every command form", async (t) => {
  const { p, verdict } = rig();
  for (const form of FORMS) await t.test(form, () => {
    for (const target of [p("other/f"), "../f", "/tmp/pf-redirect-forms-f"]) for (const role of ["builder", "reviewer"]) for (const mode of ["allow", "judge"] as const) {
      const line = form.replace("@", target);
      assert.equal(verdict(line, role, mode), "block/child-write-outside/-", `${role} ${mode}: ${line}`);
    }
  });
});

test("a brace list is refused when one of its names lies outside, whatever the command is", async (t) => {
  const { p, verdict } = rig();
  for (const cmd of ["echo hi", "echo $(date)", "", "alias"]) await t.test(cmd || "(no command)", () => {
    for (const list of [`{sub/a,${p("other/b")}}`, `{${p("other/a")},${p("other/b")}}`, "../o{1,2}"]) for (const role of ["builder", "reviewer"]) {
      assert.equal(verdict(`${cmd} > ${list}`.trim(), role), "block/child-write-outside/-", `${role}: ${cmd} > ${list}`);
    }
    // main refuses a brace list with `..` after a builtin; that stays
    if (cmd === "alias") assert.equal(verdict("alias > sub/../o{1,2}", "builder"), "block/child-write-outside/-");
    for (const list of cmd === "alias" ? ["sub/{a,b}"] : ["sub/{a,b}", "sub/../o{1,2}"]) assert.doesNotMatch(verdict(`${cmd} > ${list}`.trim(), "builder"), /^block/, `builder: ${cmd} > ${list}`);
  });
});

test("the same forms into the own folders stay free for a builder", async (t) => {
  const { p, verdict } = rig();
  for (const form of FORMS) await t.test(form, () => {
    for (const target of ["ok.txt", "sub/ok.txt", p("scratch/x"), "/dev/null", "/dev/stderr"]) assert.doesNotMatch(verdict(form.replace("@", target), "builder"), /^block|^ask/, `${form} ${target}`);
  });
});

test("a target that cannot be read stays with the judge", () => {
  const { verdict } = rig();
  for (const line of ["echo $(date) > $T/x", "> $T/x", "> ~/x", "echo $(date) > ~/x", 'cd "$D"; > rel', 'cd "$D"; echo $(date) > rel', "> {a,$T}", "echo $(date) > {a,~/b}", "> x{1..3}"]) {
    assert.equal(verdict(line, "builder"), "none/-/danger-write-outside", line);
  }
});

test("a harmless bare redirect: free as before, except a reviewer's write into the worktree", () => {
  const { p, verdict } = rig();
  for (const role of ["builder", "reviewer", "foreman"]) for (const line of ["> /dev/null", "2>&1", "> /dev/null 2>&1", `> ${p("scratch/x")}`]) assert.match(verdict(line, role), /^(?:none|allow)\/(?:-|default-\w+)\/-$/, `${role}: ${line}`);
  for (const role of ["builder", "foreman"]) assert.match(verdict("> f", role), /^(?:none|allow)\/[^/]*\/-$/, role);
  assert.equal(verdict("> f", "reviewer"), "block/child-readonly-write/-");
});

test("a bare redirect gets the verdict of its twin with a command", async (t) => {
  const { p, verdict } = rig();
  for (const target of [p("install/x"), "pkg/x", ".pi/settings.json", p("home/.pi/agent/settings.json"), "~/.pi/agent/settings.json", ".mcp.json", ".workflow/permissions.json", ".git/config", "f", p("other/f"), "/dev/null", "/dev/stdout", "{sub/a,sub/b}", `{sub/a,${p("other/b")}}`, "$T/x", "~/x"]) {
    await t.test(target.replace(p(), "<base>"), () => {
      for (const role of ["builder", "reviewer", "foreman"]) for (const op of [">", ">>", ">|"]) assert.equal(verdict(`${op} ${target}`, role), verdict(`: ${op} ${target}`, role), `${role}: ${op} ${target}`);
    });
  }
  await t.test("the main session is asked", () => {
    assert.equal(verdict(`> ${p("install/x")}`, "foreman"), "ask/install-root-write/-");
    assert.equal(verdict("> .pi/settings.json", "foreman"), "ask/selfmod-project-settings/-");
  });
});

test("a bare redirect onto a parent's ruling file is refused like its twin", () => {
  const { p, wt, base } = rig();
  const refusal = (command: string): string | undefined => selfRulingRefusal("bash", { command }, wt, [path.join(base, "handoff")]);
  for (const line of [`> ${p("handoff/ruling.md")}`, "> ../handoff/ruling.md", "A=1 >> ../handoff/ruling-2.md"]) assert.equal(refusal(line), SELF_RULING_REASON, line);
  assert.equal(refusal("> ../handoff/notes.md"), undefined);
});
