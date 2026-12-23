// Minimal Node-versus-Bun behaviour probes behind the failing test classes. Writes only into a fresh temp dir.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as mod from "node:module";
import { spawnSync, spawn } from "node:child_process";

const out = {};
const t = (name, fn) => { try { out[name] = fn(); } catch (e) { out[name] = `THROWS ${e.code ?? e.name}: ${String(e.message).slice(0, 140)}`; } };
const d = fs.mkdtempSync(path.join(os.tmpdir(), "bunmicro-"));
fs.writeFileSync(path.join(d, "f.txt"), "x");
fs.mkdirSync(path.join(d, "Sub"));

t("runtime", () => `${process.versions.bun ? "bun " + process.versions.bun : "node"} ${process.version}`);
t("readdir buffer+dirent name", () => { const e = fs.readdirSync(d, { withFileTypes: true, encoding: "buffer" })[0]; return `${Buffer.isBuffer(e.name) ? "Buffer" : typeof e.name}`; });
t("readdir buffer plain", () => { const e = fs.readdirSync(d, { encoding: "buffer" })[0]; return Buffer.isBuffer(e) ? "Buffer" : typeof e; });
t("readdir Buffer path", () => fs.readdirSync(Buffer.from(d)).join());
t("mkdir -p missing/../f.txt", () => String(fs.mkdirSync(d + "/missing/../f.txt", { recursive: true })));
t("missing/ left behind", () => fs.existsSync(d + "/missing"));
t("realpath.native other case", () => path.basename(fs.realpathSync.native(path.join(d, "SUB"))));
t("realpath other case", () => path.basename(fs.realpathSync(path.join(d, "SUB"))));
t("module.registerHooks", () => typeof mod.registerHooks);
t("module.register", () => typeof mod.register);
t("module.stripTypeScriptTypes", () => typeof mod.stripTypeScriptTypes);
t("module.enableCompileCache", () => typeof mod.enableCompileCache);
t("NODE_TEST_CONTEXT", () => String(process.env.NODE_TEST_CONTEXT));
t("deep recursion depth", () => { let n = 0; const f = () => { n++; f(); }; try { f(); } catch (e) { return `${e.name} after >${10 ** Math.floor(Math.log10(n))}`; } });
t("process.title set", () => { process.title = "abc"; return process.title; });
t("lone surrogate in argv", () => spawnSync(process.execPath, ["-e", "console.log(JSON.stringify(process.argv.at(-1)))", "a\ud800b"], { encoding: "utf8" }).stdout.trim());
t("spawnSync ENOENT", () => spawnSync("no-such-program-xyz", []).error?.code);
t("spawnSync timeout", () => { const r = spawnSync("sleep", ["3"], { timeout: 200 }); return `${r.error?.code} ${r.signal} ${r.status}`; });
t("open wx twice", () => { const p = path.join(d, "l"); fs.closeSync(fs.openSync(p, "wx")); try { fs.openSync(p, "wx"); return "no error"; } catch (e) { return e.code; } });
t("O_NOFOLLOW symlink", () => { fs.symlinkSync("f.txt", path.join(d, "ln")); try { fs.openSync(path.join(d, "ln"), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); return "opened"; } catch (e) { return e.code; } });
t("umask/mode 0600", () => { const p = path.join(d, "m"); fs.writeFileSync(p, "", { mode: 0o600 }); return (fs.statSync(p).mode & 0o777).toString(8); });
t("rename over dir", () => { try { fs.renameSync(path.join(d, "f.txt"), path.join(d, "Sub")); return "ok"; } catch (e) { return e.code; } });
t("node:sqlite", () => typeof process.getBuiltinModule("node:sqlite")?.DatabaseSync);
t("execArgv", () => JSON.stringify(process.execArgv));
t("detached group", () => { const c = spawn("sleep", ["5"], { detached: true, stdio: "ignore" }); try { process.kill(-c.pid, "SIGTERM"); return "group killed"; } catch (e) { return e.code; } finally { c.unref(); } });
for (const [k, v] of Object.entries(out)) console.log(`${k.padEnd(32)} ${v}`);
