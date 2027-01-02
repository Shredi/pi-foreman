import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathFloors, type FloorEnv } from "../floors.ts";
import { gateEvaluate } from "../gate.ts";
import { trackedTmp } from "./_tmpbase.ts";

const platforms: FloorEnv[] = [
  { platform: "linux", cwd: "/w/repo", home: "/h/me", agentDir: "/h/agent-custom" },
  { platform: "win32", cwd: "C:/w/repo", home: "C:/Users/me", agentDir: "C:/AgentCustom" },
];
const secret = "floor-secret-path";
function grep(env: FloorEnv, glob: string, dir?: string): string | undefined {
  return pathFloors({ glob, pattern: "marker", ...(dir === undefined ? {} : { path: dir }) }, env, "grep", undefined, true)?.rule;
}

for (const glob of ["*.env", ".env*", ".env.test", "credentials.json", "credentials*", ".npmrc", "{a,.env}", "{{a,.env}}", "id_rsa*",
  "*.pem", "*.{pem,crt}", "*.key", "*.p12", "*.pfx", "*.jks", "*.keystore", "*.kdbx", "id_rsa.pub", ".credentials.json",
  "credentials.ts", "app.env", ".pypirc", ".my.cnf", ".pgpass", ".terraformrc", "rclone.conf", "cookies.sqlite"]) test(`grep refuses secret filter ${glob}`, () => {
  for (const env of platforms) assert.equal(grep(env, glob), secret, env.platform);
});

for (const glob of [".env.example", "*.ts", "*.md", "*credentials*", "*.env.ts", "*", "*.json", "*rc", "*.{ts,tsx}", "{src,test}/**/*.ts",
  "foo\\{bar\\}.ts", ".en[v]", ".en?", "!*.pem", "!.credentials.json", "!{a,.env}", ""]) test(`grep leaves filter ${JSON.stringify(glob)} open`, () => {
  for (const env of platforms) assert.equal(grep(env, glob), undefined, env.platform);
});

test("grep: old refusals remain first, including exclusion with a secret path", () => {
  for (const env of platforms) for (const glob of ["**/*.pem", "**/.env", "!**/.env", "**/id_rsa.pub", ".env", "**/.npmrc", "~/.ssh/*"]) {
    assert.equal(grep(env, glob), secret, `${env.platform} ${glob}`);
  }
  const h = pathFloors({ glob: "!**/.env" }, platforms[0], "grep", undefined, true);
  assert.match(h?.reason ?? "", /Never read or write it/);
});

test("grep: the file name is read in its search folder (all grep path fields)", () => {
  for (const env of platforms) {
    for (const dir of ["~/.codex", env.agentDir!, "~/.settings/tool"]) {
      assert.equal(grep(env, "auth.json", dir), secret, `${env.platform} ${dir}`);
      assert.equal(grep(env, "*.json", dir), undefined, `${env.platform} ${dir}`);
    }
    for (const key of ["path", "file_path", "filePath"]) {
      assert.equal(pathFloors({ glob: "auth.json", [key]: "~/.codex" }, env, "grep", undefined, true)?.rule, secret, key);
    }
    assert.equal(grep(env, "/auth.json", "~/.codex"), secret, "a leading slash anchors the filter in the search folder");
    assert.equal(grep(env, "auth.json", "src"), undefined);
    assert.equal(grep({ ...env, cwd: `${env.home!}/.codex` }, "auth.json"), secret);
    assert.equal(grep({ ...env, cwd: `${env.home!}/.settings` }, "auth.json", env.cwd), undefined, "use the given folder, not the session folder");
  }
});

test("grep: nested and redundant braces, and dollar before a brace list", () => {
  for (const env of platforms) for (const glob of ["{a,{b,.env}}", "{{.env}}", "{.env}", "a${x,.env}"]) {
    assert.equal(grep(env, glob), secret, `${env.platform} ${glob}`);
  }
});

test("grep: backslashes escape a character off Windows, separate directories on Windows", () => {
  const [posix, win] = platforms;
  for (const glob of [".en\\v", "*.p\\em"]) {
    assert.equal(grep(posix, glob), secret, glob);
    assert.equal(grep(win, glob), undefined, glob);
  }
  assert.equal(grep(posix, "credentials.jso\\n"), secret, "escaped n completes the name");
  assert.equal(grep(win, "credentials.jso\\n"), secret, "credentials.jso is already a secret segment");
  assert.equal(grep(win, "**\\{a,.env}"), secret);
  assert.equal(grep(posix, "{.env,a\\{}"), undefined, "escaped brace inside a list is a known limit");
});

test("grep: split filters at the brace expansion limit", () => {
  const list = (n: number): string => `{${Array.from({ length: n }, (_, i) => `f${i}.ts`).join(",")}}`;
  for (const env of platforms) {
    assert.equal(grep(env, list(63)), undefined);
    assert.equal(grep(env, `!${list(64)}`), undefined);
    for (const n of [64, 65]) {
      const h = pathFloors({ glob: list(n) }, env, "grep", undefined, true);
      assert.equal(h?.rule, secret);
      assert.match(h?.reason ?? "", /split/i);
    }
  }
});

test("grep bounds positive filter length after the old path check", () => {
  const env = platforms[0];
  const tail = "a".repeat(1_000);
  assert.equal(grep(env, tail), undefined);
  const h = pathFloors({ glob: `${tail}a` }, env, "grep");
  assert.equal(h?.rule, secret);
  assert.match(h.reason, /shorten.*split/i);
  assert.equal(grep(env, `!${tail}`), undefined);
  assert.match(pathFloors({ glob: `**/${tail}/.env` }, env, "grep")?.reason ?? "", /Never read or write it/);
});

test("grep still checks a secret spelling just below the filter length limit", () => {
  const glob = "{".repeat(994) + "*.env";
  for (const env of platforms) {
    const h = pathFloors({ glob }, env, "grep");
    assert.equal(h?.rule, secret);
    assert.match(h.reason, /Never read or write it/);
  }
});

test("grep bounds the sum of expanded names and the folder per name", () => {
  const env = platforms[0];
  const input = { path: "d".repeat(3_497), glob: "{aaa,bbb}" };
  assert.equal(pathFloors(input, env, "grep"), null);
  const h = pathFloors({ ...input, glob: "{aaa,bbbb}" }, env, "grep");
  assert.equal(h?.rule, secret);
  assert.match(h.reason, /shorten.*split/i);
});

test("mapped search gate counts every folder in the total filter budget", () => {
  const env = platforms[0];
  const dirs = Array.from({ length: 35 }, (_, i) => String(i).padStart(197, "d"));
  const search = (folders: string[]) => gateEvaluate("sample_multi", { dirs: folders, glob: "aaa" }, env.cwd,
    { env: () => env, readTools: { sample_multi: "dirs" } }).result;
  const atLimit = search(dirs);
  assert.ok(atLimit === undefined || !("block" in atLimit && atLimit.block));
  const above = search([...dirs.slice(1), `${dirs[0]}d`]);
  assert.ok(above && "block" in above && above.block);
  assert.equal(above.rule, secret);
  assert.match(above.reason, /shorten.*split/i);
});

test("grep keeps 40 names open in a long folder, including a Windows temp folder with one short name", () => {
  const glob = `{${Array.from({ length: 40 }, (_, i) => `f${i}.ts`).join(",")}}`;
  for (const [env, prefix] of [[platforms[0], "/tmp/work/"], [platforms[1], "C:/Users/USER~1/AppData/Local/Temp/"]] as const) {
    const dir = prefix + "d".repeat(150 - prefix.length);
    assert.equal(grep(env, glob, dir), undefined, env.platform);
  }
});

const shortCwd = (part: string, count: number): FloorEnv => ({ ...platforms[1], cwd: `C:/w/${part.repeat(count)}${"x/".repeat(900)}x` });
const list63 = `{${Array.from({ length: 63 }, (_, i) => `f${i}`).join(",")}}`;
for (const [name, env, glob] of [
  ["5,000 open braces plus 63 names", platforms[0], "{".repeat(5_000) + list63],
  ["200 Windows A~1 segments plus 63 names", platforms[1], "A~1/".repeat(200) + list63],
  ["1,000 Windows AUTH~1 segments plus 63 names", platforms[1], "AUTH~1/".repeat(1_000) + list63],
  ["six Windows short-name segments in a deep cwd", shortCwd("PI~1/", 6), "auth.json*"],
  ["two ambiguous Windows short-name segments in a deep cwd", shortCwd("COABCD~5/", 2), "auth.json*"],
] as const) test(`grep bounds work for ${name}`, () => {
  // Use a process watchdog so a regression in the synchronous floor cannot hold the test runner for minutes.
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { pathFloors } from ${JSON.stringify(new URL("../floors.ts", import.meta.url).href)};
    const [glob, env] = JSON.parse(process.argv[1]);
    const hit = pathFloors({ glob }, env, "grep", undefined, true);
    console.log(JSON.stringify(hit));
  `, JSON.stringify([glob, env])], { encoding: "utf8", timeout: 5_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const hit = JSON.parse(result.stdout) as ReturnType<typeof pathFloors>;
  assert.equal(hit?.rule, secret);
  assert.match(hit.reason, /shorten.*split/i);
});

test("grep gate handles a long star run in a list of 63 brace alternatives", () => {
  const env = platforms[0];
  const tail = `a,${Array.from({ length: 62 }, (_, i) => `f${i}`).join(",")}}`;
  const glob = `{${"*".repeat(999 - tail.length)}${tail}`;
  const start = performance.now();
  const { result } = gateEvaluate("grep", { glob, pattern: "x" }, env.cwd, { env: () => env });
  const elapsed = performance.now() - start;
  assert.ok(result === undefined || !("block" in result && result.block));
  assert.ok(elapsed < 2_000, `grep gate took ${elapsed.toFixed(1)} ms`);
});

test("grep path floor handles a long star run before a non-star", () => {
  const glob = "*".repeat(999) + "a";
  const start = performance.now();
  const hit = pathFloors({ glob, pattern: "x" }, platforms[0], "grep", undefined, true);
  const elapsed = performance.now() - start;
  assert.equal(hit, null);
  assert.ok(elapsed < 2_000, `grep path floor took ${elapsed.toFixed(1)} ms`);
});

test("grep keeps the decisions for trailing stars and an all-star filter", () => {
  for (const env of platforms) {
    assert.equal(grep(env, ".env*"), secret);
    assert.equal(grep(env, ".env***"), secret);
    assert.equal(grep(env, "**"), undefined);
  }
});

test("grep: a session folder called credentials does not turn a harmless filter into a secret", () => {
  for (const env of platforms) {
    const cwd = `${env.cwd}/credentials`;
    const project = { ...env, cwd };
    assert.equal(grep(project, "*.ts"), undefined);
    assert.equal(grep(project, "*.env"), secret);
    assert.equal(grep(project, "*.ts", cwd), secret, "the explicitly named path was already refused");
  }
});

test("search gate: mapped string, list and null read fields, native and alternate grep path fields", () => {
  for (const env of platforms) {
    const readTools = { sample_search: "dir", sample_multi: "dirs", sample_here: null };
    const check = (tool: string, input: Record<string, unknown>, cwd = env.cwd): string | undefined => {
      const r = gateEvaluate(tool, input, cwd, { env: () => ({ ...env, cwd }), readTools }).result;
      return r && "block" in r && r.block ? r.rule : undefined;
    };
    assert.equal(check("grep", { path: "~/.codex", glob: "auth.json" }), secret);
    assert.equal(check("grep", { filePath: "~/.codex", glob: "auth.json" }), secret);
    assert.equal(check("sample_search", { dir: "~/.codex", glob: "auth.json" }), secret);
    assert.equal(check("sample_search", { dir: "src", glob: "auth.json" }), undefined);
    assert.equal(check("sample_multi", { dirs: ["src", "~/.codex"], glob: "auth.json" }), secret);
    assert.equal(check("sample_multi", { dirs: ["src", "test"], glob: "auth.json" }), undefined);
    assert.equal(check("sample_here", { glob: "*.env" }), secret);
    assert.equal(check("sample_here", { glob: "auth.json" }, `${env.home!}/.codex`), secret);
    assert.equal(check("sample_here", { dir: "~/.codex", glob: "auth.json" }), undefined);
    assert.equal(check("sample_search", { dir: "src", pattern: "*.env", patterns: ["*.pem"] }), undefined);
  }
});

test("grep keeps path exceptions for a real public key and a scratch git config", () => {
  const cwd = fs.realpathSync.native(trackedTmp("pf-glob-exceptions-"));
  const home = path.join(cwd, "home");
  const pub = path.join(home, ".ssh", "id_rsa.pub");
  const cfg = path.join(cwd, "scratch", "copy", ".git", "config");
  for (const p of [pub, cfg]) fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(pub, "ssh-rsa AAAA invented\n");
  fs.writeFileSync(cfg, "[core]\n");
  const env = { cwd, home, segCwd: cwd, readOnlyChild: true, scratch: [path.join(cwd, "scratch")] };
  for (const [glob, read] of [[pub, true], [cfg, true], [pub, false], [cfg, false]] as const) {
    assert.equal(pathFloors({ glob }, env, "grep", undefined, read)?.rule, read ? undefined : secret, glob);
  }
});

test("find keeps its name-only pattern; grep's search pattern is still not a path", () => {
  for (const env of platforms) {
    assert.equal(pathFloors({ pattern: "*.env", glob: "*.pem" }, env, "find", undefined, true), null);
    assert.equal(pathFloors({ pattern: "**/.env" }, env, "find", undefined, true)?.rule, secret);
    assert.equal(pathFloors({ pattern: "**/.env" }, env, "grep", undefined, true), null);
  }
});
