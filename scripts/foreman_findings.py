#!/usr/bin/env python3
"""The reviewers' findings store and the helpers the review bench shares (stdlib, 3.13+).

A review's verdict, item results and findings come from the reviewer's `review_verdict` record (docs/review.md); this
script never reads report text. The helpers here are the path and symbol matching of the bench scorer (names_file,
symbols_of, patch_files) and the finding id; the scorer itself lives in foreman_review_bench.py.

    python scripts/foreman_findings.py record --session S --gate item|plan-review|pre-pr|second-opinion|high-stakes --model M --rung N
        --primary 0|1 --role R --run-id ID --source live|panel|bench [--head SHA] [--base SHA] [--item N ...]
        [--verdict PASS|FAIL] [--secs F] [--started-ts ISO] [--cwd REPO] [--agent-dir D] [--files-from F | --diff P]
        < '{"items": [N, ...], "findings": [{"file", "line", "class", "note"}, ...]}'
    python scripts/foreman_findings.py list [--since 7d|ISO] [--only-model SUBSTR] [--unique] [--session S] [--json]
    python scripts/foreman_findings.py dismiss ID REASON
    python scripts/foreman_findings.py export ID --to DIR [--repo PATH]

Records live in `<agentDir>/pi-foreman/state/findings/<session>.jsonl` (repo-relative paths only). `outcomes` and
`models_table` (used by `foreman retro models`) are pure functions over those records.
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import math
import os
import re
import subprocess
import sys
import time
from bisect import bisect_left, bisect_right
from operator import itemgetter
from pathlib import Path

CLASSES = ("auth", "shell-injection", "path-traversal", "secret-log", "off-by-one", "resource-leak", "race",
           "swallowed-error", "insecure-default", "other")
ADVICE_KINDS = ("now", "later")

LINE_SLACK = 3

PATHTOKEN_RE = re.compile(r"[\w./\\-]*\w\.[A-Za-z][A-Za-z0-9]{0,5}(?![\w])")
# Code-like names in a defect description (snake_case, camelCase, Name()), matched as the defect's symbol.
SYMBOL_RE = re.compile(r"\b(?:[A-Za-z]\w*_\w+|[a-z]+[A-Z]\w*|[A-Z][a-z0-9]+[A-Z]\w*|[A-Z]{2,}[a-z]\w*)\b|\b[A-Za-z_]\w*(?=\(\))")


def _norm(p):
    return p.replace("\\", "/")


def _unique(files, pred):
    return sum(1 for f in files if pred(_norm(f))) <= 1


def names_file(text, rel, files=()):
    """True when `text` names repo file `rel`. A token with a directory must be the path (or a path ending in it, or
    a directory-bounded tail of it that is unique among `files`); a bare basename counts only when it is unique among
    `files` (the diff's files)."""
    rel = _norm(rel)
    base = rel.rsplit("/", 1)[-1]
    for tok in PATHTOKEN_RE.findall(_norm(text)):
        tok = re.sub(r"^(?:\./)+", "", tok)
        if "/" in tok:
            if tok == rel or tok.endswith("/" + rel):
                return True
            if rel.endswith("/" + tok) and _unique(files, lambda f, tok=tok: f == tok or f.endswith("/" + tok)):
                return True
        elif tok == base and _unique(files, lambda f: f.rsplit("/", 1)[-1] == base):
            return True
    return False


def symbols_of(defect):
    return sorted(set(m.group(0) for m in SYMBOL_RE.finditer(defect.get("description") or "")))

def _has_symbol(text, defect):
    return any(re.search(r"(?<![\w])" + re.escape(s) + r"(?![\w])", text) for s in symbols_of(defect))



def patch_files(patch_text):
    """Repo-relative paths a unified diff touches."""
    out = set()
    for m in re.finditer(r"^(?:\+\+\+|---) (?:[ab]/)?(\S+)", patch_text or "", re.M):
        if m.group(1) != "/dev/null":
            out.add(_norm(m.group(1)))
    return sorted(out)


def finding_id(file, line, cls):
    return hashlib.sha1(("%s\0%s\0%s" % (file, line // 5 if line is not None else "", cls or "")).encode()).hexdigest()[:12]


def _read_files(args):
    if args.files_from:
        with open(args.files_from, encoding="utf-8") as fh:
            return [_norm(ln.strip()) for ln in fh if ln.strip()]
    with open(args.diff, encoding="utf-8", errors="replace") as fh:
        return patch_files(fh.read())


# ------------------------------------------------------------------ live store (records, list, dismiss)

HERE = os.path.dirname(os.path.abspath(__file__))
PKG_ROOT = os.path.dirname(HERE)
MAX_NOTE = 120
OUTCOME_SLACK = 3
LATE_SLACK = 5


def _utc():
    return datetime.timezone.utc


def _now_iso():
    return datetime.datetime.now(_utc()).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_ts(val):
    """Epoch seconds of an ISO string (naive = UTC), else None."""
    try:
        d = datetime.datetime.fromisoformat(str(val).strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    return (d if d.tzinfo else d.replace(tzinfo=_utc())).timestamp()


def parse_since(val):
    """Cutoff epoch seconds from `7d`/`12h`/`2w` or an ISO timestamp; ValueError otherwise."""
    m = re.fullmatch(r"(\d+)([hdw])", str(val).strip())
    if m:
        return time.time() - int(m.group(1)) * {"h": 3600, "d": 86400, "w": 604800}[m.group(2)]
    t = parse_ts(val)
    if t is None:
        raise ValueError("bad --since %r (use 7d, 12h, 2w or an ISO timestamp)" % val)
    return t


def findings_dir(agent_dir=None):
    import foreman_config as fc
    return os.path.join(str(fc.resolve_agent_dir(agent_dir)), "pi-foreman", "state", "findings")


def _session_id(session):
    return re.sub(r"[^A-Za-z0-9._-]", "", str(session or ""))[:64] or "session"


def safe_rel(path, cwd=None):
    """A repo-relative forward-slash path, or None for an absolute path outside `cwd` or one with a `..` segment."""
    p = _norm(str(path)).strip()
    if not p:
        return None
    if p.startswith("/") or re.match(r"^[A-Za-z]:", p):
        if not cwd:
            return None
        root = _norm(os.path.realpath(cwd)).rstrip("/") + "/"
        full = _norm(os.path.realpath(p))
        if not full.startswith(root):
            return None
        p = full[len(root):]
    p = re.sub(r"^(?:\./)+", "", p)
    return None if not p or ".." in p.split("/") else p


def _git(cwd, *args):
    r = subprocess.run(["git", "-C", str(cwd)] + list(args), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    return r.returncode, r.stdout, r.stderr.decode("utf-8", "replace").strip()


def _append_lines(path, lines):
    import foreman_config as fc
    with fc.locked(path):
        with open(path, "a", encoding="utf-8", newline="\n") as fh:
            fh.write("".join(json.dumps(ln, sort_keys=True) + "\n" for ln in lines))


def load_records(agent_dir=None, session=None):
    """All records of the findings store in append order; each carries `_src` (the session file's stem)."""
    d = findings_dir(agent_dir)
    out = []
    try:
        names = sorted(n for n in os.listdir(d) if n.endswith(".jsonl"))
    except OSError:
        return out
    for n in names:
        stem = n[:-6]
        if session and stem != _session_id(session):
            continue
        try:
            with open(os.path.join(d, n), encoding="utf-8", errors="replace") as fh:
                for ln in fh:
                    try:
                        r = json.loads(ln)
                    except ValueError:
                        continue
                    if isinstance(r, dict):
                        r["_src"] = stem
                        out.append(r)
        except OSError:
            continue
    return out


def _write_records(args, found, items, advice=()):
    head = args.head
    if not head and args.cwd:
        rc, out, _err = _git(args.cwd, "rev-parse", "HEAD")
        head = out.decode().strip() if rc == 0 else None
    ts = _now_iso()
    common = {"session": args.session, "gate": args.gate, "model": args.model, "rung": args.rung,
              "primary": bool(args.primary), "role": args.role, "runId": args.run_id, "head": head, "ts": ts,
              "source": args.source, "workspace": args.workspace, "repo": args.repo, "branch": args.branch}
    nums = sorted(set(args.item or items))
    v = (args.verdict or "").upper() or None
    lines = [dict(common, type="review", base=args.base, items=nums, verdict=v, secs=args.secs,
                  startedTs=args.started_ts, findings=len(found))]
    for f in found:
        lines.append(dict(common, type="finding", id=f["id"], file=f["file"], line=f["line"], **{"class": f["class"]},
                          note=f["note"][:MAX_NOTE]))
    for a in advice:  # advice rows: the non-defect findings (kind now or later); never counted as findings
        lines.append(dict(common, type="advice", kind=a["kind"], file=a["file"], line=a["line"], **{"class": a["class"]},
                          note=a["note"][:MAX_NOTE]))
    _append_lines(os.path.join(findings_dir(args.agent_dir), _session_id(args.session) + ".jsonl"), lines)


def _advice_rows(raw, cwd=None):
    """The advice rows of a `record` input's `advice` list: `{kind: now|later, note, file?, line?, class?}`. A file is optional here (the no-file
    drop applies to findings only); an entry with another kind or no note is dropped."""
    out = []
    for a in raw if isinstance(raw, list) else []:
        if not isinstance(a, dict) or a.get("kind") not in ADVICE_KINDS or not str(a.get("note") or "").strip():
            continue
        line = a.get("line") if isinstance(a.get("line"), int) and not isinstance(a.get("line"), bool) and a["line"] > 0 else None
        out.append({"kind": a["kind"], "file": safe_rel(a["file"], cwd) if isinstance(a.get("file"), str) else None, "line": line,
                    "class": a.get("class") if a.get("class") in CLASSES else None, "note": str(a["note"])})
    return out


def _record_input(raw, files, cwd):
    """(item numbers, located findings, advice rows) of the JSON a `record` call gets on stdin: `{items: [N], findings: [{file, line, class, note}],
    advice: [{kind, note, file?, line?, class?}]}`, the `defect` findings and the `now`/`later` findings of the reviewer's verdict record. A finding
    needs a repo-relative file (inside `files` when given); a class outside CLASSES is dropped. Anything malformed gives nothing."""
    data = json.loads(raw) if raw.strip() else {}
    if not isinstance(data, dict):
        raise ValueError("stdin is not a JSON object")
    items = sorted({i for i in data.get("items") or [] if isinstance(i, int) and not isinstance(i, bool) and i > 0})
    found, seen = [], set()
    for f in data.get("findings") or []:
        if not isinstance(f, dict) or not isinstance(f.get("file"), str):
            continue
        rel = safe_rel(f["file"], cwd)
        line = f.get("line") if isinstance(f.get("line"), int) and not isinstance(f.get("line"), bool) and f["line"] > 0 else None
        cls = f.get("class") if f.get("class") in CLASSES else None
        fid = finding_id(rel, line, cls) if rel else None
        if not rel or (files and rel not in files) or fid in seen:
            continue
        seen.add(fid)
        found.append({"file": rel, "line": line, "class": cls, "note": str(f.get("note") or "")[:MAX_NOTE], "id": fid})
    return items, found, _advice_rows(data.get("advice"), cwd)


def cmd_record(args):
    errors, files, items, found, advice = [], [], [], [], []
    try:
        if args.files_from or args.diff:
            files = [f for f in (safe_rel(x, args.cwd) for x in _read_files(args)) if f]
    except OSError as e:
        errors.append(str(e))
    try:
        items, found, advice = _record_input(sys.stdin.buffer.read().decode("utf-8", "replace"), files, args.cwd)
    except ValueError as e:
        errors.append("stdin: %s" % e)
    print(json.dumps({"verdict": args.verdict, "items": items, "findings": found}))
    sys.stdout.flush()
    try:
        _write_records(args, found, items, advice)
    except Exception as e:  # noqa: BLE001 - recording must never fail the review
        errors.append(str(e))
    for e in errors:
        print("foreman_findings: record: %s" % e, file=sys.stderr)
    return 0


def _finding_rows(recs):
    ids = {}
    for r in recs:
        if r.get("type") == "finding":
            ids.setdefault(r.get("id"), set()).add(r.get("model"))
    dismissed = {r.get("id") for r in recs if r.get("type") == "dismiss"}
    return ids, dismissed


def main_checkout(cwd):
    """The main checkout of the repository at `cwd`: the parent of the git common dir when that dir is named `.git` (a linked
    worktree resolves to its main checkout), else the top level, else `cwd` outside git."""
    rc, out, _err = _git(cwd, "rev-parse", "--git-common-dir", "--show-toplevel")
    lines = out.decode("utf-8", "replace").splitlines() if rc == 0 else []
    if len(lines) < 2:
        return os.path.abspath(cwd)
    common = os.path.abspath(os.path.join(str(cwd), lines[0]))
    return os.path.dirname(common) if os.path.basename(common) == ".git" else os.path.abspath(lines[1])


def _here_key(args):
    import foreman_config as fc
    root = main_checkout(os.getcwd())
    try:
        cfg = fc.load_config(args.agent_dir, root)["config"]
    except Exception:  # noqa: BLE001 - a config that does not load only loses the override
        cfg = {}
    return fc.workspace_key(root, cfg)


def cmd_list(args):
    recs = load_records(args.agent_dir)
    want_ws = None
    if args.workspace:
        want_ws = _here_key(args) if args.workspace == "here" else args.workspace
    models_of, dismissed = _finding_rows(recs)
    cutoff = parse_since(args.since) if args.since else None
    rows = []
    for r in recs:
        if r.get("type") != "finding" or (args.session and r["_src"] != _session_id(args.session)):
            continue
        if cutoff is not None and (parse_ts(r.get("ts")) or 0) < cutoff:
            continue
        if want_ws is not None and r.get("workspace") != want_ws:
            continue
        if args.repo and str(r.get("repo") or "").lower() != args.repo.lower():
            continue
        if args.only_model and args.only_model.lower() not in str(r.get("model", "")).lower():
            continue
        if args.unique and len(models_of[r.get("id")]) != 1:
            continue
        row = {k: r.get(k) for k in ("id", "session", "gate", "model", "rung", "primary", "file", "line", "class",
                                     "note", "head", "ts", "source", "workspace", "repo", "branch")}
        row["dismissed"] = r.get("id") in dismissed
        rows.append(row)
    if args.json:
        print(json.dumps(rows))
    else:
        for r in rows:
            print("%s  %s  %s  %s:%s  %s  %s%s" % (r["id"], str(r["ts"])[:19], r["model"], r["file"],
                                                  r["line"] if r["line"] is not None else "?", r["class"] or "-",
                                                  r["note"] or "", "  [dismissed]" if r["dismissed"] else ""))
    return 0


def cmd_dismiss(args):
    for r in load_records(args.agent_dir):
        if r.get("type") == "finding" and r.get("id") == args.id:
            line = {"type": "dismiss", "id": args.id, "reason": re.sub(r"\s+", " ", args.reason).strip()[:200],
                    "session": r.get("session"), "ts": _now_iso()}
            _append_lines(os.path.join(findings_dir(args.agent_dir), r["_src"] + ".jsonl"), [line])
            print("dismissed %s" % args.id)
            return 0
    print("foreman_findings: no finding with id %s" % args.id, file=sys.stderr)
    return 1


# ------------------------------------------------------------------ export (a finding becomes a bench task)

def _inside(path, root):
    p, r = os.path.normcase(os.path.realpath(path)), os.path.normcase(os.path.realpath(root))
    try:
        return os.path.commonpath([p, r]) == r
    except ValueError:  # different drives
        return False


def default_branch_ref(repo):
    rc, out, _e = _git(repo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")
    if rc == 0 and out.strip():
        return out.decode().strip()
    for name in ("main", "master"):
        if _git(repo, "rev-parse", "--verify", "--quiet", name)[0] == 0:
            return name
    return None


def ledger_items(top, nums):
    """Text of ledger items `nums` from the newest live `.workflow/LEDGER*.md` (and sibling `.done.md`) under `top`, or None."""
    import stat
    try:
        cands = [
            p for p in Path(top, ".workflow").glob("LEDGER*.md")
            if not p.name.lower().endswith((".done.md", "-archive.md", "_archive.md"))
        ]
        cands.sort(key=lambda p: p.stat().st_mtime, reverse=True)
        if not cands:
            return None
        live = cands[0]
        text = live.read_text("utf-8", "replace")
        s = str(live)
        done = Path(s[:-3] + ".done.md" if s.lower().endswith(".md") else s + ".done.md")
        try:
            st = done.lstat()
        except OSError:
            st = None
        if st is not None and stat.S_ISREG(st.st_mode):
            text += "\n" + done.read_text("utf-8", "replace")
    except OSError:
        return None
    out = []
    for n in nums:
        m = re.search(r"^[ \t]*(?:[-*][ \t]+)?(?:\[.\][ \t]*)?(?:deferred:.*? — )?%d[.)][ \t]+(.+)$" % n, text, re.M)
        if m:
            out.append("%d. %s" % (n, m.group(1).strip()))
    return out or None


def _write_lf(path, text):
    # Path.write_text(newline=) is 3.10+; open() works on 3.9.
    with open(str(path), "w", encoding="utf-8", newline="\n") as fh:
        fh.write(text)


def cmd_export(args):
    if not args.to:
        print("foreman_findings: export needs --to <dir>", file=sys.stderr)
        return 2
    repo = os.path.abspath(args.repo or os.getcwd())
    target = os.path.realpath(args.to)
    rc, out, err = _git(repo, "rev-parse", "--show-toplevel")
    top = out.decode().strip() if rc == 0 else None
    if _inside(target, PKG_ROOT) or (top and _inside(target, top)):
        print("foreman_findings: refusing to export inside the package tree or the finding's repo: %s" % target,
              file=sys.stderr)
        return 2
    if not top:
        print("foreman_findings: %s is not a git repository (%s)" % (repo, err), file=sys.stderr)
        return 1
    recs = load_records(args.agent_dir)
    f = next((r for r in reversed(recs) if r.get("type") == "finding" and r.get("id") == args.id), None)
    if f is None:
        print("foreman_findings: no finding with id %s" % args.id, file=sys.stderr)
        return 1
    rev = next((r for r in reversed(recs) if r.get("type") == "review" and r.get("session") == f.get("session")
                and r.get("runId") == f.get("runId")), {})
    rel, head, line, cls = safe_rel(f.get("file") or ""), f.get("head"), f.get("line"), f.get("class")
    if not (rel and head and isinstance(line, int) and cls in CLASSES):
        print("foreman_findings: finding %s lacks a file, head, line or class; not exportable" % args.id,
              file=sys.stderr)
        return 1
    base_ref = rev.get("base") or default_branch_ref(top)
    rc, out, err = _git(top, "merge-base", head, base_ref) if base_ref else (1, b"", "no base and no default branch")
    if rc != 0:
        print("foreman_findings: cannot find the merge base: %s" % err, file=sys.stderr)
        return 1
    mb = out.decode().strip()
    rc, patch, err = _git(top, "diff", "-U10", mb, head, "--", rel)
    if rc != 0 or not patch.strip():
        print("foreman_findings: no diff for %s between merge base and head %s" % (rel, err), file=sys.stderr)
        return 1
    task = os.path.join(target, "harvest-" + args.id)
    if os.path.exists(task):
        print("foreman_findings: %s already exists" % task, file=sys.stderr)
        return 1
    os.makedirs(os.path.join(task, "base"))
    rc, blob, _e = _git(top, "show", "%s:%s" % (mb, rel))
    if rc == 0:  # a file new on the branch has no base copy; the diff adds it
        dest = os.path.join(task, "base", *rel.split("/"))
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with open(dest, "wb") as fh:
            fh.write(blob)
    with open(os.path.join(task, "diff.patch"), "wb") as fh:
        fh.write(patch)
    nums = rev.get("items") or []
    body = ledger_items(top, nums) if nums else None
    prompt = ("Make the change described below.\n\n" + "\n".join("- " + b for b in body) + "\n") if body else (
        "Implement the change in `%s` that the attached diff makes; it is a harvested review task.\n" % rel)
    _write_lf(Path(task) / "prompt.md", prompt)
    truth = {"clean": False, "defects": [{"id": args.id, "file": rel, "lines": [max(1, line - 3), line + 3],
                                           "class": cls, "description": f.get("note") or "harvested finding"}]}
    _write_lf(Path(task) / "ground_truth.json", json.dumps(truth, indent=2) + "\n")
    harvest = {"source": "harvest", "confirmed": False, "findingId": args.id, "model": f.get("model"),
               "session": f.get("session"), "exportedTs": _now_iso()}
    _write_lf(Path(task) / "harvest.json", json.dumps(harvest, indent=2) + "\n")
    errs = validate_task(task)
    for e in errs:
        print("foreman_findings: exported task invalid: %s" % e, file=sys.stderr)
    print(task)
    return 1 if errs else 0


# ------------------------------------------------------------------ task dirs

def validate_task(path):
    """Problems with one task dir ([] = valid)."""
    p = Path(path)
    errs = []
    if not (p / "base").is_dir() and not (p / "base.tar.gz").is_file():
        errs.append("no base/ or base.tar.gz")
    for name in ("diff.patch", "prompt.md", "ground_truth.json"):
        if not (p / name).is_file():
            errs.append("no %s" % name)
    if (p / "diff.patch").is_file() and not (p / "diff.patch").read_text("utf-8", "replace").strip():
        errs.append("diff.patch is empty")
    if (p / "ground_truth.json").is_file():
        try:
            gt = json.loads((p / "ground_truth.json").read_text("utf-8"))
        except ValueError as e:
            return errs + ["ground_truth.json: %s" % e]
        errs += truth_errors(gt)
    return errs


def truth_errors(gt):
    if not isinstance(gt, dict) or not isinstance(gt.get("clean"), bool) or not isinstance(gt.get("defects"), list):
        return ["ground_truth.json: needs {\"clean\": bool, \"defects\": [...]}"]
    errs = []
    if gt["clean"] and gt["defects"]:
        errs.append("ground_truth.json: a clean task has no defects")
    if not gt["clean"] and not gt["defects"]:
        errs.append("ground_truth.json: a task that is not clean needs at least one defect")
    ids = set()
    for i, d in enumerate(gt["defects"]):
        where = "ground_truth.json defect %d" % (i + 1)
        if not isinstance(d, dict):
            errs.append(where + ": not an object")
            continue
        for k in ("id", "file", "class", "description"):
            if not isinstance(d.get(k), str) or not d[k]:
                errs.append("%s: %s missing" % (where, k))
        if d.get("class") and d["class"] not in CLASSES:
            errs.append("%s: class %r not one of %s" % (where, d["class"], ", ".join(CLASSES)))
        ln = d.get("lines")
        if not (isinstance(ln, list) and len(ln) == 2 and all(isinstance(x, int) and x > 0 for x in ln) and ln[0] <= ln[1]):
            errs.append(where + ": lines must be [first, last], 1-based")
        if d.get("id") in ids:
            errs.append("%s: duplicate id %s" % (where, d["id"]))
        ids.add(d.get("id"))
    return errs


# ------------------------------------------------------------------ outcomes

def parse_hunks(diff_text):
    """{old path: [(first, last)]} old-side line ranges of a `git diff -U0` text."""
    out, cur = {}, None
    for ln in (diff_text or "").splitlines():
        if ln.startswith("--- "):
            m = re.match(r"--- (?:a/)?(.*?)\t?$", ln)
            cur = None if (not m or m.group(1) == "/dev/null") else m.group(1)
        elif cur and ln.startswith("@@"):
            m = re.match(r"@@ -(\d+)(?:,(\d+))? ", ln)
            if m:
                s = int(m.group(1))
                out.setdefault(cur, []).append((s, s + max(int(m.group(2) or 1), 1) - 1))
    return out


def git_hunks(cwd, records=()):
    """Hunk accessor over the repo at `cwd`; preflight recorded object ids in one Git process."""
    heads = {h for r in records if isinstance(h := r.get("head"), str) and re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", h)}
    missing = set()
    if heads:
        # The store can cover many checkouts or repos. One diff per pair of unavailable objects is expensive.
        try:
            probe = subprocess.run(["git", "-C", str(cwd), "cat-file", "--batch-check"],
                                   input=("\n".join(sorted(heads)) + "\n").encode("ascii"), capture_output=True)
            if probe.returncode == 0:
                missing = {h for line in probe.stdout.decode("ascii", "replace").splitlines()
                           if (h := line.removesuffix(" missing")) != line and h in heads}
        except OSError:
            pass  # fall back to the existing per-pair diff

    def hunks(a, b):
        if a in missing or b in missing:
            return None
        rc, out, _e = _git(cwd, "-c", "core.quotepath=off", "diff", "-U0", "--no-color", a, b)
        return parse_hunks(out.decode("utf-8", "replace")) if rc == 0 else None
    return hunks


def _pass(r):
    return r.get("type") == "review" and r.get("primary") and str(r.get("verdict") or "").upper() == "PASS"


def _near(g, f, slack):
    if g.get("file") != f.get("file") or g.get("class") != f.get("class"):
        return False
    a, b = g.get("line"), f.get("line")
    return a is None or b is None or abs(a - b) <= slack


def outcomes(records, hunks=None, *, keep=None):
    """Outcome of every distinct finding, keyed (session, model, id) of its first record (a finding re-reported by the
    same model is the same finding). `hunks(old_head, new_head)` returns {file: [(first, last)]} old-side ranges or
    None (unknown). Result value: {"outcome": accepted|rejected|confirmed_late|open, "late": bool, "miss": (model, rung)
    of the primary PASS that lacked it | None, "finding": record}.
    - accepted: a later review of the session at another head, up to the next primary PASS, changed a hunk within
      file:line+-3 of the finding at its own head;
    - rejected: dismissed, or untouched at the next primary PASS review (unknown without a diff: open);
    - confirmed_late: found after a primary PASS review (the nearest one before it) that did not report it;
    - else open. `late` is also set on an accepted finding that qualifies.
    `keep` selects first findings to classify without removing the surrounding review context."""
    sess = lambda r: r.get("session") or r.get("_src")  # noqa: E731
    dismissed = {(sess(r), r.get("id")) for r in records if r.get("type") == "dismiss"}
    dismissed_any = {i for s, i in dismissed if s is None}
    by = {}
    for r in records:
        by.setdefault(sess(r), []).append(r)
    cache, out = {}, {}

    def touched(f, other):
        a, b = f.get("head"), other.get("head")
        if not a or not b:
            return None
        if a == b:
            return False
        if hunks is None:
            return None
        if (a, b) not in cache:
            try:
                cache[(a, b)] = hunks(a, b)
            except Exception:  # noqa: BLE001
                cache[(a, b)] = None
        h = cache[(a, b)]
        if h is None:
            return None
        ranges = h.get(f.get("file"), [])
        if f.get("line") is None:
            return bool(ranges)
        lo, hi = f["line"] - OUTCOME_SLACK, f["line"] + OUTCOME_SLACK
        return any(s <= hi and e >= lo for s, e in ranges)

    for s, recs in by.items():
        seen = set()
        for i, f in enumerate(recs):
            key = (s, f.get("model"), f.get("id"))
            if f.get("type") != "finding" or key in seen:
                continue
            seen.add(key)
            if keep is not None and not keep(f):
                continue
            later = [r for r in recs[i + 1:] if r.get("type") == "review" and r.get("runId") != f.get("runId")]
            nxt = next((k for k, r in enumerate(later) if _pass(r)), None)
            scope = later if nxt is None else later[:nxt + 1]
            accepted = any(touched(f, r) is True for r in scope)
            miss = None
            for p in reversed(recs[:i]):
                if not _pass(p) or p.get("runId") == f.get("runId"):
                    continue
                concurrent = (f.get("source") == "panel" and f.get("gate") == p.get("gate")
                              and f.get("head") == p.get("head"))
                has = any(g.get("type") == "finding" and g.get("runId") == p.get("runId") and _near(g, f, LATE_SLACK)
                          for g in recs)
                if not concurrent and not has:
                    miss = (p.get("model"), p.get("rung"))
                break
            if (s, f.get("id")) in dismissed or f.get("id") in dismissed_any:
                label = "rejected"
            elif accepted:
                label = "accepted"
            elif miss:
                label = "confirmed_late"
            elif nxt is not None and all(touched(f, r) is not None for r in scope):
                label = "rejected"
            else:
                label = "open"
            out[key] = {"outcome": label, "late": miss is not None, "miss": miss, "finding": f}
    return out


# ------------------------------------------------------------------ models table

def _nearest_rank(vals, p):
    vals = sorted(vals)
    return vals[max(0, math.ceil(p * len(vals)) - 1)] if vals else None


def _median(vals):
    vals = sorted(vals)
    n = len(vals)
    return None if not n else vals[n // 2] if n % 2 else (vals[n // 2 - 1] + vals[n // 2]) / 2


def _bare(model):
    return str(model or "").split("/")[-1].split(":")[0]


def _reviewer_cost(lines, rates):
    import foreman_retro as fr
    return fr.usage_metrics(lines, None, rates).get("reviewer", {}).get("cost", 0.0)


def models_table(records, *, usage=None, rates=None, hunks=None, since=None, source=None):
    """Per model x rung rows over review/finding records. `usage(session) -> [usage lines]`, `rates` as retro's
    usage_metrics. `since`: cutoff epoch seconds. Returns {"rows", "timeToClean", "shadows"}."""
    def keep(r):
        return (not source or r.get("source") == source) and (since is None or (parse_ts(r.get("ts")) or 0) >= since)

    outs = outcomes(records, hunks, keep=keep)
    models_of, _d = _finding_rows(records)
    rows = {}

    def row(m, rung):
        return rows.setdefault((m, rung), {"model": m, "rung": rung, "primary": False, "reviews": 0, "findings": 0,
                                           "accepted": 0, "rejected": 0, "unique": 0, "lateMisses": 0, "_secs": [],
                                           "_lines": []})

    reviews = [r for r in records if r.get("type") == "review" and keep(r)]
    for r in reviews:
        x = row(r.get("model"), r.get("rung"))
        x["reviews"] += 1
        x["primary"] = x["primary"] or bool(r.get("primary"))
        if isinstance(r.get("secs"), (int, float)):
            x["_secs"].append(r["secs"])
    shadow = {}
    for o in outs.values():
        f = o["finding"]
        x = row(f.get("model"), f.get("rung"))
        x["findings"] += 1
        x["accepted"] += o["outcome"] == "accepted"
        x["rejected"] += o["outcome"] == "rejected"
        uniq = models_of.get(f.get("id")) == {f.get("model")}
        x["unique"] += uniq
        if uniq and o["outcome"] == "accepted" and not f.get("primary"):
            shadow.setdefault(f.get("model"), []).append(f.get("id"))
        if o["late"]:
            row(*o["miss"])["lateMisses"] += 1
    used = set()
    usage_index = {}
    timestamp, position = itemgetter(0), itemgetter(1)
    for r in reviews:
        end = parse_ts(r.get("ts"))
        if end is None or not usage:
            continue
        start = parse_ts(r.get("startedTs"))
        if start is None:
            start = end - (r["secs"] if isinstance(r.get("secs"), (int, float)) else 0)
        if not start <= end:
            continue
        session = r.get("session")
        if session not in usage_index:
            by_model = {}
            for k, u in enumerate(usage(session) or []):
                # A `tool-usage` line is no model call (source of truth: foreman_retro.is_cost_line).
                if u.get("kind") == "tool-usage" or u.get("role") != "reviewer":
                    continue
                t = parse_ts(u.get("ts"))
                if t is not None:
                    by_model.setdefault(_bare(u.get("model")), []).append((t, k, u))
            for entries in by_model.values():
                entries.sort(key=timestamp)
            usage_index[session] = by_model
        entries = usage_index[session].get(_bare(r.get("model")), ())
        lo = bisect_left(entries, start, key=timestamp)
        hi = bisect_right(entries, end, lo, key=timestamp)
        # The first review still claims a line, and its cost is summed in original file order.
        for _, k, u in sorted(entries[lo:hi], key=position):
            tag = (session, k)
            if tag not in used:
                used.add(tag)
                row(r.get("model"), r.get("rung"))["_lines"].append(u)
    out = []
    for (_m, _rung), x in sorted(rows.items(), key=lambda kv: (str(kv[0][0]), kv[0][1] if kv[0][1] is not None else -1)):
        usd = round(_reviewer_cost(x.pop("_lines"), rates), 4) if usage else None
        secs = x.pop("_secs")
        x.update(usd=usd, usdPerAccepted=round(usd / x["accepted"], 4) if usd is not None and x["accepted"] else None,
                 medianSecs=_median(secs), p90Secs=_nearest_rank(secs, 0.9))
        out.append(x)
    ttc, first = [], {}
    for r in (r for r in reviews if r.get("primary")):
        end = parse_ts(r.get("ts"))
        start = parse_ts(r.get("startedTs")) or (end - r["secs"] if end is not None and isinstance(r.get("secs"), (int, float)) else end)
        clean = str(r.get("verdict") or "").upper() == "PASS" and not r.get("findings")
        for n in r.get("items") or []:
            k = (r.get("session"), n)
            if k not in first:
                first[k] = start
            if clean and first[k] is not None and end is not None and first[k] != "done":
                ttc.append(end - first[k])
                first[k] = "done"
    return {"rows": out, "timeToClean": {"items": len(ttc), "medianSecs": _median(ttc),
                                         "p90Secs": _nearest_rank(ttc, 0.9)},
            "shadows": {m: {"uniqueAccepted": len(ids), "ids": ids} for m, ids in shadow.items()}}


def render_models(table):
    def f(v, nd=2):
        return "-" if v is None else ("%.*f" % (nd, v) if isinstance(v, float) else str(v))
    head = ("model", "rung", "reviews", "findings", "accepted", "rejected", "unique", "late-miss", "usd", "usd/acc",
            "med s", "p90 s")
    lines = ["  ".join(head)]
    for r in table["rows"]:
        lines.append("  ".join([str(r["model"]), f(r["rung"]), str(r["reviews"]), str(r["findings"]), str(r["accepted"]),
                                str(r["rejected"]), str(r["unique"]), str(r["lateMisses"]), f(r["usd"], 4),
                                f(r["usdPerAccepted"], 4), f(r["medianSecs"], 1), f(r["p90Secs"], 1)]))
    t = table["timeToClean"]
    lines.append("time to clean (primary, per item): n=%d median=%s p90=%s" % (t["items"], f(t["medianSecs"], 1),
                                                                            f(t["p90Secs"], 1)))
    return "\n".join(lines)


# ------------------------------------------------------------------ CLI

def build_parser():
    p = argparse.ArgumentParser(prog="foreman_findings")
    sub = p.add_subparsers(dest="cmd", required=True)
    rc = sub.add_parser("record", help="append the review and finding records of a verdict record (JSON on stdin)")
    rc.add_argument("--session", required=True)
    rc.add_argument("--gate", required=True, choices=("item", "plan-review", "pre-pr", "second-opinion", "high-stakes"))
    rc.add_argument("--model", required=True)
    rc.add_argument("--rung", required=True, type=int)
    rc.add_argument("--primary", required=True, type=int, choices=(0, 1))
    rc.add_argument("--role", required=True)
    rc.add_argument("--run-id", required=True)
    rc.add_argument("--source", required=True, choices=("live", "panel", "bench"))
    rc.add_argument("--head")
    rc.add_argument("--base")
    rc.add_argument("--item", type=int, action="append")
    rc.add_argument("--verdict", choices=("PASS", "FAIL"))
    rc.add_argument("--secs", type=float)
    rc.add_argument("--started-ts")
    rc.add_argument("--workspace", help="workspace key of the main checkout")
    rc.add_argument("--repo", help="owner/name of the origin remote")
    rc.add_argument("--branch")
    rc.add_argument("--cwd")
    rc.add_argument("--agent-dir")
    g = rc.add_mutually_exclusive_group()
    g.add_argument("--files-from", help="file with one repo-relative path per line: only findings in these files count")
    g.add_argument("--diff", help="unified diff whose files are those files")
    ls = sub.add_parser("list", help="list located findings")
    ls.add_argument("--since")
    ls.add_argument("--only-model")
    ls.add_argument("--unique", action="store_true", help="only findings found by exactly one model")
    ls.add_argument("--session")
    ls.add_argument("--workspace", help="only findings of this workspace key; `here`: the current main checkout (rows without a key never match)")
    ls.add_argument("--repo", help="only findings of this owner/name repository (rows without one never match)")
    ls.add_argument("--json", action="store_true")
    ls.add_argument("--agent-dir")
    ds = sub.add_parser("dismiss", help="mark a finding as rejected")
    ds.add_argument("id")
    ds.add_argument("reason")
    ds.add_argument("--agent-dir")
    xp = sub.add_parser("export", help="write a finding as an unconfirmed bench task dir")
    xp.add_argument("id")
    xp.add_argument("--to", help="directory that receives <dir>/harvest-<id>/ (required)")
    xp.add_argument("--repo", help="the finding's repository (default: current directory)")
    xp.add_argument("--agent-dir")
    return p


def main(argv=None):
    p = build_parser()
    try:
        args = p.parse_args(argv)
    except SystemExit as e:
        return 2 if e.code else 0
    try:
        return {"record": cmd_record, "list": cmd_list, "dismiss": cmd_dismiss, "export": cmd_export}[args.cmd](args)
    except ValueError as e:
        print("foreman_findings: %s" % e, file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
