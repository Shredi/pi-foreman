#!/usr/bin/env python3
"""Session close: ownership manifest, CLOSE report, cleanup and handovers (stdlib, 3.13+).

    foreman close [--session S] [--cwd D] [--state D] [--dry-run] [--result PATH] [--json]
                  [--trusted-project] [--base-ci JSON]
    foreman close record --kind worktree|scratch|handoff --path P [--branch B] [--base B]
                  [--owner O] [--class private|round|durable] [--session S] [--state D]
    foreman close --take PATH | --drop PATH [--session S] [--state D]
    foreman close merged --ws D --ref REF [--base B]    (prints {"merged": true|false}; needs no session)
    foreman close selfclean --ws D --branch B [--verified-merged SHA] [--archive DIR] [--session S] [--state D]
                  [--wait-pid N --exempt-workflow --out PATH [--also JSON]...]
        a child whose PR was merged removes its own worktree and local branch (docs/close.md). Without --wait-pid:
        the checks (archive `.workflow/` to DIR and exempt it from ignored_files; --verified-merged lifts not_merged
        for a squash merge while the tip is still SHA) as one JSON object; exit 0 ok, 3 refused. With --wait-pid:
        wait for that pid to exit, check again, `git worktree remove` and `git update-ref -d` against the verified sha (`git branch -d` without the fact),
        write the result to --out.

Session S defaults to CLAUDE_CODE_SESSION_ID; the state dir to PI_FOREMAN_STATE_DIR, else
`<agentDir>/pi-foreman/state` (foreman_config.resolve_agent_dir). This module is the single writer
of `<state>/sessions/<S>/manifest.json` and `close.json` (docs/close.md):

    manifest  {v:1, session, entries:[{path, kind, class, owner, branch?, base?, ts, removed?}], dropped:[path]}

Entries are additive and deduplicated by realpath; writes hold `<file>.lock` (O_CREAT|O_EXCL, as
foreman_config.locked) and go through a temp file plus os.replace (retried on Windows). A directory
`<state>/scratch/<S>/` is an implicit private scratch entry; handoff entries are durable (kept).
An entry this session removed is marked `removed: <ts>` (never deleted from the manifest), so every
later report of the session lists it under `removed` again and never as a handover.

Report (text and close.json `lines`): `CLOSE: ready|open`, then `base CI on <sha> (PR #n): ...` (only with --base-ci; report only, never
changes ready), `uncommitted:`, `unmerged:`,
`open item:`, `pending child:`, `removed:` / `would remove:`, `kept:`, `handover: <path> — <reason>`,
`child handover: <path> — <reason> (from <sid>)`. Open when anything uncommitted, unmerged, open,
pending or an untaken child handover remains; this session's own handovers block only when it has
no parent. Cleanup runs when close.autoClean is on and not --dry-run; only manifest paths are ever
touched. Exit 0 ready, 3 open, 2 usage or config error (record, take, drop: 0 ok).
"""
from __future__ import annotations

import argparse
import datetime
import glob
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import foreman_config as fc  # noqa: E402
import foreman_sync as fsync  # noqa: E402
import safe_ops  # noqa: E402

STATE_ENV = "PI_FOREMAN_STATE_DIR"
SESSION_ENV = "CLAUDE_CODE_SESSION_ID"
KINDS = ("worktree", "scratch", "handoff")
CLASSES = ("private", "round", "durable")
LIVE_REGISTRY = ("pending", "open", "closing")
OPEN_ITEM_RE = re.compile(r"^\s*[-*] \[ \](?:\s.*)?$")  # core ledger_guard_stop.OPEN_ITEM_RE
MAX_LINES = 40
SEP = " — "


class Usage(Exception):
    pass


# ------------------------------------------------------------------ paths and io

def safe_sid(sid):
    """The core's session-id filter (alphanumerics, `-`, `_`), as in marker.ts."""
    return "".join(c for c in (sid or "") if c.isascii() and (c.isalnum() or c in "-_"))


def default_state():
    env = os.environ.get(STATE_ENV, "").strip()
    return env if env else str(fc.resolve_agent_dir() / "pi-foreman" / "state")


def session_dir(state, sid):
    return os.path.join(state, "sessions", safe_sid(sid))


def manifest_path(state, sid):
    return os.path.join(session_dir(state, sid), "manifest.json")


def close_path(state, sid):
    return os.path.join(session_dir(state, sid), "close.json")


def read_json(path):
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return None


def write_json(path, data):
    """Atomic write: temp file in the same directory, then os.replace (Windows retry)."""
    d = os.path.dirname(os.path.abspath(path))
    os.makedirs(d, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=d, prefix="." + os.path.basename(path) + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            json.dump(data, fh, indent=1)
            fh.write("\n")
        for attempt in range(10):
            try:
                os.replace(tmp, path)
                return
            except PermissionError:  # Windows: a reader holds the target open
                if attempt == 9:
                    raise
                time.sleep(0.05)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def key(path):
    return safe_ops.norm(os.path.realpath(path))


def now():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


# ------------------------------------------------------------------ manifest

def load_manifest(state, sid):
    m = read_json(manifest_path(state, sid))
    if not isinstance(m, dict):
        m = {}
    entries = [e for e in m.get("entries") or [] if isinstance(e, dict) and isinstance(e.get("path"), str)]
    dropped = [p for p in m.get("dropped") or [] if isinstance(p, str)]
    return {"v": 1, "session": sid, "entries": entries, "dropped": dropped}


def record(state, sid, kind, path, cls=None, owner=None, branch=None, base=None):
    """Append one entry (deduplicated by realpath); returns the stored entry."""
    if kind not in KINDS:
        raise Usage("--kind must be one of %s" % "|".join(KINDS))
    if not isinstance(path, str) or not path.strip() or "\0" in path:
        raise Usage("--path must be a non-empty path")
    cls = "durable" if kind == "handoff" else (cls or "private")
    if cls not in CLASSES:
        raise Usage("--class must be one of %s" % "|".join(CLASSES))
    full = os.path.abspath(os.path.expanduser(path))
    mp = manifest_path(state, sid)
    with fc.locked(mp):
        m = load_manifest(state, sid)
        k = key(full)
        for e in m["entries"]:
            if key(e["path"]) == k:
                for name, val in (("branch", branch), ("base", base)):
                    if val and not e.get(name):
                        e[name] = val
                write_json(mp, m)
                return e
        e = {"path": full, "kind": kind, "class": cls, "owner": owner or sid, "ts": now()}
        if branch:
            e["branch"] = branch
        if base:
            e["base"] = base
        m["entries"].append(e)
        write_json(mp, m)
        return e


def take(state, sid, path):
    """Parent takes a child's handover: it becomes this session's manifest entry."""
    full = os.path.abspath(os.path.expanduser(path))
    found = next((h for h in child_handovers(state, sid, me_ids(state, sid), None, None) if key(h["path"]) == key(full)), None)
    kind = (found or {}).get("kind")
    if kind not in KINDS:
        kind = "worktree" if os.path.isfile(os.path.join(full, ".git")) else "scratch"
    e = record(state, sid, kind, full, branch=(found or {}).get("branch"))
    mp = manifest_path(state, sid)
    with fc.locked(mp):
        m = load_manifest(state, sid)
        m["dropped"] = [p for p in m["dropped"] if key(p) != key(full)]
        write_json(mp, m)
    return e


def drop(state, sid, path):
    """Parent decides nobody keeps a child's handover: never listed again, nothing removed."""
    full = os.path.abspath(os.path.expanduser(path))
    mp = manifest_path(state, sid)
    with fc.locked(mp):
        m = load_manifest(state, sid)
        if all(key(p) != key(full) for p in m["dropped"]):
            m["dropped"].append(full)
        write_json(mp, m)


# ------------------------------------------------------------------ sources

def live_files(state):
    out = []
    for p in sorted(glob.glob(os.path.join(state, "live", "*.json"))):
        d = read_json(p)
        if isinstance(d, dict):
            d.setdefault("sessionId", os.path.basename(p)[:-5])
            out.append(d)
    return out


def my_live(state, sid):
    for d in live_files(state):
        if d.get("sessionId") in (sid, safe_sid(sid)):
            return d
    return {}


def me_ids(state, sid):
    ids = {sid, safe_sid(sid)}
    ic = my_live(state, sid).get("intercomId")
    if isinstance(ic, str) and ic:
        ids.add(ic)
    return ids


def parent_of(live):
    for val in (live.get("parentIntercom"), os.environ.get("PI_FOREMAN_PARENT_INTERCOM"),
                os.environ.get("PI_SUBAGENT_PARENT_SESSION")):
        if isinstance(val, str) and val.strip():
            return val.strip()
    return None


def _cwd_inside(cwd, path):
    """True when `cwd` is an absolute path on this platform that resolves to `path` or below."""
    return (isinstance(cwd, str) and bool(cwd) and os.path.isabs(cwd)
            and safe_ops.is_inside(os.path.realpath(path), os.path.realpath(cwd), True))


def in_use_by(state, sid, path):
    """Session id of a live, non-done session other than `sid` whose cwd is inside `path`.

    A session on another machine (a registry entry with `machine`) never holds a local path, and a cwd that is
    missing, empty or not absolute on this platform holds nothing."""
    for d in live_files(state):
        if d.get("sessionId") in (sid, safe_sid(sid)) or d.get("state") == "done":
            continue
        if _cwd_inside(d.get("cwd"), path):
            return str(d.get("sessionId"))
    # a session opened by `foreman session open` (its registry entry) still holds its cwd until the entry is closed
    reg = read_json(os.path.join(state, "sessions.json"))
    for s in (reg.get("sessions") if isinstance(reg, dict) else None) or []:
        if not isinstance(s, dict) or s.get("machine"):
            continue  # a remote entry holds no local directory (its cwd is a path on the other machine)
        if s.get("status") in LIVE_REGISTRY and _cwd_inside(s.get("cwd"), path):
            return str(s.get("child") or s.get("label"))
    return None


def repo_roots(cwd, cfg):
    roots = []
    cands = [cwd] + [os.path.expanduser(r["path"]) for r in (cfg.get("sync") or {}).get("repos") or []
                     if isinstance(r, dict) and isinstance(r.get("path"), str) and r["path"].strip()]
    for c in cands:
        if not os.path.isdir(c):
            continue
        code, top, _ = fsync.git(["rev-parse", "--show-toplevel"], c)
        if code == 0 and top.strip():
            r = os.path.realpath(top.strip())
            if all(key(r) != key(x) for x in roots):
                roots.append(r)
    return roots


# ------------------------------------------------------------------ session baseline (extensions/core-adapter/dirtybase.ts)
#
# `<state>/sessions/<S>/baseline.json` = {v:1, roots:[{repo, head, paths: {path: hash} | null}]} or {v:1, legacy:true}, written by the
# adapter. The hash spec is the one of dirtybase.ts (same test vectors): "deleted" (ENOENT/ENOTDIR only), "unreadable" (any other error), "link:"+sha256(readlink)[:16],
# "dir:"+sha256(HEAD + "\n" + status -z inside it)[:16], sha256(bytes)[:16] (+ ":x" when an exec bit is set, never on win32), "big:<size>:<mtime ms>" over 64 MiB.

BIG_FILE = 64 * 1024 * 1024


def _sha16(data):
    return hashlib.sha256(data).hexdigest()[:16]


def dir_digest(head, status):
    return "dir:" + _sha16((head + "\n" + status).encode("utf-8", "surrogateescape"))


def hash_path(top, rel):
    p = os.path.join(top, *rel.split("/"))
    try:
        st = os.lstat(p)
    except (FileNotFoundError, NotADirectoryError):
        return "deleted"
    except OSError:
        return "unreadable"
    try:
        if stat.S_ISLNK(st.st_mode):
            return "link:" + _sha16(os.readlink(p).encode("utf-8", "surrogateescape"))
        if stat.S_ISDIR(st.st_mode):
            code, head, _ = fsync.git(["rev-parse", "HEAD"], p)
            code2, status, _ = fsync.git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], p)
            return dir_digest(head.strip() if code == 0 else "", status if code2 == 0 else "")
        if st.st_size > BIG_FILE:
            return "big:%d:%d" % (st.st_size, st.st_mtime_ns // 1_000_000)
        with open(p, "rb") as fh:
            data = fh.read()
        return _sha16(data) + (":x" if sys.platform != "win32" and st.st_mode & 0o111 else "")
    except OSError:
        return "unreadable"


def same_fingerprint(recorded, current):
    """Unchanged only when equal and neither unreadable nor a dir: digest (a nested repo may change inside with the same status)."""
    return recorded == current and current != "unreadable" and not current.startswith("dir:")


def read_baseline(state, sid):
    """None (no file), "legacy" (a legacy or malformed file) or {key(repo): {repo, paths}} of a valid one."""
    path = os.path.join(session_dir(state, sid), "baseline.json")
    if not os.path.exists(path):
        return None
    d = read_json(path)
    if not isinstance(d, dict) or d.get("v") != 1 or d.get("legacy") is True:
        return "legacy"
    out = {}
    for r in d.get("roots") if isinstance(d.get("roots"), list) else [None]:
        paths = r.get("paths") if isinstance(r, dict) else 0
        if (not isinstance(r, dict) or not isinstance(r.get("repo"), str) or not r["repo"]
                or not (paths is None or (isinstance(paths, dict) and all(isinstance(v, str) for v in paths.values())))):
            return "legacy"
        out[key(r["repo"])] = {"repo": r["repo"], "paths": paths}
    return out


def scoped_uncommitted(roots, base):
    """([uncommitted], [notes]): per root the paths whose content differs from the baseline's; the equal ones become a note."""
    out, notes = [], []
    for r in roots:
        try:
            paths = fsync.status_paths(r)
        except RuntimeError:
            continue
        entry = base.get(key(r))
        recorded = entry["paths"] if entry else None
        if entry and recorded is None:
            notes.append("no session baseline for %s (no per-file record: too many changed files or the record failed): every uncommitted file listed" % r)
        old = [p for p in paths if recorded is not None and p in recorded and same_fingerprint(recorded[p], hash_path(r, p))]
        own = [p for p in paths if p not in old]
        if old:
            notes.append("preexisting uncommitted in %s: %d file(s), not this session's" % (r, len(old)))
        if own:
            out.append({"repo": r, "paths": own})
    return out, notes


def scoped_roots(state, sid, cwd, entries, base):
    """The cwd's checkout, then the baseline's, minus the manifest's worktrees (they are handovers)."""
    roots = repo_roots(cwd, {})
    worktrees = {key(e["path"]) for e in entries if e.get("kind") == "worktree"}
    for k, e in base.items():
        if k in worktrees or not os.path.isdir(e["repo"]) or any(k == key(x) for x in roots):
            continue
        roots.append(os.path.realpath(e["repo"]))
    return roots


def uncommitted(roots):
    out = []
    for r in roots:
        try:
            paths = fsync.status_paths(r)
        except RuntimeError:
            continue
        if paths:
            out.append({"repo": r, "paths": paths})
    return out


def merged_into_base(ws, ref, base_cfg):
    """True when `ref` is in the base branch (no upstream clause)."""
    try:
        base_ref, _ = safe_ops.resolve_base(ws, base_cfg)
    except safe_ops.Precondition:
        return False
    return bool(base_ref) and fsync.git(["merge-base", "--is-ancestor", ref, base_ref], ws)[0] == 0


def merged_into(ws, ref, base_cfg):
    """True when `ref` is in the base branch or in its pushed upstream."""
    if merged_into_base(ws, ref, base_cfg):
        return True
    code, up, _ = fsync.git(["rev-parse", "--verify", "--quiet", "--symbolic-full-name", ref + "@{upstream}"], ws)
    return code == 0 and bool(up.strip()) and fsync.git(["merge-base", "--is-ancestor", ref, up.strip()], ws)[0] == 0


def unmerged(state, sid, base_cfg):
    out, seen = [], set()
    for r in fsync.read_created(state):
        ws, br = r.get("workspace"), r.get("branch")
        if r.get("session") != sid or not isinstance(ws, str) or not isinstance(br, str) or not os.path.isdir(ws):
            continue
        if (key(ws), br) in seen:
            continue
        seen.add((key(ws), br))
        if fsync.git(["rev-parse", "--verify", "--quiet", "refs/heads/" + br], ws)[0] != 0:
            continue  # deleted: nothing left to merge
        if not merged_into(ws, br, base_cfg):
            out.append({"branch": br, "workspace": ws})
    return out


def bound_ledger(state, sid):
    name = "fable-orch-model-%s.json" % safe_sid(sid)
    for d in (state, tempfile.gettempdir()):
        m = read_json(os.path.join(d, name))
        if isinstance(m, dict) and isinstance(m.get("ledger"), str) and os.path.isfile(m["ledger"]):
            return m["ledger"]
    return None


def open_items(ledger):
    """Open `- [ ]` items outside ``` fences (deferred items are `[~]` and never match)."""
    if not ledger:
        return []
    try:
        with open(ledger, encoding="utf-8") as fh:
            lines = fh.read().splitlines()
    except OSError:
        return []
    out, fenced = [], False
    for ln in lines:
        if ln.lstrip().startswith("```"):
            fenced = not fenced
            continue
        if not fenced and OPEN_ITEM_RE.match(ln):
            out.append(re.sub(r"^\s*[-*] \[ \]\s*", "", ln)[:120])
    return out


def pending_children(state, sid, ids):
    out, seen = [], set()
    lives = live_files(state)
    done = {d.get("intercomId") for d in lives if d.get("state") == "done"}
    for d in lives:
        if d.get("parentIntercom") in ids and d.get("state") != "done" and d.get("sessionId") not in ids:
            out.append({"id": str(d.get("intercomId") or d.get("sessionId")), "state": str(d.get("state"))})
            seen.add(d.get("intercomId"))
    reg = read_json(os.path.join(state, "sessions.json"))
    for s in (reg.get("sessions") if isinstance(reg, dict) else None) or []:
        if not isinstance(s, dict) or s.get("parent") not in ids or s.get("status") not in LIVE_REGISTRY:
            continue
        if s.get("child") in seen or s.get("child") in done:
            continue
        seen.add(s.get("child"))
        out.append({"id": str(s.get("label") or s.get("child")), "state": str(s.get("status"))})
    return out


def child_handovers(state, sid, ids, manifest, dropped):
    """Handovers in other sessions' close.json whose parent is this session, not taken nor dropped."""
    taken = {key(e["path"]) for e in (manifest or [])} | {key(p) for p in (dropped or [])}
    out = []
    for p in sorted(glob.glob(os.path.join(state, "sessions", "*", "close.json"))):
        d = read_json(p)
        if not isinstance(d, dict) or d.get("parent") not in ids or d.get("session") in ids:
            continue
        for h in d.get("handovers") or []:
            if not isinstance(h, dict) or not isinstance(h.get("path"), str):
                continue
            if not os.path.lexists(h["path"]) or key(h["path"]) in taken:
                continue
            out.append(dict(h, **{"from": str(d.get("session"))}))
    return out


# ------------------------------------------------------------------ cleanup

def scratch_guard(path, state):
    """None when `path` may be removed as scratch, else the reason. Never follows a symlink."""
    if safe_ops.is_link(path):
        return "symlink"
    real = os.path.realpath(path)
    if not os.path.isdir(real):
        return "not_a_directory"  # files directly in .workflow/scratch/ (plan, result, ledger) are durable
    parts = [x.lower() if safe_ops.CASE_INSENSITIVE else x for x in re.split(r"[\\/]+", real) if x]
    for i in range(len(parts) - 2):
        if parts[i] == ".workflow" and parts[i + 1] == "scratch":
            return None
    if safe_ops.is_inside(os.path.join(os.path.realpath(state), "scratch"), real):
        return None
    return "outside_scratch"


def remove_scratch(path):
    real = os.path.realpath(path)
    trash = shutil.which("trash")
    if trash:
        r = subprocess.run([trash, real], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                           timeout=60)
        if r.returncode != 0:
            raise OSError("trash failed: %s" % r.stderr.decode("utf-8", "replace").strip()[:120])
    else:
        shutil.rmtree(real)
        return "no trash command: removed with rmtree (not recoverable): %s" % real
    return None


def nested_inside(path):
    """Real paths of the checkouts nested in the worktree at path: populated gitlinks and `.git` files accepted by safe_ops.nested_checkout."""
    root = os.path.realpath(path)
    found = {}
    for d, dirs, _files in os.walk(root):
        dirs[:] = [x for x in dirs if x not in (".git", "node_modules")]
        if d != root and os.path.isfile(os.path.join(d, ".git")) and safe_ops.nested_checkout(root, d):
            found[key(d)] = os.path.realpath(d)
    try:
        links = safe_ops.list_gitlinks(root)
    except safe_ops.Precondition:
        links = []
    for g in links:
        d = os.path.join(root, g)
        if os.path.lexists(os.path.join(d, ".git")):
            found[key(d)] = os.path.realpath(d)
    return sorted(found.values())


def check_entry(e, state, sid, ops_cfg):
    """(None, worktree check) when the entry may go, else (reason, None)."""
    path = e["path"]
    user = in_use_by(state, sid, path)
    if user:
        return "in_use (session %s)" % user, None
    if e["kind"] == "scratch":
        return scratch_guard(path, state), None
    if not os.path.isdir(path):
        return "not_linked_worktree", None
    try:
        return None, safe_ops.check_worktree(path, path, ops_cfg)
    except safe_ops.Precondition as exc:
        return safe_ops.ignored_text(exc), None
    except (safe_ops.ActionError, subprocess.SubprocessError, OSError) as exc:
        return "check_failed (%s)" % str(exc)[:80], None


def cleanup(entries, state, sid, ops_cfg, auto_clean, dry_run):
    res = {"removed": [], "wouldRemove": [], "kept": [], "handovers": [], "notes": [], "groups": []}
    # worktrees go deepest path first, in the slots the worktree entries already occupy
    slots = [i for i, e in enumerate(entries) if e["kind"] == "worktree"]
    ordered = sorted((entries[i] for i in slots), key=lambda e: -len(os.path.realpath(e["path"]).split(os.sep)))
    entries = list(entries)
    for i, e in zip(slots, ordered, strict=True):
        entries[i] = e
    recorded = {key(e["path"]) for e in entries if e["kind"] == "worktree"}
    checked, inners = {}, {}  # key -> (reason, chk) of a worktree entry; key -> its manifest-recorded nested entries
    for e in entries:
        if e["kind"] != "worktree" or not auto_clean or not os.path.lexists(e["path"]):
            continue
        reason, chk = check_entry(e, state, sid, ops_cfg)
        if reason is None:
            nested = nested_inside(e["path"])
            foreign = [n for n in nested if key(n) not in recorded]
            inners[key(e["path"])] = [n for n in nested if key(n) in recorded]
            if foreign:
                reason = "contains nested checkouts not created by pi-foreman: %s; remove by hand" % ", ".join(foreign[:3])
        checked[key(e["path"])] = (reason, chk)
    # a group (outer worktree and the recorded entries nested in it) is removed whole or not at all
    for outer in list(checked):
        members = [k for k in checked if k != outer and safe_ops.is_inside(outer, k)]
        failing = [k for k in [outer] + members if checked[k][0] is not None]
        if members and failing:
            for k in [outer] + members:
                if checked[k][0] is None:
                    checked[k] = ("group_not_removable (%s: %s)" % (failing[0], checked[failing[0]][0]), None)
    for e in entries:
        path = e["path"]
        if e["kind"] == "handoff":
            res["kept"].append(path)
            continue
        if not os.path.lexists(path):
            if e.get("removed"):
                res["removed"].append(path)  # removed earlier in this session (mark_removed)
            continue
        if not auto_clean:
            res["handovers"].append({"path": path, "reason": "autoClean off", "kind": e["kind"], "branch": e.get("branch")})
            continue
        reason, chk = checked.get(key(path)) or check_entry(e, state, sid, ops_cfg)
        inner = inners.get(key(path), [])
        if reason is None and dry_run:
            res["wouldRemove"].append(path)
            if inner:
                res["groups"].append({"inner": inner, "path": path})
            continue
        if reason is None:
            try:
                if e["kind"] == "scratch":
                    reason = scratch_guard(path, state)  # re-check right before the removal
                    if reason is None:
                        note = remove_scratch(path)
                        if note:
                            res["notes"].append(note)
                else:
                    nested_here = bool(safe_ops.git_dirs_above(os.path.dirname(os.path.realpath(path))) and
                                       safe_ops.nested_checkout(safe_ops.git_dirs_above(os.path.dirname(os.path.realpath(path)))[0], path))
                    safe_ops.remove_worktree(chk)
                    safe_ops.git(["worktree", "prune"], chk["main_dir"])
                    if nested_here:  # the outer checkout still lists the gitlink path: leave an empty dir, not ` D <path>`
                        os.makedirs(chk["target"], exist_ok=True)
            except safe_ops.WorktreeRemains as exc:
                reason = str(exc)
            except (safe_ops.ActionError, subprocess.SubprocessError, OSError) as exc:
                reason = "remove_failed (%s)" % str(exc)[:80]
        if reason is None:
            res["removed"].append(path)
        else:
            res["handovers"].append({"path": path, "reason": reason, "kind": e["kind"], "branch": e.get("branch")})
    return res


ARCHIVE_KEEP_DAYS = 30  # the fallback `workflow-archive/<dir>` folders (no handoff to hold them) are deleted after this age


def _newest_mtime(path):
    """Newest mtime of `path` and of what is inside it; a link is measured by itself and never followed."""
    newest = os.lstat(path).st_mtime
    if safe_ops.is_link(path) or not os.path.isdir(path):
        return newest
    for root, dirs, files in os.walk(path, followlinks=False):
        for name in dirs + files:
            try:
                newest = max(newest, os.lstat(os.path.join(root, name)).st_mtime)
            except OSError:
                pass
    return newest


def prune_archives(state, now_ts=None):
    """Delete the folders of `<state>/workflow-archive/` whose newest mtime is older than ARCHIVE_KEEP_DAYS; returns the
    count. A link at the top level is unlinked (never followed), a plain file is kept; failures are ignored."""
    root = os.path.join(state, "workflow-archive")
    cutoff = (time.time() if now_ts is None else now_ts) - ARCHIVE_KEEP_DAYS * 86400
    if safe_ops.is_link(root) or not os.path.isdir(root):
        return 0
    count = 0
    try:
        names = os.listdir(root)
    except OSError:
        return 0
    for name in names:
        path = os.path.join(root, name)
        try:
            if _newest_mtime(path) >= cutoff:
                continue
            if os.path.islink(path):
                os.unlink(path)
            elif safe_ops.is_link(path):  # a junction: remove the link, not the target
                os.rmdir(path)
            elif os.path.isdir(path):
                shutil.rmtree(path)
            else:
                continue
            count += 1
        except OSError:
            pass
    return count


def mark_removed(state, sid, paths):
    """Mark removed entries `removed: <ts>` in the manifest (idempotent; the implicit scratch is added)."""
    if not paths:
        return
    mp = manifest_path(state, sid)
    with fc.locked(mp):
        m = load_manifest(state, sid)
        changed = False
        for p in paths:
            e = next((x for x in m["entries"] if key(x["path"]) == key(p)), None)
            if e is None:
                e = {"path": p, "kind": "scratch", "class": "private", "owner": sid, "ts": now()}
                m["entries"].append(e)
            if not e.get("removed"):
                e["removed"] = now()
                changed = True
        if changed:
            write_json(mp, m)


# ------------------------------------------------------------------ report

def entries_of(state, sid, m):
    entries = list(m["entries"])
    implicit = os.path.join(state, "scratch", safe_sid(sid))
    if os.path.isdir(implicit) and all(key(e["path"]) != key(implicit) for e in entries):
        entries.append({"path": implicit, "kind": "scratch", "class": "private", "owner": sid})
    dropped = {key(p) for p in m["dropped"]}
    return [e for e in entries if e.get("kind") in KINDS and key(e["path"]) not in dropped]


def build(state, sid, cwd, cfg, clean=True, dry_run=False, base_ci=None):
    """The close report as a dict (close.json shape). `clean` False = report only (no removal)."""
    ops_cfg = safe_ops.ops_config(cfg)
    auto = (cfg.get("close") or {}).get("autoClean", True) is not False
    live = my_live(state, sid)
    ids = me_ids(state, sid)
    parent = parent_of(live)
    m = load_manifest(state, sid)
    base, base_notes = read_baseline(state, sid), []
    if base is None:
        dirty = uncommitted(repo_roots(cwd, cfg))
    elif base == "legacy":
        dirty = uncommitted(repo_roots(cwd, cfg))
        base_notes = ["no session baseline: every configured repository listed"]
    else:
        dirty, base_notes = scoped_uncommitted(scoped_roots(state, sid, cwd, entries_of(state, sid, m), base), base)
    rep = {"v": 1, "session": sid, "parent": parent, "ts": now(), "dryRun": bool(dry_run or not clean),
           "uncommitted": dirty,
           "unmerged": unmerged(state, sid, ops_cfg["baseBranch"]),
           "openItems": open_items(bound_ledger(state, sid)),
           "pendingChildren": pending_children(state, sid, ids)}
    rep.update(cleanup(entries_of(state, sid, m), state, sid, ops_cfg, auto, dry_run or not clean))
    if base_notes:
        rep["notes"] = list(rep.get("notes", [])) + base_notes  # after the update: cleanup's own list replaced the key
    mark_removed(state, sid, rep["removed"])
    if not rep["dryRun"]:
        pruned = prune_archives(state)
        if pruned:
            rep["archivesPruned"] = pruned
    rep["childHandovers"] = child_handovers(state, sid, ids, m["entries"], m["dropped"])
    blocking = (rep["uncommitted"] or rep["unmerged"] or rep["openItems"] or rep["pendingChildren"]
                or rep["childHandovers"] or (rep["handovers"] and not parent))
    rep["ready"] = not blocking  # the base CI line below never enters this
    if base_ci is not None:
        rep["baseCi"] = base_ci_clean(base_ci)
    rep["lines"] = render_lines(rep)
    return rep


def _ci_text(v, limit=80):
    return re.sub(r"[\x00-\x1f\x7f]", " ", v if isinstance(v, str) else "").strip()[:limit]


def base_ci_clean(raw):
    """The `--base-ci` JSON ({state, sha, pr, failed, cancelled, reason} from the adapter) as plain report data; anything unreadable is `not checked`."""
    if not isinstance(raw, dict):
        return {"state": "error", "reason": "unreadable"}
    names = lambda k: [_ci_text(x) for x in raw.get(k, [])[:10]] if isinstance(raw.get(k), list) else []  # noqa: E731
    pr = raw.get("pr")
    return {"state": _ci_text(raw.get("state"), 20), "sha": _ci_text(raw.get("sha"), 64),
            "pr": pr if isinstance(pr, int) and not isinstance(pr, bool) else None,
            "failed": names("failed"), "cancelled": names("cancelled"), "reason": _ci_text(raw.get("reason"), 120)}


def base_ci_line(ci):
    """One report line for the CI state on the merge commit; report only, never part of `ready`."""
    st = ci.get("state")
    head = "base CI on %s%s: " % (ci.get("sha", "")[:7] or "the merge commit", " (PR #%d)" % ci["pr"] if ci.get("pr") else "")
    if st == "green":
        return head + "green"
    if st == "red":
        cancelled = [x for x in ci.get("cancelled") or [] if x]  # a name that is empty after _ci_text gets no label
        return (head + "red: " + (", ".join(ci.get("failed") or []) or "no job named")
                + ("; cancelled or not started: " + ", ".join(cancelled) if cancelled else ""))
    if st == "running":
        return head + "running"
    if st == "cancelled":
        return head + "cancelled or not started: " + (", ".join(ci.get("cancelled") or []) or "no job named")
    if st == "none":
        return head + "none (no checks found)"
    reason = "the host does not support it" if st == "unsupported" else (ci.get("reason") or "lookup failed")
    return head + "not checked: " + reason


def render_lines(rep):
    lines = ["CLOSE: %s" % ("ready" if rep["ready"] else "open")]
    if rep.get("baseCi"):
        lines.append(base_ci_line(rep["baseCi"]))
    for u in rep["uncommitted"]:
        shown = ", ".join(u["paths"][:3]) + (" +%d more" % (len(u["paths"]) - 3) if len(u["paths"]) > 3 else "")
        lines.append("uncommitted: %s (%s)" % (u["repo"], shown))
    lines += ["unmerged: %s (%s)" % (u["branch"], u["workspace"]) for u in rep["unmerged"]]
    lines += ["open item: %s" % t for t in rep["openItems"]]
    lines += ["pending child: %s (%s)" % (c["id"], c["state"]) for c in rep["pendingChildren"]]
    lines += ["removed: %s" % p for p in rep["removed"]]
    grouped = {key(p) for g in rep.get("groups", []) for p in g["inner"] + [g["path"]]}
    lines += ["would remove: %s" % p for p in rep["wouldRemove"] if key(p) not in grouped]
    lines += ["would remove: %s then %s" % (" then ".join(g["inner"]), g["path"]) for g in rep.get("groups", [])]
    lines += ["note: %s" % n for n in rep.get("notes", [])]
    lines += ["kept: %s" % p for p in rep["kept"]]
    lines += [safe_ops.clean_path_text("handover: %s%s%s" % (h["path"], SEP, h["reason"])) for h in rep["handovers"]]
    lines += [safe_ops.clean_path_text("child handover: %s%s%s (from %s)" % (h["path"], SEP, h.get("reason"), h["from"]))
              for h in rep["childHandovers"]]
    return lines


def capped(lines, limit, where):
    if len(lines) <= limit:
        return list(lines)
    return lines[:limit - 1] + ["... (%d more lines, see %s)" % (len(lines) - limit + 1, where)]


def run(state, sid, cwd, cfg, clean=True, dry_run=False, result=None, base_ci=None):
    """Build the report; write close.json unless dry_run; append `## Close` to `result`."""
    rep = build(state, sid, cwd, cfg, clean=clean, dry_run=dry_run, base_ci=base_ci)
    if not dry_run:
        write_json(close_path(state, sid), rep)
    if result:
        with open(result, "a", encoding="utf-8", newline="\n") as fh:
            fh.write("\n## Close\n\n" + "\n".join(rep["lines"]) + "\n")
    return rep


# ------------------------------------------------------------------ self-finish (a child whose PR was merged)

WAIT_PID_MAX = 600  # seconds the detached cleanup waits for the session's pi process to exit


def pid_alive(pid):
    if pid <= 0:
        return False
    if os.name == "nt":  # os.kill(pid, 0) would send CTRL_C_EVENT there
        import ctypes
        k32 = ctypes.windll.kernel32
        h = k32.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
        if not h:
            return False
        try:
            return k32.WaitForSingleObject(h, 0) == 258  # WAIT_TIMEOUT: still running
        finally:
            k32.CloseHandle(h)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def is_main_worktree(path):
    """True when `path` is the first worktree of its repository (`git worktree list`), compared by real path."""
    try:
        items = safe_ops.worktrees(path)
    except safe_ops.Precondition:
        return False
    return bool(items) and safe_ops.norm(os.path.realpath(items[0].get("worktree", ""))) == safe_ops.norm(os.path.realpath(path))


# moved to safe_ops (the remove tool archives `.workflow/` too); the names stay importable here
SNAPSHOT_CAP, SNAPSHOT_SKIP, SNAPSHOT_NAMES = safe_ops.SNAPSHOT_CAP, safe_ops.SNAPSHOT_SKIP, safe_ops.SNAPSHOT_NAMES
_snapshot_files = safe_ops._snapshot_files
archive_workflow = safe_ops.archive_workflow


def remote_branch(ws, branch):
    """The remote head branch that still exists after the merge (`<remote>/<branch>`), else None (also when unreachable)."""
    code, rem, _ = safe_ops.git(["config", "--get", "branch.%s.remote" % branch], ws)
    remote = rem.strip() if code == 0 and rem.strip() else "origin"
    code, out, _ = safe_ops.git(["ls-remote", "--heads", remote, "refs/heads/" + branch], ws)
    return "%s/%s" % (remote, branch) if code == 0 and out.strip() else None


def is_default_branch(ws, branch, configured):
    """True when `branch` is the repository's default (base) branch; False when the base does not resolve."""
    return safe_ops.is_default_branch(ws, branch, configured)


def selfclean_check(ws, branch, state, sid, ops_cfg, verified=None, exempt_workflow=False, info=None, copied=None):
    """(reason, chk): None and the worktree check when the worktree and local branch may go, else the refusal reason.

    `verified` is the verified-merged fact (the PR is MERGED, its head ref is `branch` and its head commit is this sha,
    checked by the caller): with it `not_merged` does not apply, but only while the branch tip and HEAD still are that
    commit. `exempt_workflow` drops the worktree's own `.workflow/` from the ignored-files check (it was archived).
    `info`: a dict that receives `files` and `filesMore` when the refusal is ignored_files.
    `copied`: the archive's `copied` dict (target worktree only): an ignored `.workflow/` file whose bytes still equal its copy is not offending.
    """
    cfg = dict(ops_cfg)
    top_level = (".workflow",) if exempt_workflow else ()  # only the worktree's own top-level .workflow/, never a nested one
    try:
        if is_default_branch(ws, branch, cfg["baseBranch"]):
            return "default_branch", None
        if verified:
            tip = safe_ops.git(["rev-parse", "--verify", "--quiet", "refs/heads/" + branch], ws)[1].strip()
            head = safe_ops.git(["rev-parse", "--verify", "--quiet", "HEAD"], ws)[1].strip()
            if tip != verified or head != verified:
                return "verified_merged_stale", None
        chk = safe_ops.check_worktree(ws, ws, cfg, verified_merged=bool(verified), top_level=top_level, copied=copied)
    except safe_ops.Precondition as exc:
        if info is not None and exc.name == "ignored_files":
            info.update(safe_ops.ignored_info(exc))
        return exc.name, None
    except (safe_ops.ActionError, subprocess.SubprocessError, OSError) as exc:
        return "check_failed (%s)" % str(exc)[:80], None
    if chk["branch"] != branch:
        return "branch_mismatch", None
    user = in_use_by(state, sid, ws) if sid else None
    if user:
        return "in_use (session %s)" % user, None
    return None, chk


def selfclean_config(ws, state, trusted):
    res = fc.load_config(os.path.dirname(os.path.dirname(state)), ws, trusted)
    if res["errors"]:
        raise fc.ConfigError("config errors: " + "; ".join(res["errors"]))
    return safe_ops.ops_config(res["config"])


def selfclean_remove(ws, branch, sha, state, a, timed_out):
    out = {"v": 1, "ts": now(), "worktree": os.path.abspath(ws), "branch": branch, "status": "failed"}
    if timed_out:
        out["reason"] = "the session did not exit within %d s" % WAIT_PID_MAX
        return out
    if not os.path.isdir(ws):
        out["reason"] = "worktree_missing"
        return out
    ws = os.path.realpath(ws)
    try:
        ops_cfg = selfclean_config(ws, state, a.trusted_project)
    except (fc.ConfigError, OSError) as exc:
        out["reason"] = "check_failed (%s)" % str(exc)[:80]
        return out
    info = {}
    reason, chk = selfclean_check(ws, branch, state, a.session, ops_cfg, sha, a.exempt_workflow, info)
    out.update(info)
    if reason is not None:
        out["reason"] = reason
        return out
    try:
        res = safe_ops.remove_worktree(chk, force_branch=bool(sha), verified_sha=sha or None)
        out.update(status="removed", branchDeleted=res["branchDeleted"])
        if res.get("branchMessage"):
            out["branchMessage"] = res["branchMessage"][:200]
    except safe_ops.WorktreeRemains as exc:
        out["reason"] = str(exc)
        print("foreman close selfclean: %s" % exc, file=sys.stderr)
    except (safe_ops.ActionError, subprocess.SubprocessError, OSError) as exc:
        out["reason"] = "remove_failed (%s)" % str(exc)[:120]
    return out


def selfclean_run(a, state):
    """Wait once, then check and remove each target in turn and write its result."""
    deadline = time.time() + WAIT_PID_MAX
    while pid_alive(a.wait_pid) and time.time() < deadline:
        time.sleep(0.5)
    timed_out = pid_alive(a.wait_pid)
    ok = True
    for target in [{"worktree": a.ws, "branch": a.branch, "sha": a.verified_merged, "out": a.out}, *a.also]:
        out = selfclean_remove(target["worktree"], target["branch"], target["sha"], state, a, timed_out)
        ok = ok and out["status"] == "removed"
        if target["out"]:
            try:
                write_json(target["out"], out)
            except OSError as exc:
                print(safe_ops.clean_path_text("foreman close selfclean: could not write %s: %s" % (target["out"], exc)), file=sys.stderr)
                ok = False
    return 0 if ok else 3


def also_target(raw):
    def text(v):
        return isinstance(v, str) and bool(v) and "\0" not in v

    try:
        target = json.loads(raw)
    except ValueError:
        target = None
    if (not isinstance(target, dict) or set(target) != {"worktree", "branch", "sha", "out"}
            or not all(text(target[k]) for k in ("worktree", "branch", "out"))
            or not (target["sha"] is None or text(target["sha"]))):
        raise argparse.ArgumentTypeError("expected a JSON object with worktree, branch, sha (or null) and out")
    return target


# ------------------------------------------------------------------ cli

def common(p):
    p.add_argument("--session")
    p.add_argument("--state")


def parse(argv):
    if argv and argv[0] == "selfclean":
        p = argparse.ArgumentParser(prog="foreman close selfclean")
        p.add_argument("--ws", required=True)
        p.add_argument("--branch", required=True)
        p.add_argument("--verified-merged", metavar="SHA", help="the PR is MERGED and its head commit is SHA (the branch tip)")
        p.add_argument("--archive", metavar="DIR", help="copy the worktree's .workflow/ to DIR first and exempt it (when nothing was left out)")
        p.add_argument("--since", type=float, metavar="EPOCH", help="leave out files older than this (seconds) from the main worktree's .workflow; the bound ledger stays")
        p.add_argument("--session-cwd", metavar="PATH", help="the session's cwd: when it is not --ws, its .workflow/ goes to <DIR>/../workflow-cwd/")
        p.add_argument("--exempt-workflow", action="store_true")
        p.add_argument("--wait-pid", type=int, help="run the removal after this pid exits (the detached step)")
        p.add_argument("--out", help="write the removal result (cleanup.json) here")
        p.add_argument("--also", action="append", type=also_target, default=[], metavar="JSON",
                       help="one additional checked and archived worktree to remove after the first (repeatable)")
        p.add_argument("--trusted-project", action="store_true")
        common(p)
        a = p.parse_args(argv[1:])
        if a.also and (a.wait_pid is None or not a.exempt_workflow):
            p.error("--also requires --wait-pid and --exempt-workflow")
        a.cmd = "selfclean"
        return a
    if argv and argv[0] == "merged":
        p = argparse.ArgumentParser(prog="foreman close merged")
        p.add_argument("--ws", required=True)
        p.add_argument("--ref", required=True)
        p.add_argument("--base")
        a = p.parse_args(argv[1:])
        a.cmd = "merged"
        return a
    if argv and argv[0] == "record":
        p = argparse.ArgumentParser(prog="foreman close record")
        p.add_argument("--kind", required=True, choices=KINDS)
        p.add_argument("--path", required=True)
        p.add_argument("--branch")
        p.add_argument("--base")
        p.add_argument("--owner")
        p.add_argument("--class", dest="cls", choices=CLASSES)
        common(p)
        a = p.parse_args(argv[1:])
        a.cmd = "record"
        return a
    p = argparse.ArgumentParser(prog="foreman close")
    common(p)
    p.add_argument("--cwd")
    p.add_argument("--dry-run", action="store_true")
    p.add_argument("--result")
    p.add_argument("--json", action="store_true")
    p.add_argument("--trusted-project", action="store_true")
    p.add_argument("--base-ci", metavar="JSON", help="the CI state on the round's merge commit (adapter lookup); one report line, never changes ready")
    g = p.add_mutually_exclusive_group()
    g.add_argument("--take", metavar="PATH")
    g.add_argument("--drop", metavar="PATH")
    a = p.parse_args(argv)
    a.cmd = "take" if a.take else "drop" if a.drop else "report"
    return a


def main_selfclean(a):
    """`selfclean`: check (default; prints one JSON object, exit 0 ok, 3 refused) or, with --wait-pid, the detached removal."""
    a.session = safe_sid(a.session or os.environ.get(SESSION_ENV, ""))
    state = os.path.abspath(os.path.expanduser(a.state or default_state()))
    if a.wait_pid is not None:
        return selfclean_run(a, state)
    if not os.path.isdir(a.ws):
        print("foreman close selfclean: --ws must be a directory", file=sys.stderr)
        return 2
    ws = os.path.realpath(a.ws)
    try:
        ops_cfg = selfclean_config(ws, state, a.trusted_project)
    except fc.ConfigError as exc:
        print("foreman close selfclean: %s" % exc, file=sys.stderr)
        return 2
    out = {"ok": False, "archived": 0, "archivedBytes": 0, "leftOut": []}
    target_left_out = []
    exempt = a.exempt_workflow
    copied = None
    if a.archive:
        budget, ledger = [SNAPSHOT_CAP], (bound_ledger(state, a.session) if a.session else None)
        try:
            patterns = ops_cfg["worktreeDisposable"]
            snap = archive_workflow(ws, a.archive, a.since if is_main_worktree(ws) else None, ledger, budget, patterns=patterns)
            target_left_out = snap["leftOut"]
            out.update(archived=snap["files"], archivedBytes=snap["bytes"], leftOut=target_left_out, special=snap["special"])
            out.update(safe_ops.disposable_archive_report(snap["leftOutDisposable"]))
            copied = snap["copied"]  # only the target's archive; the workflow-cwd one belongs to another checkout
            exempt = exempt or not target_left_out
            if a.session_cwd and os.path.isdir(a.session_cwd) and safe_ops.norm(os.path.realpath(a.session_cwd)) != safe_ops.norm(ws):
                cwd_real = os.path.realpath(a.session_cwd)
                cwd_dest = os.path.join(os.path.dirname(os.path.abspath(a.archive)), "workflow-cwd")
                other = archive_workflow(cwd_real, cwd_dest, a.since if is_main_worktree(cwd_real) else None, ledger, budget, patterns=patterns)
                out.update(archivedCwd=other["files"], archivedBytes=out["archivedBytes"] + other["bytes"])
                out["leftOut"] = out["leftOut"] + ["session cwd: " + s for s in other["leftOut"]]
                if other["leftOutDisposable"]:
                    out["sessionCwdArchive"] = safe_ops.disposable_archive_report(other["leftOutDisposable"])
        except OSError as exc:
            out["reason"] = "archive_failed (%s)" % str(exc)[:80]
            print(json.dumps(out))
            return 3
    info = {}
    reason, _ = selfclean_check(ws, a.branch, state, a.session, ops_cfg, a.verified_merged, exempt, info, copied)
    if reason is None and target_left_out:
        reason = "archive_left_out: " + "; ".join(target_left_out)
    out.update(info)
    out["ok"] = reason is None
    if reason:
        out["reason"] = reason
    else:
        out["remoteBranch"] = remote_branch(ws, a.branch)
    print(json.dumps(out))
    return 0 if out["ok"] else 3


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    try:
        a = parse(argv)
    except SystemExit as exc:
        return 2 if exc.code else 0
    if a.cmd == "merged":  # before the session check, unlike record
        if not os.path.isdir(a.ws) or not a.ref.startswith("refs/"):
            print("foreman close merged: --ws must be a directory and --ref a full ref", file=sys.stderr)
            return 2
        print(json.dumps({"merged": merged_into_base(os.path.abspath(a.ws), a.ref, a.base or None)}))
        return 0
    if a.cmd == "selfclean":
        return main_selfclean(a)
    sid = (a.session or os.environ.get(SESSION_ENV, "")).strip()
    if not safe_sid(sid):
        print("foreman close: no session (pass --session or set %s)" % SESSION_ENV, file=sys.stderr)
        return 2
    state = os.path.abspath(os.path.expanduser(a.state or default_state()))
    try:
        if a.cmd == "record":
            record(state, sid, a.kind, a.path, a.cls, a.owner, a.branch, a.base)
            return 0
        if a.cmd == "take":
            take(state, sid, a.take)
            print("taken: %s" % os.path.abspath(a.take))
            return 0
        if a.cmd == "drop":
            drop(state, sid, a.drop)
            print("dropped: %s" % os.path.abspath(a.drop))
            return 0
    except Usage as exc:
        print("foreman close: %s" % exc, file=sys.stderr)
        return 2
    except fc.LockTimeout as exc:
        print("foreman close: %s" % exc, file=sys.stderr)
        return 1
    cwd = os.path.abspath(a.cwd or os.getcwd())
    agent_dir = os.path.dirname(os.path.dirname(state))
    try:
        res = fc.load_config(agent_dir, cwd, a.trusted_project)
    except fc.ConfigError as exc:
        print("foreman close: %s" % exc, file=sys.stderr)
        return 2
    if res["errors"]:
        print("foreman close: config errors: %s" % "; ".join(res["errors"]), file=sys.stderr)
        return 2
    base_ci = None
    if a.base_ci is not None:
        try:
            base_ci = json.loads(a.base_ci)
        except ValueError:
            base_ci = {"state": "error", "reason": "unreadable"}
    rep = run(state, sid, cwd, res["config"], clean=True, dry_run=a.dry_run, result=a.result, base_ci=base_ci)
    if a.json:
        print(json.dumps(rep, separators=(",", ":")))
    else:
        print("\n".join(capped(rep["lines"], MAX_LINES, close_path(state, sid))))
    return 0 if rep["ready"] else 3


if __name__ == "__main__":
    sys.exit(main())
