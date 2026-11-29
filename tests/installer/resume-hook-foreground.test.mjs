// The resume block of zsh and bash in emit mode run by real shells in a pseudo terminal (skipped for a shell, or the pseudo terminal helper, that is not installed):
// `foreman pane-resume --emit-fd 3` answers with one command line on fd 3 and exit 76; the shell must run it as its own job, so the restarted Pi is
// the foreground program of the terminal (its pid == its process group == the terminal's foreground group). The foreman here is a stub that writes
// the line; the Pi is a stub that records pid, pgid, tpgid, the env and the directory. No node process starts.
import { test } from "node:test";
import "./_sandbox-home.mjs";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = fs.realpathSync(path.resolve(HERE, "..", ".."));
const PTY = path.join(HERE, "fixtures", "pty_run.py");
const { renderResumeBlock } = await import(pathToFileURL(path.join(ROOT, "setup", "resume-hook.mjs")).href);
const NEUTRAL = { bash: "PS1='> '\n", zsh: "PROMPT='> '\nRPROMPT=''\n", fish: "function fish_prompt; echo -n '> '; end\nfunction fish_right_prompt; end\n" };

const has = (cmd) => spawnSync(cmd, ["--version"], { encoding: "utf8" }).status === 0 || spawnSync("sh", ["-c", `command -v ${cmd}`], { encoding: "utf8" }).status === 0;
const PYTHON = ["python3", "python"].find((p) => spawnSync(p, ["-c", "import pty"], { encoding: "utf8" }).status === 0);
const posix = process.platform !== "win32";
const skipFor = (name) => (!posix ? "needs a POSIX system" : !PYTHON ? "needs python with the pty module" : !has(name) ? `${name} is not installed` : false);

/** `pre` goes before the block in the rc, `post` after it; `lineExit` is what the stub foreman does (a line and 76, or only an exit code). */
function world(flavor, { pre = "", post = "", exit = 76 } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-hook-fg-")));
  const proj = path.join(base, "proj dir");
  fs.mkdirSync(proj);
  const out = path.join(base, "pi.out");
  const fakePi = path.join(base, "fake-pi");
  fs.writeFileSync(fakePi, `#!/bin/sh\nset -- $(ps -o pgid=,tpgid= -p $$)\necho "pid=$$ pgid=$1 tpgid=$2 foo=$FOO cwd=$PWD args=$PI_ARGS" >> "${out}"\n`, { mode: 0o755 });
  const stub = path.join(base, "foreman");
  const line = `builtin cd -- '${proj}' && command env FOO=1 PI_ARGS=x '${fakePi}' --session x`;
  const body = exit === 76 ? `printf '%s\\n' "${line}" >&3\nexit 76\n` : `exit ${exit}\n`;
  fs.writeFileSync(stub, `#!/bin/sh\n${body}`, { mode: 0o755 });
  const agentDir = path.join(base, "agent");
  fs.mkdirSync(path.join(agentDir, "pi-foreman", "state", "panes"), { recursive: true });
  fs.writeFileSync(path.join(agentDir, "pi-foreman", "state", "panes", "t1.json"), "{}");
  const rc = path.join(base, "rc");
  fs.writeFileSync(rc, `${NEUTRAL[flavor]}${pre}${renderResumeBlock({ bin: stub, flavor })}\n${post}`);
  return { base, proj, out, stub, agentDir, rc, hist: path.join(base, "hist.txt") };
}

function start(name, w, input, env = {}) {
  const common = { PATH: process.env.PATH, HOME: w.base, TERM: "xterm-256color", PI_CODING_AGENT_DIR: w.agentDir, HC_TERMINAL_ID: "t1", TMPDIR: w.base, XDG_RUNTIME_DIR: "", ...env };
  let argv;
  if (name === "bash") argv = ["bash", "--noprofile", "--rcfile", w.rc, "-i"];
  else if (name === "zsh") {
    fs.copyFileSync(w.rc, path.join(w.base, ".zshrc"));
    argv = ["zsh", "--no-globalrcs", "-i"]; // no /etc/zsh/zshrc: Debian's compinit asks about insecure directories and eats typed input
    common.ZDOTDIR = w.base;
  } else {
    const dir = path.join(w.base, "cfg", "fish", "conf.d");
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(w.rc, path.join(dir, "pi-foreman-resume.fish"));
    argv = ["fish", "-i"];
    common.XDG_CONFIG_HOME = path.join(w.base, "cfg");
    common.XDG_DATA_HOME = path.join(w.base, "data");
  }
  const r = spawnSync(PYTHON, ["-I", PTY, input, ...argv], { encoding: "utf8", env: common, timeout: 40_000, killSignal: "SIGKILL" });
  const pi = fs.existsSync(w.out) ? fs.readFileSync(w.out, "utf8").trim().split("\n") : [];
  return { out: r.stdout, status: r.status, pi, hist: fs.existsSync(w.hist) ? fs.readFileSync(w.hist, "utf8") : "" };
}
const histCmd = (name, w) => (name === "zsh" ? `fc -ln 1 > '${w.hist}'` : `history > '${w.hist}'`);
const fields = (line) => Object.fromEntries(line.split(" ").map((kv) => kv.split("=")).map(([k, ...v]) => [k, v.join("=")]));

const QUIT = "__quit() { BUFFER=exit; zle .accept-line; }\nzle -N __quit\nbindkey '^X' __quit\n"; // Ctrl-X leaves the shell without running what is on the command line

for (const name of ["zsh", "bash"]) {
  const skip = skipFor(name);
  const tmp = (t, w) => t.after(() => fs.rmSync(w.base, { recursive: true, force: true }));

  test(`${name}: the line runs as the shell's own foreground job (pid == pgid == tpgid), in the session folder, with the env delta, and is in the history`, { skip }, (t) => {
    const w = world(name);
    tmp(t, w);
    const r = start(name, w, `${histCmd(name, w)}\nexit\n`);
    assert.equal(r.pi.length, 1, r.out);
    const f = fields(r.pi[0]);
    assert.equal(f.pid, f.pgid, `pid ${f.pid} is its own process group leader: ${r.out}`);
    assert.equal(f.pgid, f.tpgid, `its group is the terminal's foreground group: ${r.out}`);
    assert.equal(f.foo, "1");
    assert.equal(r.pi[0].includes(`cwd=${w.proj}`), true, r.pi[0]);
    assert.match(r.hist, /command env FOO=1 PI_ARGS=x .*fake-pi' --session x/, "the resume line is in the history");
  });

  test(`${name}: exit 0 with no line leaves the shell alive and runs nothing`, { skip }, (t) => {
    const w = world(name, { exit: 0 });
    tmp(t, w);
    const r = start(name, w, `echo alive-$((1+1))\nexit\n`);
    assert.deepEqual(r.pi, []);
    assert.match(r.out, /alive-2/);
  });

  test(`${name}: a user rc with nounset and noclobber sees no error and the line still runs`, { skip }, (t) => {
    const pre = { bash: "set -u -C\n", zsh: "setopt nounset noclobber\n" }[name];
    const w = world(name, { pre });
    tmp(t, w);
    const r = start(name, w, "exit\n");
    assert.equal(r.pi.length, 1, r.out);
    assert.doesNotMatch(r.out, /unbound variable|parameter not set|bad substitution|cannot overwrite|file exists/i);
  });
}

test("zsh: with TERM=dumb (no zle) the line is run by the precmd hook, still as the foreground job", { skip: skipFor("zsh") }, (t) => {
  const w = world("zsh");
  t.after(() => fs.rmSync(w.base, { recursive: true, force: true }));
  const r = start("zsh", w, "exit\n", { TERM: "dumb" });
  assert.equal(r.pi.length, 1, r.out);
  const f = fields(r.pi[0]);
  assert.equal(f.pid, f.pgid, r.out);
  assert.equal(f.pgid, f.tpgid, r.out);
});

test("zsh without add-zle-hook-widget (zsh before 5.3): the line is left on the command line and not run", { skip: skipFor("zsh") }, (t) => {
  const w = world("zsh", { pre: "add-zle-hook-widget() { return 1; }\n", post: QUIT });
  t.after(() => fs.rmSync(w.base, { recursive: true, force: true }));
  const r = start("zsh", w, "\x18");
  assert.deepEqual(r.pi, [], "nothing ran");
  assert.match(r.out, /FOO=1 PI_ARGS=x/, "the line was on the command line");
});

test("zsh: a plugin that replaces zle-line-init after the block makes the next prompt print the hand-resume line", { skip: skipFor("zsh") }, (t) => {
  const post = `${QUIT}__plug_init() { :; }\n__plug() { zle -N zle-line-init __plug_init; }\nadd-zsh-hook precmd __plug\n`;
  const w = world("zsh", { post });
  t.after(() => fs.rmSync(w.base, { recursive: true, force: true }));
  const r = start("zsh", w, "true\n\x18");
  assert.deepEqual(r.pi, [], "the widget never took the line, so nothing ran");
  assert.match(r.out, /pi-foreman: the resume line was not run; run it by hand:/);
  assert.match(r.out, /builtin cd -- '.*proj dir' && command env FOO=1/);
});

test("the fish, Git Bash and PowerShell blocks are byte-identical to the renders before the emit mode (stored copy of main's render)", () => {
  const stored = JSON.parse(fs.readFileSync(path.join(HERE, "fixtures", "resume-block-windows-flavors.json"), "utf8"));
  for (const ad of [null, "/custom/agent dir"]) {
    const sfx = ad ? "-dir" : "";
    assert.equal(renderResumeBlock({ bin: "/opt/f oo/it's/foreman", flavor: "fish", agentDir: ad }), stored[`fish${sfx}`]);
    assert.equal(renderResumeBlock({ bin: "C:/foreman/bin/foreman", flavor: "gitbash", agentDir: ad }), stored[`gitbash${sfx}`]);
    assert.equal(renderResumeBlock({ bin: "C:\\foreman\\bin\\foreman", flavor: "powershell", agentDir: ad }), stored[`powershell${sfx}`]);
  }
  for (const k of Object.keys(stored)) assert.doesNotMatch(stored[k], /emit-fd/, k);
});

// fish keeps the old start (the foreman call runs the restart itself): the second fish start in the same HOME must call the foreman just like the first
// (the emit-mode block of an earlier revision failed from the second start with EBADF and restarted nothing)
test("fish: the old start; started twice in the same HOME, each start calls the foreman once with --shell-pid only", { skip: skipFor("fish") }, (t) => {
  const w = world("fish", { exit: 0 });
  t.after(() => fs.rmSync(w.base, { recursive: true, force: true }));
  const calls = path.join(w.base, "calls");
  fs.writeFileSync(w.stub, `#!/bin/sh\necho "$*" >> "${calls}"\nexit 0\n`, { mode: 0o755 });
  for (let n = 1; n <= 2; n++) {
    const r = start("fish", w, "exit\n");
    const got = fs.readFileSync(calls, "utf8").trim().split("\n");
    assert.equal(got.length, n, `start ${n}: ${r.out}`);
    assert.match(got[n - 1], /^pane-resume --shell-pid \d+$/);
    assert.doesNotMatch(r.out, /Failed to execute|unknown error number/);
  }
});

// Hostile line: quote, backslash, `\c`, `\t` and an injection attempt in a value and in the directory. zsh `print` without -r would read the backslash
// escapes (`'\''` becomes `'''`) and the quoting would break; the buffer, the history entry and what Pi sees must equal the emitted line exactly.
const VALUE = "x'; touch PWNED; '\\c\\t\\\\ $HOME \"q\"";
const qs = (s) => `'${s.replaceAll("'", "'\\''")}'`;
function hostile(flavorOpts = {}) {
  const w = world("zsh", flavorOpts);
  const dir = path.join(w.base, "d'ir\\c");
  fs.mkdirSync(dir);
  w.pwned = path.join(w.base, "PWNED");
  w.value = VALUE.replace("touch PWNED", `touch ${w.pwned.replaceAll("'", "")}`);
  const fakePi = path.join(w.base, "fake-pi2");
  w.val = path.join(w.base, "pi.val");
  fs.writeFileSync(fakePi, `#!/bin/sh\nprintf '%s' "$FOO" > "${w.val}"\npwd -P > "${w.val}.cwd"\n`, { mode: 0o755 });
  w.line = `builtin cd -- ${qs(dir)} && command env FOO=${qs(w.value)} ${qs(fakePi)} --session x`;
  w.dir = dir;
  fs.writeFileSync(path.join(w.base, "line.txt"), `${w.line}\n`);
  fs.writeFileSync(w.stub, `#!/bin/sh\ncat "${path.join(w.base, "line.txt")}" >&3\nexit 76\n`, { mode: 0o755 });
  w.dump = path.join(w.base, "buffer.txt");
  w.dumpRc = `__dump() { print -rn -- "$BUFFER" > '${w.dump}'; }\nzle -N __dump\nbindkey '^Y' __dump\n`;
  return w;
}
const written = (w) => (fs.existsSync(w.dump) ? fs.readFileSync(w.dump, "utf8") : null);
const sees = (w) => ({ val: fs.existsSync(w.val) ? fs.readFileSync(w.val, "utf8") : null, cwd: fs.existsSync(`${w.val}.cwd`) ? fs.readFileSync(`${w.val}.cwd`, "utf8").trim() : null });

test("zsh before 5.3: the hostile line is on the command line byte for byte; after Enter nothing is injected and Pi sees the exact value", { skip: skipFor("zsh") }, (t) => {
  const w = hostile({ pre: "add-zle-hook-widget() { return 1; }\n" });
  fs.writeFileSync(w.rc, `${fs.readFileSync(w.rc, "utf8")}${QUIT}${w.dumpRc}`);
  t.after(() => fs.rmSync(w.base, { recursive: true, force: true }));
  const r = start("zsh", w, "\x19\r\x18\rexit\r");
  assert.equal(written(w), w.line, r.out);
  assert.equal(fs.existsSync(w.pwned), false, "no injected command ran");
  const s = sees(w);
  assert.equal(s.val, w.value);
  assert.equal(s.cwd, fs.realpathSync(w.dir));
});

test("zsh stale line (a plugin took the widget): the re-pushed hostile line equals the emitted line; after Enter nothing is injected", { skip: skipFor("zsh") }, (t) => {
  const w = hostile();
  fs.writeFileSync(w.rc, `${fs.readFileSync(w.rc, "utf8")}${QUIT}${w.dumpRc}__plug_init() { :; }\n__plug() { zle -N zle-line-init __plug_init; }\nadd-zsh-hook precmd __plug\n`);
  t.after(() => fs.rmSync(w.base, { recursive: true, force: true }));
  const r = start("zsh", w, "true\n\x19\r\x18\rexit\r");
  assert.equal(written(w), w.line, r.out);
  assert.equal(fs.existsSync(w.pwned), false, "no injected command ran");
  const s = sees(w);
  assert.equal(s.val, w.value);
  assert.equal(s.cwd, fs.realpathSync(w.dir));
});

test("zsh with TERM=dumb: the history entry equals the hostile line exactly and nothing is injected", { skip: skipFor("zsh") }, (t) => {
  const w = hostile();
  t.after(() => fs.rmSync(w.base, { recursive: true, force: true }));
  const r = start("zsh", w, `fc -ln 1 > '${w.hist}'\nexit\n`, { TERM: "dumb" });
  assert.equal(r.hist.split("\n").some((l) => l.trim() === w.line), true, `history: ${r.hist}\n${r.out}`);
  assert.equal(fs.existsSync(w.pwned), false, "no injected command ran");
  assert.equal(sees(w).val, w.value);
});
