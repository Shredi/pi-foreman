// A line that only reads a protected state or settings file reaches no owner ask and no child deny (floor-policy-file, floor-config-keys on an opaque line).
// A word no read segment carries (loop variable, assignment, unparsed text) goes to the judge; every write shape onto the files keeps its result.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { baseFloorEnv, gateEvaluate } from "../gate.ts";
import { lineFloors, type FloorEnv } from "../floors.ts";
import { parseShell } from "../shellast.ts";
import type { GateRoots } from "../pathrules.ts";
import { mkTestTmp } from "./_tmpbase.ts";
import { posixOnly } from "./_platform.ts";

const env: FloorEnv = { cwd: "/w/repo", home: "/h/me", agentDir: "/h/me/.pi/agent", writeRoots: ["/w/repo", "/s/scr", "/tmp"], protectedBranches: ["release"], currentBranch: () => "feature/x", remoteHead: () => "trunk" };
const kid: FloorEnv = { ...env, child: true };
const hitOf = (line: string, e: FloorEnv) => lineFloors(line, parseShell(line, { cwd: e.cwd }), e);
const shape = (line: string, e: FloorEnv): string | null => { const h = hitOf(line, e); return h ? `${h.kind}/${h.rule}` : null; };

const G = "~/.pi/agent/pi-foreman/state/gate/log.jsonl";
const F = "~/.pi/agent/foreman.json";
const PANES = "~/.pi/agent/pi-foreman/state/panes/*.json";

// the ask-56 line of the false-alarm list (the worktree path as the repo-relative cwd)
const ASK56 = `cd extensions/core-adapter; grep -n "DEFAULT_ASK_TIMEOUT_MS" *.ts | head -5; grep -n "JUDGE_FIRST" gate.ts defaults.ts | head; sed -n 1230,1250p defaults.ts; grep -n "cacheRetention\\|JUDGE_REASONING\\|judgeLevel" classifier.ts | head; grep -n "danger-install\\|danger-net-write" *.ts | grep -v test | head; ls ../../scripts | head -40; grep -n '"review"' ~/.pi/agent/pi-foreman/foreman.json ~/.pi/agent/foreman.json 2>/dev/null | head`;
// the ask-57 line: a data heredoc writes a test file into the own scratch dir; protected paths are only text in its body
const body = `import { test } from "node:test";\n// writes ${G} and ${F}\nfor (const l of [\n \`for f in ${PANES}; do sed -n 1p "$f"; done\`,\n \`echo hi > ${G}\`,\n \`echo '{"gate":{}}' > ${F}; echo gate.x\`,\n]) test(l, () => {});`;
const ask57 = (target: string) => `cd extensions/core-adapter; grep -n "selfmod-state-read" *.ts | grep -v "^test" | head; cat > ${target} <<'EOF'\n${body}\nEOF\ncd ../..; node --test .workflow/scratch/probe3.test.ts 2>&1 | grep -E "^R "`;

// the ask-60 line: reads of source files with `sed -n` ranges, behind a shell function and an absolute path to the checkout
const ASK60 = `cd /w/repo/extensions/core-adapter && p(){ echo "== $1:$2"; sed -n "$2p" $1 | cut -c1-220; }; p index.ts 3970,3984; p index.ts 3524,3524; p launchwait.ts 78,92; p gatedialog.ts 10,15`;

const ALLOWED = [
  ASK60,
  // false-alarms-013: `gate.ts` is a source file, no gate.* key (was danger-config-keys)
  ASK56,
  ASK56.replace(/^cd [^;]*; /, ""),
  `for f in ${PANES}; do grep -c x "$f"; done`,
  `tail -n 3 ${G} | grep -o 'rule[^,]*'`,
  ask57("../../.workflow/scratch/probe3.test.ts"),
];

test("pure reads of a protected file are no floor hit, main and child", () => {
  for (const l of ALLOWED) for (const e of [env, kid]) assert.equal(shape(l, e), null, `${e.child ? "child" : "main"}: ${l.slice(0, 120)}`);
});

const JUDGED: [string, string][] = [
  // pins changed on purpose (round 2): a `sed` without -i beside a read segment is outside the silent set (its script may write what the parser cannot see), so the placed word goes to the judge, not to silence
  [`tail -n 3 ${G} | sed -n 1p`, "danger-policy-file"],
  [`sed -n 1p x; tail -n 3 ${G} | grep -o rule`, "danger-policy-file"],
  [`grep -n gate.judge ${F}; sed -n 1p x`, "danger-config-keys"],
  [`for f in ${PANES}; do sed -n 1p "$f"; done`, "danger-policy-file"],
  [`for f in ${PANES}; do jq .x "$f"; done`, "danger-policy-file"],
  // the variable is bound on another statement: the parser does not place the word as read
  [`D=~/.pi/agent/pi-foreman/state/gate; tail -n 3 $D/log.jsonl`, "danger-policy-file"],
  [`for f in ${F}; do sed -n 1p "$f"; done; echo gate.judge`, "danger-config-keys"],
  // an unparsable line
  [`tail -n 3 ${G} | | sed -n 1p (`, "danger-policy-file"],
  [`grep gate.judge ${F} | | ( sed`, "danger-config-keys"],
  // an unparsable read: the statement before the parse error only reads
  [`tail -n 3 ${G}\n"u`, "danger-policy-file"],
];

test("a word the parser cannot place as read-only goes to the judge, main and child", () => {
  for (const [l, rule] of JUDGED) for (const e of [env, kid]) assert.equal(shape(l, e), `judge/${rule}`, `${e.child ? "child" : "main"}: ${l}`);
});

// every write shape, plain, beside a `sed -n 1p x` segment (the opaque path) and in a for loop; the results are those of the code before this change
const shapes = (t: string): string[] => [`echo hi > ${t}`, `echo hi >> ${t}`, `echo hi | tee ${t}`, `sed -i s/a/b/ ${t}`, `mv x ${t}`, `cp x ${t}`, `rm ${t}`, `python3 -c "open('${t}','w')"`];
const writes: [string, string | null, string | null][] = [];
for (const [t, tail, rule] of [[G, "", "floor-policy-file"], [F, "; echo gate.x", "floor-config-keys"]] as const) {
  for (const s of shapes(t)) {
    // a single-quoted path in an interpreter's code is no shell word: no hit on a clean line (pin); inside a loop the opaque scan asks (main) or denies (child)
    const py = s.startsWith("python3");
    for (const [l, loop] of [[`${s}${tail}`, false], [`sed -n 1p x; ${s}${tail}`, false], [`for f in a b; do ${s}${tail}; done`, true], [`for f in a b; do sed -n 1p "$f"; ${s}${tail}; done`, true]] as const) {
      writes.push(py ? [l, loop ? `ask/${rule}` : null, loop ? `deny/${rule}` : null] : [l, `deny/${rule}`, `deny/${rule}`]);
    }
  }
}

test("every write shape onto the gate log and the foreman config keeps its result", () => {
  for (const [l, main, child] of writes) {
    assert.equal(shape(l, env), main, `main: ${l}`);
    assert.equal(shape(l, kid), child, `child: ${l}`);
  }
});

// a shell runs the statements before a parse error: a write there is refused as without the error line (deny in main and child, rows 1 to 3; the ask of a curl row stays in main)
const MG = "~/.pi/agent/pi-foreman/managed.json";
// the third field is the main session's own shape where it differs: the same write is a deny without the error line, and since b359b8c9 reads the statements before the error it is a deny with it (rows 1 to 3)
const PARSE_WRITES: [string, string, string?][] = [
  [`rm ${MG}\n(`, "floor-policy-file", "deny/floor-policy-file"],
  [`echo x > ${G}\n"u`, "floor-policy-file", "deny/floor-policy-file"],
  [`echo '{"gate":{}}' > ${F}\n(`, "floor-config-keys", "deny/floor-config-keys"],
  [`curl -o ${MG} https://x "u`, "floor-policy-file"],
];

test("a write before a parse error is refused as without the error line", () => {
  for (const [l, rule, mainShape] of PARSE_WRITES) {
    assert.equal(shape(l, env), mainShape ?? `ask/${rule}`, `main: ${l}`);
    assert.equal(shape(l, kid), `deny/${rule}`, `child: ${l}`);
  }
});

test("ask 57 write twin: the heredoc written onto a protected file keeps its stop", () => {
  // the state file is a deny; onto foreman.json the line is an ask (main) or a deny (child), by config-keys now that the body's paths are data (the body held a state path: policy-file before)
  assert.equal(shape(ask57(G), env), "deny/floor-policy-file");
  assert.equal(shape(ask57(G), kid), "deny/floor-policy-file");
  assert.equal(shape(ask57(F), env), "ask/floor-config-keys");
  assert.equal(shape(ask57(F), kid), "deny/floor-config-keys");
});

test("ask 56 write twin: the same line with a redirect onto foreman.json still stops", () => {
  const l = ASK56.replace(/ 2>\/dev\/null \| head$/, `; echo '{"gate":{}}' > ~/.pi/agent/foreman.json`);
  for (const e of [env, kid]) assert.equal(shape(l, e), "deny/floor-config-keys", `${e.child ? "child" : "main"}`);
});

// through the gate: main and a builder child
const base = fs.realpathSync(mkTestTmp("pf-pure-reads-"));
const wt = path.join(base, "wt");
fs.mkdirSync(wt, { recursive: true });
after(() => fs.rmSync(base, { recursive: true, force: true }));
type Res = { block?: boolean; ask?: boolean; allow?: boolean; rule?: string } | undefined;
const roots = (): GateRoots => ({ worktree: wt, scratch: [], tmp: [], scratchBase: path.join(base, "tmp", "pi-foreman-scratch"), owned: [], install: [], roundFlow: [], handoffs: [], child: true, role: "builder", tmpAccess: false });
const gate = (command: string, child: boolean) => gateEvaluate("bash", { command }, wt, child ? { env: (c) => baseFloorEnv(c, { child: true }), roots } : { env: (c) => baseFloorEnv(c) });

test("gateEvaluate: pure reads neither ask (main) nor block (builder); the loop with sed goes to the judge", { skip: posixOnly }, () => {
  for (const child of [false, true]) {
    // `tail … | sed -n 1p` and `grep … ; sed -n 1p x` are judge hits now (changed on purpose, round 2): the judge-first label, no owner floor ask, no child floor deny
    for (const [l, rule] of [[`tail -n 3 ${G} | sed -n 1p`, "danger-policy-file"], [`grep -n gate.judge ${F}; sed -n 1p x`, "danger-config-keys"]]) {
      const r = gate(l, child);
      assert.equal(child ? r.danger?.name : (r.result as Res)?.rule, rule, `${child ? "child" : "main"} ${l}`);
    }
    for (const l of [`for f in ${PANES}; do grep -c x "$f"; done`]) {
      const r = gate(l, child).result as Res;
      assert.ok(!r?.ask && !r?.block || /selfmod|protected|child-read/.test(r?.rule ?? ""), `${child ? "child" : "main"} ${l}: ${JSON.stringify(r)}`);
      assert.notEqual(r?.rule, "floor-policy-file");
      assert.notEqual(r?.rule, "floor-config-keys");
    }
    const j = gate(`for f in ${PANES}; do sed -n 1p "$f"; done`, child);
    // no judge is wired here: a main session shows the judge-first label as its ask, a child's outcome carries it as the danger the judge looks at
    assert.equal(child ? j.danger?.name : (j.result as Res)?.rule, "danger-policy-file");
    // a write keeps the floor
    const w = gate(`echo hi > ${G}`, child).result as Res;
    assert.equal(w?.rule, "floor-policy-file");
  }
});

test("gateEvaluate: a write before a parse error keeps its ask and deny", { skip: posixOnly }, () => {
  for (const [l, rule] of PARSE_WRITES) {
    const line = l.replace(/~/g, "$HOME");
    const m = gate(line, false).result as Res;
    assert.equal(m?.rule, rule, `main: ${l}`);
    assert.ok(m?.ask || m?.block, `main: ${l}`);
    const c = gate(line, true).result as Res;
    assert.equal(c?.rule, rule, `child: ${l}`);
    assert.ok(c?.block, `child: ${l}`);
  }
});

// round 2: a protected path inside a sed script, with no space to split it off, is never silent
const H = "$HOME/.pi/agent/pi-foreman/state/gate/log.jsonl";
const NOSPACE = [
  `tail -n1 ${H} | sed -n "1w${H}"`,
  `tail -n1 ${H} | sed -n "$w${H}"`,
  `tail -n1 ${H} | sed -n "/x/w${H}"`,
  `tail -n1 ${H} | sed -n "s/a/b/w${H}"`,
  `tail -n1 ${H} | sed -n "w"${H}`,
  `grep x ${H} | sed -n "1w${H}"`,
];

test("no-space sed write of a protected file is never silent, main and child", () => {
  for (const l of NOSPACE) for (const e of [env, kid]) {
    const h = hitOf(l, e);
    assert.ok(h !== null, `${e.child ? "child" : "main"}: ${l}`);
    assert.ok(h.kind === "judge" || h.kind === "ask" || h.kind === "deny", `${l}: ${h.kind}`);
  }
});

test("gateEvaluate: no-space sed write of a protected file is never allowed, main and builder", { skip: posixOnly }, () => {
  for (const child of [false, true]) for (const l of NOSPACE) {
    const r = gate(l, child);
    const res = r.result as Res;
    assert.ok(res?.ask || res?.block || r.danger !== undefined, `${child ? "child" : "main"} ${l}: ${JSON.stringify(res)}`);
  }
});

// floor-reads item 1: a help call of a publish command at the tool's own command position is no publish
test("publish floor: a help flag after the publish verb is no publish, main and child", () => {
  for (const l of ["gh release create --help", "gh release create -h", "npm publish --help", "docker push --help", "cargo publish -h"])
    for (const e of [env, kid]) assert.notEqual(shape(l, e), "deny/floor-publish", `${e.child ? "child" : "main"}: ${l}`);
});

test("publish floor: every other publish shape and a help flag that is not a help call stay refused, main and child", () => {
  const stays = ["gh release create v1 --notes --help", "npm publish -- --help", "npm publish --tag --help", "npm publish", "gh release create v1",
    "pnpm run publish --help", "bun run publish --help", "yarn run publish --help", "npm run publish --help", "python3 rel.py twine upload --help", "dotnet build nuget push --help"];
  for (const l of stays) for (const e of [env, kid]) assert.equal(shape(l, e), "deny/floor-publish", `${e.child ? "child" : "main"}: ${l}`);
});

// floor-reads item 2: a call of a function the same line defines, with a config file word, goes to the judge when nothing on the line writes visibly
const CFG = "config/foreman.defaults.json";
test("config-keys floor: a call of a function defined on the line goes to the judge, main and child", () => {
  const l = `f(){ ls -la "$1"; }; f ${CFG}; grep -n "gate.judge" x`;
  for (const e of [env, kid]) assert.equal(shape(l, e), "judge/danger-config-keys", `${e.child ? "child" : "main"}`);
});

test("config-keys floor: a visible write on the line keeps the deny, main and child", () => {
  const stays = [
    `f ${CFG}; echo gate.judge`,
    `f(){ :; }; f ${CFG} > ${CFG}; echo gate.judge`,
    `f(){ :; }; f x; tee ${CFG}; echo gate.judge`,
    `f(){ echo hi > "$1"; }; f ${CFG}; echo gate.judge`,
    `f(){ "$@"; }; f tee ${CFG}; echo gate.judge`,
    `f(){ cp x "$1"; }; f ${CFG}; echo gate.judge`,
    `f(){ ls "$1"; }; f ${CFG} | tee y; echo gate.judge`,
    `truncate(){ shift; }; command truncate -s0 ${CFG}; echo gate.judge`,
  ];
  for (const l of stays) for (const e of [env, kid]) assert.equal(shape(l, e), "deny/floor-config-keys", `${e.child ? "child" : "main"}: ${l}`);
});

test("gateEvaluate: a publish help call and a function call with the config file are no floor block for a builder", { skip: posixOnly }, () => {
  const h = gate("gh release create --help", true).result as Res;
  assert.notEqual(h?.rule, "floor-publish");
  const f = gate(`f(){ ls -la "$1"; }; f ${CFG}; grep -n "gate.judge" x`, true);
  assert.notEqual((f.result as Res)?.rule, "floor-config-keys");
  assert.equal(f.danger?.name, "danger-config-keys");
});

const PUBLISH_HELP_REFUSALS = [
  ["1a: unreadable word before help", ["npm publish $X --help", "npm publish $'pkg' --help", "npm publish {x,y} --help"]],
  ["1b: readable word before help", ["npm publish ./pkg --help"]],
  ["1c: word after help", ["npm publish --help x", "npm publish --help --no-help", "npm publish --help $X"]],
  ["1d: option before the verb", ["npm --workspace=a publish --help"]],
  ["1e: wrapper or assignment before the tool", [
    "xargs npm publish --help", "timeout 5 npm publish --help",
    "env npm publish --help", "bash -c 'npm publish --help'", "echo $(npm publish --help)", "LANG=C npm publish --help",
  ]],
  ["1f: the tool name is a function with an unknown call", ['npm(){ ls "$1"; }; npm publish --help']],
] as const;

const def = 'f(){ ls "$1"; }';
const call = `f ${CFG}`;
const key = "echo gate.judge";
const CONFIG_CALL_REFUSALS = [
  ["2a: definition after the call", [`${call}; ${def}; ${key}`]],
  ["2b: definition in a subshell", [`(${def}); ${call}; ${key}`]],
  ["2c: definition in a branch", [
    `if false; then ${def}; fi; ${call}; ${key}`,
    `while false; do ${def}; done; ${call}; ${key}`,
    `case a in b) ${def};; esac; ${call}; ${key}`,
  ]],
  ["2d: definition after a logical operator", [`false && ${def}; ${call}; ${key}`, `true || ${def}; ${call}; ${key}`]],
  ["2e: definition in a pipeline stage", [`${def} | cat; ${call}; ${key}`]],
  ["2f: definition in the background", [`${def} & ${call}; ${key}`]],
  ["2g: definition in a substitution", [`x=$(${def}); ${call}; ${key}`]],
  ["2h: redirected or negated definition", [`${def} > x; ${call}; ${key}`, `! ${def}; ${call}; ${key}`]],
  ["2h: definition reading from /dev/null", [`${def} < /dev/null; ${call}; ${key}`]],
  ["2h: definition writing to /dev/null", [`${def} > /dev/null; ${call}; ${key}`]],
] as const;

const emptyBody = 'case "$1" in esac';
const PATH_CALL_REFUSALS = [
  ...["~/bin/f", "~user/f", "~/a/b/f"].map((p) => [`empty body, ${p}`, `f(){ ${emptyBody}; }; ${p} ${CFG}; ${key}`]),
  ["empty interpreter body", `python3(){ ${emptyBody}; }; ~/bin/python3 ${CFG}; ${key}`],
  ["spent walk budget", `g(){ ls "$1"; }; f(){ tee "$1"; }; ${"g; ".repeat(65)}~/bin/f ${CFG}; ${key}`],
  ["spent command budget", `g(){ ${'ls "$1"; '.repeat(502)}}; ${def}; g; ~/bin/f ${CFG}; ${key}`],
  ...["~/bin/f", "$DIR/f", "${DIR}/f"].map((p) => [`reading body, ${p}`, `${def}; ${p} ${CFG}; ${key}`]),
  ...["$F", "${F}"].map((word) => [`expanded definition, ${word}`, `${word}(){ ls "$1"; }; ${word} ${CFG}; ${key}`]),
];

for (const [name, line] of PATH_CALL_REFUSALS) {
  test(`gateEvaluate: ${name} keeps floor-config-keys`, { skip: posixOnly }, () => {
    for (const child of [false, true]) {
      const r = gate(line, child).result as Res;
      assert.deepEqual([r?.block, r?.rule], [true, "floor-config-keys"], child ? "builder" : "main");
    }
  });
}

for (const word of ["$DIR/npm", "${DIR}/npm", "~/bin/npm", "~user/npm"]) {
  test(`gateEvaluate: expanded command ${word} keeps floor-publish with help`, { skip: posixOnly }, () => {
    for (const child of [false, true]) {
      const r = gate(`${word} publish --help`, child).result as Res;
      assert.deepEqual([r?.block, r?.rule], [true, "floor-publish"], child ? "builder" : "main");
    }
  });
}

test("publish help fails closed if a segment copy loses its command word fact", () => {
  const line = "npm publish --help";
  const segs = parseShell(line, { cwd: env.cwd });
  assert.equal(lineFloors(line, segs, env), null);
  assert.equal(lineFloors(line, segs.map((s) => ({ ...s })), env)?.rule, "floor-publish");
});

test("gateEvaluate: a literal publish command path keeps the help lift", { skip: posixOnly }, () => {
  for (const child of [false, true]) assert.notEqual((gate("/usr/local/bin/npm publish --help", child).result as Res)?.rule, "floor-publish");
});

for (const child of [false, true]) {
  const role = child ? "builder" : "main";
  for (const [rule, cases] of [["floor-publish", PUBLISH_HELP_REFUSALS], ["floor-config-keys", CONFIG_CALL_REFUSALS]] as const) {
    for (const [name, lines] of cases) test(`gateEvaluate (${role}): ${name} keeps ${rule}`, { skip: posixOnly }, () => {
      const misses = lines.flatMap((line) => {
        const r = gate(line, child);
        const res = r.result as Res;
        return res?.block && res.rule === rule ? [] : [{ line, rule: res?.rule ?? r.danger?.name }];
      });
      assert.deepEqual(misses, []);
    });
  }

  test(`gateEvaluate (${role}): 1e: a find exec trial stays with the judge`, { skip: posixOnly }, () => {
    for (const flag of ["", " --help"]) {
      const r = gateEvaluate("bash", { command: `find . -exec npm publish${flag} {} +` }, wt, {
        env: (c) => baseFloorEnv(c, { child }), roots: () => ({ ...roots(), child, role: child ? "builder" : "foreman" }), unclassified: "judge",
      });
      assert.equal(r.result, undefined);
      assert.equal(r.danger?.name, "danger-unknown-program");
    }
  });

  test(`gateEvaluate (${role}): 1g: plain help keeps its lift with either flag, pipe or redirect`, { skip: posixOnly }, () => {
    const verbs = ["npm publish", "npm unpublish", "npm deprecate", "cargo publish", "docker push", "gh release create", "dotnet nuget push", "python3 -m twine upload"];
    for (const verb of verbs) for (const flag of ["--help", "-h"]) for (const tail of ["", " | head", " > x"]) {
      const line = `${verb} ${flag}${tail}`;
      assert.notEqual((gate(line, child).result as Res)?.rule, "floor-publish", line);
    }
  });

  test(`gateEvaluate (${role}): 2i: a call after an unconditional definition still goes to the judge`, { skip: posixOnly }, () => {
    for (const line of [`${def}; ${call}; ${key}`, `${def} && ${call}; ${key}`, `${def}; for i in a b; do ${call}; done; ${key}`, `${def}; (${call}); ${key}`]) {
      const r = gate(line, child);
      assert.equal(child ? r.danger?.name : (r.result as Res)?.rule, "danger-config-keys", line);
    }
  });
}

const policy = ".workflow/permissions.json";
for (const [command, rule] of [
  [`sort src -o ${policy}`, "floor-policy-file"],
  [`sort -ro ${policy} src`, "floor-policy-file"],
  [`sort -ro${policy} src`, "floor-policy-file"],
  [`sort --output=${policy} src`, "floor-policy-file"],
  [`sort --o ${policy} src`, "floor-policy-file"],
  [`sort --ou=${policy} src`, "floor-policy-file"],
  [`sort --out=${policy} src`, "floor-policy-file"],
  [`sort --outp=${policy} src`, "floor-policy-file"],
  [`sort --outpu=${policy} src`, "floor-policy-file"],
  [`tree -o ${policy}`, "floor-policy-file"],
  [`tree -ao${policy}`, "floor-policy-file"],
  [`git diff --output ${policy}`, "floor-policy-file"],
  [`git log --ou=${policy}`, "floor-policy-file"],
  [`uniq src ${policy}`, "floor-policy-file"],
  [`uniq - ${policy}`, "floor-policy-file"],
  [`uniq -cdw 2 -- src ${policy}`, "floor-policy-file"],
  [`uniq -cf 2 -s 1 --check-chars 30 -- - ${policy}`, "floor-policy-file"],
  [`uniq --skip-fields=2 --skip-chars 1 -w10 src ${policy}`, "floor-policy-file"],
  ["sort -o .pi-test/session.jsonl src", "floor-policy-file"],
  [`sort --o=${F} gate.x`, "floor-config-keys"],
  [`grep -- --output ${policy}`, null],
  [`rg -- --output ${policy}`, null],
  [`git diff -- --output ${policy}`, null],
  [`sort -- -o ${policy}`, null],
  [`sort ${policy} -o elsewhere`, null],
  [`sort -ko ${policy}`, null],
  [`sort -k -o ${policy}`, null],
  [`uniq --skip-fields 2 --skip-chars 1 --check-chars 30 ${policy}`, null],
  [`uniq -cf 2 -w 30 -- ${policy}`, null],
  [`grep --only-matching ${policy}`, null],
  ["sort ./fixture/.netrc --o out", "floor-secret-path"],
  ["sort input --o ./fixture/.netrc", "floor-secret-path"],
  ["git diff ./fixture/.netrc --ou out", "floor-secret-path"],
] as const) test(`reader output: ${command}`, () => {
  const want = rule ? `deny/${rule}` : null;
  assert.deepEqual([env, kid].map((e) => shape(command, { ...e, platform: "linux", sessionDir: "/w/repo/.pi-test" })), [want, want], "main, builder");
});

test("abbreviated output takes the public-key read exception away like full --output", () => {
  const ssh = path.join(base, "profile", ".ssh");
  fs.mkdirSync(ssh, { recursive: true });
  fs.writeFileSync(path.join(ssh, "key.pub"), "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl fixture\n");
  const input = `"${path.join(ssh, "key.pub").replaceAll("\\", "/")}"`;
  const shapes = (command: string): (string | null)[] => [false, true].map((child) => shape(command, { cwd: wt, home: path.dirname(ssh), writeRoots: [wt], child }));
  assert.deepEqual(shapes(`sort ${input}`), [null, null]);
  for (const option of ["--o out", "--output out", "-o out"]) assert.deepEqual(shapes(`sort ${input} ${option}`), ["deny/floor-secret-path", "deny/floor-secret-path"], `main, builder: ${option}`);
});

for (const child of [false, true]) test(`gateEvaluate (${child ? "builder" : "main"}): slash body is checked without spending the plain body's budget`, { skip: posixOnly }, () => {
  const stopped = (command: string): void => {
    const r = gate(command, child).result as Res;
    assert.equal(r?.block, true);
    assert.equal(r?.rule, "floor-delete-outside");
  };
  stopped("a/f(){ rm -r /outside/fixture; }; a/f");
  stopped(`a/f(){ true; }; f(){ rm -r /outside/fixture; }; ${"a/f; ".repeat(65)}f`);
});
