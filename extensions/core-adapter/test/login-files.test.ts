import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { secretPath, type FloorEnv } from "../floors.ts";
import { gateEvaluate } from "../gate.ts";
import { judgeReadScope, MAX_READ_BUDGET, readPaths } from "../judgereads.ts";
import { maybeSecret } from "../secretnames.ts";
import { isolationDir, loginSigns } from "../bridgelogin.mjs";
import { trackedTmp } from "./_tmpbase.ts";

const posix: FloorEnv = { platform: "linux", cwd: "/w/repo", home: "/h/me", agentDir: "/h/agent-custom" };
const win: FloorEnv = { platform: "win32", cwd: "C:\\work\\repo", home: "C:\\Users\\me", agentDir: "C:\\Custom Agent" };
const windows = (p: string): string => p.replaceAll("/", "\\");
const rule = (p: string, env: FloorEnv, read: boolean): string | undefined => secretPath(p, env, read)?.rule;
function expectPaths(paths: string[], env: FloorEnv, refused: boolean): void {
  for (const p of paths) for (const read of [true, false]) {
    assert.equal(rule(p, env, read), refused ? "floor-secret-path" : undefined, `${env.platform} ${read ? "read" : "write"}: ${p}`);
  }
}
function homePaths(p: string, refused: boolean): void {
  expectPaths([`/h/me/${p}`, `~/${p}`, `$HOME/${p}`], posix, refused);
  expectPaths([windows(`C:/Users/me/${p}`), `C:/Users/me/${p}`, `c:/users/ME/${p.toUpperCase()}`], win, refused);
}

for (const p of [
  ".credentials.json", ".codex/auth.json", ".gemini/oauth_creds.json", ".local/share/opencode/auth.json", ".cline/data/secrets.json",
  ".pgpass", ".my.cnf", ".vault-token", ".terraformrc", ".oci/config", ".kaggle/kaggle.json", ".cache/huggingface/token",
  ".composer/auth.json", ".config/containers/auth.json", ".config/helm/registry/config.json", ".config/doctl/config.yaml", ".fly/config.yml",
  ".config/stripe/config.toml", ".config/configstore/firebase-tools.json", "Bitwarden CLI/data.json", "sops/age/keys.txt",
]) test(`A–B: ${p} in a home or a backup copy`, () => {
  homePaths(p, true);
  expectPaths([`/w/archive/${p}`], posix, true);
  expectPaths([windows(`D:/archive/${p}`)], win, true);
});

for (const p of [".config/anthropic", ".config/op"]) test(`C: ${p} and its contents`, () => {
  for (const suffix of ["", "/sub/data.txt"]) {
    homePaths(p + suffix, true);
    expectPaths([`/w/archive/${p}${suffix}`], posix, true);
    expectPaths([windows(`D:/archive/${p}${suffix}`)], win, true);
  }
});

test("A: Claude login under a non-default agent directory", () => {
  const p = "pi-foreman/claude-config/.credentials.json";
  expectPaths([`${posix.agentDir!}/${p}`], posix, true);
  expectPaths([windows(`${win.agentDir!}/${p}`)], win, true);
});

for (const p of ["src/auth.json", "AppData/Local/Temp/token.json", ".config/git/config", ".secrets", ".claude.json", ".yarnrc.yml", "gradle.properties",
  "NuGet.Config", ".bundle/config", ".config/opencode/opencode.json", ".pi/agent/extensions/x/tokens.json", ".credentials.json.example",
  ".terraformrc.md", ".config/op-notes/x", ".secrets/other-name"]) test(`open: ${p}`, () => homePaths(p, false));

test("open: a project's .config, src, and its own bare .credentials.json", () => {
  const paths = ["./src/auth.json", "./.config/tokens.json", ".credentials.json"];
  expectPaths(paths, posix, false);
  expectPaths([...paths, "src\\auth.json"], win, false);
});

for (const stem of ["auth", "token", "tokens", "access_token", "oauth_creds", "secrets"]) for (const ext of ["json", "toml"]) {
  const name = `${stem}.${ext}`;
  test(`D: settings-file name ${name} (not secret by name alone)`, () => {
    homePaths(`.config/tool/${name}`, true);
    homePaths(`project/src/${name}`, false);
    assert.equal(maybeSecret(`src/${name}`), true);
  });
}

for (const [base, atHome] of [[".config", true], [".local/share", true], [".settings", true], [".secrets", true],
  ["Application Support", false], ["AppData/Roaming", false], ["AppData/Local", false]] as const) test(`D: depth 0–2 at ${base}, depth 3 is open`, () => {
  for (const [i, sub] of ["", "a/", "a/b/", "a/b/c/"].entries()) {
    const p = `${base}/${sub}token.json`;
    homePaths(p, i < 3);
    expectPaths([`/w/archive/${p}`], posix, !atHome && i < 3);
    expectPaths([windows(`D:/archive/${p}`)], win, !atHome && i < 3);
  }
});

test("D: home and Windows profile variables", () => {
  expectPaths(["~/.config/tool/auth.json", "$HOME/.config/tool/auth.json", "${HOME}/.config/tool/auth.json"], posix, true);
  const homes = ["~", "$HOME", "${HOME}", "$home", "${hOmE}", "%USERPROFILE%", "$env:USERPROFILE", "${env:UserProfile}"];
  expectPaths(homes.map((p) => `${p}\\.local\\share\\tool\\Token.TOML`), win, true);
  const app = ["%APPDATA%", "$env:APPDATA", "${env:AppData}", "%LOCALAPPDATA%", "$env:LOCALAPPDATA", "${env:LocalAppData}"];
  expectPaths(app.map((p) => `${p}\\tool\\auth.json`), win, true);
  expectPaths(["%LOCALAPPDATA%/TEMP/token.json"], win, false);
  expectPaths([...app, "$home", "${home}"].map((p) => `${p}/.config/auth.json`), posix, false);
});

test("D: normalisation before depth and Temp checks, case folding, and a wildcard folder", () => {
  for (const env of [posix, win]) {
    expectPaths(["AppData/Local/Temp/../X/token.json", "appdata/LOCAL/X/aUtH.JSON", "~/.ConFiG/*/ToKeN.JSON", "~/.LoCaL/sHaRe/Tool/SeCrEtS.TOML"], env, true);
    expectPaths(["AppData/Local/X/../TEMP/token.json", "AppData/Local/TEMP/token.json", "AppData/Local/Temporary/a/b/token.json"], env, false);
  }
});

test("D: relative to the session at home or the known segment folder, not an unknown one", () => {
  for (const env of [posix, win]) {
    expectPaths([".config/tool/auth.json"], { ...env, cwd: env.home! }, true);
    expectPaths(["tool/token.json"], { ...env, segCwd: `${env.home!}/.config` }, true);
    expectPaths([".config/tool/auth.json", ""], { ...env, cwd: env.home!, segCwd: null }, false);
    expectPaths(["$BASE/.config/tool/auth.json", "%BASE%/.config/tool/auth.json", "`base`/.config/tool/auth.json"], { ...env, cwd: env.home! }, false);
  }
});

test("D: unknown home still checks independent bases", () => {
  const unknown = { ...win, home: undefined, segCwd: null };
  expectPaths(["~/AppData/Roaming/app/auth.json", "%APPDATA%/app/auth.json", "$env:LOCALAPPDATA/app/token.json", "$BASE/Application Support/app/auth.json"], unknown, true);
  expectPaths(["~/.config/tool/auth.json", "$home/.tool/token.json", ""], unknown, false);
});

test("D: a path in another spelling of the home folder hits even without a link walk", () => {
  const { home, cwd, put, env } = fixture();
  const alias = path.join(cwd, "profile-link");
  put(path.join(home, ".sample-settings", "tool", "token.json"));
  fs.symlinkSync(home, alias, process.platform === "win32" ? "junction" : "dir");
  const p = path.join(alias, ".sample-settings", "tool", "token.json");
  for (const read of [true, false]) assert.equal(secretPath(p, env, read, "off")?.rule, "floor-secret-path");
});

test("win32 new 8.3 names, including a spelling mixing old and new segments", () => {
  expectPaths(["C:\\Elsewhere\\APPLIC~1\\Tool\\AUTH~1.JSO", "C:\\Elsewhere\\BITWAR~1\\data.json",
    "C:\\Elsewhere\\CONFIG~1\\configstore\\FIREBA~1.JSO", "C:\\Users\\me\\CONFIG~1\\CONTAI~1\\AUTH~1.JSO"], win, true);
  expectPaths(["/elsewhere/APPLIC~1/Tool/AUTH~1.JSO", "/elsewhere/BITWAR~1/data.json"], posix, false);
});

test("win32 old 8.3 spelling survives three ambiguous short segments", () => {
  expectPaths(["C:\\elsewhere\\CONFIG~1\\CONFIG~1\\CONFIG~1\\auth.json"],
    { ...win, agentDir: "C:\\elsewhere\\config.json\\config.json\\config.json" }, true);
});

function fixture() {
  const tmp = fs.realpathSync.native(trackedTmp("pf-login-files-"));
  const home = path.join(tmp, "home");
  const cwd = path.join(tmp, "work");
  const agentDir = path.join(tmp, "agent-custom");
  const env = { cwd, home, agentDir, writeRoots: [cwd] };
  for (const d of [home, cwd, agentDir]) fs.mkdirSync(d);
  const put = (p: string, text = "invented fixture\n"): string => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
    return p;
  };
  const gate = (tool: string, input: Record<string, unknown>) => gateEvaluate(tool, input, cwd, { env: () => env }).result;
  const blockedBy = (tool: string, input: Record<string, unknown>): string | undefined => {
    const r = gate(tool, input);
    return r && "block" in r && r.block ? r.rule : undefined;
  };
  return { cwd, home, agentDir, env, put, blockedBy };
}

test("native gate: read and grep paths and shell cat hit; a bare name in the session stays free", () => {
  const { cwd, home, put, blockedBy } = fixture();
  const dir = path.join(home, "invented");
  const p = put(path.join(dir, ".credentials.json"));
  const fwd = (s: string): string => s.replaceAll("\\", "/");
  assert.equal(blockedBy("read", { path: p }), "floor-secret-path");
  assert.equal(blockedBy("grep", { path: p, pattern: "marker" }), "floor-secret-path");
  assert.equal(blockedBy("bash", { command: `cat '${fwd(p)}'` }), "floor-secret-path");
  assert.equal(blockedBy("bash", { command: `cd '${fwd(dir)}' && cat .credentials.json` }), "floor-secret-path");
  put(path.join(cwd, ".credentials.json"));
  assert.equal(blockedBy("bash", { command: "cat .credentials.json" }), undefined);
});

test("native gate: a harmless link to a new login path is refused", () => {
  const { cwd, home, put, blockedBy } = fixture();
  const target = put(path.join(home, ".gemini", "oauth_creds.json"));
  const link = path.join(cwd, "notes");
  fs.symlinkSync(path.dirname(target), link, process.platform === "win32" ? "junction" : "dir");
  assert.equal(blockedBy("read", { path: path.join(link, path.basename(target)) }), "floor-secret-path");
});

test("Windows CI uses the default AppData folders assumed by D", { skip: process.platform !== "win32" || !process.env.CI }, () => {
  const { USERPROFILE, APPDATA, LOCALAPPDATA } = process.env;
  assert.ok(USERPROFILE && APPDATA && LOCALAPPDATA, "Windows CI supplies the profile variables");
  const norm = (p: string): string => path.win32.normalize(p).toLowerCase();
  assert.ok(norm(APPDATA) === norm(path.win32.join(USERPROFILE, "AppData", "Roaming")), "APPDATA is in its default place");
  assert.ok(norm(LOCALAPPDATA) === norm(path.win32.join(USERPROFILE, "AppData", "Local")), "LOCALAPPDATA is in its default place");
});

test("native D: case-insensitive settings names with either separator", () => {
  const { home, put, env } = fixture();
  const p = put(path.join(home, "aPPdATA", "rOAMING", "tool", "ToKeN.JsOn"));
  expectPaths([p, p.replaceAll("\\", "/"), windows(p)], env, true);
});

test("judge reads withhold a new login file, not just a pre-existing exclusion", () => {
  const { cwd, put, env } = fixture();
  const marker = "invented judge read content";
  const p = put(path.join(cwd, "sops", "age", "keys.txt"), marker);
  const scope = judgeReadScope({ ...env, worktree: cwd, platform: process.platform, config: {} })!;
  const r = readPaths([p], scope, { left: MAX_READ_BUDGET });
  assert.equal(r.records[0].outcome, "withheld");
  assert.ok(!r.blocks[0].body.includes(marker));
});

test("the harness still finds its invented bridge login without asking the tool gate", () => {
  const { agentDir, put, blockedBy } = fixture();
  const dir = isolationDir(agentDir);
  const p = put(path.join(dir, ".credentials.json"), "{}");
  assert.equal(loginSigns(dir, { env: {}, platform: process.platform, keychain: () => false }).next().value, "credentials file");
  assert.equal(blockedBy("read", { path: p }), "floor-secret-path");
});
