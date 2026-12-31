#!/usr/bin/env python3
"""Precondition-checked file and worktree operations (design section 5). Stdlib only, 3.13+.

CLI: one JSON request on stdin, one JSON answer on stdout, exit 0.

    request  {"op": "worktree_remove" | "move" | "copy" | "status" | "log" | "diff_stat" |
              "branch_state" (the last four are read-only, capped to 200 entries / 16 KB),
              "pr_create" | "pr_attach" | "pr_status" | "pr_checks" | "pr_comments" | "pr_repo" | "pr_find" |
              "commit_ci" (CI state of `args.sha`, scripts/pr_ops.py) | "pr_batch" (scripts/pr_ops.py, run a host CLI; pr_batch needs no work tree, `cwd` only the process cwd; nor does pr_comments with top-level `repoless: true` and `args.repo`), "args": {...}, "cwd": "<dir>",
              "config": {"copyMaxBytes": ..., "worktreeDisposable": [...], "baseBranch": ...}}
    answer   {"ok": true, "action": "<what was done>", ...}
          or {"ok": false, "precondition": "<name>", "message": "precondition failed: <name> (<detail>)"}
          or {"ok": false, "error": "<name>", "message": "..."}   (the action itself failed)

`config` is the `safety.ops` object (a whole config with `safety.ops` inside is accepted too).
Every precondition is checked in this process, right before the action; nothing is cached
between calls. When a precondition fails, nothing is changed.

Workspace root = the git top level of `cwd`. Paths in `args` are relative to `cwd` or absolute.

Documented limits:
- A directory (or an untracked symlink) is moved with check-then-`os.rename`. The standard
  library has no RENAME_NOREPLACE, so another process could create the destination between
  the check and the rename (on POSIX a rename onto an empty directory then succeeds). Files use
  `os.link` + unlink (atomic no-overwrite) and tracked paths use `git mv` (refuses an existing
  destination), so the window exists only for directories and symlinks.
- A copy's `pinnedSrcRoots` are approved real paths supplied by the adapter. The script compares
  the resolved source against those paths without re-resolving the roots. A symlink swapped in
  after this process's path checks but before the action is not detected (same race as above).
  Files are opened with O_NOFOLLOW where available.
- Copy and the copy fallback of move check destination identities around creates, before copying
  metadata, and before each rollback deletion. The holding folder must also still be its own real
  path, so a link put in place of a folder above it counts as a mismatch, also with inode zero. A
  mismatch can leave part of the copy in place. The checks and filesystem calls are not atomic: a
  swap between them, or several swaps, can still mislead the checks. A new folder's identity comes
  from its first look after `mkdir`, so a plain folder substituted before that look can be mistaken
  for it. With inode zero only the device and kind (plain folder or regular file, not a link) are
  checked. That, or reuse of a deleted entry's inode, can make rollback mistake someone else's
  entry for its own. Killing the process can leave any entries created so far.
- `git worktree remove` would also delete ignored files; that is why ignored files block the
  removal unless they sit under a `worktreeDisposable` path component. Untracked files and folders under such a
  component do not block either: remove_worktree deletes exactly those (a link is unlinked, never followed; a folder
  holding a top-level `.git` refuses), then runs the plain `git worktree remove`. Any other untracked file or a tracked
  change refuses. A top-level `verifiedMerged` sha (with `verifiedBranch`, set by the adapter from the PR host, never read
  from `args`) replaces the `not_merged` check for `worktree_remove`, as in the session close. An entry without a trailing `/` matches
  a file only (write folder entries as `name/`). A pattern with an inner `/`
  (`.pi/tasks/`) matches only at the worktree's top level. A wholly ignored folder that git reports as one
  record is walked (symlinks are leaf files, never followed; 20 000 entries at most, else the folder
  counts) and judged file by file. The refusal names the first offending files.
- An untracked `.pi/` with only a real, disposable `tasks/` folder is admitted after a bounded nested Git scan; only `tasks/` is pre-deleted.
- Worktree removal checks the holding folder and entry immediately before deleting an untracked path.
  A swap between the check and the call can still affect one entry, or a whole folder before
  `shutil.rmtree`. On Windows there are also such gaps inside `rmtree`. Paths already deleted stay gone.
  After Git deregisters the worktree, cleanup does not enter folders on a different device from the
  original worktree (if known). A second mount of the same device is not detected.
- The notes archive checks a source folder around its listing and checks the open file against its
  path and folder before copying. The archive destination is still checked for links only before
  copying, so a subsequent swap there can overwrite a file outside the archive. The removal does not
  pin the identity of the entire notes folder or single notes across the archive and deletion. It can
  miss a replacement present only during the archive, or notes moved away before the archive and
  back before removal. Multiple swaps can also evade the per-entry checks. With inode zero the
  identity check compares only the device and entry kind (including whether it is a link).
"""
from __future__ import annotations

import atexit
import errno
import filecmp
import fnmatch
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from contextvars import ContextVar

DEFAULT_COPY_MAX_BYTES = 100 * 1024 * 1024
DEFAULT_DISPOSABLE = ["node_modules/", "target/", "dist/", "build/", "__pycache__/", ".venv/", ".pi/tasks/", ".pi-tmp/", ".DS_Store", "Thumbs.db", "gpui-kit.d.ts", ".pytest_cache/", ".mypy_cache/", ".ruff_cache/", ".tox/", ".nox/", ".coverage", ".coverage.*", "htmlcov/", "*.egg-info/", "*.tsbuildinfo", ".eslintcache", ".nyc_output/", ".next/", ".nuxt/", ".svelte-kit/", ".turbo/", ".parcel-cache/", ".parity-cover/"]
IGNORED_WALK_CAP = 20000  # entries walked inside one collapsed ignored folder
IGNORED_FILES_KEPT = 50  # offending paths a Precondition carries (the total count is exact)
IGNORED_SHOWN = 3  # paths named in a one-line refusal
GIT_TIMEOUT = 60
CASE_INSENSITIVE = sys.platform in ("win32", "darwin")
_REPARSE = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)

TOKEN_RX = r"(?<![A-Za-z0-9_])(?:ghp_|gho_|ghs_|ghu_|ghr_|AIza|github_pat_|npm_|glpat-|sk-ant-|xox[bap]-|xoxe[.-])[A-Za-z0-9_\-]{16,}"
REDACT = [(re.compile(r"(\w[\w+.\-]*://)[^/@\s]+@"), r"\1***@"), (re.compile(TOKEN_RX), "***"),
          (re.compile(r"(?<![A-Z0-9])AKIA[0-9A-Z]{16}(?![A-Z0-9])"), "***")]


def redact(text):
    for rx, sub in REDACT:
        text = rx.sub(sub, text)
    return text


class Precondition(Exception):
    def __init__(self, name, detail="", files=None, total=0):
        Exception.__init__(self, name)
        self.name = name
        self.detail = detail
        self.files = files or []  # ignored_files: cleaned offending paths (at most IGNORED_FILES_KEPT)
        self.total = total  # ignored_files: how many paths offend in all


class ActionError(Exception):
    def __init__(self, name, detail):
        Exception.__init__(self, name)
        self.name = name
        self.detail = detail


class WorktreeRemains(ActionError):
    """Git deregistered a worktree whose folder still needs manual cleanup."""

    def __init__(self, detail):
        super().__init__("worktree_remains", detail)

    def __str__(self):
        return "%s: %s" % (self.name, self.detail)


# ------------------------------------------------------------------ helpers

def _git_env():
    env = dict(os.environ)
    env.update({"GIT_LITERAL_PATHSPECS": "1", "GIT_TERMINAL_PROMPT": "0", "LC_ALL": "C",
                "GIT_CONFIG_NOSYSTEM": "1"})
    for k in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"):
        env.pop(k, None)
    return env


_EMPTY_HOOKS = []


def _empty_hooks_dir():
    """An empty directory of our own for core.hooksPath, removed (os.rmdir: only if empty) at exit."""
    if not _EMPTY_HOOKS:
        d = tempfile.mkdtemp(prefix="pf-nohooks-")
        _EMPTY_HOOKS.append(d)
        atexit.register(lambda: os.path.isdir(d) and os.rmdir(d))
    return _EMPTY_HOOKS[0]


def git_hardening():
    """`-c` options for every git call (security review cycle 2, T1).

    A child can plant config or hooks in the shared repo; these git calls run with the
    foreman's credentials. core.fsmonitor=false: `git status` would run a planted fsmonitor
    program. protocol.ext.allow=never: no `ext::` transport from a planted url.insteadOf.
    core.hooksPath=<empty dir>: safe_ops needs no hooks; `git mv` and `git worktree remove` run
    none, but `git branch -d` updates a ref and so runs a reference-transaction hook. With
    GIT_CONFIG_NOSYSTEM=1 (env) the system config is not read either.
    """
    return _git_hardening(_empty_hooks_dir())


def _git_hardening(hooks_path):
    return ["-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never", "-c", "core.hooksPath=" + hooks_path]


_PREVIEW_GIT_PROBES = ContextVar("preview_git_probes", default=False)


@contextmanager
def preview_git_probes():
    """Use only for preview decisions: neither refresh the index nor create a hooks directory."""
    token = _PREVIEW_GIT_PROBES.set(True)
    try:
        yield
    finally:
        _PREVIEW_GIT_PROBES.reset(token)


def git(args, cwd, check=False):
    exe = shutil.which("git")
    if not exe:
        raise Precondition("git_missing", "git is not on PATH")
    if _PREVIEW_GIT_PROBES.get():
        hardening = _git_hardening(os.devnull)
        args = ["--no-pager", "--no-optional-locks", *args]
    else:
        hardening = git_hardening()
    r = subprocess.run([exe] + hardening + list(args), cwd=cwd, env=_git_env(), stdin=subprocess.DEVNULL,
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=GIT_TIMEOUT)
    out = r.stdout.decode("utf-8", "surrogateescape")
    if check and r.returncode != 0:
        raise ActionError("git_failed", "git %s: %s" % (args[0], r.stderr.decode("utf-8", "replace").strip()))
    return r.returncode, out, r.stderr.decode("utf-8", "replace")


def norm(p):
    """Comparable form of an absolute path (case folded where the file system usually is)."""
    p = os.path.normcase(os.path.abspath(p))
    return p.lower() if CASE_INSENSITIVE else p


def is_inside(root, p, allow_equal=False):
    r, q = norm(root), norm(p)
    if r == q:
        return allow_equal
    try:
        return os.path.commonpath([r, q]) == r
    except ValueError:  # different drives on Windows
        return False


def is_link(p):
    """Symlink or (Windows) junction / other reparse point."""
    if os.path.islink(p):
        return True
    isj = getattr(os.path, "isjunction", None)
    if isj is not None and isj(p):
        return True
    try:
        st = os.lstat(p)
    except OSError:
        return False
    return bool(getattr(st, "st_file_attributes", 0) & _REPARSE)


def _link_stat(st):
    return stat.S_ISLNK(st.st_mode) or bool(getattr(st, "st_file_attributes", 0) & _REPARSE)


def _ident(st):
    """An inode of zero is unknown; two unknown inodes still compare by device."""
    return st.st_dev, st.st_ino


def _same_dir(path, ident):
    try:
        st = os.lstat(path)
    except OSError:
        return False
    return stat.S_ISDIR(st.st_mode) and not _link_stat(st) and _ident(st) == ident


def has_git_component(p):
    for part in re.split(r"[\\/]+", p):
        if (part.lower() if CASE_INSENSITIVE else part) == ".git":
            return True
    return False


def workspace_root(cwd):
    if not cwd or not os.path.isdir(cwd):
        raise Precondition("bad_request", "cwd is not a directory")
    code, out, _ = git(["rev-parse", "--show-toplevel"], cwd)
    if code != 0 or not out.strip():
        raise Precondition("not_a_git_repo", "cwd is not inside a git work tree")
    return os.path.realpath(out.strip())


def resolve_arg(cwd, value, what):
    if not isinstance(value, str) or not value.strip() or "\0" in value:
        raise Precondition("bad_request", "%s must be a non-empty path" % what)
    full = os.path.join(cwd, value)
    parent, name = os.path.split(full.rstrip("\\/") if full.rstrip("\\/") else full)
    if name in ("", ".", ".."):
        raise Precondition("bad_request", "%s must name a file or directory" % what)
    return full, parent, name


class Paths(object):
    """Checked source and destination for move/copy (the shared path rules)."""

    def __init__(self, req, src_roots=(), dst_roots=()):
        # src_roots: extra realpath'd roots a copy source may sit under (the foreman's own handoff dirs, R12 item 10)
        # dst_roots: extra realpath'd roots a copy destination may sit under (a child's own scratch and kept out dir, D249)
        cwd = req.get("cwd")
        args = req.get("args") if isinstance(req.get("args"), dict) else {}
        try:
            self.root = workspace_root(cwd)
        except Precondition as exc:
            if exc.name != "not_a_git_repo":
                raise
            # no git at all: the session working folder (any folder) is the root; every other limit stays. A folder git does know (inside `.git`, a bare repo,
            # a refused owner) keeps the refusal: its `.git` checks would see nothing relative to the folder itself. Only git's own "not a git repository"
            # (stderr, LC_ALL=C) is no git: every other failure of `rev-parse --git-dir` (dubious ownership included) keeps `not_a_git_repo`.
            code, _, err = git(["rev-parse", "--git-dir"], cwd)
            if code == 0 or "not a git repository" not in err.lower():
                raise
            self.root = os.path.realpath(cwd)
        src_full, src_parent, src_name = resolve_arg(cwd, args.get("src"), "src")
        dst_full, dst_parent, dst_name = resolve_arg(cwd, args.get("dst"), "dst")
        if has_git_component(args["src"]) or has_git_component(args["dst"]):
            raise Precondition("inside_git_dir", "neither path may be inside .git")
        if not os.path.lexists(src_full):
            raise Precondition("src_missing", "%s does not exist" % args.get("src"))
        # The source location (parent resolved, the entry itself not followed) and, for a link,
        # its target must both be inside the workspace.
        self.src = os.path.join(os.path.realpath(src_parent), src_name)
        src_real = os.path.realpath(src_full)
        if not os.path.isdir(dst_parent):
            raise Precondition("dst_parent_missing", "the destination's parent directory does not exist")
        self.dst = os.path.join(os.path.realpath(dst_parent), dst_name)
        src_base = self.root
        if not is_inside(self.root, self.src):
            src_base = next((r for r in src_roots if is_inside(r, self.src)), None)
        if src_base is None or not is_inside(src_base, src_real):
            raise Precondition("outside_workspace", "src resolves outside the workspace root")
        dst_base = self.root
        if not is_inside(self.root, self.dst):
            dst_base = next((r for r in dst_roots if is_inside(r, self.dst)), None)
        if dst_base is None:
            raise Precondition("outside_workspace", "dst resolves outside the workspace root")
        for p, base in ((self.src, src_base), (src_real, src_base), (self.dst, dst_base)):
            if has_git_component(os.path.relpath(p, base)):
                raise Precondition("inside_git_dir", "neither path may be inside .git")
        if os.path.lexists(self.dst):
            raise Precondition("dst_exists", "%s already exists" % args.get("dst"))
        self.rel_src = os.path.relpath(self.src, self.root) if src_base == self.root else self.src
        self.rel_dst = os.path.relpath(self.dst, self.root) if dst_base == self.root else self.dst


def tracked(root, rel):
    code, out, _ = git(["ls-files", "-z", "--", rel], root)
    return code == 0 and out.strip("\0") != ""


def clean(root, rel):
    code, out, _ = git(["status", "--porcelain", "-z", "--untracked-files=all", "--", rel], root)
    return code == 0 and out.strip("\0") == ""


def ops_config(cfg):
    if not isinstance(cfg, dict):
        cfg = {}
    if isinstance(cfg.get("safety"), dict) and isinstance(cfg["safety"].get("ops"), dict):
        cfg = cfg["safety"]["ops"]
    cap = cfg.get("copyMaxBytes")
    if not isinstance(cap, int) or isinstance(cap, bool) or cap < 0:
        cap = DEFAULT_COPY_MAX_BYTES
    disp = cfg.get("worktreeDisposable")
    if not isinstance(disp, list) or not all(isinstance(x, str) for x in disp):
        disp = list(DEFAULT_DISPOSABLE)
    base = cfg.get("baseBranch")
    if not isinstance(base, str) or not base.strip():
        base = None
    return {"copyMaxBytes": cap, "worktreeDisposable": disp, "baseBranch": base}


# --------------------------------------------------------------------- move

def op_move(req):
    p = Paths(req)
    if tracked(p.root, p.rel_src):
        if not clean(p.root, p.rel_src):
            raise Precondition("src_dirty", "the tracked source has uncommitted changes")
        git(["mv", "--", p.rel_src, p.rel_dst], p.root, check=True)  # no -f: refuses an existing dst
        return {"action": "git_mv", "src": p.rel_src, "dst": p.rel_dst}
    if os.path.isfile(p.src) and not is_link(p.src):
        try:
            os.link(p.src, p.dst)  # fails if dst exists: atomic no-overwrite
        except FileExistsError:
            raise Precondition("dst_exists", "the destination appeared before the move") from None
        except (OSError, NotImplementedError):
            try:
                _exclusive_copy_file(p.src, p.dst, parent_ident=_holding_ident(p.dst, p.rel_dst),
                                     rel=p.rel_dst)  # hard links unsupported here
            except FileExistsError:
                raise Precondition("dst_exists", "the destination appeared before the move") from None
        os.unlink(p.src)
        return {"action": "rename_file", "src": p.rel_src, "dst": p.rel_dst}
    # Directory or untracked symlink: check-then-rename (documented TOCTOU limit, see module doc).
    if os.path.lexists(p.dst):
        raise Precondition("dst_exists", "the destination appeared before the move")
    os.rename(p.src, p.dst)
    return {"action": "rename_dir" if os.path.isdir(p.dst) and not is_link(p.dst) else "rename_link",
            "src": p.rel_src, "dst": p.rel_dst}


# --------------------------------------------------------------------- copy

def _open_src(path):
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
    return os.fdopen(os.open(path, flags), "rb")


class _CopyChanged(ActionError):
    def __init__(self, rel):
        super().__init__("copy_failed", "the destination changed during the copy: %s "
                         "(entries that could not be checked were left in place)" % clean_path(rel.replace(os.sep, "/")))


def _copy_ident(path, kind, rel):
    try:
        st = os.lstat(path)
    except OSError as exc:
        raise _CopyChanged(rel) from exc
    if stat.S_IFMT(st.st_mode) != kind or _link_stat(st):
        raise _CopyChanged(rel)
    return _ident(st)


def _parent_is_real(path):
    """True if the folder that holds `path` is still its own real path: no link took its place or
    that of a folder above it. Only for a path whose parent was resolved before."""
    parent = os.path.dirname(path)
    try:
        return norm(os.path.realpath(parent, strict=True)) == norm(parent)
    except OSError:
        return False


def _holding_ident(path, rel):
    # Paths already resolves a parent link that was present and allowed at the first look.
    ident = _copy_ident(os.path.dirname(path), stat.S_IFDIR, rel)
    if not _parent_is_real(path):
        raise _CopyChanged(rel)
    return ident


def _check_copy_parent(path, parent_ident, rel):
    if _holding_ident(path, rel) != parent_ident:
        raise _CopyChanged(rel)


def _check_copy_entry(path, parent_ident, ident, kind, rel):
    _check_copy_parent(path, parent_ident, rel)
    if _copy_ident(path, kind, rel) != ident:
        raise _CopyChanged(rel)


def _rollback_copy_entry(path, parent_ident, ident, kind, rel):
    _check_copy_entry(path, parent_ident, ident, kind, rel)
    try:
        (os.rmdir if kind == stat.S_IFDIR else os.unlink)(path)
    except OSError:
        pass


def _exclusive_copy_file(src, dst, budget=None, *, parent_ident=None, rel=None):
    """Return the byte count and identity of an exclusive copy; roll back only if still ours."""
    if rel is None:
        rel = dst
    if parent_ident is None:  # a direct call: its path may lead through a link above the holding folder
        parent = os.path.dirname(dst) or os.curdir
        parent_ident = _copy_ident(parent, stat.S_IFDIR, rel)
        dst = os.path.join(os.path.realpath(parent), os.path.basename(dst))
    copied = 0
    ident = None
    with _open_src(src) as fin:
        exists = False
        if sys.platform == "win32":  # 'xb' can follow a dangling link on Windows
            try:
                os.lstat(dst)
            except FileNotFoundError:
                pass
            except OSError as exc:
                raise _CopyChanged(rel) from exc
            else:
                exists = True
        _check_copy_parent(dst, parent_ident, rel)
        if exists:
            raise FileExistsError(errno.EEXIST, os.strerror(errno.EEXIST), dst)
        fout = open(dst, "xb")
        try:
            with fout:
                try:
                    opened = os.fstat(fout.fileno())
                except OSError as exc:
                    raise _CopyChanged(rel) from exc
                if not stat.S_ISREG(opened.st_mode) or _link_stat(opened):
                    raise _CopyChanged(rel)
                ident = _ident(opened)
                _check_copy_entry(dst, parent_ident, ident, stat.S_IFREG, rel)
                while True:
                    chunk = fin.read(1024 * 1024)
                    if not chunk:
                        break
                    copied += len(chunk)
                    if budget is not None and copied > budget:
                        raise ActionError("size_cap", "the source grew past copyMaxBytes during the copy")
                    fout.write(chunk)
            _check_copy_entry(dst, parent_ident, ident, stat.S_IFREG, rel)
            shutil.copystat(src, dst, follow_symlinks=False)
        except BaseException as exc:
            if ident is not None:
                try:
                    _rollback_copy_entry(dst, parent_ident, ident, stat.S_IFREG, rel)
                except _CopyChanged as changed:
                    if not isinstance(exc, _CopyChanged):
                        raise changed from exc
            raise
    return copied, ident


def _scan(top, cap):
    """[(rel, is_dir)] below `top`; raises on links, special files, or size over cap."""
    entries, total, stack = [], 0, [""]
    while stack:
        rel = stack.pop()
        with os.scandir(os.path.join(top, rel)) as it:
            for e in sorted(it, key=lambda x: x.name):
                r = os.path.join(rel, e.name)
                full = os.path.join(top, r)
                if is_link(full):
                    raise Precondition("src_symlink", "the source contains a symlink or junction: %s" % r)
                st = os.lstat(full)
                if stat.S_ISDIR(st.st_mode):
                    entries.append((r, True))
                    stack.append(r)
                elif stat.S_ISREG(st.st_mode):
                    total += st.st_size
                    if total > cap:
                        raise Precondition("size_cap", "the source is larger than copyMaxBytes (%d)" % cap)
                    entries.append((r, False))
                else:
                    raise Precondition("src_not_regular", "the source contains a special file: %s" % r)
    return entries, total


def _src_root_list(req, key):
    roots = req.get(key)
    if roots is None:
        return []
    if not isinstance(roots, list) or not all(isinstance(r, str) and r and "\0" not in r and os.path.isabs(r) for r in roots):
        raise Precondition("bad_request", f"{key} must be a list of absolute paths")
    return roots


def src_roots(req):
    """Extra source dirs from the request, never from args; legacy aliases still resolve here."""
    pinned = _src_root_list(req, "pinnedSrcRoots")
    return pinned + [os.path.realpath(r) for r in _src_root_list(req, "srcRoots") if os.path.isdir(r)]


def dst_roots(req):
    """The request's top-level dstRoots (absolute dirs, realpath'd); never read from args."""
    roots = req.get("dstRoots")
    if roots is None:
        return []
    if not isinstance(roots, list) or not all(isinstance(r, str) and r and "\0" not in r and os.path.isabs(r) for r in roots):
        raise Precondition("bad_request", "dstRoots must be a list of absolute paths")
    return [os.path.realpath(r) for r in roots if os.path.isdir(r)]


def op_copy(req):
    p = Paths(req, src_roots(req), dst_roots(req))
    cap = ops_config(req.get("config"))["copyMaxBytes"]
    if is_link(p.src):
        raise Precondition("src_symlink", "the source is a symlink or junction")
    st = os.lstat(p.src)
    if stat.S_ISREG(st.st_mode):
        if st.st_size > cap:
            raise Precondition("size_cap", "the source is larger than copyMaxBytes (%d)" % cap)
        try:
            n, _ = _exclusive_copy_file(p.src, p.dst, budget=cap,
                                        parent_ident=_holding_ident(p.dst, p.rel_dst), rel=p.rel_dst)
        except FileExistsError:
            raise Precondition("dst_exists", "the destination appeared before the copy") from None
        return {"action": "copy_file", "src": p.rel_src, "dst": p.rel_dst, "bytes": n}
    if not stat.S_ISDIR(st.st_mode):
        raise Precondition("src_not_regular", "the source is neither a regular file nor a directory")
    parent_ident = _holding_ident(p.dst, p.rel_dst)
    entries, _ = _scan(p.src, cap)
    created = {}

    def mkdir(path, parent_ident, rel):
        _check_copy_parent(path, parent_ident, rel)
        os.mkdir(path)  # fails if it exists
        ident = _copy_ident(path, stat.S_IFDIR, rel)
        _check_copy_parent(path, parent_ident, rel)
        created[path] = parent_ident, ident, stat.S_IFDIR, rel

    def copy_facts(src, dst):
        _check_copy_entry(dst, *created[dst])
        shutil.copystat(src, dst, follow_symlinks=False)

    try:
        mkdir(p.dst, parent_ident, p.rel_dst)
    except FileExistsError:
        raise Precondition("dst_exists", "the destination appeared before the copy") from None
    budget = cap
    try:
        for rel, is_dir in entries:
            target = os.path.join(p.dst, rel)
            display = os.path.join(p.rel_dst, rel)
            holding_ident = created[os.path.dirname(target)][1]
            if is_dir:
                mkdir(target, holding_ident, display)
            else:
                n, ident = _exclusive_copy_file(os.path.join(p.src, rel), target, budget=budget,
                                                parent_ident=holding_ident, rel=display)
                budget -= n
                created[target] = holding_ident, ident, stat.S_IFREG, display
        for rel, is_dir in reversed(entries):  # deepest first, so directory mtimes stick
            if is_dir:
                copy_facts(os.path.join(p.src, rel), os.path.join(p.dst, rel))
        copy_facts(p.src, p.dst)
    except BaseException as exc:
        changed = None
        for path in reversed(created):
            try:
                _rollback_copy_entry(path, *created[path])
            except _CopyChanged as mismatch:
                if changed is None:
                    changed = mismatch
        if changed is not None and not isinstance(exc, _CopyChanged):
            raise changed from exc
        if isinstance(exc, (Precondition, ActionError)):
            raise
        raise ActionError("copy_failed", "%s (partial copy rolled back)" % exc) from exc
    return {"action": "copy_dir", "src": p.rel_src, "dst": p.rel_dst, "files": sum(1 for _, d in entries if not d)}


# ---------------------------------------------------------- worktree remove

def worktrees(cwd):
    code, out, err = git(["worktree", "list", "--porcelain", "-z"], cwd)
    if code != 0:
        raise Precondition("not_a_git_repo", "git worktree list failed: %s" % err.strip())
    items, cur = [], {}
    for field in out.split("\0"):
        if not field:
            if cur:
                items.append(cur)
                cur = {}
            continue
        key, _, val = field.partition(" ")
        cur[key] = val if val else True
    if cur:
        items.append(cur)
    return items


# ---------------------------------------------------------- nested checkouts (submodules)

def _read(p):
    try:
        with open(p, encoding="utf-8", errors="replace") as fh:
            return fh.read()
    except OSError:
        return None


def gitfile_target(path):
    """Directory a `gitdir:` file points to (relative values resolved against the file's own dir), else None."""
    m = re.search(r"^gitdir:\s*(.+)$", _read(path) or "", re.M)
    return os.path.normpath(os.path.join(os.path.dirname(path), m.group(1).strip())) if m else None


def config_value(path, section, key):
    """Value of `key` in the plain `[section]` of a git config file (no includes or subsections), else None."""
    text = _read(path)
    if text is None:
        return None
    inside, found = False, None
    for raw in text.splitlines():
        line = raw.strip()
        head = re.match(r'^\[\s*([A-Za-z0-9.-]+)(\s+"[^"]*")?\s*\]', line)
        if head:
            inside = not head.group(2) and head.group(1).lower() == section
            continue
        kv = re.match(r"^([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*)$", line) if inside else None
        if not kv or kv.group(1).lower() != key:
            continue
        v = re.sub(r"\s+[#;].*$", "", kv.group(2)).strip()
        found = v[1:-1] if len(v) >= 2 and v[0] == '"' and v[-1] == '"' else v
    return found


def git_dirs_above(start):
    """(top, git_dir, common_dir) as real paths for the nearest `.git` entry at or above start, else None."""
    cur = os.path.abspath(start)
    for _ in range(64):
        dot = os.path.join(cur, ".git")
        if os.path.lexists(dot):
            target = gitfile_target(dot) if os.path.isfile(dot) and not os.path.islink(dot) else dot
            if not target or not os.path.exists(target):
                return None
            gd = os.path.realpath(target)
            rel = (_read(os.path.join(gd, "commondir")) or "").strip()
            common = os.path.realpath(os.path.join(gd, rel)) if rel else gd
            return os.path.realpath(cur), gd, common
        parent = os.path.dirname(cur)
        if parent == cur:
            return None
        cur = parent
    return None


def _accepts_directly(modules, c):
    dot = os.path.join(c, ".git")
    if not os.path.isfile(dot) or os.path.islink(dot):
        return False
    target = gitfile_target(dot)
    if not target or not os.path.isdir(target):
        return False
    admin = os.path.realpath(target)
    wt_dir = os.path.dirname(admin)
    if os.path.basename(wt_dir) == "worktrees" and any(is_inside(m, os.path.dirname(wt_dir)) for m in modules):
        back = (_read(os.path.join(admin, "gitdir")) or "").strip()
        if back:
            b = os.path.normpath(os.path.join(admin, back))
            if os.path.join(os.path.realpath(os.path.dirname(b)), os.path.basename(b)) == os.path.join(os.path.realpath(c), ".git"):
                return True
    if any(is_inside(m, admin) for m in modules):
        cw = config_value(os.path.join(admin, "config"), "core", "worktree")
        if cw and os.path.realpath(os.path.join(admin, cw)) == os.path.realpath(c):
            return True
    return False


def nested_checkout(root, c):
    """True when c is a git checkout strictly inside the workspace tree at root whose `.git` file points to a submodule admin dir below
    `<common(root)>/modules/` or `<gitdir(root)>/modules/` that names it back (linked submodule worktree: `gitdir` back-link; plain
    submodule checkout: `core.worktree`). Transitive: every checkout between root and c must be accepted too."""
    r, cc = os.path.realpath(root), os.path.realpath(c)
    if r == cc or not is_inside(r, cc):
        return False
    dirs = git_dirs_above(r)
    if not dirs or dirs[0] != r:
        return False
    modules = [os.path.realpath(os.path.join(d, "modules")) for d in dict.fromkeys((dirs[2], dirs[1]))]
    if not _accepts_directly(modules, cc):
        return False
    cur = os.path.dirname(cc)
    while cur != r and is_inside(r, cur):
        if os.path.lexists(os.path.join(cur, ".git")) and not _accepts_directly(modules, cur):
            return False
        cur = os.path.dirname(cur)
    return True


def tree_root_of(cwd, ceiling):
    """Top of the workspace tree holding cwd: the innermost checkout's top, lifted outward while the checkout above it (at or inside
    `ceiling`) accepts the current one as nested. No lift without a ceiling; None outside a checkout."""
    dirs = git_dirs_above(cwd)
    if not dirs:
        return None
    top = dirs[0]
    ceil = os.path.realpath(ceiling) if ceiling else None
    while ceil and top != ceil and is_inside(ceil, top):
        up = git_dirs_above(os.path.dirname(top))
        if not up or not is_inside(ceil, up[0], True) or not nested_checkout(up[0], top):
            break
        top = up[0]
    return top


def list_gitlinks(cwd):
    """Paths (`/`-separated, relative to cwd's checkout) of the gitlink (mode 160000) entries in the index."""
    code, out, err = git(["ls-files", "-s", "-z"], cwd)
    if code != 0:
        raise Precondition("not_a_git_repo", "git ls-files failed: %s" % err.strip())
    return [f.partition("\t")[2] for f in out.split("\0") if f.startswith("160000 ")]


def disposable(path, patterns):
    """True when a component of the git-relative `path` matches a disposable pattern.

    A pattern `name/` matches a directory component at any depth; a pattern without a trailing `/` matches only a file
    (the last component of a path that is not a folder record). A pattern with an inner `/` is anchored at the top
    level: `name/` matches the leading components of `path` only (so it covers everything below), without the `/` it
    matches only a file with exactly that many components.
    """
    is_dir = path.endswith("/")
    parts = [x for x in path.split("/") if x]
    fold = (lambda t: t.lower()) if CASE_INSENSITIVE else (lambda t: t)
    for pat in patterns:
        dir_only = pat.endswith("/")
        name = pat.strip("/")
        if not name:
            continue
        if "/" in name:
            segs = [x for x in name.split("/") if x]
            if len(parts) < len(segs) or (dir_only and len(parts) == len(segs) and not is_dir):
                continue
            if not dir_only and (len(parts) != len(segs) or is_dir):
                continue
            # zip strict=False: the glob may have fewer segments than the path
            if all(fnmatch.fnmatchcase(fold(c), fold(g)) for c, g in zip(parts, segs, strict=False)):
                return True
            continue
        # `name/` matches any component that is a directory (all but the last, or the last when git reported a
        # collapsed directory); `name` matches only the last component of a file path.
        if dir_only:
            candidates = parts if is_dir else parts[:-1]
        else:
            candidates = [] if is_dir else parts[-1:]
        for c in candidates:
            if fnmatch.fnmatchcase(fold(c), fold(name)):
                return True
    return False


UNSAFE_CHARS_RX = re.compile("[\\x00-\\x1f\\x7f-\\x9f\\u061c\\u200e\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069\\ud800-\\udfff]")


def clean_path_text(text):
    """Single-line display text without control, line-separator, bidi or surrogate characters."""
    return UNSAFE_CHARS_RX.sub("?", text)


def clean_path(p):
    """A bounded path sample, not a path for the user to open."""
    t = clean_path_text(p)
    return t[:117] + "..." if len(t) > 120 else t


def ignored_text(exc):
    """The refusal text of a Precondition: `ignored_files (a, b, c, +N more)` for ignored files, else its name."""
    if exc.name != "ignored_files" or not exc.files:
        return exc.name
    shown = exc.files[:IGNORED_SHOWN]
    rest = max(exc.total, len(exc.files)) - len(shown)
    return "ignored_files (%s)" % ", ".join(shown + (["+%d more" % rest] if rest > 0 else []))


def ignored_info(exc):
    """JSON fields of an ignored_files refusal: `files` (the first IGNORED_SHOWN) and `filesMore`."""
    shown = exc.files[:IGNORED_SHOWN]
    return {"files": shown, "filesMore": max(max(exc.total, len(exc.files)) - len(shown), 0)}


def disposable_link(root, rec, patterns):
    """True when `rec` (git-relative, no trailing `/`) is a symlink or junction under `root` (lstat, never followed)
    whose name matches a dir-only disposable pattern as if it were a folder (`node_modules` against `node_modules/`)."""
    if rec.endswith("/") or not is_link(os.path.join(root, *[x for x in rec.split("/") if x])):
        return False
    return disposable(rec + "/", patterns)


def workflow_covered(root, p, copied):
    """True when the ignored path `p` (`/`-separated) under `root/.workflow/` needs no check: a socket or FIFO (no data), or a
    file in `copied` ({path: archive copy}) whose bytes still equal that copy. An OSError counts as not covered."""
    if not p.startswith(".workflow/"):
        return False
    path = os.path.join(root, *p.split("/"))
    try:
        mode = os.lstat(path).st_mode
        if stat.S_ISSOCK(mode) or stat.S_ISFIFO(mode):
            return True
        return bool(copied) and p in copied and stat.S_ISREG(mode) and filecmp.cmp(path, copied[p], shallow=False)
    except OSError:
        return False


def _generated_pi_settings(root, rel):
    """The two settings shapes that setup --develop writes into a new project file."""
    if rel != ".pi/settings.json":
        return False
    folder = os.path.join(root, ".pi")
    path = os.path.join(folder, "settings.json")
    limit = 64 * 1024

    def unique_object(pairs):
        obj = dict(pairs)
        if len(obj) != len(pairs):
            raise ValueError("duplicate key")
        return obj

    try:
        if is_link(folder) or is_link(path):
            return False
        st = os.lstat(path)
        if not stat.S_ISREG(st.st_mode) or st.st_size > limit:
            return False
        with open(path, "rb") as f:
            data = f.read(limit + 1)
        if len(data) > limit:
            return False
        obj = json.loads(data.decode("utf-8"), object_pairs_hook=unique_object)
    except (OSError, ValueError, RecursionError):
        return False
    if not isinstance(obj, dict) or obj.keys() != {"packages"}:
        return False
    packages = obj["packages"]
    if not isinstance(packages, list) or len(packages) not in (1, 2) or packages[0] != "..":
        return False
    if len(packages) == 1:
        return True
    override = packages[1]
    empty = {"extensions", "skills", "prompts", "themes"}
    return (isinstance(override, dict) and override.keys() == empty | {"source"}
            and isinstance(override["source"], str) and all(override[k] == [] for k in empty))


def offending_ignored(root, rec, patterns, top_level, copied=None):
    """The ignored paths below the git status record `rec` (`/`-separated, a trailing `/` = collapsed folder) that
    are not covered by a cleanup exemption. A folder is walked without following symlinks (a symlink is a leaf);
    over IGNORED_WALK_CAP entries or on OSError the folder itself is reported."""
    def judged(p):
        return (disposable(p, patterns) or (("/" in p) and p.split("/", 1)[0] in top_level)
                or disposable_link(root, p, patterns) or _generated_pi_settings(root, p))
    if rec.startswith(".workflow/") and not rec.endswith("/") and workflow_covered(root, rec, copied):
        return []
    if judged(rec):
        return []
    if not rec.endswith("/"):
        return [rec]
    found, seen, stack = [], 0, [rec]
    try:
        while stack:
            cur = stack.pop()
            with os.scandir(os.path.join(root, *cur.split("/"))) as it:
                for ent in it:
                    seen += 1
                    if seen > IGNORED_WALK_CAP:
                        return [rec]
                    p = cur + ent.name
                    link = ent.is_symlink() or getattr(ent, "is_junction", lambda: False)()
                    if not link and ent.is_dir(follow_symlinks=False):
                        if not judged(p + "/"):
                            stack.append(p + "/")
                    elif not judged(p) and not workflow_covered(root, p, copied):
                        found.append(p)
    except OSError:
        return [rec]
    return found


def resolve_base(cwd, configured):
    if configured:
        code, out, _ = git(["rev-parse", "--verify", "--quiet", configured + "^{commit}"], cwd)
        if code == 0:
            return configured, out.strip()
        raise Precondition("base_branch_unknown", "safety.ops.baseBranch %r does not resolve" % configured)
    code, out, _ = git(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], cwd)
    cands = [out.strip()] if code == 0 and out.strip() else []
    cands += ["refs/heads/main", "refs/heads/master"]
    for ref in cands:
        code, sha, _ = git(["rev-parse", "--verify", "--quiet", ref + "^{commit}"], cwd)
        if code == 0:
            return ref, sha.strip()
    raise Precondition("base_branch_unknown", "no origin HEAD, main or master; set safety.ops.baseBranch")


def is_default_branch(ws, branch, configured):
    """True when `branch` is the repository's default (base) branch; False when the base does not resolve."""
    try:
        base_ref, _ = resolve_base(ws, configured)
    except Precondition:
        return False
    for pre in ("refs/heads/", "refs/remotes/"):
        if base_ref.startswith(pre):
            base_ref = base_ref[len(pre):]
            break
    names = {base_ref}
    if "/" in base_ref:  # `origin/main` (a remote ref): the short name too
        names.add(base_ref.split("/", 1)[1])
    return branch in names


WORKFLOW_NESTED, WORKFLOW_TOO_LARGE, WORKFLOW_UNREADABLE = "nested", "too_large", "unreadable"


def _walk_refusal(folder, reason):
    return {
        WORKFLOW_NESTED: f"an untracked folder holds a nested repository: {folder}",
        WORKFLOW_TOO_LARGE: f"untracked {folder} too large to check",
        WORKFLOW_UNREADABLE: f"untracked {folder} could not be read",
    }[reason]


def _has_only_pi_tasks(root):
    """A collapsed untracked `.pi/` gets no exemption except for a sole real `tasks` folder."""
    pi = os.path.join(root, ".pi")
    tasks = os.path.join(pi, "tasks")

    def plain_dir(path):
        return stat.S_ISDIR(os.lstat(path).st_mode) and not is_link(path)

    try:
        return plain_dir(pi) and os.listdir(pi) == ["tasks"] and plain_dir(tasks)
    except OSError:
        return False


def workflow_has_git(root):
    """None when no `.git` entry sits at any depth below `root` and the walk (no link followed) stays within
    IGNORED_WALK_CAP entries; else WORKFLOW_NESTED, WORKFLOW_TOO_LARGE (the cap) or WORKFLOW_UNREADABLE (a read error)."""
    seen, stack = 0, [root]
    try:
        while stack:
            with os.scandir(stack.pop()) as it:
                for ent in it:
                    seen += 1
                    if (ent.name.lower() if CASE_INSENSITIVE else ent.name) == ".git":
                        return WORKFLOW_NESTED
                    if seen > IGNORED_WALK_CAP:
                        return WORKFLOW_TOO_LARGE
                    link = ent.is_symlink() or getattr(ent, "is_junction", lambda: False)()
                    if not link and ent.is_dir(follow_symlinks=False):
                        stack.append(ent.path)
    except OSError:
        return WORKFLOW_UNREADABLE
    return None


def check_worktree(cwd, raw, cfg, verified_merged=False, top_level=(), archive_workflow=False, copied=None, contain_refs=()):
    """Every worktree_remove precondition for `raw` (relative to `cwd`); raises Precondition.

    `cfg` is an ops_config() result. Returns target, main_dir, branch, head and the disposable path plan for
    remove_worktree: `untracked` paths are deleted first, and `with_git` paths go with the worktree.
    `verified_merged`: the caller verified (host PR MERGED, head ref and tip equal) that HEAD is merged, so
    `not_merged` does not apply (a squash merge leaves the tip outside the base); every other check stays.
    `contain_refs`: remote-tracking refs the adapter names (upstreams of reviewed session checkouts, branches the session pushed); HEAD
    inside one of them also counts as merged. A ref that is not `refs/remotes/*` or does not resolve is ignored.
    `top_level`: names of ignored paths that count as disposable only at the worktree's top level (not as any component).
    `archive_workflow`: the caller archives `.workflow/` (op_worktree_remove, the reaper): the exemption then holds only for an
    exact-case, untracked `.workflow` (see workflow_archivable); default False keeps the base behaviour.
    `copied`: archive_workflow's `copied` dict; an ignored `.workflow/` file in it whose bytes still equal the archive copy is not
    offending (an ignored socket or FIFO under `.workflow/` never is, with or without it).
    """
    try:
        workspace_root(cwd)
    except Precondition as exc:
        # a session cwd outside any git work tree: an absolute path names the repository (relative paths still refuse)
        if exc.name != "not_a_git_repo" or not isinstance(raw, str) or not os.path.isabs(raw) or "\0" in raw:
            raise
        cwd = os.path.realpath(raw)
        workspace_root(cwd)
    if not isinstance(raw, str) or not raw.strip() or "\0" in raw:
        raise Precondition("bad_request", "path must be a non-empty path")
    target = os.path.realpath(os.path.join(cwd, raw))
    if archive_workflow and ".workflow" in top_level and os.path.isdir(target) and not workflow_archivable(target):
        top_level = tuple(x for x in top_level if x != ".workflow")
    items = None
    if os.path.isdir(target):
        # another clone of the same project (both have the same origin url): its linked worktree is listed from its own repository (D165)
        try:
            theirs = git(["config", "--get", "remote.origin.url"], target)[1].strip()
            ours = git(["config", "--get", "remote.origin.url"], cwd)[1].strip()
            if theirs and theirs == ours:
                items = worktrees(target)
        except (Precondition, OSError, subprocess.SubprocessError):
            items = None
    if items is None:
        items = worktrees(cwd)
    if not items:
        raise Precondition("not_linked_worktree", "no worktrees listed")
    main = items[0]
    if norm(os.path.realpath(main.get("worktree", ""))) == norm(target):
        raise Precondition("main_worktree", "the main worktree is never removed")
    wt = next((w for w in items[1:] if isinstance(w.get("worktree"), str)
               and norm(os.path.realpath(w["worktree"])) == norm(target)), None)
    if wt is None or not os.path.isdir(target):
        raise Precondition("not_linked_worktree", "the path is not a linked worktree of this repository")
    if wt.get("locked"):
        raise Precondition("worktree_locked", "the worktree is locked")
    main_dir = os.path.realpath(main["worktree"])
    dirs = git_dirs_above(target)
    cw = config_value(os.path.join(dirs[2], "config"), "core", "worktree") if dirs else None
    if cw:  # a submodule: `worktree list` item 0 is its module git dir; the checkout is core.worktree
        main_dir = os.path.realpath(os.path.join(dirs[2], cw))

    code, out, _ = git(["status", "--porcelain", "-z", "--untracked-files=normal"], target)
    if code != 0:
        raise Precondition("worktree_dirty", "git status failed")
    untracked = []  # untracked paths under worktreeDisposable: deleted by remove_worktree right before `git worktree remove`
    dirty_status = "git status is not empty (changes or untracked files)"
    pi_tasks = ".pi/tasks/"
    pats = cfg.get("worktreeDisposable") or []
    for rec in out.split("\0"):
        if not rec:
            continue
        rel = rec[3:]
        if rec == "?? .workflow/" and ".workflow" in top_level:  # the archived notes folder (complete archive only)
            reason = workflow_has_git(os.path.join(target, ".workflow"))
            if reason:
                raise Precondition("worktree_dirty", _walk_refusal(rel, reason))
            untracked.append(rel)
            continue
        if rec == "?? .pi/" and not disposable(rel, pats) and disposable(pi_tasks, pats):
            if not _has_only_pi_tasks(target):
                raise Precondition("worktree_dirty", dirty_status)
            reason = workflow_has_git(os.path.join(target, ".pi", "tasks"))
            if reason:
                raise Precondition("worktree_dirty", _walk_refusal(pi_tasks, reason))
            untracked.append(pi_tasks)
            continue
        if not rec.startswith("?? ") or not (disposable(rel, pats) or disposable_link(target, rel, pats)):
            raise Precondition("worktree_dirty", dirty_status)
        if rel.endswith("/") and os.path.lexists(os.path.join(target, *rel.split("/"), ".git")):
            raise Precondition("worktree_dirty", "an untracked folder holds a nested repository: %s" % clean_path(rel))
        untracked.append(rel)
    code, out, _ = git(["status", "--porcelain", "-z", "--ignored=traditional", "--untracked-files=normal"], target)
    if code != 0:
        raise Precondition("worktree_dirty", "git status --ignored failed")
    bad, with_git = [], []
    for rec in out.split("\0"):
        if rec.startswith("!! "):
            if disposable_link(target, rec[3:], cfg["worktreeDisposable"]):
                untracked.append(rec[3:])  # unlinked (never followed) before `git worktree remove`
                continue
            bad += offending_ignored(target, rec[3:], cfg["worktreeDisposable"], top_level, copied)
            with_git.append(rec[3:])
    if bad:
        files = [clean_path(p) for p in bad[:IGNORED_FILES_KEPT]]
        raise Precondition("ignored_files", "ignored file outside safety.ops.worktreeDisposable: %s" % files[0], files, len(bad))
    if archive_workflow and ".workflow" in top_level and os.path.isdir(os.path.join(target, ".workflow")):
        if ".workflow/" not in untracked and ".workflow/" not in with_git:
            with_git.append(".workflow/")  # an empty archive source has no Git status record

    code, head, _ = git(["rev-parse", "--verify", "HEAD"], target)
    if code != 0:
        raise Precondition("not_merged", "the worktree has no HEAD commit")
    head = head.strip()
    branch_ref = wt.get("branch") if isinstance(wt.get("branch"), str) else None
    branch = branch_ref[len("refs/heads/"):] if branch_ref and branch_ref.startswith("refs/heads/") else None

    base_ref, _ = resolve_base(main_dir, cfg["baseBranch"])
    merged = git(["merge-base", "--is-ancestor", head, base_ref], main_dir)[0] == 0
    if not merged and branch:
        code, up, _ = git(["rev-parse", "--verify", "--quiet", "--symbolic-full-name", branch + "@{upstream}"], main_dir)
        if code == 0 and up.strip():
            merged = git(["merge-base", "--is-ancestor", head, up.strip()], main_dir)[0] == 0
    for ref in contain_refs if branch else ():  # a detached worktree keeps the old rule: a stale tracking ref must not be its only holder
        if merged:
            break
        if not isinstance(ref, str) or not ref.startswith("refs/remotes/"):
            continue
        if git(["show-ref", "--verify", "--quiet", ref], main_dir)[0] != 0:  # an exact ref name only, never `@{n}`, `^`, `~`
            continue
        if git(["rev-parse", "--verify", "--quiet", ref + "^{commit}"], main_dir)[0] != 0:
            continue
        merged = git(["merge-base", "--is-ancestor", head, ref], main_dir)[0] == 0
    if not merged and not verified_merged:
        raise Precondition("not_merged", "HEAD is neither merged into %s nor contained in its pushed upstream" % base_ref)

    code, out, _ = git(["stash", "list", "-z", "--format=%H %P%x09%gs"], main_dir)
    if code == 0:
        for rec in out.split("\0"):
            if not rec.strip():
                continue
            shas, _, subject = rec.partition("\t")
            parents = shas.split()[1:]
            names = re.match(r"^(?:WIP on|On) (.+?):", subject)
            if (branch and names and names.group(1) == branch) or (parents and parents[0] == head):
                raise Precondition("stash_references_branch", "a stash entry references this worktree's branch")
    return {"target": target, "main_dir": main_dir, "branch": branch, "head": head, "untracked": untracked,
            "disposable": {"untracked": untracked, "with_git": with_git}, "workflowExempt": ".workflow" in top_level}


SNAPSHOT_CAP = 64 * 1024 * 1024  # total bytes, shared across the snapshots of one close
SNAPSHOT_DISPOSABLE_CAP = 16 * 1024 * 1024  # disposable files can use only the first 16 MiB of that total
SNAPSHOT_SKIP = {"closed": "closed/ (other rounds)", "archive": "archive/ (earlier snapshots)"}  # top-level folders, never copied
SNAPSHOT_NAMES = 5  # file names a left-out line lists


def _snapshot_files(src, skip_abs, left):
    """Sorted [(rel, size, mtime)] of regular files below `src` (rel uses `/`). Record folder ids and omissions in
    `left`; a folder that changes around its listing counts as unreadable. Sockets and FIFOs only count as special."""
    left.update(skip=[], links=0, other=0, special=0, linkPaths=[], otherPaths=[], dirs={})
    out, stack = [], []
    try:
        root = os.lstat(src)
    except OSError:
        root = None
    if root is not None and stat.S_ISDIR(root.st_mode) and not _link_stat(root):
        stack.append(("", _ident(root)))
    else:
        left["otherPaths"].append(".")
    while stack:
        rel, ident = stack.pop()
        path = os.path.join(src, *rel.split("/")) if rel else src
        if not _same_dir(path, ident):
            left["otherPaths"].append(rel or ".")
            continue
        try:
            entries = list(os.scandir(path))
        except OSError:
            left["otherPaths"].append(rel or ".")
            continue
        files, dirs, skip, links, other, special = [], [], [], [], [], 0
        for e in entries:
            r = rel + "/" + e.name if rel else e.name
            if not rel and e.name.lower() in SNAPSHOT_SKIP:
                skip.append(SNAPSHOT_SKIP[e.name.lower()])
            elif is_link(e.path):
                links.append(r)
            elif norm(os.path.realpath(e.path)) != skip_abs:
                try:
                    st = e.stat(follow_symlinks=False)
                    mode = st.st_mode
                    # DirEntry.stat gives no device or inode on Windows.
                    folder = os.lstat(e.path) if stat.S_ISDIR(mode) else None
                except OSError:
                    other.append(r)
                    continue
                if folder is not None:
                    if stat.S_ISDIR(folder.st_mode) and not _link_stat(folder):
                        dirs.append((r, _ident(folder)))
                    else:
                        other.append(r)
                elif stat.S_ISREG(mode):
                    files.append((r, st.st_size, st.st_mtime))
                elif stat.S_ISSOCK(mode) or stat.S_ISFIFO(mode):
                    special += 1  # holds no data: counted, never a reason to keep the folder
                else:
                    other.append(r)
        if not _same_dir(path, ident):
            left["otherPaths"].append(rel or ".")
            continue
        out.extend(files)
        stack.extend(dirs)
        left["dirs"][rel] = ident
        left["skip"].extend(skip)
        left["linkPaths"].extend(links)
        left["otherPaths"].extend(other)
        left["special"] += special
    left["linkPaths"].sort()
    left["otherPaths"].sort()
    left["links"], left["other"] = len(left["linkPaths"]), len(left["otherPaths"])
    return sorted(out)


def _link_in_dest(dest, rel):
    """True when `dest` or an existing component of `rel` below it is a link (or junction)."""
    cur = dest
    for part in [None] + rel.split("/"):
        if part is not None:
            cur = os.path.join(cur, part)
        if os.path.lexists(cur) and is_link(cur):
            return True
    return False


def workflow_tracked(target):
    """True when the git index of the worktree `target` has files under `.workflow/`."""
    code, out, _ = git(["ls-files", "-z"], target)  # no pathspec magic (hardening is literal): compare the top-level names
    if code != 0:
        return False
    fold = (lambda t: t.lower()) if CASE_INSENSITIVE else (lambda t: t)  # a case variant is the same folder on such a disk
    return any(fold(rec.split("/", 1)[0]) == ".workflow" for rec in out.split("\0") if "/" in rec)


def workflow_archivable(target):
    """True when `target` has a top-level entry named exactly `.workflow` and no tracked file under any case of it."""
    try:
        exact = ".workflow" in os.listdir(target)
    except OSError:
        return False
    return exact and not workflow_tracked(target)


def workflow_entry_exists(target):
    """True when `target` has a top-level entry named `.workflow` in any case (a link or file counts too)."""
    try:
        names = os.listdir(target)
    except OSError:
        return False
    fold = (lambda t: t.lower()) if CASE_INSENSITIVE else (lambda t: t)
    return any(fold(n) == ".workflow" for n in names)


def _copy_note(src, dst, folder_ident):
    """Copy a regular note only when its open handle still matches its path and snapshotted folder."""
    try:
        st = os.lstat(src)
    except OSError:
        return False
    if _link_stat(st):
        return False
    try:
        dest_st = os.stat(dst)
    except OSError:
        dest_st = None
    if dest_st is not None and os.path.samestat(st, dest_st):
        raise shutil.SameFileError(f"{src!r} and {dst!r} are the same file")
    if stat.S_ISFIFO(st.st_mode):
        raise shutil.SpecialFileError(f"`{src}` is a named pipe")
    if dest_st is not None and stat.S_ISFIFO(dest_st.st_mode):
        raise shutil.SpecialFileError(f"`{dst}` is a named pipe")
    if not stat.S_ISREG(st.st_mode):
        return False

    def matches(ident):
        if not _same_dir(os.path.dirname(src), folder_ident):
            return False
        try:
            current = os.lstat(src)
        except OSError:
            return False
        return stat.S_ISREG(current.st_mode) and not _link_stat(current) and _ident(current) == ident

    try:
        fin = _open_src(src)
    except OSError as exc:
        if exc.errno in (errno.ENOENT, errno.ELOOP) or not matches(_ident(st)):
            return False
        raise
    with fin:
        opened = os.fstat(fin.fileno())
        if not stat.S_ISREG(opened.st_mode) or not matches(_ident(opened)):
            return False
        with open(dst, "wb") as fout:
            shutil.copyfileobj(fin, fout)
    return True


def archive_workflow(ws, dest, since=None, ledger=None, budget=None, *, patterns=DEFAULT_DISPOSABLE):
    """Copy the worktree's `.workflow/` to `dest`; {files, bytes, leftOut, leftOutDisposable, special, copied}.

    Regular files only: no link is followed or copied, top-level `closed/` and `archive/` (any case) and `dest` itself are skipped; unreadable entries and devices are counted in `leftOut`; sockets and FIFOs hold no data and only count in `special`.
    The result also has `copied`: {workspace-relative path (`.workflow/<rel>`): the archive copy's path} of the files copied.
    With `since` (epoch seconds) older files are skipped, except `ledger` (the bound ledger) and its `.done.md`/`.log` siblings; callers pass it only for the
    main worktree's `.workflow/` (shared by all rounds), a linked worktree's belongs to its round. `budget` is a one-item list
    with the bytes still allowed (shared across the snapshots of one close; default SNAPSHOT_CAP); a file that would cross
    it is skipped, smaller later ones still go in. Order is the bound ledger group, other files, then disposable files;
    disposable files can use only the first SNAPSHOT_DISPOSABLE_CAP bytes. `patterns` match worktree-relative paths.
    `leftOut` lists blocking omissions, including files moved or replaced during the copy.
    `leftOutDisposable` lists omitted disposable files and links by path.
    """
    res = {"files": 0, "bytes": 0, "leftOut": [], "leftOutDisposable": [], "special": 0, "copied": {}}
    src = os.path.join(ws, ".workflow")
    if budget is None:
        budget = [SNAPSHOT_CAP]
    if is_link(src):
        res["leftOut"].append("1 links")
        return res
    if not os.path.isdir(src):
        return res
    left = {}
    files = _snapshot_files(src, norm(os.path.realpath(dest)), left)
    keep = set()
    if ledger:
        src_real = os.path.realpath(src)
        base = ledger[:-3] if ledger.lower().endswith(".md") else ledger
        for cand in (ledger, base + ".done.md", base + ".log"):
            if not is_link(cand) and os.path.isfile(cand) and is_inside(src_real, os.path.realpath(cand)):
                keep.add(os.path.relpath(os.path.realpath(cand), src_real).replace(os.sep, "/"))
    disposable_files = {rel for rel, _, _ in files if rel not in keep and disposable(".workflow/" + rel, patterns)}
    files.sort(key=lambda f: (f[0] not in keep, f[0] in disposable_files, f[0]))
    old, over = 0, []
    dest_links = changed = 0
    dirs = left.get("dirs", {})
    omitted = res["leftOutDisposable"]
    for rel, size, mtime in files:
        workspace_rel = ".workflow/" + rel
        can_discard = rel in disposable_files
        remaining_disposable = budget[0] - max(0, SNAPSHOT_CAP - SNAPSHOT_DISPOSABLE_CAP)
        if _link_in_dest(dest, rel):
            dest_links += 1  # a link already in the destination is never followed
        elif since is not None and rel not in keep and mtime < since:
            if can_discard:
                omitted.append(workspace_rel)
            else:
                old += 1
        elif can_discard and (remaining_disposable <= 0 or size > remaining_disposable):
            omitted.append(workspace_rel)
        elif size > budget[0]:
            over.append(rel)
        else:
            target = os.path.join(dest, *rel.split("/"))
            os.makedirs(os.path.dirname(target), exist_ok=True)
            if not _copy_note(os.path.join(src, *rel.split("/")), target, dirs.get(rel.rpartition("/")[0])):
                changed += 1
                continue
            budget[0] -= size
            res["files"] += 1
            res["bytes"] += size
            res["copied"][workspace_rel] = target
    res["special"] = left["special"]
    lo = res["leftOut"]
    lo.extend(left["skip"])
    kept_links = left["links"]
    for rel in left["linkPaths"]:
        workspace_rel = ".workflow/" + rel
        # Only a disposable directory above the link can exempt it, not a match on the link's name.
        if disposable(workspace_rel.rsplit("/", 1)[0] + "/", patterns):
            omitted.append(workspace_rel)
            kept_links -= 1
    omitted.sort()
    if kept_links:
        lo.append("%d links" % kept_links)
    if dest_links:
        lo.append("%d files whose archive path holds a link" % dest_links)
    if left["other"]:
        lo.append("%d unreadable or special entries" % left["other"])
    if changed:
        lo.append("%d files moved or replaced during the copy" % changed)
    if old:
        lo.append("%d files older than the session" % old)
    if over:
        names = ", ".join(clean_path(p) for p in over[:SNAPSHOT_NAMES]) + (", ..." if len(over) > SNAPSHOT_NAMES else "")
        lo.append("%d files over the %d MiB cap: %s" % (len(over), SNAPSHOT_CAP // (1024 * 1024), names))
    return res


def delete_untracked(target, rels):
    """Delete disposable git-relative paths, checking the holding folder and entry again before each delete.
    A path whose parent resolves outside `target` is refused. Links are unlinked, not followed, and a folder
    with a top-level `.git` is refused."""
    real_target = os.path.realpath(target)
    for rel in rels:
        path = os.path.join(real_target, *[x for x in rel.split("/") if x])
        parent = os.path.dirname(path)
        changed = ActionError("untracked_outside", "%s changed during the removal" % clean_path(rel))
        # Follow a holding link here; a link to a folder inside the worktree is allowed.
        try:
            parent_st = os.stat(parent)
        except OSError as exc:
            parent_st = exc
        if not is_inside(real_target, os.path.realpath(parent), True):
            raise ActionError("untracked_outside", "%s resolves outside the worktree" % clean_path(rel))
        if isinstance(parent_st, FileNotFoundError):
            continue
        if isinstance(parent_st, OSError):
            raise changed from parent_st
        try:
            entry = os.lstat(path)
        except FileNotFoundError:
            continue
        except OSError as exc:
            raise changed from exc
        mode = entry.st_mode
        if stat.S_ISLNK(mode):
            remove = os.unlink
        elif _link_stat(entry):  # a junction: remove the link, not the target
            remove = os.rmdir
        elif stat.S_ISDIR(mode):
            if os.path.lexists(os.path.join(path, ".git")):
                raise ActionError("untracked_nested_repo", "%s holds a nested repository" % clean_path(rel))
            remove = shutil.rmtree
        else:
            remove = os.unlink
        try:
            if not is_inside(real_target, os.path.realpath(parent), True):
                raise changed
            current_parent = os.stat(parent)
            if not stat.S_ISDIR(current_parent.st_mode) or _ident(current_parent) != _ident(parent_st):
                raise changed
            current = os.lstat(path)
            if (stat.S_IFMT(current.st_mode) != stat.S_IFMT(mode) or _link_stat(current) != _link_stat(entry)
                    or _ident(current) != _ident(entry)):
                raise changed
        except OSError as exc:
            raise changed from exc
        remove(path)


def _clear_worktree_leftovers(target, dev):
    """After Git succeeds, remove only leftover junctions and empty folders on the target device (if known).
    Return up to three kept names, or None if gone."""
    left, kept = [], 0

    def keep(path):
        nonlocal kept
        kept += 1
        if len(left) < 3 and path != target:
            left.append(clean_path(os.path.relpath(path, target).replace(os.sep, "/")))

    # An expanded directory can be removed only if none of its descendants were kept.
    pending = [(target, None, None)]
    while pending:
        path, parent_ident, expanded = pending.pop()
        if expanded is not None and expanded[0] != kept:
            continue
        if (not _parent_is_real(path)  # check_worktree already resolved `target`
                or (parent_ident is not None and not _same_dir(os.path.dirname(path), parent_ident))):
            keep(path)
            continue
        try:
            st = os.lstat(path)
            link = _link_stat(st)
            junction_to_unlink = link and expanded is None and path != target and os.path.isjunction(path)
            if junction_to_unlink:
                os.rmdir(path)
            elif link or not stat.S_ISDIR(st.st_mode) or (dev is not None and st.st_dev != dev):
                keep(path)
            elif expanded is not None:
                if _ident(st) == expanded[1]:
                    # A swap after this check can still affect one empty folder.
                    os.rmdir(path)
                else:
                    keep(path)
            else:
                ident = _ident(st)
                with os.scandir(path) as entries:
                    children = sorted((entry.path for entry in entries), reverse=True)
                pending.append((path, parent_ident, (kept, ident)))
                pending.extend((child, ident, None) for child in children)
        except FileNotFoundError:
            pass  # the entry already went
        except OSError:
            keep(path)
    if not kept and _parent_is_real(target):
        try:
            os.lstat(target)
        except FileNotFoundError:
            return None
        except OSError:
            pass  # unable to confirm removal
    return left


def remove_worktree(chk, force_branch=False, verified_sha=None):
    """`git worktree remove` (never --force) and `branch -d` after check_worktree; `force_branch` (a verified-merged
    squash merge) uses `branch -D` for exactly that branch, or with `verified_sha` `update-ref -d` against that sha
    (atomic: a branch whose tip moved is kept). Raise WorktreeRemains if the deregistered folder could not be cleared."""
    target, main_dir, branch = chk["target"], chk["main_dir"], chk["branch"]
    delete_untracked(target, chk.get("disposable", chk).get("untracked", []))
    try:
        dev = os.lstat(target).st_dev
    except OSError:
        dev = None
    # Git still removes the `with_git` paths; pre-deleting them would change the existing removal checks.
    git(["worktree", "remove", target], main_dir, check=True)  # never --force
    left = _clear_worktree_leftovers(target, dev)  # Git for Windows can leave junctions and their parents behind.
    try:
        import foreman_trust
        foreman_trust.release(target)  # drop the Pi trust entry pi-foreman added for this worktree
    except Exception:  # noqa: BLE001 - best effort
        pass
    result = {"action": "worktree_remove", "path": target, "branch": branch, "branchDeleted": False}
    branch_unknown = False
    if branch:
        try:
            if verified_sha:
                code, _, err = git(["update-ref", "-d", "refs/heads/" + branch, verified_sha], main_dir)
            else:
                code, _, err = git(["branch", "-D" if force_branch else "-d", branch], main_dir)
            result["branchDeleted"] = code == 0
            if code != 0:
                result["branchMessage"] = err.strip()
            elif verified_sha:
                git(["config", "--remove-section", "branch." + branch], main_dir)  # best effort, as branch -D does
        except (subprocess.SubprocessError, OSError):
            if left is None:
                raise
            branch_unknown = True
    if left is not None:
        detail = "Git removed the worktree entry, but the folder remains: %s" % clean_path_text(target)
        if left:
            detail += " (remaining: %s)" % ", ".join(left)
        if branch and not result["branchDeleted"]:
            detail += "; branch %s %s" % (clean_path(branch), "deletion could not be confirmed" if branch_unknown else "was not deleted")
        raise WorktreeRemains(detail + "; you can delete the folder by hand")
    return result


def disposable_archive_report(omitted):
    """Bound the paths sent to the adapter so large package folders cannot truncate the JSON reply."""
    if not omitted:
        return {}
    return {"leftOutDisposable": [clean_path(p) for p in omitted[:IGNORED_SHOWN]],
            "leftOutDisposableMore": max(0, len(omitted) - IGNORED_SHOWN)}


def archive_before_remove(chk, dest, *, patterns=DEFAULT_DISPOSABLE):
    """Copy the worktree's top-level `.workflow/` to `dest` after every check passed; the folder then goes with the
    worktree (`chk["untracked"]`). `dest` must be outside the worktree. Returns {dir, files, ...disposable_archive_report}
    or None if there is no `.workflow` entry. A folder no longer archivable (made tracked, or a case variant appeared),
    a copy that raised or left out non-disposable contents, or a source that changed while it was copied refuses
    (`worktree_dirty`): nothing is removed."""
    target = chk["target"]
    src = os.path.join(target, ".workflow")
    if not workflow_archivable(target):
        if chk.get("workflowExempt") and workflow_entry_exists(target):  # the check exempted the folder; it changed since: no copy, so no removal
            raise Precondition("worktree_dirty", "the .workflow/ folder changed after the check; nothing was removed")
        return None
    if is_link(src) or not os.path.isdir(src):
        raise Precondition("worktree_dirty", "the .workflow/ archive needs a plain folder")
    if not os.path.isabs(dest) or is_inside(os.path.realpath(target), os.path.realpath(dest), allow_equal=True):
        raise Precondition("bad_request", "workflowArchive must be an absolute path outside the worktree")
    if norm(os.path.realpath(dest)) != norm(os.path.normpath(dest)):
        raise Precondition("bad_request", "workflowArchive or one of its parents is a link")
    try:
        os.makedirs(dest, exist_ok=True)
        before_left, after_left = {}, {}
        before = _snapshot_files(src, norm(os.path.realpath(dest)), before_left)
        res = archive_workflow(target, dest, patterns=patterns)
        after = _snapshot_files(src, norm(os.path.realpath(dest)), after_left)
    except OSError as e:
        raise Precondition("worktree_dirty", "the .workflow/ archive failed: %s" % (e.strerror or type(e).__name__)) from e
    if res["leftOut"]:
        raise Precondition("worktree_dirty", "the .workflow/ archive left out: %s; nothing was removed" % ", ".join(res["leftOut"]))
    archived = res["copied"].keys() | set(res["leftOutDisposable"])
    if (before != after or before_left["linkPaths"] != after_left["linkPaths"]
            or before_left["otherPaths"] or after_left["otherPaths"]
            or any(".workflow/" + rel not in archived for rel, _, _ in before)
            or not workflow_archivable(target)):
        raise Precondition("worktree_dirty", "the .workflow/ folder changed while it was archived; nothing was removed")
    try:
        # dest is not a link here; follow_symlinks is unavailable for utime on some platforms (Windows)
        os.utime(dest, **({"follow_symlinks": False} if os.utime in os.supports_follow_symlinks else {}))  # a reused folder must not look old to the archive prune
    except (OSError, NotImplementedError):
        pass
    if ".workflow/" not in chk["untracked"]:
        chk["untracked"].append(".workflow/")  # an ignored folder: still deleted before `git worktree remove`
        with_git = chk["disposable"]["with_git"]
        if ".workflow/" in with_git:
            with_git.remove(".workflow/")
    return {"dir": dest, "files": res["files"], **disposable_archive_report(res["leftOutDisposable"])}


def op_worktree_remove(req):
    """Top-level `verifiedMerged` (the PR host's sha, set by the adapter only; never read from args) and `verifiedBranch`
    give the close path's fact: refused for the default branch, a moved tip or HEAD, or another branch.
    Top-level `workflowArchive` (adapter only, never from args) is an absolute folder: a top-level `.workflow/` is
    copied there after all other checks pass and removed with the worktree only when the copy of required contents is complete.
    Top-level `containRefs` (adapter only, never from args): `refs/remotes/*` names HEAD may be contained in instead of the base."""
    args = req.get("args") if isinstance(req.get("args"), dict) else {}
    cfg = ops_config(req.get("config"))
    archive = req.get("workflowArchive")
    if archive is not None and (not isinstance(archive, str) or not archive):
        raise Precondition("bad_request", "workflowArchive must be a folder path")
    top = (".workflow",) if archive else ()
    refs = req.get("containRefs")
    if refs is not None and not (isinstance(refs, list) and all(isinstance(r, str) for r in refs)):
        raise Precondition("bad_request", "containRefs must be a list of ref names")
    refs = tuple(refs or ())
    sha = req.get("verifiedMerged")
    if not sha:
        chk = check_worktree(req.get("cwd"), args.get("path"), cfg, top_level=top, archive_workflow=bool(archive), contain_refs=refs)
        done = archive_before_remove(chk, archive, patterns=cfg["worktreeDisposable"]) if archive else None
        result = remove_worktree(chk)
    else:
        if not isinstance(sha, str) or not re.fullmatch(r"[0-9a-fA-F]{7,64}", sha):
            raise Precondition("bad_request", "verifiedMerged must be a commit sha")
        vb = req.get("verifiedBranch")
        if not isinstance(vb, str) or not vb:
            raise Precondition("bad_request", "verifiedMerged needs verifiedBranch")
        cwd = req.get("cwd")
        chk = check_worktree(cwd, args.get("path"), cfg, verified_merged=True, top_level=top, archive_workflow=bool(archive))
        branch = chk["branch"]
        if not branch or is_default_branch(chk["main_dir"], branch, cfg["baseBranch"]):
            raise Precondition("default_branch", "the verified-merged fact never removes the default branch")
        if vb != branch:
            raise Precondition("branch_mismatch", "the verified branch is not the worktree's branch")
        tip = git(["rev-parse", "--verify", "--quiet", "refs/heads/" + branch], chk["main_dir"])[1].strip()
        if tip != sha or chk["head"] != sha:
            raise Precondition("verified_merged_stale", "the branch tip or HEAD moved since the host reported the merge")
        done = archive_before_remove(chk, archive, patterns=cfg["worktreeDisposable"]) if archive else None
        result = remove_worktree(chk, force_branch=True, verified_sha=sha)
    if done:
        result["workflowArchive"] = done
    return result


# ------------------------------------------------------------ git read ops

MAX_ENTRIES = 200
MAX_BYTES = 16 * 1024
RANGE_RE = re.compile(r"^[A-Za-z0-9._/@^~-]+(?:\.\.\.?[A-Za-z0-9._/@^~-]+)?$")
BRANCH_RE = re.compile(r"^(?!-)[A-Za-z0-9._/-]+$")


def git_read(args, root):
    return git(["--no-pager", "--no-optional-locks"] + list(args), root)


def _bad(detail):
    return Precondition("bad_request", detail)


def read_args(req, allowed):
    args = req.get("args")
    if args is None:
        args = {}
    if not isinstance(args, dict):
        raise _bad("args must be an object")
    for k in args:
        if k not in allowed:
            raise _bad("unknown arg %s" % k)
    return args


def arg_n(args):
    n = args.get("n", 20)
    if not isinstance(n, int) or isinstance(n, bool) or not 1 <= n <= 200:
        raise _bad("n must be an integer from 1 to 200")
    return n


def arg_rev(args, key, root):
    """A validated rev or range string (every part must verify as a commit), or None when absent."""
    v = args.get(key)
    if v is None:
        return None
    if not isinstance(v, str) or not 1 <= len(v) <= 200 or not RANGE_RE.match(v):
        raise _bad("%s must be a revision or range of plain ref characters" % key)
    parts = re.split(r"\.\.\.?", v)
    if any(not x or x.startswith("-") for x in parts):
        raise _bad("%s has an empty or option-like part" % key)
    for part in parts:
        if git_read(["rev-parse", "--verify", "--quiet", part + "^{commit}"], root)[0] != 0:
            raise Precondition("unknown_revision", "%s does not resolve to a commit" % part)
    return v


def arg_path(args, cwd, root):
    v = args.get("path")
    if v is None:
        return None
    if not isinstance(v, str) or not v or len(v) > 1024 or "\0" in v or v.startswith("-"):
        raise _bad("path must be a non-empty path of at most 1024 characters, not starting with -")
    if has_git_component(v):
        raise Precondition("inside_git_dir", "the path may not be inside .git")
    full = os.path.realpath(os.path.join(cwd, v))
    if not is_inside(root, full, allow_equal=True):
        raise Precondition("outside_workspace", "path resolves outside the workspace root")
    return os.path.relpath(full, root).replace(os.sep, "/")


def cap(result, key):
    items = result[key]
    total = len(items)
    kept = items[:MAX_ENTRIES]
    result[key] = kept
    result["truncated"], result["total"] = False, total
    while kept and len(json.dumps(result)) > MAX_BYTES:
        kept.pop()
    result["truncated"] = len(kept) < total
    return result


def _has_head(root):
    return git_read(["rev-parse", "--verify", "--quiet", "HEAD"], root)[0] == 0


def op_status(req):
    read_args(req, ())
    root = workspace_root(req.get("cwd"))
    code, out, err = git_read(["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal"], root)
    if code != 0:
        raise ActionError("git_failed", "git status: %s" % err.strip())
    res = {"action": "status", "branch": None, "head": None, "upstream": None, "ahead": None, "behind": None}
    counts = {"staged": 0, "unstaged": 0, "untracked": 0, "conflicted": 0}
    files = []
    recs = out.split("\0")
    i = 0
    while i < len(recs):
        rec = recs[i]
        i += 1
        if not rec:
            continue
        if rec.startswith("# branch.oid "):
            oid = rec[len("# branch.oid "):]
            res["head"] = None if oid == "(initial)" else oid
        elif rec.startswith("# branch.head "):
            b = rec[len("# branch.head "):]
            if b == "(detached)":
                res["detached"] = True
            else:
                res["branch"] = b
        elif rec.startswith("# branch.upstream "):
            res["upstream"] = rec[len("# branch.upstream "):]
        elif rec.startswith("# branch.ab "):
            m = re.match(r"# branch\.ab \+(\d+) -(\d+)", rec)
            if m:
                res["ahead"], res["behind"] = int(m.group(1)), int(m.group(2))
        elif rec[0] == "1" and len(rec.split(" ", 8)) == 9:
            f = rec.split(" ", 8)
            xy = f[1]
            counts["staged"] += xy[0] != "."
            counts["unstaged"] += xy[1] != "."
            files.append({"path": f[8], "xy": xy})
        elif rec[0] == "2" and len(rec.split(" ", 9)) == 10:
            f = rec.split(" ", 9)
            xy = f[1]
            counts["staged"] += xy[0] != "."
            counts["unstaged"] += xy[1] != "."
            orig = recs[i] if i < len(recs) else ""
            i += 1
            files.append({"path": f[9], "xy": xy, "orig": orig})
        elif rec[0] == "u" and len(rec.split(" ", 10)) == 11:
            counts["conflicted"] += 1
            files.append({"path": rec.split(" ", 10)[10], "xy": rec.split(" ", 10)[1]})
        elif rec[0] == "?":
            counts["untracked"] += 1
            files.append({"path": rec[2:], "xy": "??"})
    res["counts"] = counts
    res["files"] = files
    return cap(res, "files")


def op_log(req):
    args = read_args(req, ("n", "rev", "path"))
    root = workspace_root(req.get("cwd"))
    n = arg_n(args)
    path = arg_path(args, req.get("cwd"), root)
    rev = arg_rev(args, "rev", root)
    res = {"action": "log"}
    if rev is None and not _has_head(root):
        res["commits"] = []
        return cap(res, "commits")
    argv = ["log", "-z", "--no-color", "--no-ext-diff", "--no-textconv", "--format=%H%x1f%h%x1f%aI%x1f%an%x1f%s",
            "-n", str(n), "--end-of-options", rev or "HEAD", "--"]
    if path:
        argv.append(path)
    code, out, err = git_read(argv, root)
    if code != 0:
        raise ActionError("git_failed", "git log: %s" % err.strip())
    commits = []
    for rec in out.split("\0"):
        f = rec.strip("\n").split("\x1f")
        if len(f) == 5:
            commits.append({"sha": f[0], "short": f[1], "date": f[2], "author": f[3], "subject": f[4]})
    res["commits"] = commits
    return cap(res, "commits")


def op_diff_stat(req):
    args = read_args(req, ("range", "path"))
    root = workspace_root(req.get("cwd"))
    path = arg_path(args, req.get("cwd"), root)
    rng = arg_rev(args, "range", root)
    if rng is None and not _has_head(root):
        raise Precondition("no_commits", "the repository has no commits")
    argv = ["diff", "--numstat", "-z", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv",
            "--end-of-options", rng or "HEAD", "--"]
    if path:
        argv.append(path)
    code, out, err = git_read(argv, root)
    if code != 0:
        raise ActionError("git_failed", "git diff: %s" % err.strip())
    files, added, deleted = [], 0, 0
    for rec in out.split("\0"):
        f = rec.lstrip("\n").split("\t", 2)
        if len(f) != 3:
            continue
        binary = f[0] == "-" and f[1] == "-"
        a, d = (0, 0) if binary else (int(f[0]), int(f[1]))
        added += a
        deleted += d
        files.append({"path": f[2], "added": a, "deleted": d, "binary": binary})
    res = {"action": "diff_stat", "files": files, "totals": {"files": len(files), "added": added, "deleted": deleted}}
    return cap(res, "files")


def _counts(root, left, right):
    code, out, _ = git_read(["rev-list", "--left-right", "--count", "%s...%s" % (left, right)], root)
    f = out.split()
    if code != 0 or len(f) != 2:
        raise ActionError("git_failed", "git rev-list failed")
    return int(f[0]), int(f[1])


def op_branch_state(req):
    args = read_args(req, ("branch",))
    root = workspace_root(req.get("cwd"))
    b = args.get("branch")
    if b is not None:
        if not isinstance(b, str) or not 1 <= len(b) <= 200 or not BRANCH_RE.match(b) \
                or git_read(["check-ref-format", "--branch", b], root)[0] != 0:
            raise _bad("branch must be a plain branch name")
        if git_read(["rev-parse", "--verify", "--quiet", "refs/heads/%s^{commit}" % b], root)[0] != 0:
            raise Precondition("unknown_branch", "%s is not a local branch" % b)
        ref = "refs/heads/" + b
    else:
        code, out, _ = git_read(["symbolic-ref", "--quiet", "--short", "HEAD"], root)
        b = out.strip() if code == 0 and out.strip() else None
        ref = "HEAD"
    code, out, _ = git_read(["rev-parse", "--verify", "--quiet", ref + "^{commit}"], root)
    if code != 0:
        raise Precondition("no_commits", "the branch has no commits")
    head = out.strip()
    res = {"action": "branch_state", "branch": b, "head": head, "upstream": None, "ahead": None, "behind": None,
           "base": None, "mergedIntoBase": None, "baseAhead": None, "baseBehind": None}
    if b:
        code, out, _ = git_read(["rev-parse", "--abbrev-ref", "--symbolic-full-name", b + "@{upstream}"], root)
        if code == 0 and out.strip():
            res["upstream"] = out.strip()
            res["ahead"], res["behind"] = _counts(root, head, res["upstream"])
    try:
        base, base_sha = resolve_base(root, ops_config(req.get("config"))["baseBranch"])
    except Precondition:
        return res
    res["base"] = base
    res["mergedIntoBase"] = git_read(["merge-base", "--is-ancestor", head, base_sha], root)[0] == 0
    res["baseAhead"], res["baseBehind"] = _counts(root, head, base_sha)
    return res


def op_worktree_add(req):
    """A new linked worktree on a new branch (foreman_worktree_add); the creation code is the one `session open --worktree` uses
    (foreman_session.add_worktree), so a refusal there is a precondition here."""
    args = req.get("args") if isinstance(req.get("args"), dict) else {}
    base = args.get("base")
    if base is not None and not isinstance(base, str):
        raise Precondition("bad_request", "base must be a string")
    import foreman_session
    try:
        info = foreman_session.add_worktree(req.get("cwd") or os.getcwd(), args.get("name"), foreman_session.agent_dir(None), base)
    except foreman_session.Refused as exc:
        raise Precondition("worktree_add_refused", str(exc)) from exc
    return {"action": "worktree_add", **info}


OPS = {"move": op_move, "copy": op_copy, "worktree_remove": op_worktree_remove, "worktree_add": op_worktree_add, "status": op_status,
       "log": op_log, "diff_stat": op_diff_stat, "branch_state": op_branch_state}


def op_commit_ci(req):
    import pr_ops  # late: pr_ops imports safe_ops
    return pr_ops.op_commit_ci(req)


OPS["commit_ci"] = op_commit_ci  # the CI state of one commit (the close report's base CI line); not a PR tool, so not in PR_OPS

PR_OPS = ("pr_create", "pr_status", "pr_checks", "pr_comments", "pr_repo", "pr_find", "pr_batch", "pr_draft", "pr_rerun", "pr_label", "pr_body", "pr_attach")


def handle(req):
    op = req.get("op") if isinstance(req, dict) else None
    if op not in OPS and op not in PR_OPS:
        return {"ok": False, "precondition": "bad_request", "message": "precondition failed: bad_request (unknown op)"}
    try:
        if op in PR_OPS:
            import pr_ops  # late: pr_ops imports safe_ops
            fn = pr_ops.OPS[op]
        else:
            fn = OPS[op]
        out = fn(req)
        out["ok"] = True
        return out
    except Precondition as exc:
        msg = "precondition failed: %s" % exc.name
        return {"ok": False, "precondition": exc.name, "message": msg + (" (%s)" % exc.detail if exc.detail else "")}
    except ActionError as exc:
        return {"ok": False, "error": exc.name, "message": "%s: %s" % (exc.name, exc.detail)}
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "timeout", "message": "git did not answer within %d s" % GIT_TIMEOUT}
    except OSError as exc:
        return {"ok": False, "error": "os_error", "message": str(exc)}


def main():
    sys.modules.setdefault("safe_ops", sys.modules[__name__])  # pr_ops must share this module's Precondition
    try:
        req = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    except ValueError:
        req = None
    sys.stdout.write(json.dumps(handle(req)) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
