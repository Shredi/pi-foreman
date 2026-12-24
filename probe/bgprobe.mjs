// Background tasks through a real Pi session with the replay suite's fake model. Usage: <runtime> probe/bgprobe.mjs <runtime program> <repo root>
// Task 1 prints and ends. Task 2 starts a child process of its own and runs past its time limit; both processes must be gone afterwards.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const [runtime, root] = [process.argv[2], path.resolve(process.argv[3] ?? ".")];
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "bgprobe-")));
const cwd = path.join(tmp, "work");
const agent = path.join(tmp, "agent");
fs.mkdirSync(cwd);
fs.mkdirSync(agent);
fs.writeFileSync(path.join(cwd, "sleeper.mjs"), `import { spawn } from "node:child_process"; import * as fs from "node:fs";
if (process.argv[2] === "inner") { fs.writeFileSync("inner.pid", String(process.pid)); }
else { fs.writeFileSync("outer.pid", String(process.pid)); spawn(process.execPath, ["sleeper.mjs", "inner"], { stdio: "ignore" }); }
setTimeout(() => {}, 90000);
`);
const script = path.join(tmp, "script.json");
fs.writeFileSync(script, JSON.stringify({ foreman: { bg: [
  { tools: [{ name: "bg_run", arguments: { name: "short probe", command: "echo bg-ok", isAgent: false, notifyOnCompletion: false } }] },
  { tools: [{ name: "bg_run", arguments: { name: "long probe", command: "node sleeper.mjs", isAgent: false, timeoutSeconds: 5, notifyOnCompletion: false } }] },
  { tools: [{ name: "bash", arguments: { command: "sleep 14" } }] },
  { tools: [{ name: "bg_status", arguments: {} }] },
  { text: "probe done" },
] } }));
const cli = path.join(root, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const args = [cli, "--mode", "json", "--no-session", "-e", path.join(root, "tests/replay/fake_provider.ts"), "-e", path.join(root, "node_modules/pi-background-tasks"),
  "--model", "foreman-fake/foreman", "-p", "[[replay:bg]] start"];
const r = spawnSync(runtime, args, { cwd, encoding: "utf8", timeout: 120000, stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, PI_CODING_AGENT_DIR: agent, FOREMAN_FAKE_SCRIPT: script, PI_OFFLINE: "1" } });
const walk = (d) => fs.existsSync(d) ? fs.readdirSync(d, { recursive: true }).map(String).filter((f) => f.endsWith(".output")).map((f) => path.join(d, f)) : [];
const outputs = walk(path.join(cwd, ".pi")).map((f) => fs.readFileSync(f, "utf8").trim());
const alive = (n) => { try { const pid = Number(fs.readFileSync(path.join(cwd, n), "utf8")); try { process.kill(pid, 0); return "alive"; } catch (e) { return e.code === "ESRCH" ? "gone" : String(e.code); } } catch { return "never started"; } };
const status = r.stdout.split("\n").filter((l) => l.includes('"tool_execution_end"') && l.includes('"bg_status"')).map((l) => { try { return JSON.stringify(JSON.parse(l).result.content); } catch { return l; } }).join(" ");
const result = { exit: r.status, printed: outputs.some((o) => o.includes("bg-ok")), completed: /completed/i.test(status), timedOut: /failed|killed|timed? ?out/i.test(status), outer: alive("outer.pid"), inner: alive("inner.pid") };
const ok = result.exit === 0 && result.printed && result.completed && result.timedOut && result.outer === "gone" && result.inner === "gone";
const version = spawnSync(runtime, ['-p', '(process.versions.bun ? "bun " : "node ") + (process.versions.bun ?? process.version)'], { encoding: "utf8" }).stdout.trim();
console.log(`${ok ? "PASS" : "FAIL"} ${version} on ${process.platform}: ${JSON.stringify(result)}`);
console.log(`  status: ${status.slice(0, 700)}`);
if (!ok) console.log(r.stderr.slice(-1500), r.stdout.slice(-800));
for (const n of ["outer.pid", "inner.pid"]) try { process.kill(Number(fs.readFileSync(path.join(cwd, n), "utf8"))); } catch {}
process.exitCode = ok ? 0 : 1;
