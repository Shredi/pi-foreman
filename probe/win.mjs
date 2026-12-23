// Windows behaviour behind the harness: file sharing, process trees, argument quoting, paths. Only temp files.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const out = {};
const t = async (name, fn) => { try { out[name] = await fn(); } catch (e) { out[name] = `THROWS ${e.code ?? e.name}: ${String(e.message).slice(0, 120)}`; } };
const code = (fn) => { try { fn(); return "ok"; } catch (e) { return e.code; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const d = fs.mkdtempSync(path.join(os.tmpdir(), "bunwin-"));
const echo = path.join(d, "echo.mjs");
fs.writeFileSync(echo, "console.log(JSON.stringify(process.argv.slice(2)))\n");
const wait = path.join(d, "wait.mjs");
fs.writeFileSync(wait, "setTimeout(() => {}, 60000)\n");
const args = ["plain", "two words", 'say "hi"', "back\\slash\\", 'end\\"q', "per%PATH%cent", "car^et", "a&b|c", "", "üñ"];

await t("argv round trip", () => { const r = spawnSync(process.execPath, [echo, ...args], { encoding: "utf8" }); return r.stdout.trim() === JSON.stringify(args) ? "exact" : r.stdout.trim(); });
fs.writeFileSync(path.join(d, "tool.cmd"), "@echo off\r\necho cmd-ran %*\r\n");
await t("spawn .cmd without shell", () => { const r = spawnSync(path.join(d, "tool.cmd"), ["x"], { encoding: "utf8" }); return r.error?.code ?? r.stdout.trim(); });
await t("spawn .cmd with shell", () => { const r = spawnSync(`"${path.join(d, "tool.cmd")}"`, ["x"], { encoding: "utf8", shell: true }); return r.error?.code ?? r.stdout.trim(); });
await t("bare name finds .cmd (no shell)", () => { const r = spawnSync("tool", ["x"], { encoding: "utf8", env: { ...process.env, PATH: `${d};${process.env.PATH}` } }); return r.error?.code ?? r.stdout.trim(); });
await t("windowsVerbatimArguments", () => { const r = spawnSync("cmd.exe", ["/d", "/s", "/c", `""${path.join(d, "tool.cmd")}" "a b""`], { encoding: "utf8", windowsVerbatimArguments: true }); return r.stdout.trim(); });
await t("env keys ignore case", () => `${process.env.path === process.env.PATH} ${process.env.systemroot !== undefined}`);

const f = path.join(d, "held.txt");
fs.writeFileSync(f, "x");
const fd = fs.openSync(f, "r+");
await t("rename onto a held file", () => { const n = path.join(d, "new.txt"); fs.writeFileSync(n, "y"); return code(() => fs.renameSync(n, f)); });
await t("rename a held file", () => code(() => fs.renameSync(f, path.join(d, "moved.txt"))));
await t("unlink a held file", () => code(() => fs.unlinkSync(fs.existsSync(f) ? f : path.join(d, "moved.txt"))));
fs.closeSync(fd);
await t("wx on an existing file", () => { const l = path.join(d, "lock"); fs.closeSync(fs.openSync(l, "wx")); return code(() => fs.openSync(l, "wx")); });
await t("mkdir on an existing dir", () => { const l = path.join(d, "lockdir"); fs.mkdirSync(l); return code(() => fs.mkdirSync(l)); });
await t("rmdir while a child has it as cwd", async () => { const c = path.join(d, "cwd"); fs.mkdirSync(c); const p = spawn(process.execPath, [wait], { cwd: c, stdio: "ignore" }); await sleep(700); const r = code(() => fs.rmdirSync(c)); p.kill(); await sleep(300); return r; });

await t("kill() ends the child", async () => { const p = spawn(process.execPath, [wait], { stdio: "ignore" }); const end = new Promise((r) => p.on("exit", (c, s) => r(`code ${c} signal ${s}`))); await sleep(500); p.kill("SIGTERM"); return Promise.race([end, sleep(5000).then(() => "still alive")]); });
const tree = path.join(d, "tree.mjs");
fs.writeFileSync(tree, `import { spawn } from "node:child_process";
const detached = process.argv[2] === "detached";
const p = spawn(process.execPath, [${JSON.stringify(wait)}], { detached, stdio: "ignore", windowsHide: true });
if (detached) p.unref();
console.log(p.pid);
if (process.argv[3] === "stay") setTimeout(() => {}, 60000); else setTimeout(() => process.exit(0), 300);
`);
const grandchild = async (mode, after) => {
  const p = spawn(process.execPath, [tree, mode, after], { stdio: ["ignore", "pipe", "ignore"] });
  const pid = Number(await new Promise((r) => p.stdout.once("data", (b) => r(String(b).trim()))));
  return { p, pid };
};
const drop = (pid) => spawnSync("taskkill", ["/F", "/PID", String(pid)]);
for (const mode of ["detached", "attached"]) {
  await t(`${mode} grandchild after its parent exits`, async () => { const { p, pid } = await grandchild(mode, "exit"); await new Promise((r) => (p.exitCode === null ? p.on("exit", r) : r())); await sleep(800); const a = alive(pid); drop(pid); return a ? "alive" : "gone"; });
  await t(`${mode} grandchild after kill() of its parent`, async () => { const { p, pid } = await grandchild(mode, "stay"); await sleep(300); p.kill(); await sleep(800); const a = alive(pid); drop(pid); return a ? "alive" : "gone"; });
}
await t("taskkill /T ends the tree", async () => { const { p, pid } = await grandchild("attached", "stay"); await sleep(300); const r = spawnSync("taskkill", ["/T", "/F", "/PID", String(p.pid)]); await sleep(800); const a = alive(pid); if (a) drop(pid); return `exit ${r.status}, grandchild ${a ? "alive" : "gone"}`; });

fs.mkdirSync(path.join(d, "Sub"));
await t("realpath other case", () => path.basename(fs.realpathSync(path.join(d, "SUB"))));
await t("realpath.native other case", () => path.basename(fs.realpathSync.native(path.join(d, "SUB"))));
await t("realpath lower drive letter", () => fs.realpathSync(d[0].toLowerCase() + d.slice(1))[0] === d[0] ? "given upper case" : "kept lower case");
await t("tmpdir has a short 8.3 name", () => String(/~\d/.test(os.tmpdir())));
await t("realpath expands a short name", () => String(!/~\d/.test(fs.realpathSync(d))));
await t("realpath.native expands a short name", () => String(!/~\d/.test(fs.realpathSync.native(d))));
await t("junction", () => { const j = path.join(d, "junc"); fs.symlinkSync(path.join(d, "Sub"), j, "junction"); return `${fs.lstatSync(j).isSymbolicLink()} ${path.basename(fs.realpathSync(j))}`; });
await t("path over 260 characters", () => { const deep = path.join(d, ...Array.from({ length: 6 }, () => "x".repeat(50))); fs.mkdirSync(deep, { recursive: true }); fs.writeFileSync(path.join(deep, "f"), "1"); return fs.readFileSync(path.join(deep, "f"), "utf8"); });
await t("homedir after USERPROFILE change", () => { const o = process.env.USERPROFILE; process.env.USERPROFILE = "C:\\other"; const h = os.homedir(); process.env.USERPROFILE = o; return h === "C:\\other" ? "follows env" : "keeps start value"; });

console.log(process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`);
for (const [k, v] of Object.entries(out)) console.log(`${k.padEnd(48)} ${v}`);
process.exit(0);
