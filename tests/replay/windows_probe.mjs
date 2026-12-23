// Temporary, manually dispatched Windows diagnostics. Workers never write directly to the job log.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { killTree, resolveProgram } from "../../scripts/foreman_test_run.mjs";

const win = process.platform === "win32";
const repo = path.resolve(import.meta.dirname, "../..");
const script = path.join(repo, "scripts", "foreman_test_run.mjs");
const exe = process.execPath;
const self = import.meta.filename;
const python = win ? "python" : "python3";
const childEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(FOREMAN_|PI_SUBAGENTS_|NODE_OPTIONS$|NODE_(DISABLE_)?COMPILE_CACHE$)/i.test(key)));
if (process.env.FOREMAN_PI_CLI) childEnv.FOREMAN_PI_CLI = process.env.FOREMAN_PI_CLI;
else {
  const bundled = path.join(repo, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
  if (fs.existsSync(bundled)) childEnv.FOREMAN_PI_CLI = bundled;
}
const subagents = "../../node_modules/pi-subagents/src/runs/shared/";
const diag = (e) => ({ code: e?.code, error: e?.message ?? String(e) });
const attempt = (fn) => { try { return { answer: fn() }; } catch (e) { return diag(e); } };
const tmpEnv = (dir) => ({ TMPDIR: dir, TMP: dir, TEMP: dir });
function envWith(changes, base = childEnv) {
  const keys = new Set(Object.keys(changes).map((key) => key.toUpperCase()));
  return { ...Object.fromEntries(Object.entries(base).filter(([key]) => !keys.has(key.toUpperCase()))), ...Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined)) };
}

function launch(program, args, { ms = 12_000, env = childEnv, cwd = repo, detached = false, log, inherit = false } = {}) {
  const fd = log ? fs.openSync(log, "w") : undefined;
  let child;
  try {
    const stdio = inherit ? "inherit" : fd === undefined ? ["pipe", "pipe", "pipe"] : ["ignore", fd, fd];
    child = spawn(program, args, { cwd, env, detached, windowsHide: true, stdio });
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  const result = { stdout: "", stderr: "", exit: null, signal: null, timedOut: false };
  child.stdin?.on("error", () => {});
  for (const stream of ["stdout", "stderr"]) child[stream]?.setEncoding("utf8").on("data", (text) => { result[stream] += text; });
  const done = new Promise((resolve) => {
    let cleanup;
    const timer = setTimeout(() => {
      result.timedOut = true;
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        cleanup = killTree(child.pid, { graceMs: 200, spawnSync: (p, a, opts) => spawnSync(p, a, { ...opts, timeout: 5000, windowsHide: true }), stderr: { write: (text) => { result.stderr += text; } } });
        child.kill("SIGKILL");
      }
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy();
      // Do not wait indefinitely even if the OS has not reported the kill yet.
      void Promise.resolve(cleanup).then(() => resolve(result));
    }, ms);
    child.on("error", (e) => Object.assign(result, diag(e)));
    child.once("close", (exit, signal) => {
      clearTimeout(timer);
      Object.assign(result, { exit, signal });
      void Promise.resolve(cleanup).then(() => resolve(result));
    });
  });
  return { child, result, done };
}
function run(program, args, opts) {
  const p = launch(program, args, opts);
  p.child.stdin?.end();
  return p.done;
}
const runPy = (code, args = [], opts) => run(python, ["-B", "-u", "-c", code, ...args], opts);
const worker = (mode, args, opts) => run(exe, [self, mode, ...args], opts);
const read = (file) => fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
function jsonResult(r, prefix = "") {
  const line = r.stdout.trimEnd().split(/\r?\n/).findLast((s) => s.startsWith(prefix));
  if (r.exit !== 0 || !line) throw new Error(JSON.stringify(r));
  return JSON.parse(line.slice(prefix.length));
}
async function until(get, ms) {
  const end = performance.now() + ms;
  do {
    const value = get();
    if (value) return value;
    await sleep(20);
  } while (performance.now() < end);
  return null;
}

const shortPathsCode = `
import ctypes, json, os, sys
f = ctypes.windll.kernel32.GetShortPathNameW
f.argtypes = [ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.c_uint]
answers = {}
for p in sys.argv[1:]:
    buf = ctypes.create_unicode_buffer(32768)
    n = f(p, buf, len(buf))
    if n: answers[p] = buf.value
    elif os.path.exists(p): raise OSError('GetShortPathNameW failed')
print(json.dumps(answers))
`;
async function masker() {
  const homes = [...new Set([os.homedir(), process.env.HOME, process.env.USERPROFILE, ...[os.homedir(), process.env.HOME, process.env.USERPROFILE].filter(Boolean).map((p) => attempt(() => fs.realpathSync.native(p)).answer)].filter(Boolean))];
  const names = [os.userInfo().username, process.env.USERNAME, process.env.USER, process.env.LOGNAME, os.hostname(), process.env.HOSTNAME, process.env.COMPUTERNAME];
  if (win) {
    const aliases = jsonResult(await runPy(shortPathsCode, homes));
    for (const [long, short] of Object.entries(aliases)) {
      homes.push(short);
      if (path.basename(long).toLowerCase() !== path.basename(short).toLowerCase()) names.push(path.basename(short));
    }
  }
  names.push(...names.filter(Boolean).filter((s) => s.includes(".")).map((s) => s.split(".")[0]));
  // Match mixed separators, as well as paths inside nested JSON and file URLs.
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const variants = [...new Set([...homes, ...names].filter(Boolean).flatMap((s) => [s, encodeURI(s.replaceAll("\\", "/")), encodeURIComponent(s)]))];
  const pattern = new RegExp(variants.sort((a, b) => b.length - a.length).map((s) => s.split(/[\\/]+/).map(esc).join(String.raw`(?:\\+|/+)`)).join("|"), "giu");
  const mask = (value) => typeof value === "string" ? value.replace(pattern, "<masked>") : Array.isArray(value) ? value.map(mask) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [mask(k), mask(v)])) : value;
  return mask;
}

function fileCount(dir) {
  if (!fs.existsSync(dir)) return 0;
  return fs.readdirSync(dir, { withFileTypes: true, recursive: true }).filter((d) => d.isFile()).length;
}
async function boot(nodeCache, jitiCache) {
  const { Rig } = await import("./driver.ts");
  const rig = new Rig("windows-probe", { turns: [] });
  let pi;
  try {
    const node = nodeCache || path.join(rig.tmp, "node-compile-cache");
    const jiti = jitiCache || path.join(rig.tmp, "jiti");
    const counts = () => ({ node: fileCount(node), jiti: fileCount(jiti) });
    if (jitiCache) fs.symlinkSync(jitiCache, path.join(rig.tmp, "jiti"), win ? "junction" : "dir");
    const before = counts();
    const t = performance.now();
    let measurement;
    try {
      pi = await rig.start(undefined, { env: nodeCache ? { NODE_COMPILE_CACHE: nodeCache } : {} });
      const answer = !!(await pi.sessionId(180));
      measurement = { status: answer ? "answered" : "missing session id", seconds: (performance.now() - t) / 1000 };
    } catch (e) {
      measurement = { status: "error", seconds: (performance.now() - t) / 1000, ...diag(e) };
    }
    await pi?.close(5); // Node flushes its cache on exit.
    return { ...measurement, before, after: counts() };
  } finally {
    await rig.close();
  }
}
async function p9(dir, emit) {
  const caches = (name) => ["node", "jiti"].map((cache) => {
    const folder = path.join(dir, name, cache);
    fs.mkdirSync(folder, { recursive: true });
    return folder;
  });
  const [node] = caches("node-only");
  const both = caches("both");
  const empty = caches("empty-shared");
  const env = envWith({ PI_FOREMAN_TEST_TMP: dir, FOREMAN_REPLAY_KEEP: undefined });
  async function group(label, count, cache = []) {
    const results = await Promise.all(Array.from({ length: count }, () => worker("boot", [cache[0] ?? "", cache[1] ?? ""], { env, ms: 230_000 })));
    results.forEach((result, i) => {
      const measurement = attempt(() => jsonResult(result, "RESULT ")).answer ?? { status: "error", result };
      emit({ label, start: i + 1, concurrent: count, ...measurement });
    });
  }
  await group("cold-1", 1);
  await group("cold-2", 1);
  await group("node-only-fill", 1, [node]);
  await group("node-only-warm", 1, [node]);
  await group("both-fill", 1, both);
  await group("both-warm", 1, both);
  await group("parallel-cold", 2);
  await group("parallel-node-only-warm", 2, [node]);
  await group("parallel-warm", 2, both);
  await group("parallel-empty-shared", 2, empty);
  await group("after-parallel-empty-shared", 1, empty);
}

const psLiteral = (text) => `'${text.replaceAll("'", "''")}'`;
const powershell = (program, code, env) => run(program, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(code, "utf16le").toString("base64")], { env });
async function p1(dir, emit) {
  const file = path.join(dir, "content");
  fs.writeFileSync(file, "abc");
  const custom = path.join(dir, "modules");
  const moduleDir = path.join(custom, "ProbeCustom");
  fs.mkdirSync(moduleDir, { recursive: true });
  fs.writeFileSync(path.join(moduleDir, "ProbeCustom.psm1"), "function Get-ProbeCustom { 'probe-custom-ok' }\n");
  const parent = await powershell("pwsh", "[Console]::WriteLine($env:PSModulePath)");
  if (parent.exit !== 0) throw new Error(JSON.stringify(parent));
  const inherited = parent.stdout.trim();
  const entries = inherited.split(path.delimiter);
  const removed = entries.filter((entry) => {
    const p = path.resolve(entry);
    return path.basename(p).toLowerCase() === "modules" && fs.existsSync(path.join(path.dirname(p), "pwsh.exe"));
  });
  emit({ inherited, removed, utilityFolders: entries.filter((entry) => fs.existsSync(path.join(entry, "Microsoft.PowerShell.Utility"))) });
  const filtered = entries.filter((entry) => !removed.includes(entry)).join(path.delimiter);
  const hashCode = `$ErrorActionPreference = 'Stop'; $hash = (Get-FileHash -LiteralPath ${psLiteral(file)} -Algorithm SHA256).Hash; [Console]::WriteLine($hash); [Console]::WriteLine((Get-Command Get-FileHash).Source)`;
  for (const shell of ["powershell.exe", "pwsh"]) {
    for (const [label, value] of [["inherited", inherited], ["filtered", filtered], ["absent", undefined]]) {
      const env = envWith({ PSModulePath: value });
      const hash = await powershell(shell, hashCode, env);
      const effectivePath = await powershell(shell, "[Console]::WriteLine($env:PSModulePath)", env);
      const [answer, source] = hash.stdout.trim().split(/\r?\n/);
      const passed = hash.exit === 0 && answer.toLowerCase() === "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" && source === "Microsoft.PowerShell.Utility";
      emit({ shell, label, passed, hash, effectivePath });
    }
  }
  const customPath = [custom, ...entries].filter((entry) => !removed.includes(entry)).join(path.delimiter);
  const result = await powershell("pwsh", "$ErrorActionPreference = 'Stop'; Import-Module ProbeCustom; [Console]::WriteLine((Get-ProbeCustom))", envWith({ PSModulePath: customPath }));
  emit({ shell: "pwsh", label: "filtered-with-custom-module", passed: result.exit === 0 && result.stdout.trim() === "probe-custom-ok", result });
}

async function p2(dir, emit) {
  const { execTestRun } = await import("../../extensions/core-adapter/testruntool.ts");
  const commands = {
    word: ["probe", []],
    quotes: [`probe "two words" 'a "quote"'`, ["two words", 'a "quote"']],
    lines: ["tag=two\nprobe \"$tag lines\"", ["two lines"]],
    pipe: ["printf '%s\\n' left | probe right", ["right"]],
  };
  const programs = { bare: "bash" };
  if (win) {
    const git = await run("git", ["--exec-path"]);
    const anchors = [git.exit === 0 && git.stdout.trim(), resolveProgram("git", dir, childEnv)].filter(Boolean);
    let root;
    for (const anchor of anchors) {
      let at = path.resolve(anchor);
      while (path.dirname(at) !== at && !root) {
        if (["bin", "usr/bin"].every((part) => fs.existsSync(path.join(at, part, "bash.exe")))) root = at;
        at = path.dirname(at);
      }
    }
    if (root) Object.assign(programs, { gitBin: path.join(root, "bin/bash.exe"), gitUsrBin: path.join(root, "usr/bin/bash.exe") });
    else emit({ status: "error", error: "Git Bash install not found", git, anchors });
  }
  fs.writeFileSync(path.join(dir, "setup.sh"), `probe() {
  : > "$PROBE_MARKER"
  if (( $# )); then printf '%s\\0' "$@" >> "$PROBE_MARKER"; fi
  printf 'probe-stdout\\n'
  printf 'probe-stderr\\n' >&2
  exit 7
}
`);
  for (const [program, file] of Object.entries(programs)) {
    emit({ program, file, resolved: resolveProgram(file, dir, childEnv) ?? null });
    for (const [form, [command, expected]] of Object.entries(commands)) {
      for (const mode of ["wrapper-foreground", "wrapper-detached", "tool-foreground", "tool-detached", "direct-inherit", "direct-pipes"]) {
        const key = `${program}-${form}-${mode}`;
        const work = path.join(dir, key);
        fs.mkdirSync(work);
        const marker = path.join(work, "args");
        const env = envWith({ BASH_ENV: "../setup.sh", PROBE_MARKER: "args", FOREMAN_TEST_LOCK_DIR: path.join(work, "state"), FOREMAN_TEST_REUSE: "0", FOREMAN_OUT: work });
        const argv = [file, "-c", command];
        let started;
        let result;
        let stop;
        const wrap = (args, ms) => run(exe, [script, ...args], { cwd: work, env, ms });
        const tool = (call) => execTestRun(call, { script, cwd: work, env, signal: AbortSignal.timeout(11_000) });
        try {
          if (mode === "wrapper-foreground") result = await wrap(["--timeout", "8", "--exec", "--", ...argv], 12_000);
          else if (mode === "tool-foreground") result = await tool({ action: "run", command: argv, timeout: 8 });
          else if (mode.endsWith("detached")) {
            started = mode.startsWith("wrapper") ? await wrap(["--detach", "--exec", "--", ...argv]) : await tool({ action: "run", command: argv, detach: true });
            const id = started.id ?? /foreman_test_run: run (\S+) detached/.exec(started.stdout ?? "")?.[1];
            if (id) {
              try {
                const finished = path.join(work, "state", "test-history", `${id}.done.json`);
                await until(() => fs.existsSync(finished), 4000);
                result = mode.startsWith("wrapper") ? await wrap(["--wait", id, "--max", "4"]) : await tool({ action: "wait", id, max: 4 });
              } finally {
                if (!/done, exit \d+/.test(result?.stdout ?? result?.text ?? "")) stop = await wrap(["--stop", id], 18_000);
              }
            } else {
              // Only this case uses the lock dir. A launcher killed before printing its id can still have registered a worker.
              const records = path.join(work, "state", "test-runs");
              if (fs.existsSync(records)) {
                const ids = fs.readdirSync(records).filter((name) => /^[a-z0-9-]+\.json$/.test(name)).map((name) => path.basename(name, ".json"));
                stop = await Promise.all(ids.map((runId) => wrap(["--stop", runId], 18_000)));
              }
            }
          } else {
            const log = path.join(work, "direct.log");
            const status = path.join(work, "direct.json");
            started = await worker("direct", [mode, status, ...argv], { env, cwd: work, detached: true, log, ms: 14_000 });
            result = { ...JSON.parse(read(status) ?? "{}"), log: read(log) };
          }
        } catch (e) {
          result = diag(e);
        }
        const raw = read(marker);
        const actual = raw === null ? null : raw === "" ? [] : raw.slice(0, -1).split("\0");
        const text = JSON.stringify(result ?? {});
        emit({ program, form, mode, command, expected, actual, argsMatch: JSON.stringify(actual) === JSON.stringify(expected), stdoutKept: text.includes("probe-stdout"), stderrKept: text.includes("probe-stderr"), started, result, stop });
      }
    }
  }
  if (!win) emit({ status: "skipped", reason: "Git-for-Windows launchers are Windows-only" });
}

const holdFile = `
import json, sys
print('ready', flush=True)
with open(json.loads(sys.stdin.readline()), 'rb'):
    print('held', flush=True)
    sys.stdin.readline()
print('released', flush=True)
`;
async function p3(dir, emit) {
  const { LiveState } = await import("../../extensions/core-adapter/livestate.ts");
  for (const label of ["control", "reader-scheduled", "reader-immediate"]) {
    let live;
    let reader;
    let rename;
    const realRename = fs.renameSync;
    try {
      if (label !== "control") {
        // Prestart Python so interpreter startup does not spend the one-second write gap.
        reader = launch(python, ["-B", "-u", "-c", holdFile], { ms: 24_000 });
        if (!(await until(() => reader.result.stdout.includes("ready"), 6000))) throw new Error(`reader did not start: ${JSON.stringify(reader.result)}`);
      }
      const start = performance.now();
      live = LiveState.start({ agentDir: dir, sessionId: label, cwd: dir, mode: "rpc", env: {} }, () => []);
      const state = () => attempt(() => JSON.parse(fs.readFileSync(live.file, "utf8")).state);
      const idle = state();
      fs.renameSync = (src, dest) => {
        if (dest !== live.file) return realRename(src, dest);
        try {
          realRename(src, dest);
          rename = { status: "renamed" };
        } catch (e) {
          rename = { status: "refused", ...diag(e) };
          throw e;
        }
      };
      if (reader) {
        reader.child.stdin.write(`${JSON.stringify(live.file)}\n`);
        if (!(await until(() => reader.result.stdout.includes("held"), 6000))) throw new Error(`reader did not hold the file: ${JSON.stringify(reader.result)}`);
      }
      if (label === "reader-immediate") await sleep(1100);
      const blockedAfterMs = performance.now() - start;
      live.setBlocked(true);
      const insideSetBlocked = !!rename;
      if (!(await until(() => rename, 10_000))) throw new Error("probe fault: no rename attempt within 10 seconds");
      // Neither reader is released until after the real rename attempt, including the scheduled case.
      reader?.child.stdin.end("release\n");
      const released = await reader?.done;
      const immediate = state();
      if (reader) await sleep(5000);
      emit({ label, idle, blockedAfterMs, insideSetBlocked, rename, released, immediate, after5s: reader ? state() : undefined });
    } catch (e) {
      emit({ label, status: "error", ...diag(e) });
    } finally {
      reader?.child.stdin.end();
      await reader?.done;
      fs.renameSync = realRename;
      live?.stop();
    }
  }
}

async function p4(dir, emit) {
  const long = path.join(dir, "Windows Probe Long Temp Name");
  fs.mkdirSync(long);
  const short = jsonResult(await runPy(shortPathsCode, [long]))[long];
  if (!short || short.toLowerCase() === long.toLowerCase()) {
    emit({ status: "skipped", reason: "no distinct 8.3 spelling on this volume" });
    return;
  }
  for (const [from, to] of [["short", "long"], ["long", "short"], ["long", "long"], ["short", "short"]]) {
    const spelling = { short, long };
    const inTemp = (which) => ({ env: envWith(tmpEnv(spelling[which])) });
    const made = await worker("fanout-create", [], inTemp(from));
    const descriptor = attempt(() => jsonResult(made, "RESULT ")).answer;
    const checked = descriptor ? await worker("fanout-validate", [JSON.stringify(descriptor)], inTemp(to)) : null;
    emit({ from, to, implementation: "pi-subagents", created: descriptor ?? made, validated: checked && (attempt(() => jsonResult(checked, "RESULT ")).answer ?? checked) });
  }
}

const holdDirectory = `
import os, sys
if sys.platform == 'win32':
    import ctypes as c
    from ctypes import wintypes as w
    kernel = c.WinDLL('kernel32', use_last_error=True)
    create_file = kernel.CreateFileW
    create_file.argtypes = [w.LPCWSTR, w.DWORD, w.DWORD, w.LPVOID, w.DWORD, w.DWORD, w.HANDLE]
    create_file.restype = w.HANDLE
    kernel.CloseHandle.argtypes = [w.HANDLE]
    # FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE; FILE_FLAG_BACKUP_SEMANTICS
    h = create_file(sys.argv[1], 0, 7, None, 3, 0x02000000, None)
    if h == c.c_void_p(-1).value: raise c.WinError(c.get_last_error())
    close = lambda: kernel.CloseHandle(h)
else:
    h = os.open(sys.argv[1], os.O_RDONLY)
    close = lambda: os.close(h)
try:
    print('held', flush=True)
    sys.stdin.readline()
finally:
    close()
print('released', flush=True)
`;
async function nested(dir) {
  process.env.PI_SUBAGENTS_TEMP_ROOT = dir;
  const { createNestedRoute, projectNestedEvents } = await import(`${subagents}nested-events.js`);
  const route = createNestedRoute("probe");
  const observe = () => ({ readdir: attempt(() => fs.readdirSync(route.eventSink)), projection: attempt(() => projectNestedEvents(route).children.length) });
  const before = observe();
  const reader = launch(python, ["-B", "-u", "-c", holdDirectory, route.eventSink], { ms: 13_000 });
  try {
    await until(() => reader.result.stdout.includes("held"), 6000);
    if (!reader.result.stdout.includes("held")) throw new Error(`directory handle was not opened: ${JSON.stringify(reader.result)}`);
    const remove = attempt(() => { fs.rmdirSync(route.eventSink); return "removed"; });
    const whileHeld = observe();
    reader.child.stdin.end("release\n");
    const released = await reader.done;
    return { implementation: "pi-subagents", before, remove, whileHeld, released, afterRelease: observe() };
  } finally {
    reader.child.stdin.end();
    await reader.done;
  }
}

const pathProbe = `
import json, os, sys, time
case, text = sys.argv[1:]
text = json.loads(text)
if case == 'derive_key':
    sys.path.insert(0, 'scripts')
    from foreman_config import derive_key as call
else:
    call = os.path.realpath
start = time.perf_counter()
try: out = {'answer': call(text)}
except Exception as e: out = {'error': str(e), 'code': type(e).__name__, 'winerror': getattr(e, 'winerror', None)}
out['seconds'] = time.perf_counter() - start
print(json.dumps(out))
`;
async function p6(_dir, emit) {
  const { genInputs } = await import("../../extensions/core-adapter/test/_fuzz-gen.ts");
  const { TARGETS } = await import("../../extensions/core-adapter/test/parity-fuzz-targets.ts");
  const { classes } = TARGETS.find(({ name }) => name === "derive_key");
  const { text, tokens } = genInputs(2, 31, { classes })[30];
  emit({ seed: 2, draw: 31, text, tokens });
  for (let trial = 1; trial <= 5; trial++) {
    for (const kind of ["realpath", "derive_key", "deriveKey"]) {
      const input = JSON.stringify(text);
      const start = performance.now();
      const r = kind === "deriveKey" ? await worker("derive", [input], { ms: 20_000 }) : await runPy(pathProbe, [kind, input], { ms: 20_000 });
      const measurement = attempt(() => jsonResult(r, kind === "deriveKey" ? "RESULT " : "")).answer ?? { status: "error", result: r };
      emit({ trial, kind, elapsedSeconds: (performance.now() - start) / 1000, ...measurement });
    }
  }
}

async function p7(dir, emit) {
  const parent = await worker("survival-parent", [dir], { ms: 14_000 });
  const { ready, pid } = jsonResult(parent, "RESULT ");
  if (!ready) throw new Error("probe fault: the non-detached child never became ready");
  fs.writeFileSync(path.join(dir, "parent-exited"), "release");
  const survived = !!(await until(() => fs.existsSync(path.join(dir, "survived")), 3000));
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const aliveAfterObservation = alive();
  if (!survived && aliveAfterObservation) {
    // The test child also has its own deadline if the parent is killed before release.
    try { process.kill(pid, "SIGKILL"); } catch { /* it ended while we checked */ }
  }
  emit({ detached: false, parentExit: parent.exit, childReady: ready, survived, aliveAfterObservation });
}

async function p8(dir, emit) {
  for (const remover of ["shutil.rmtree", "fs.rmSync"]) {
    const tree = fs.mkdtempSync(path.join(dir, "tree-"));
    const target = fs.mkdtempSync(path.join(dir, "target-"));
    const sentinel = path.join(target, "kept.txt");
    fs.writeFileSync(sentinel, "keep me");
    fs.symlinkSync(target, path.join(tree, "link"), win ? "junction" : "dir");
    const result = remover === "fs.rmSync" ? attempt(() => { fs.rmSync(tree, { recursive: true }); return "removed"; }) : await runPy("import shutil, sys; shutil.rmtree(sys.argv[1])", [tree]);
    emit({ remover, link: win ? "junction" : "symlink", result, treeGone: !fs.existsSync(tree), targetIntact: read(sentinel) === "keep me" });
  }
}

async function workerMain(mode, args) {
  const send = (value) => process.stdout.write(`RESULT ${JSON.stringify(value)}\n`);
  switch (mode) {
    case "boot": send(await boot(...args)); break;
    case "direct": {
      const [style, file, program, ...argv] = args;
      if (style === "direct-pipes") {
        const result = await run(program, argv, { cwd: process.cwd(), env: process.env, ms: 8000 });
        process.stdout.write(result.stdout);
        process.stderr.write(result.stderr);
        fs.writeFileSync(file, JSON.stringify(result));
      } else {
        // Same inherited log descriptors as the detached test runner, no queue or tool wrapper.
        const result = await run(program, argv, { cwd: process.cwd(), env: process.env, inherit: true, ms: 8000 });
        fs.writeFileSync(file, JSON.stringify(result));
      }
      break;
    }
    case "fanout-create":
    case "fanout-validate": {
      const { createRunFanoutBudget, validateRunFanoutBudgetDescriptor } = await import(`${subagents}run-fanout-budget.js`);
      if (mode === "fanout-create") send(createRunFanoutBudget("probe", 3));
      else {
        const { TEMP_ROOT_DIR } = await import("../../node_modules/pi-subagents/src/shared/types.js");
        const descriptor = JSON.parse(args[0]);
        const root = path.join(TEMP_ROOT_DIR, "run-fanout-budgets");
        const realpaths = (p) => ({ js: attempt(() => fs.realpathSync(p)), native: attempt(() => fs.realpathSync.native(p)) });
        send({ tmp: os.tmpdir(), directory: realpaths(descriptor.directory), root: realpaths(root), validated: attempt(() => validateRunFanoutBudgetDescriptor(descriptor)) });
      }
      break;
    }
    case "nested": send(await nested(args[0])); break;
    case "derive": {
      const { deriveKey } = await import("../../extensions/core-adapter/configcore.ts");
      const { createFileRoot } = await import("../../extensions/core-adapter/paritykit.ts");
      const cwd = process.cwd();
      const ctx = { fs: createFileRoot("/", { cwd }), env: {}, cwd, platform: process.platform, root: repo };
      const value = JSON.parse(args[0]);
      const start = performance.now();
      let result;
      try { result = { answer: deriveKey(ctx, value) }; }
      catch (e) { result = { ...diag(e), name: e?.name }; }
      send({ ...result, seconds: (performance.now() - start) / 1000 });
      break;
    }
    case "survival-parent": {
      const [dir] = args;
      const child = spawn(exe, [self, "survival-child", dir], { detached: false, stdio: "ignore", windowsHide: true });
      child.on("error", () => {});
      const ready = !!(await until(() => fs.existsSync(path.join(dir, "ready")), 5000));
      if (!ready) child.kill();
      child.unref();
      send({ ready, pid: child.pid });
      break;
    }
    case "survival-child": {
      const [dir] = args;
      fs.writeFileSync(path.join(dir, "ready"), "ready");
      if (await until(() => fs.existsSync(path.join(dir, "parent-exited")), 7000)) fs.writeFileSync(path.join(dir, "survived"), "survived");
      break;
    }
    default: throw new Error("unknown worker");
  }
}

async function main() {
  // Fail closed on output if we cannot establish the redactions on this host.
  let mask;
  let root;
  try {
    mask = await masker();
    root = fs.mkdtempSync(path.join(process.env.FOREMAN_SCRATCH || os.tmpdir(), "pf-windows-probe-"));
  } catch {
    process.stdout.write('PROBE {"id":"setup","status":"error","error":"could not initialize masking or scratch directory"}\n');
    process.exitCode = 1;
    return;
  }
  const observe = (id, value) => process.stdout.write(`PROBE ${JSON.stringify(mask({ id, ...value }))}\n`);
  const probes = [
    ["P9", p9], ["P1", p1, "Windows PowerShell 5.1 and Windows module layout"], ["P2", p2], ["P3", p3],
    ["P4", p4, "Windows 8.3 aliases"],
    ["P5", async (dir, emit) => emit(jsonResult(await worker("nested", [dir], { ms: 20_000 }), "RESULT "))],
    ["P6", p6], ["P7", p7], ["P8", p8],
  ];
  try {
    for (const [id, probe, onlyWindows] of probes) {
      if (onlyWindows && !win) { observe(id, { status: "skipped", reason: onlyWindows }); continue; }
      try {
        const dir = path.join(root, id);
        fs.mkdirSync(dir);
        await probe(dir, (value) => observe(id, value));
      } catch (e) {
        observe(id, { status: "error", ...diag(e) });
      }
    }
  } finally {
    const cleanup = attempt(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
    if (cleanup.error) observe("cleanup", { status: "error", ...cleanup });
  }
}

if (process.argv.length > 2) {
  try { await workerMain(process.argv[2], process.argv.slice(3)); }
  catch (e) { process.stderr.write(`${JSON.stringify(diag(e))}\n`); process.exitCode = 1; }
} else await main();
