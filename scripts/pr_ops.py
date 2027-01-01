#!/usr/bin/env python3
"""PR operations of the git tool pack (design/pr-ops.md section 2). Stdlib only, 3.13+.

Loaded by scripts/safe_ops.py for the ops pr_create, pr_attach, pr_status, pr_checks, pr_comments, pr_repo, pr_find and
pr_batch (needs no work tree, nor do pr_status, pr_checks and pr_comments with top-level `repoless: true` and `args.repo`; the PR tracker polls through them); the
request and answer envelopes are the ones documented there. `config` is the `safety.ops` object
plus `prHost` (the effective tools.prHost: "auto", "gh", "glab" or a templates object) and, when valid,
`githubHosts` (tools.prGithubHosts: where a gh read call names no host, its first non-github.com entry is the fallback).

The host CLI (gh, glab or an overlay's own program) is found on PATH outside the workspace and
run without a shell, with its own login; pi-foreman never reads or asks for a token. Nothing
here pushes. Host text is data: it is redacted, stripped of control characters and capped.
"""
from __future__ import annotations

import datetime
import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
import unicodedata
import urllib.parse
from time import sleep

import safe_ops
from safe_ops import ActionError, Precondition, git_read, is_inside, read_args, redact, workspace_root

PR_TIMEOUT = 30
SHA_RE = re.compile(r"[0-9a-fA-F]{7,64}")
BODY_CUT = 500
MAX_LIST = 200
MAX_FIND = 50
MAX_BATCH = 50
MAX_NAMES = 10
PLACEHOLDERS = ("{repo}", "{number}", "{since}", "{base}", "{head}", "{title}", "{bodyFile}", "{draft}",
                "{host}", "{mode}", "{author}", "{state}")
HOST_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(?::\d{1,5})?$")
GITHUB_HOST_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*(?::\d{1,5})?$")
AUTHOR_RE = re.compile(r"^(?:@me|[A-Za-z0-9][A-Za-z0-9-]{0,38}(?:\[bot\])?)$")
HTTPS_RE = re.compile(r"^https://[\x21-\x7e]+$")
GH_VERSION_RE = re.compile(r"gh version (\d+)\.(\d+)\.(\d+)")
ATTACH_MIN_GH = (2, 99, 0)
ATTACH_MAX = 10
FAILED_CONCLUSIONS = ("FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE")
CMD_SAFE = re.compile(r"^[A-Za-z0-9 ._/:@+,=#~-]*$")
SINCE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$")
REPO_PATH_RE = re.compile(r"^(?!-)[A-Za-z0-9._-]+(/(?!-)[A-Za-z0-9._-]+)+$")
CONTROL_RX = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")
UTC = datetime.timezone.utc
HINT_NONE = ("no PR host CLI found: install gh or glab outside the workspace, or set tools.prHost "
             "(docs/tools.md#pr-tools)")
HOST_ENV = {"GH_PROMPT_DISABLED": "1", "GH_NO_UPDATE_NOTIFIER": "1", "NO_COLOR": "1", "GIT_TERMINAL_PROMPT": "0"}


# ------------------------------------------------------------ host resolution

def find_program(name, root, env=None, platform=None):
    """First regular file `name` on PATH outside `root` (not shutil.which: on Windows that looks in the cwd)."""
    env = os.environ if env is None else env
    platform = sys.platform if platform is None else platform
    if platform == "win32":
        exts = [e for e in (env.get("PATHEXT") or ".COM;.EXE;.BAT;.CMD").split(";") if e] or [".EXE"]
    else:
        exts = [""]
    for raw in (env.get("PATH") or "").split(os.pathsep):
        d = raw.strip().strip('"').strip("'")
        if not d or d == "." or not os.path.isabs(d):
            continue
        try:
            if is_inside(root, os.path.realpath(d), allow_equal=True):
                continue
        except (OSError, ValueError):
            continue
        for ext in exts:
            cand = os.path.join(d, name + ext)
            if not os.path.isfile(cand):
                continue
            if platform != "win32" and not os.access(cand, os.X_OK):
                continue
            if is_inside(root, os.path.realpath(cand), allow_equal=True):
                continue
            return cand
    return None


# The host each program was last resolved for: run_host names it in a timeout or start error, which only knows the program.
_HOSTS = {}
DEFAULT_QUERIED = "checkout remote host"


class Host(object):
    def __init__(self, kind, program, words=None):
        self.kind, self.program, self.words = kind, program, words
        self.queried = DEFAULT_QUERIED
        _HOSTS[program] = self

    @property
    def label(self):
        """The CLI and the host it asked, e.g. `gh (github.com)`: every error of an op names it."""
        base = self.kind if self.kind != "template" else os.path.basename(self.program)
        return "%s (%s)" % (base, self.queried)

    def name_query(self, repo, hostname):
        """Record which host the op asks: the explicit (or fallback) host name; else, with a repo, the CLI's own default host
        (gh then asks its default, not the checkout's remote); else the checkout's remote host."""
        if hostname:
            self.queried = hostname
        elif repo and self.kind != "template":
            self.queried = "%s default host" % self.kind
        else:
            self.queried = DEFAULT_QUERIED


def _missing_explicit(name):
    return Precondition("pr_host_missing", "%s not found on PATH outside the workspace; install it or change tools.prHost" % name)


def resolve_host(pr_host, op_key, root):
    if pr_host is None:
        pr_host = "auto"
    if isinstance(pr_host, str):
        if pr_host == "auto":
            for name in ("gh", "glab"):
                p = find_program(name, root)
                if p:
                    return Host(name, p)
            raise Precondition("pr_host_missing", HINT_NONE)
        if pr_host in ("gh", "glab"):
            p = find_program(pr_host, root)
            if not p:
                raise _missing_explicit(pr_host)
            return Host(pr_host, p)
        raise Precondition("pr_template_invalid", "tools.prHost must be auto, gh, glab or an object of templates")
    if not isinstance(pr_host, dict):
        raise Precondition("pr_template_invalid", "tools.prHost must be auto, gh, glab or an object of templates")
    line = pr_host.get(op_key)
    if line is None:
        raise Precondition("pr_host_missing", "tools.prHost has no '%s' template" % op_key)
    try:
        words = shlex.split(line, posix=True) if isinstance(line, str) else []
    except ValueError:
        words = []
    if not words or words[0] in PLACEHOLDERS:
        raise Precondition("pr_template_invalid", "the '%s' template has no program as its first word" % op_key)
    first = words[0]
    if "/" in first or "\\" in first:
        if not os.path.isabs(first) or not os.path.isfile(first) or is_inside(root, os.path.realpath(first), allow_equal=True):
            raise Precondition("pr_template_invalid", "the '%s' template program must be a bare name or an absolute file outside the workspace" % op_key)
        program = first
    else:
        program = find_program(first, root)
        if not program:
            raise Precondition("pr_host_missing", "%s not found on PATH outside the workspace; install it or change tools.prHost" % first)
    return Host("template", program, words[1:])


def run_host(argv, root, subst=()):
    """(code, stdout, stderr) of one host call: no shell, no stdin, 30 s, prompts disabled."""
    if argv[0].lower().endswith((".cmd", ".bat")):
        for v in subst:
            if not CMD_SAFE.match(v):
                raise Precondition("unsafe_for_cmd_shim", "%s has characters cmd.exe would interpret; use the .exe" % _short(v))
    env = dict(os.environ)
    env.update(HOST_ENV)
    known = _HOSTS.get(argv[0])
    name = known.label if known else os.path.basename(argv[0])
    try:
        r = subprocess.run(argv, cwd=root, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                           stderr=subprocess.PIPE, timeout=PR_TIMEOUT)
    except subprocess.TimeoutExpired:
        raise ActionError("timeout", "%s did not answer within %d s" % (name, PR_TIMEOUT)) from None
    except OSError as exc:
        raise ActionError("pr_host_failed", "%s: %s" % (name, redact(str(exc))[:160])) from exc
    return r.returncode, r.stdout.decode("utf-8", "replace"), r.stderr.decode("utf-8", "replace")


def _short(v):
    return "an argument" if len(v) > 40 else repr(v)


def first_line(text):
    for line in (text or "").splitlines():
        if line.strip():
            return redact(line.strip())[:160]
    return "no detail"


def host_error(host, op, code, err):
    """Raise the precondition or error for a failed host call (never returns)."""
    low = (err or "").lower()
    if host.kind == "template":
        if code == 4:
            raise Precondition("pr_auth_missing", "%s: %s" % (host.label, first_line(err)))
        if code == 3:
            raise Precondition("pr_not_found", "%s: %s" % (host.label, first_line(err)))
    elif host.kind == "gh":
        if code == 4 or "gh auth login" in low:
            raise _auth(host)
        if "no pull requests found" in low or "could not resolve to a pullrequest" in low:
            raise Precondition("pr_not_found", "%s: no pull request for this branch or number" % host.label)
    else:
        if re.search(r"glab auth login|401|unauthorized", low):
            raise _auth(host)
        if "404" in low or "no open merge request" in low:
            raise Precondition("pr_not_found", "%s: no merge request for this branch or number" % host.label)
    raise ActionError("pr_host_failed", "%s: %s" % (host.label, first_line(err)))


def _auth(host):
    return Precondition("pr_auth_missing", "%s is not logged in: run `%s auth login` yourself; pi-foreman never reads or asks for tokens" % (host.label, host.kind))


def host_json(host, code, out, err, op):
    if code != 0:
        host_error(host, op, code, err)
    try:
        return json.loads(out)
    except ValueError:
        raise ActionError("pr_host_failed", "%s: printed no JSON" % host.label) from None


# --------------------------------------------------------------- arguments

def _bad(detail):
    return Precondition("bad_request", detail)


def arg_number(args):
    n = args.get("number")
    if n is None:
        return None
    if not isinstance(n, int) or isinstance(n, bool) or not 1 <= n <= 10 ** 9:
        raise _bad("number must be an integer from 1 to 1000000000")
    return n


def arg_since(args):
    v = args.get("since")
    if v is None:
        return None
    if not isinstance(v, str) or not SINCE_RE.match(v) or parse_dt(v) is None:
        raise _bad("since must be an ISO 8601 timestamp such as 2026-01-31T12:00:00Z")
    return v


def arg_text(args, key, lo, hi, line_only):
    v = args.get(key)
    if not isinstance(v, str) or not lo <= len(v) <= hi or "\0" in v:
        raise _bad("%s must be a string of %d to %d characters" % (key, lo, hi))
    if line_only and ("\r" in v or "\n" in v or v.startswith("-")):
        raise _bad("%s must be one line and must not start with -" % key)
    return v


def arg_branch(args, key, root):
    v = args.get(key)
    if v is None:
        return None
    return check_branch(v, key, root)


def check_branch(v, key, root):
    if not isinstance(v, str) or not 1 <= len(v) <= 200 or not safe_ops.BRANCH_RE.match(v) \
            or git_read(["check-ref-format", "--branch", v], root)[0] != 0:
        raise _bad("%s must be a plain branch name" % key)
    return v


def arg_repo(args):
    """Optional `owner/name` (more segments for GitLab groups): no leading -, no empty, . or .. segment."""
    v = args.get("repo")
    if v is None:
        return None
    if not isinstance(v, str) or len(v) > 200 or not REPO_PATH_RE.match(v) or any(s in (".", "..") for s in v.split("/")):
        raise _bad("repo must be owner/name")
    return v


def arg_host(args):
    v = args.get("host")
    if v is None:
        return None
    if not isinstance(v, str) or not HOST_RE.match(v):
        raise _bad("host must be a host name")
    return v


def arg_author(args, key="author"):
    v = args.get(key)
    if v is None:
        return None
    if not isinstance(v, str) or not AUTHOR_RE.match(v):
        raise _bad("%s must be @me or a user name" % key)
    return v


def two_part(repo):
    """(owner, name) of an `owner/name` string, or None."""
    parts = repo.split("/")
    return (parts[0], parts[1]) if len(parts) == 2 else None


def repo_flag(host, repo, hostname):
    """gh/glab `-R` argv for the optional repo and host arguments (a host alone is refused)."""
    if hostname and not repo:
        raise _bad("host needs repo")
    if not repo:
        return []
    return ["-R", (hostname + "/" if hostname and host.kind == "gh" else "") + repo]


def github_hosts(cfg):
    """The lowercased tools.prGithubHosts of the config, or [] when absent or invalid (the read tools then add no host)."""
    v = cfg.get("githubHosts")
    if not isinstance(v, list) or not 1 <= len(v) <= 20:
        return []
    if not all(isinstance(h, str) and len(h) <= 253 and GITHUB_HOST_RE.fullmatch(h) for h in v):
        return []
    return [h.lower() for h in v]


def fallback_host(cfg, host, repo, hostname):
    """The host a gh call with a repo and no host gets: the first listed host unless it is github.com."""
    if hostname or not repo or host.kind != "gh":
        return hostname
    hosts = github_hosts(cfg)
    return hosts[0] if hosts and hosts[0] != "github.com" else None


def derived_api_host(cfg, host, root):
    """The --hostname of pr_comments' gh api call when the call names no repo and no host: the remote's host when it is listed
    and not github.com; the first listed host (unless github.com) when no host can be derived."""
    if host.kind != "gh":
        return None
    hosts = github_hosts(cfg)
    if not hosts:
        return None
    try:
        derived = derive_remote(root, current_branch(root))[0]
    except Exception:  # noqa: BLE001 - a remote that cannot be derived means "not derived", never a refusal
        derived = ""
    if derived:
        d = derived.lower()
        return d if HOST_RE.match(d) and d in hosts and d != "github.com" else None
    return hosts[0] if hosts[0] != "github.com" else None


def glab_foreign(host, hostname):
    if host.kind == "glab" and hostname:
        raise ActionError("pr_host_failed", "glab: a host other than the CLI's own (%s) is not supported" % hostname)


# ------------------------------------------------------------ date and text

def parse_dt(s):
    if not isinstance(s, str):
        return None
    s = s.strip()
    if s[-1:] in ("Z", "z"):
        s = s[:-1] + "+00:00"
    m = re.match(r"^(.*?T\d{2}:\d{2}:\d{2})(\.\d+)?(.*)$", s)
    if not m:
        return None
    frac = ("." + m.group(2)[1:7].ljust(6, "0")) if m.group(2) else ""
    try:
        d = datetime.datetime.fromisoformat(m.group(1) + frac + m.group(3))
    except ValueError:
        return None
    return d if d.tzinfo else d.replace(tzinfo=UTC)


def clean_text(v, limit):
    """Redacted, control characters (but newline and tab) dropped, cut to `limit`. (text, was_cut)."""
    t = CONTROL_RX.sub("", redact(v if isinstance(v, str) else ""))
    return (t[:limit], True) if len(t) > limit else (t, False)


def clean_title(v):
    """clean_text plus every Unicode Cc and Cf code point removed, cut to 200: titles and check names."""
    t = "".join(c for c in clean_text(v, 10000)[0] if unicodedata.category(c) not in ("Cc", "Cf"))
    return t[:200]


def s_or_none(v, limit):
    return clean_text(v, limit)[0] if isinstance(v, str) else None


def title_or_none(v):
    return clean_title(v) if isinstance(v, str) else None


def is_bot(who, name):
    """gh's Author `is_bot`, REST `user.type == "Bot"`, else a `[bot]` login suffix."""
    if isinstance(who, dict):
        if isinstance(who.get("is_bot"), bool):
            return who["is_bot"]
        if who.get("__typename") == "Bot":
            return True
        if isinstance(who.get("type"), str):
            return who["type"] == "Bot"
    return isinstance(name, str) and name.endswith("[bot]")


def login(v):
    if isinstance(v, dict):
        v = v.get("login") or v.get("username") or v.get("name")
    return s_or_none(v, 100)


# ------------------------------------------------------------- normalisers

def norm_entry(e):
    """One check object: {name, status, conclusion, url, startedAt, completedAt}."""
    if not isinstance(e, dict):
        raise ValueError("entry")
    return {"name": title_or_none(e.get("name")), "status": s_or_none(e.get("status"), 40),
            "conclusion": s_or_none(e.get("conclusion"), 40), "url": s_or_none(e.get("url"), 1024),
            "startedAt": s_or_none(e.get("startedAt"), 40), "completedAt": s_or_none(e.get("completedAt"), 40),
            **({"cancelled": e["cancelled"]} if e.get("cancelled") in CANCEL_KINDS else {})}


def finish_checks(pending, failed, passed, required=False):
    p, f, q = ([norm_entry(e) for e in lst] for lst in (pending, failed, passed))
    total = len(p) + len(f) + len(q)
    if not total:
        summary = "no checks reported"
    else:
        names = [e["name"] or "?" for e in f[:5]]
        more = ", +%d" % (len(f) - 5) if len(f) > 5 else ""
        failed_txt = "%d failed (%s%s)" % (len(f), ", ".join(names), more) if f else "0 failed"
        summary = "%d passed, %s, %d pending" % (len(q), failed_txt, len(p))
    return cap_lists({"action": "pr_checks", "pending": p, "failed": f, "passed": q, "summary": summary,
                      "required": bool(required)}, ["failed", "pending", "passed"])


def cap_lists(result, keys, limit=MAX_LIST):
    """`limit` entries in priority order, then drop from the back until the JSON fits 16 KB."""
    total = sum(len(result[k]) for k in keys)
    left = limit
    for k in keys:
        result[k] = result[k][:left]
        left -= len(result[k])
    result["total"], result["truncated"] = total, False
    for k in reversed(keys):
        while result[k] and len(json.dumps(result)) > safe_ops.MAX_BYTES:
            result[k].pop()
    result["truncated"] = sum(len(result[k]) for k in keys) < total
    return result


def norm_comment(c):
    if not isinstance(c, dict):
        raise ValueError("comment")
    body, was_cut = clean_text(c.get("body"), BODY_CUT)
    kind = c.get("kind") if c.get("kind") in ("issue", "review", "review_summary") else "issue"
    out = {"id": str(c.get("id")) if c.get("id") is not None else "", "kind": kind,
           "author": s_or_none(c.get("author"), 100), "createdAt": s_or_none(c.get("createdAt"), 40), "body": body}
    if was_cut:
        out["bodyCut"] = True
    if isinstance(c.get("path"), str):
        out["path"] = c["path"][:1024]
        out["path"] = clean_text(out["path"], 1024)[0]
    ln = c.get("line")
    if isinstance(ln, int) and not isinstance(ln, bool):
        out["line"] = ln
    if isinstance(c.get("resolved"), bool):
        out["resolved"] = c["resolved"]
    if isinstance(c.get("state"), str):
        out["state"] = s_or_none(c["state"], 40)
    out["bot"] = c.get("bot") is True
    return out


def finish_comments(items, since):
    cs = [norm_comment(c) for c in items]
    if since:
        cut = parse_dt(since)
        cs = [c for c in cs if (parse_dt(c["createdAt"]) or cut) > cut]
    floor = datetime.datetime.min.replace(tzinfo=UTC)
    cs.sort(key=lambda c: parse_dt(c["createdAt"]) or floor, reverse=True)
    return safe_ops.cap({"action": "pr_comments", "comments": cs}, "comments")


STATUS_KEYS = ("number", "url", "state", "draft", "mergeable", "reviewDecision", "headSha", "headRefName", "baseRef", "updatedAt")


def finish_status(d):
    def enum(v, allowed):
        return v if v in allowed else None
    out = {"action": "pr_status"}
    n = d.get("number")
    out["number"] = n if isinstance(n, int) and not isinstance(n, bool) else None
    out["url"] = s_or_none(d.get("url"), 1024)
    out["title"] = title_or_none(d.get("title"))
    out["state"] = enum(d.get("state"), ("open", "closed", "merged"))
    out["draft"] = d.get("draft") if isinstance(d.get("draft"), bool) else None
    out["mergeable"] = enum(d.get("mergeable"), ("mergeable", "conflicting", "unknown"))
    out["reviewDecision"] = enum(d.get("reviewDecision"), ("approved", "changes_requested", "review_required"))
    out["headSha"] = s_or_none(d.get("headSha"), 64)
    out["headRefName"] = s_or_none(d.get("headRefName"), 200)
    out["baseRef"] = s_or_none(d.get("baseRef"), 200)
    out["updatedAt"] = s_or_none(d.get("updatedAt"), 40)
    if "mergeCommit" in d:  # additive: gh and glab only, a template host leaves it out
        mc = d.get("mergeCommit")
        out["mergeCommit"] = mc if isinstance(mc, str) and SHA_RE.fullmatch(mc) else None
    return out


def gh_status(d):
    mer = str(d.get("mergeable") or "").upper()
    return finish_status({
        "number": d.get("number"), "url": d.get("url"), "title": d.get("title"), "state": str(d.get("state") or "").lower(),
        "draft": d.get("isDraft"),
        "mergeable": "mergeable" if mer == "MERGEABLE" else "conflicting" if mer == "CONFLICTING" else "unknown",
        "reviewDecision": str(d.get("reviewDecision") or "").lower() or None,
        "headSha": d.get("headRefOid"), "headRefName": d.get("headRefName"), "baseRef": d.get("baseRefName"),
        "updatedAt": d.get("updatedAt"),
        "mergeCommit": (d.get("mergeCommit") or {}).get("oid") if isinstance(d.get("mergeCommit"), dict) else None})


def glab_status(d):
    st = str(d.get("state") or "").lower()
    ds = d.get("detailed_merge_status")
    return finish_status({
        "number": d.get("iid"), "url": d.get("web_url"), "title": d.get("title"),
        "state": {"opened": "open", "locked": "closed"}.get(st, st),
        "draft": d.get("draft"),
        "mergeable": "mergeable" if ds == "mergeable" else "conflicting" if ds == "conflict" else "unknown",
        "reviewDecision": "review_required" if ds == "not_approved" else None,
        "headSha": d.get("sha"), "headRefName": d.get("source_branch"), "baseRef": d.get("target_branch"),
        "updatedAt": d.get("updated_at"),
        "mergeCommit": d.get("merge_commit_sha") or d.get("squash_commit_sha")})


def gh_check(e):
    return e if isinstance(e, dict) else {}


def gh_checks(items):
    pending, failed, passed = [], [], []
    for e in items:
        e = gh_check(e)
        bucket = str(e.get("bucket") or "").lower()
        state = str(e.get("state") or "").lower() or None
        done = bucket != "pending"
        entry = {"name": e.get("name"), "status": "completed" if done else state,
                 "conclusion": state if done else None, "url": e.get("link"),
                 "startedAt": e.get("startedAt"), "completedAt": e.get("completedAt")}
        if bucket == "cancel":
            entry["cancelled"] = cancel_kind(e.get("startedAt"))
        (pending if bucket == "pending" else failed if bucket in ("fail", "cancel") else passed).append(entry)
    return finish_checks(pending, failed, passed)


def glab_checks(items):
    pending, failed, passed = [], [], []
    for e in items:
        e = e if isinstance(e, dict) else {}
        st = str(e.get("status") or "").lower()
        entry = {"name": e.get("name"), "status": st or None, "conclusion": None, "url": e.get("web_url"),
                 "startedAt": e.get("started_at"), "completedAt": e.get("finished_at")}
        if st == "failed" and e.get("allow_failure"):
            entry["status"], entry["conclusion"] = "completed", "allowed_failure"
            passed.append(entry)
        elif st in ("failed", "canceled"):
            entry["status"], entry["conclusion"] = "completed", st
            if st == "canceled":
                entry["cancelled"] = cancel_kind(e.get("started_at"))
            failed.append(entry)
        elif st in ("success", "skipped", "manual"):
            entry["status"], entry["conclusion"] = "completed", st
            passed.append(entry)
        else:
            pending.append(entry)
    return finish_checks(pending, failed, passed)


def gh_comment_list(view, inline):
    out = []
    for c in (view.get("comments") if isinstance(view, dict) else None) or []:
        if isinstance(c, dict):
            out.append({"id": c.get("id"), "kind": "issue", "author": login(c.get("author")),
                        "bot": is_bot(c.get("author"), login(c.get("author"))),
                        "createdAt": c.get("createdAt"), "body": c.get("body")})
    for r in (view.get("reviews") if isinstance(view, dict) else None) or []:
        if not isinstance(r, dict):
            continue
        state = str(r.get("state") or "").upper()
        if state == "PENDING" or (state == "COMMENTED" and not (r.get("body") or "").strip()):
            continue
        out.append({"id": r.get("id"), "kind": "review_summary", "author": login(r.get("author")),
                    "bot": is_bot(r.get("author"), login(r.get("author"))),
                    "createdAt": r.get("submittedAt") or r.get("createdAt"), "body": r.get("body"), "state": state.lower()})
    for c in inline if isinstance(inline, list) else []:
        if isinstance(c, dict):
            out.append({"id": c.get("id"), "kind": "review", "author": login(c.get("user")),
                        "bot": is_bot(c.get("user"), login(c.get("user"))),
                        "createdAt": c.get("created_at"), "body": c.get("body"), "path": c.get("path"),
                        "line": c.get("line") if c.get("line") is not None else c.get("original_line")})
    return out


def glab_comment_list(discussions):
    out = []
    for disc in discussions if isinstance(discussions, list) else []:
        for n in (disc.get("notes") if isinstance(disc, dict) else None) or []:
            if not isinstance(n, dict) or n.get("system"):
                continue
            c = {"id": n.get("id"), "kind": "issue", "author": login(n.get("author")),
                 "createdAt": n.get("created_at"), "body": n.get("body")}
            if n.get("type") == "DiffNote":
                pos = n.get("position") if isinstance(n.get("position"), dict) else {}
                c.update(kind="review", path=pos.get("new_path"), line=pos.get("new_line"))
            if n.get("resolvable"):
                c["resolved"] = bool(n.get("resolved"))
            out.append(c)
    return out


# ------------------------------------------------------------ templates

def expand(words, values):
    """argv for a template: whole-word placeholders, an absent value drops its word and a preceding option."""
    out = []  # (text, literal option candidate)
    subst = []
    for w in words:
        if w in PLACEHOLDERS:
            key = w[1:-1]
            v = values.get(key)
            if callable(v):
                v = v()
            if v is None or v is False:
                if out and out[-1][1]:
                    out.pop()
                continue
            if v is True:
                out.append(("--draft", False))
                continue
            out.append((v, False))
            subst.append(v)
        else:
            out.append((w, w.startswith("-") and "=" not in w))
    return [t for t, _ in out], subst


def uses(words, key):
    return "{%s}" % key in words


def run_template(host, op, values, root):
    argv, subst = expand(host.words, values)
    code, out, err = run_host([host.program] + argv, root, subst)
    if code != 0:
        host_error(host, op, code, err)
    return out


def template_json(out, op, kinds):
    try:
        d = json.loads(out)
    except ValueError:
        d = None
    if not isinstance(d, kinds):
        raise ActionError("pr_host_failed", "the tools.prHost %s template printed no JSON of the documented shape" % op)
    return d


def shape_error(op):
    return ActionError("pr_host_failed", "the tools.prHost %s template printed no JSON of the documented shape" % op)


# ----------------------------------------------------------------- repo

def current_branch(root):
    code, out, _ = git_read(["symbolic-ref", "--quiet", "--short", "HEAD"], root)
    return out.strip() if code == 0 and out.strip() else None


def remote_of(root, head):
    r = None
    if head:
        code, out, _ = git_read(["config", "--get", "branch.%s.remote" % head], root)
        r = out.strip() if code == 0 else None
    if not r or r == "." or r.startswith("-") or not re.match(r"^[A-Za-z0-9._/-]+$", r):
        r = "origin"
    return r


def derive_remote(root, head):
    """(host, owner/name) of the branch's remote (else origin)."""
    remote = remote_of(root, head)
    code, out, _ = git_read(["remote", "get-url", remote], root)
    url = out.strip()
    m = re.match(r"^[A-Za-z][A-Za-z0-9+.-]*://(?:[^/@]*@)?([^/]+)/(.+)$", url) if code == 0 else None
    if not m and code == 0 and "://" not in url:
        m = re.match(r"^(?:[^@/\s]+@)?([^/:\s]+):(.+)$", url)
    path = m.group(2).strip("/") if m else ""
    hostname = m.group(1) if m else ""
    if path.endswith(".git"):
        path = path[:-4]
    if any(seg.startswith("-") for seg in path.split("/")):
        raise _bad("repo must not start with -")
    if not REPO_PATH_RE.match(path):
        raise Precondition("pr_repo_unknown", "cannot derive owner/name from the %s remote URL" % remote)
    return hostname, path


def derive_repo(root, head):
    return derive_remote(root, head)[1]


# -------------------------------------------------------------- builtins

def gh_view(host, root, number, fields, rflag=()):
    argv = [host.program, "pr", "view"] + ([str(number)] if number else []) + list(rflag) + ["--json", fields]
    code, out, err = run_host(argv, root, [str(number)] if number else [])
    return host_json(host, code, out, err, "status")


def glab_view(host, root, number, rflag=()):
    argv = [host.program, "mr", "view"] + ([str(number)] if number else []) + list(rflag) + ["--output", "json"]
    code, out, err = run_host(argv, root, [str(number)] if number else [])
    return host_json(host, code, out, err, "status")


def glab_project(repo):
    """`projects/<owner%2Fname>` for a repo, `projects/:id` for the current one."""
    return "projects/" + urllib.parse.quote(repo, safe="") if repo else "projects/:id"


def glab_api(host, root, path, extra=(), subst=()):
    code, out, err = run_host([host.program, "api"] + list(extra) + [path], root, subst)
    return host_json(host, code, out, err, "api")


# -------------------------------------------------------------- ops

def _setup(req, allowed):
    args = read_args(req, allowed)
    cfg = req.get("config") if isinstance(req.get("config"), dict) else {}
    return args, cfg, cfg.get("prHost", "auto")


PR_URL_RE = re.compile(r"^https://([^/\s]+)/([^/\s]+)/([^/\s]+)/pull/([0-9]+)(?:[/?#].*)?$")


def _status_threads(host, root, view):
    """The open review threads of the viewed pull request through one GraphQL call (`gh pr view --json` cannot list them); None when they cannot be read
    (a url that names no pull request, a host without the field, any failure): pr_status never fails for it."""
    url = view.get("url") if isinstance(view, dict) else None
    m = PR_URL_RE.match(url) if isinstance(url, str) else None
    if not m:
        return None
    hostname, owner, name, n = m.group(1), m.group(2), m.group(3), int(m.group(4))
    query = "query($owner: String!, $name: String!, $n: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $n) { %s} } }" % THREADS_QUERY
    path = _body_file(json.dumps({"query": query, "variables": {"owner": owner, "name": name, "n": n}}))
    try:
        argv = [host.program, "api", "graphql"] + ([] if hostname == "github.com" else ["--hostname", hostname]) + ["--input", _argpath(path)]
        code, out, err = run_host(argv, root, [_argpath(path)])
    except (ActionError, Precondition):
        return None
    finally:
        _unlink(path)
    try:
        d = json.loads(out)
    except ValueError:
        return None
    data = d.get("data") if isinstance(d, dict) else None
    repo = data.get("repository") if isinstance(data, dict) else None
    return open_threads(repo.get("pullRequest") if isinstance(repo, dict) else None)


def op_pr_status(req):
    args, cfg, pr_host = _setup(req, ("number", "repo", "host"))
    number = arg_number(args)
    repo, hostname = arg_repo(args), arg_host(args)
    root = _repoless_root(req) if req.get("repoless") is True and repo else workspace_root(req.get("cwd"))
    host = resolve_host(pr_host, "status", root)
    host.name_query(repo, hostname)
    if host.kind == "template":
        out = run_template(host, "status", _values(root, number=number, repo=repo, host=hostname), root)
        d = template_json(out, "status", dict)
        return finish_status(d)
    glab_foreign(host, hostname)
    hostname = fallback_host(cfg, host, repo, hostname)
    host.name_query(repo, hostname)
    rflag = repo_flag(host, repo, hostname)
    if host.kind == "gh":
        view = gh_view(host, root, number,
                       "number,url,title,state,isDraft,mergeable,reviewDecision,headRefOid,headRefName,baseRefName,updatedAt,mergeCommit",
                       rflag)
        out = gh_status(view)
        th = _status_threads(host, root, view)
        if th is not None:
            out["openThreads"] = th
        return out
    return glab_status(glab_view(host, root, number, rflag))


def op_pr_checks(req):
    args, cfg, pr_host = _setup(req, ("number", "repo", "host", "required"))
    number = arg_number(args)
    repo, hostname = arg_repo(args), arg_host(args)
    required = args.get("required", False)
    if not isinstance(required, bool):
        raise _bad("required must be a boolean")
    root = _repoless_root(req) if req.get("repoless") is True and repo else workspace_root(req.get("cwd"))
    host = resolve_host(pr_host, "checks", root)
    host.name_query(repo, hostname)
    if host.kind == "template":
        out = run_template(host, "checks", _values(root, number=number, repo=repo, host=hostname), root)
        d = template_json(out, "checks", dict)
        lists = []
        for k in ("pending", "failed", "passed"):
            v = d.get(k, [])
            if not isinstance(v, list) or not all(isinstance(e, dict) for e in v):
                raise shape_error("checks")
            lists.append(v)
        return finish_checks(*lists)
    glab_foreign(host, hostname)
    hostname = fallback_host(cfg, host, repo, hostname)
    host.name_query(repo, hostname)
    rflag = repo_flag(host, repo, hostname)
    if host.kind == "gh":
        argv = [host.program, "pr", "checks"] + ([str(number)] if number else []) + rflag + \
            (["--required"] if required else []) + ["--json", "name,state,bucket,link,startedAt,completedAt"]
        code, out, err = run_host(argv, root, [str(number)] if number else [])
        try:
            items = json.loads(out)
        except ValueError:
            items = None
        if isinstance(items, list):
            res = gh_checks(items)  # gh exits 8 while checks are pending and 1 on a failure
            res["required"] = required
            return res
        if "no checks reported" in err.lower() or "no required checks reported" in err.lower():
            return finish_checks([], [], [], required)
        if code == 0:
            raise ActionError("pr_host_failed", "%s: printed no JSON" % host.label)
        host_error(host, "checks", code, err)
    mr = glab_view(host, root, number, rflag)
    pipe = mr.get("head_pipeline") if isinstance(mr, dict) else None
    pid = pipe.get("id") if isinstance(pipe, dict) else None
    if not isinstance(pid, int) or isinstance(pid, bool):
        return finish_checks([], [], [])
    jobs = glab_api(host, root, "%s/pipelines/%d/jobs?per_page=100" % (glab_project(repo), pid))
    return glab_checks(jobs if isinstance(jobs, list) else [])


def op_pr_comments(req):
    args, cfg, pr_host = _setup(req, ("number", "since", "repo", "host"))
    number = arg_number(args)
    since = arg_since(args)
    repo, hostname = arg_repo(args), arg_host(args)
    # a top-level `repoless: true` (never part of `config` or the model's args) with a `repo` needs no work tree, like pr_batch
    root = _repoless_root(req) if req.get("repoless") is True and repo else workspace_root(req.get("cwd"))
    host = resolve_host(pr_host, "comments", root)
    host.name_query(repo, hostname)
    if host.kind == "template":
        out = run_template(host, "comments", _values(root, number=number, since=since, repo=repo, host=hostname), root)
        d = template_json(out, "comments", list)
        if not all(isinstance(c, dict) for c in d):
            raise shape_error("comments")
        return finish_comments(d, since)
    glab_foreign(host, hostname)
    hostname = fallback_host(cfg, host, repo, hostname)
    host.name_query(repo, hostname)
    api_host = hostname if repo or hostname else derived_api_host(cfg, host, root)
    rflag = repo_flag(host, repo, hostname)
    if host.kind == "gh":
        if number is None:
            number = gh_view(host, root, None, "number", rflag).get("number")
            if not isinstance(number, int):
                raise ActionError("pr_host_failed", "%s: printed no pull request number" % host.label)
        view = gh_view(host, root, number, "comments,reviews", rflag)
        path = "repos/%s/pulls/%d/comments" % (repo, number) if repo else \
            "repos/{owner}/{repo}/pulls/%d/comments" % number
        extra = ["--hostname", api_host] if api_host else []
        query = ["-f", "per_page=100", "-f", "sort=created", "-f", "direction=desc"]
        host.name_query(repo, api_host)  # the api call asks api_host
        code, out, err = run_host([host.program, "api", "--method", "GET"] + extra + [path] + query, root)
        inline = host_json(host, code, out, err, "comments")
        return finish_comments(gh_comment_list(view, inline), since)
    if number is None:
        number = glab_view(host, root, None, rflag).get("iid")
        if not isinstance(number, int):
            raise ActionError("pr_host_failed", "%s: printed no merge request number" % host.label)
    disc = glab_api(host, root, "%s/merge_requests/%d/discussions?per_page=100" % (glab_project(repo), number))
    return finish_comments(glab_comment_list(disc), since)


def _values(root, **kw):
    """Placeholder values for a template; {repo} is derived only when the template uses it."""
    v = {"number": str(kw["number"]) if kw.get("number") else None, "since": kw.get("since"),
         "base": kw.get("base"), "head": kw.get("head"), "title": kw.get("title"),
         "bodyFile": kw.get("bodyFile"), "draft": kw.get("draft") or None, "host": kw.get("host"),
         "mode": kw.get("mode"), "author": kw.get("author"), "state": kw.get("state")}
    v["repo"] = kw.get("repo") or (lambda: _no_dash("repo", derive_repo(root, kw.get("head") or current_branch(root))))
    return v


def _no_dash(key, value):
    if value.startswith("-"):
        raise _bad("%s must not start with -" % key)
    return value


def _body_file(text):
    fd, path = tempfile.mkstemp(prefix="pf-pr-body-", suffix=".md")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(text.encode("utf-8"))
    except BaseException:
        _unlink(path)
        raise
    return path


def _unlink(path):
    try:
        os.unlink(path)
    except OSError:
        pass


def _argpath(path):
    return path.replace("\\", "/") if os.sep == "\\" else path


def _resolve_base(root, head, arg, cfg):
    if arg:
        return arg
    remote = remote_of(root, head)
    conf = safe_ops.ops_config(cfg)["baseBranch"]
    if conf:
        for pre in ("refs/heads/", "refs/remotes/%s/" % remote, remote + "/"):
            if conf.startswith(pre):
                return conf[len(pre):]
        return conf
    code, out, _ = git_read(["symbolic-ref", "--quiet", "--short", "refs/remotes/%s/HEAD" % remote], root)
    out = out.strip()
    if code == 0 and out:
        return out[len(remote) + 1:] if out.startswith(remote + "/") else out
    return None


def _attach_arg(args):
    """The `attach` list (`<path relative to the checkout>[#caption]` strings, at most ATTACH_MAX) or []; the TS side has checked the files, this is the
    shape check of a value that goes to `gh --attach=`: no absolute path, no `..`, no line break or control character."""
    v = args.get("attach")
    if v is None:
        return []
    if not isinstance(v, list) or not 1 <= len(v) <= ATTACH_MAX:
        raise _bad("attach must be a list of 1 to %d entries" % ATTACH_MAX)
    for x in v:
        if not isinstance(x, str) or not 1 <= len(x) <= 1500 or CONTROL_RX.search(x) or "\n" in x or "\r" in x or "\t" in x:
            raise _bad("attach entries must be one-line strings of at most 1500 characters")
        p = x.split("#", 1)[0].replace("\\", "/")
        if not p or p.startswith("/") or re.match(r"^[A-Za-z]:", p) or ".." in p.split("/"):
            raise _bad("attach paths must be relative to the checkout, without ..")
    return list(v)


def _attach_degrade_arg(args):
    v = args.get("attach_degrade")
    if v is None:
        return None
    if not isinstance(v, str) or not 1 <= len(v) <= 200 or CONTROL_RX.search(v) or "\n" in v or "\r" in v:
        raise _bad("attach_degrade must be a one-line string of at most 200 characters")
    return v


def _gh_attach_reason(host, root):
    """Why `gh --attach` cannot be used with this very gh (None: it can): the version must be ATTACH_MIN_GH or newer."""
    try:
        code, out, _ = run_host([host.program, "--version"], root)
    except ActionError:
        return "the gh version could not be read"
    m = GH_VERSION_RE.search(out or "")
    if code != 0 or not m:
        return "the gh version could not be read"
    ver = tuple(int(x) for x in m.groups())
    if ver < ATTACH_MIN_GH:
        return "gh %d.%d.%d is older than %d.%d.%d" % (ver + ATTACH_MIN_GH)
    return None


def _names_path(body, path):
    """True when the body names the path as a whole token: inside `](path)` / `](./path)`, or bounded by start/whitespace/backtick/paren on both sides."""
    for lead in ("](", "](./", "](<", "](<./"):
        if lead + path + (">)" if lead.endswith("<") or lead.endswith("<./") else ")") in body:
            return True
    return re.search(r"(?:^|[\s`(])" + re.escape(path) + r"(?:$|[\s`)])", body) is not None


def _kept_locally(body, attach):
    """The body with a `Screenshots (kept locally, not uploaded)` line for the attach paths it does not name (nothing to add: as it is; over the cap: as it is)."""
    paths = [x.split("#", 1)[0] for x in attach]
    # a path inside a markdown image reference `![alt](path)` is contained in the body as a plain substring too
    missing = [p for p in paths if not _names_path(body, p)]
    if not missing:
        return body
    lead = "" if body == "" else ("" if body.endswith("\n") else "\n") + "\n"
    new = body + lead + "Screenshots (kept locally, not uploaded): " + ", ".join("`%s`" % p for p in missing) + "\n"
    return new if len(new.encode("utf-8")) <= 65536 else body


def _unclear_create_error(err):
    low = err.lower()
    if re.search(r"\bauth login\b|\b(?:401|403|unauthorized|forbidden)\b|permission denied|already exists", low):
        return False
    if any("draft" in line and re.search(r"(?:not|n't|un)\s*(?:be\s+)?(?:supported|available|allowed|enabled)|unsupported|disabled|cannot|can't", line)
           for line in low.splitlines()):
        return False
    return bool(re.search(r"(?:^\s*|\bhttp(?:/\d(?:\.\d)?)?\s+|\bstatus(?: code)?[:=]?\s+|\[|\bpost https?://\S+:\s+)5\d\d\b|"
                          r"connection (?:reset|refused after send|closed|lost|aborted)|\beof\b|i/o timeout|tls (?:handshake )?timeout", low, re.M))


def _created_after_all(host, root, head, sha, base, draft):
    """Find one exact open match in the destination repository, allowing one visibility retry."""
    if not base:
        return None
    if host.kind == "gh":
        argv = [host.program, "pr", "list", "--head", head, "--base", base, "--state", "open", "--limit", str(MAX_FIND + 1),
                "--json", "number,url,headRefName,headRefOid,baseRefName,isDraft,isCrossRepository"]
        fields = ("number", "url", "headRefName", "headRefOid", "baseRefName", "isDraft")
    else:
        argv = [host.program, "mr", "list", "--source-branch", head, "--target-branch", base,
                "--per-page", str(MAX_FIND + 1), "--output", "json"]
        fields = ("iid", "web_url", "source_branch", "sha", "target_branch", "draft")
    for attempt in range(2):
        if attempt:
            sleep(2)
        try:
            rows = host_json(host, *run_host(argv, root, [head, base]), "find")
        except (ActionError, Precondition):
            continue
        if not isinstance(rows, list):
            continue
        matches = []
        for row in rows:
            if not isinstance(row, dict):
                continue
            n, url, h, oid, b, d = (row.get(k) for k in fields)
            if type(n) is not int or not isinstance(url, str) or not url.strip() or (h, oid, b) != (head, sha, base) or d is not draft:
                continue
            if host.kind == "gh":
                if row.get("isCrossRepository") is not False:
                    continue
            else:
                source, target = row.get("source_project_id"), row.get("target_project_id")
                if row.get("state") != "opened" or type(source) is not int or type(target) is not int or source != target:
                    continue
            matches.append({"action": "pr_create", "number": n, "url": s_or_none(url, 1024), "head": head, "base": base, "recovered": True})
        if matches:
            return matches[0] if len(matches) == 1 and len(rows) <= MAX_FIND else None
    return None


def op_pr_create(req):
    args, cfg, pr_host = _setup(req, ("title", "body", "base", "head", "draft", "attach", "attach_degrade"))
    title = arg_text(args, "title", 1, 256, True)
    body = arg_text(args, "body", 0, 65536, False)
    if len(body.encode("utf-8")) > 65536:
        raise _bad("body must be at most 65536 bytes")
    draft = args.get("draft", False)
    if not isinstance(draft, bool):
        raise _bad("draft must be a boolean")
    root = workspace_root(req.get("cwd"))
    base_arg = arg_branch(args, "base", root)
    head_arg = arg_branch(args, "head", root)
    cur = current_branch(root)
    if not cur:
        raise Precondition("detached_head", "HEAD is not on a branch")
    head = head_arg or check_branch(cur, "head", root)
    code, sha, _ = git_read(["rev-parse", "--verify", "--quiet", "refs/heads/%s^{commit}" % head], root)
    if code != 0:
        raise Precondition("unknown_branch", "%s is not a local branch" % head)
    sha = sha.strip()
    base = _resolve_base(root, head, base_arg, cfg)
    if base == head:
        raise Precondition("base_is_head", "base %s is the branch the PR comes from" % base)
    # the pushed head is the same-named remote branch (an upstream of another name is the base, not the head)
    code, merge, _ = git_read(["config", "--get", "branch.%s.merge" % head], root)
    up_name = merge.strip()
    up_name = up_name[len("refs/heads/"):] if up_name.startswith("refs/heads/") else up_name
    refs = [head + "@{push}", "origin/" + head] + ([head + "@{upstream}"] if up_name == head else [])
    remote = []
    names = {}
    for r in refs:
        code, rsha, _ = git_read(["rev-parse", "--verify", "--quiet", r + "^{commit}"], root)
        if code == 0 and rsha.strip() and rsha.strip() not in remote:
            remote.append(rsha.strip())
            code, ab, _ = git_read(["rev-parse", "--abbrev-ref", r], root)
            names[rsha.strip()] = ab.strip() if code == 0 and ab.strip() else r
    if not remote:
        raise Precondition("unpushed", "%s has no same-named remote branch (origin/%s); push first, pi-foreman does not push" % (head, head))
    if remote != [sha]:
        differing = next((names[r] for r in remote if r != sha), "origin/" + head)
        raise Precondition("unpushed", "%s differs from its same-named remote branch %s; push first" % (head, differing))
    host = resolve_host(pr_host, "create", root)
    attach = _attach_arg(args)
    degrade = _attach_degrade_arg(args)
    reason = None
    if attach:
        reason = degrade or ("not GitHub" if host.kind != "gh" else _gh_attach_reason(host, root))
        if reason:
            body = _kept_locally(body, attach)
    note = {} if not attach else {"attach_degraded": reason} if reason else {"attached": len(attach)}
    path = None
    unclear = False
    try:
        if host.kind == "template":
            if uses(host.words, "bodyFile"):
                path = _body_file(body)
            values = _values(root, base=base, head=head, title=title, draft=draft,
                             bodyFile=_argpath(path) if path else None)
            out = run_template(host, "create", values, root)
            return {**_create_answer(out, head, base, True), **note}
        if host.kind == "gh":
            path = _body_file(body)
            argv = [host.program, "pr", "create", "--title", title, "--body-file", _argpath(path), "--head", head]
            subst = [title, _argpath(path), head]
            if base:
                argv += ["--base", base]
                subst.append(base)
            if draft:
                argv.append("--draft")
            if attach and not reason:
                argv += ["--attach=" + a for a in attach]
                subst += attach
            # gh's cwd is the checkout: the body goes by a temp --body-file, so a relative `![alt](path)` resolves by gh's working-directory fallback
            code, out, err = run_host(argv, root, subst)
            if code != 0:
                partial = _partial_attach(out, err) if attach and not reason else None
                if partial is None:
                    unclear = _unclear_create_error(err)
                    host_error(host, "create", code, err)
                # some uploads failed but the PR exists: report it as created (a failure would invite a retry that opens a second PR)
                return {**_create_answer(out, head, base, False, host.label), **{k: v for k, v in note.items() if k != "attached"}, "attach_requested": len(attach), "attach_partial": partial}
            unclear = True  # success without the expected URL
            return {**_create_answer(out, head, base, False, host.label), **note}
        if not base:
            raise Precondition("base_branch_unknown", "no base branch: pass base or set safety.ops.baseBranch")
        payload = {"source_branch": head, "target_branch": base, "title": ("Draft: " + title) if draft else title,
                   "description": body}
        path = _body_file(json.dumps(payload))
        argv = [host.program, "api", "--method", "POST", "projects/:id/merge_requests", "--header",
                "Content-Type:application/json", "--input", _argpath(path)]
        code, out, err = run_host(argv, root, [_argpath(path)])
        unclear = code == 0 or _unclear_create_error(err)
        d = host_json(host, code, out, err, "create")
        if not isinstance(d, dict) or type(d.get("iid")) is not int or not isinstance(d.get("web_url"), str) or not d["web_url"].strip():
            raise ActionError("pr_host_failed", "%s: printed no merge request" % host.label)
        return {"action": "pr_create", "number": d["iid"], "url": s_or_none(d["web_url"], 1024),
                "head": s_or_none(d.get("source_branch"), 200) or head,
                "base": s_or_none(d.get("target_branch"), 200) or base, **note}
    except ActionError as exc:
        if host.kind != "template" and (unclear or exc.name == "timeout"):
            found = _created_after_all(host, root, head, sha, base, draft)
            if found is not None:
                if "attached" in note:
                    note = {"attach_requested": len(attach), "attach_partial": "create answer was lost; upload status is unknown"}
                return {**found, **note}
        raise
    finally:
        if path:
            _unlink(path)


def _partial_attach(out, err):
    """The stderr summary of a gh call that exited non-zero after it printed a pull request or comment URL (None: no URL on stdout, a real failure)."""
    lines = [x.strip() for x in (out or "").splitlines() if x.strip()]
    if not lines or not re.match(r"^https?://\S+$", lines[-1]):
        return None
    return s_or_none(" ".join((err or "").split()), 300) or "some attachments were not uploaded"


def _create_answer(out, head, base, template, label="gh"):
    """{number, url, head, base} from JSON or from a last line URL ending in /<digits>."""
    d = None
    try:
        d = json.loads(out)
    except ValueError:
        pass
    if template and isinstance(d, dict):
        n, url = d.get("number"), d.get("url")
        if isinstance(n, int) and not isinstance(n, bool) and isinstance(url, str):
            return {"action": "pr_create", "number": n, "url": s_or_none(url, 1024),
                    "head": s_or_none(d.get("head"), 200) or head, "base": s_or_none(d.get("base"), 200) or base}
    lines = [x.strip() for x in out.splitlines() if x.strip()]
    m = re.search(r"/(\d+)/?$", lines[-1]) if lines else None
    if not m or not re.match(r"^https?://", lines[-1]):
        if template:
            raise shape_error("create")
        raise ActionError("pr_host_failed", "%s: printed no pull request URL" % label)
    return {"action": "pr_create", "number": int(m.group(1)), "url": s_or_none(lines[-1], 1024),
            "head": head, "base": base}


# ------------------------------------------------- repo, find

def _optional_key(pr_host, key):
    """A templates object without the optional `find` key: the op is unsupported, not a missing host."""
    if isinstance(pr_host, dict) and pr_host.get(key) is None:
        raise Precondition("pr_unsupported", "tools.prHost templates have no '%s' key" % key)


def _url_host(url):
    """The host (with port) of an https URL without user info, else None."""
    if not isinstance(url, str) or not HTTPS_RE.match(url):
        return None
    netloc = urllib.parse.urlsplit(url).netloc
    return netloc if netloc and "@" not in netloc and HOST_RE.match(netloc) else None


def _repo_answer(hostname, repo, url, label=None):
    if not hostname or not isinstance(repo, str) or not REPO_PATH_RE.match(repo):
        raise ActionError("pr_host_failed", "%sthe host gave no usable repository" % (label + ": " if label else ""))
    return {"action": "pr_repo", "host": hostname, "repo": repo, "url": s_or_none(url, 1024)}


def op_pr_repo(req):
    args, cfg, pr_host = _setup(req, ())
    root = workspace_root(req.get("cwd"))
    if isinstance(pr_host, dict):
        hostname, repo = derive_remote(root, current_branch(root))
        return _repo_answer(hostname, repo, "https://%s/%s" % (hostname, repo))
    host = resolve_host(pr_host, "repo", root)
    if host.kind == "gh":
        code, out, err = run_host([host.program, "repo", "view", "--json", "nameWithOwner,url"], root)
        d = host_json(host, code, out, err, "repo")
        d = d if isinstance(d, dict) else {}
        return _repo_answer(_url_host(d.get("url")), d.get("nameWithOwner"), d.get("url"), host.label)
    code, out, err = run_host([host.program, "repo", "view", "--output", "json"], root)
    d = host_json(host, code, out, err, "repo")
    d = d if isinstance(d, dict) else {}
    return _repo_answer(_url_host(d.get("web_url")), d.get("path_with_namespace"), d.get("web_url"), host.label)


def norm_find(items):
    out = []
    for e in items:
        if not isinstance(e, dict) or not isinstance(e.get("number"), int) or isinstance(e.get("number"), bool):
            continue
        st = str(e.get("state") or "").lower()
        out.append({"number": e["number"], "url": s_or_none(e.get("url"), 1024),
                    "state": {"opened": "open", "locked": "closed"}.get(st, st) or None,
                    "title": title_or_none(e.get("title")), "headRefName": s_or_none(e.get("headRefName"), 200),
                    "author": login(e.get("author"))})
    return cap_lists({"action": "pr_find", "prs": out}, ["prs"], MAX_FIND)


def op_pr_find(req):
    args, cfg, pr_host = _setup(req, ("head", "author", "state", "repo", "host"))
    author = arg_author(args)
    if (args.get("head") is None) == (author is None):
        raise _bad("exactly one of head and author")
    state = args.get("state", "open")
    if state not in ("open", "all"):
        raise _bad("state must be open or all")
    repo, hostname = arg_repo(args), arg_host(args)
    root = workspace_root(req.get("cwd"))
    head = check_branch(args["head"], "head", root) if args.get("head") is not None else None
    _optional_key(pr_host, "find")
    host = resolve_host(pr_host, "find", root)
    host.name_query(repo, hostname)
    if host.kind == "template":
        values = _values(root, head=head, author=author, state=state, mode="head" if head else "author",
                         repo=repo, host=hostname)
        d = template_json(run_template(host, "find", values, root), "find", list)
        return norm_find(d)
    glab_foreign(host, hostname)
    hostname = fallback_host(cfg, host, repo, hostname)
    host.name_query(repo, hostname)
    rflag = repo_flag(host, repo, hostname)
    sel = ["--head", head] if head else ["--author", author]
    if host.kind == "gh":
        argv = [host.program, "pr", "list"] + rflag + sel + ["--state", state, "--limit", str(MAX_FIND + 1),
                "--json", "number,url,state,title,headRefName,author"]
    else:
        sel = ["--source-branch", head] if head else ["--author", author]
        argv = [host.program, "mr", "list"] + rflag + sel + (["--all"] if state == "all" else []) + \
            ["--per-page", str(MAX_FIND + 1), "--output", "json"]
    code, out, err = run_host(argv, root, [head or author])
    d = host_json(host, code, out, err, "find")
    if not isinstance(d, list):
        raise ActionError("pr_host_failed", "%s: printed no JSON list" % host.label)
    if host.kind == "glab":
        d = [{"number": e.get("iid"), "url": e.get("web_url"), "state": e.get("state"), "title": e.get("title"),
              "headRefName": e.get("source_branch"), "author": e.get("author")} for e in d if isinstance(e, dict)]
    return norm_find(d)


def _repoless_root(req):
    """The process cwd of an op that needs no work tree (pr_batch; pr_status, pr_checks and pr_comments with top-level `repoless` and `repo`): realpath of an existing directory."""
    cwd = req.get("cwd")
    if not isinstance(cwd, str) or not cwd or not os.path.isdir(cwd):
        raise _bad("cwd is not a directory")
    return os.path.realpath(cwd)


def _gh_only(pr_host, root, key):
    if isinstance(pr_host, dict):
        raise Precondition("pr_unsupported", "%s needs gh; tools.prHost templates have no '%s' key" % (key, key))
    host = resolve_host(pr_host, key, root)
    if host.kind != "gh":
        raise Precondition("pr_unsupported", "%s needs gh; %s is not supported" % (key, host.label))
    return host


ZERO_TIME = ("0001-01-01T00:00:00Z", "0001-01-01T00:00:00")
CANCEL_KINDS = ("before start", "yes")


def never_started(started_at):
    """Whether a check never started: no start time, or the zero time GitHub reports for a job that never got a runner."""
    return not started_at or started_at in ZERO_TIME


def cancel_kind(started_at):
    """The mark of a cancelled check run: "before start" when it never started, else "yes"."""
    return "before start" if never_started(started_at) else "yes"


def _node_group(nd):
    """(name, group) of one rollup node: group is pending, failed, passed or missing."""
    if nd.get("__typename") == "StatusContext":
        name, st = nd.get("context"), str(nd.get("state") or "").upper()
        group = "failed" if st in ("FAILURE", "ERROR") else "missing" if st == "EXPECTED" else \
            "passed" if st == "SUCCESS" else "pending"
    else:
        name, st = nd.get("name"), str(nd.get("status") or "").upper()
        concl = str(nd.get("conclusion") or "").upper()
        if concl in FAILED_CONCLUSIONS:
            group = "failed"
        elif st != "COMPLETED":
            group = "missing" if nd.get("isRequired") is True and (not nd.get("startedAt") or nd.get("startedAt") in ZERO_TIME) else "pending"
        else:
            group = "passed"
    return name, group


def _rollup_nodes(roll):
    ctx = roll.get("contexts") if isinstance(roll, dict) else None
    nodes = ctx.get("nodes") if isinstance(ctx, dict) else None
    return [nd for nd in nodes if isinstance(nd, dict)] if isinstance(nodes, list) else []


def _check_key(nd):
    """The identity a check counts by, None when it is unknown (such a run is never merged with another): a StatusContext by its
    context, an Actions check run by workflow name + event + check name, a check run of another app by app slug + check name."""
    if nd.get("__typename") == "StatusContext":
        ctx = nd.get("context")
        return ("ctx", ctx) if isinstance(ctx, str) and ctx else None
    name = nd.get("name")
    suite = nd.get("checkSuite")
    if not isinstance(suite, dict) or not isinstance(name, str) or not name:
        return None
    wf = suite.get("workflowRun")
    flow = wf.get("workflow") if isinstance(wf, dict) else None
    wname = flow.get("name") if isinstance(flow, dict) else None
    if isinstance(wname, str) and wname:
        event = wf.get("event")
        return ("run", wname, event if isinstance(event, str) else None, name)
    app = suite.get("app")
    slug = app.get("slug") if isinstance(app, dict) else None
    if isinstance(slug, str) and slug and slug != OWN_RUNNER:
        return ("app", slug, name)
    return None


def _newest_rank(nd):
    """Order of runs of one check: start time (a run that has none yet, queued, is newest), then completion time (none: newest)."""
    ctxt = nd.get("__typename") == "StatusContext"
    start = nd.get("createdAt") if ctxt else nd.get("startedAt")
    done = None if ctxt else nd.get("completedAt")
    def at(v):
        t = None if not v or v in ZERO_TIME else _stamp(v)
        return float("inf") if t is None else t
    return (at(start), at(done))


def _latest_nodes(roll):
    """_rollup_nodes reduced to the newest run of each check, in the order of the nodes: a re-run supersedes the runs it replaces."""
    best = {}
    for i, nd in enumerate(_rollup_nodes(roll)):
        key = _check_key(nd)
        if key is None:
            key = ("single", i)
        if key not in best or _newest_rank(nd) >= _newest_rank(best[key][1]):
            best[key] = (i, nd)
    return [nd for _, nd in sorted(best.values(), key=lambda e: e[0])]


EXPECT_EVENTS = ("pull_request", "pull_request_target", "push")
OWN_RUNNER = "github-actions"
MAX_BASELINE = 100
BASELINE_MERGED = 3
MAX_LEARN = 200


def _stamp(v):
    """Epoch seconds of an ISO time, None when it does not parse."""
    try:
        t = datetime.datetime.fromisoformat(str(v).replace("Z", "+00:00"))
    except (ValueError, TypeError):
        return None
    return (t if t.tzinfo else t.replace(tzinfo=UTC)).timestamp()


def _counts_expected(nd, merged_at=None):
    """Whether one check of a head is one the next head of a pull request is expected to carry: a check run started by the pull_request,
    pull_request_target or push event, a check run of a CI app other than the host's own runner, or a status context. A check run of the
    host's own runner whose workflow run is hidden has an unknown event and does not count. `merged_at` (epoch seconds, a merged head):
    only what started before the merge counts (a status context by its creation time)."""
    if nd.get("__typename") == "StatusContext":
        ok, stamp = True, nd.get("createdAt")
    else:
        suite = nd.get("checkSuite")
        app = suite.get("app") if isinstance(suite, dict) else None
        slug = app.get("slug") if isinstance(app, dict) else None
        wf = suite.get("workflowRun") if isinstance(suite, dict) else None
        event = wf.get("event") if isinstance(wf, dict) else None
        ok = event in EXPECT_EVENTS if slug == OWN_RUNNER else isinstance(slug, str) and bool(slug)
        stamp = nd.get("startedAt")
    if not ok:
        return False
    if merged_at is None:
        return True
    t = _stamp(stamp)
    return t is not None and t < merged_at


def _workflow_run_id(nd):
    """The GitHub Actions workflow run id (digits) of a check run node, or None (a status context, a check of another app, a missing or odd value)."""
    suite = nd.get("checkSuite") if nd.get("__typename") != "StatusContext" else None
    wf = suite.get("workflowRun") if isinstance(suite, dict) else None
    v = wf.get("databaseId") if isinstance(wf, dict) else None
    return str(v) if isinstance(v, int) and not isinstance(v, bool) and v > 0 else None


def watch_runs(roll, required=None):
    """One entry {id, name, bucket, url[, expected]} per check of the head. The id is the CheckRun databaseId (a rerun has a new one)
    or `context@createdAt` of a StatusContext, so a repeated failure of the same job is a new run. `expected`: see _counts_expected."""
    out, branches = [], {}
    for nd in _latest_nodes(roll):
        name, group = _node_group(nd)
        if nd.get("__typename") == "StatusContext":
            rid, url = "%s@%s" % (nd.get("context"), nd.get("createdAt")), nd.get("targetUrl")
        else:
            rid, url = nd.get("databaseId"), nd.get("detailsUrl")
        entry = {"id": s_or_none(str(rid), 200) if rid is not None else "", "name": title_or_none(name) or "?",
                 "bucket": group, "url": s_or_none(url, 300)}
        if _counts_expected(nd):
            entry["expected"] = True
        if group == "failed" and str(nd.get("conclusion") or "").upper() == "CANCELLED":
            entry["cancelled"] = cancel_kind(nd.get("startedAt"))
        wid = _workflow_run_id(nd)
        if wid:
            entry["workflowRunId"] = wid
            if group == "pending" and nd.get("status") in ("REQUESTED", "QUEUED", "PENDING", "WAITING", "IN_PROGRESS"):
                branch = nd["checkSuite"].get("branch")
                name = branch.get("name") if isinstance(branch, dict) else None
                if isinstance(name, str) and name:
                    branches[id(entry)] = name
        out.append(entry)
    order = ("failed", "missing", "pending", "passed")
    out.sort(key=lambda r: order.index(r["bucket"]))
    keep = set(required or ())
    while len(out) > 1 and len(json.dumps(out)) > 12000:   # the answer stays under the 16 KB cap; passed runs go first, required ones last
        cut = [i for i, r in enumerate(out) if r["name"] not in keep]
        out.pop(cut[-1] if cut else len(out) - 1)
    # Branch is cancellation evidence only. Keep exactly the checks the old size cut kept; a changed name proves nothing.
    size = len(json.dumps(out))
    for entry in out:
        name = branches.get(id(entry))
        if name and s_or_none(name, 200) == name:
            extra = len(json.dumps({"headBranch": name}))  # braces replaced by the comma and space
            if size + extra <= 12000:
                entry["headBranch"] = name
                size += extra
    return out


def readable_required(required, roll, runs):
    """required, or None when a required check may be hidden from the watch: cut from the run list, or beyond the 100 nodes asked for."""
    if required is None:
        return None
    ctx = roll.get("contexts") if isinstance(roll, dict) else None
    total = ctx.get("totalCount") if isinstance(ctx, dict) else 0
    nodes = _rollup_nodes(roll)
    seen = {title_or_none(_node_group(nd)[0]) or "?" for nd in _latest_nodes(roll)}
    kept = {r["name"] for r in runs}
    truncated = isinstance(total, int) and not isinstance(total, bool) and total > len(nodes)
    for n in required:
        if (n in seen and n not in kept) or (truncated and n not in seen):
            return None
    return required


def map_rollup(roll):
    """{pending, failed, passed, missing (names, <= 10 each), counts, truncated} of one statusCheckRollup."""
    names = {"pending": [], "failed": [], "passed": [], "missing": []}
    counts = dict.fromkeys(names, 0)
    ctx = roll.get("contexts") if isinstance(roll, dict) else None
    total = ctx.get("totalCount") if isinstance(ctx, dict) else 0
    for nd in _latest_nodes(roll):
        name, group = _node_group(nd)
        counts[group] += 1
        if len(names[group]) < MAX_NAMES:
            names[group].append(title_or_none(name) or "?")
    out = dict(names)
    out["counts"] = counts
    out["truncated"] = isinstance(total, int) and not isinstance(total, bool) and total > 100
    return out


def run_list_cut(roll, runs):
    """True when the run list does not hold every check of the head: cut for size, or more checks than the 100 read."""
    ctx = roll.get("contexts") if isinstance(roll, dict) else None
    total = ctx.get("totalCount") if isinstance(ctx, dict) else 0
    nodes = _rollup_nodes(roll)
    return len(runs) < len(_latest_nodes(roll)) or (isinstance(total, int) and not isinstance(total, bool) and total > len(nodes))


def _is_run_error(x):
    path = x.get("path")
    return isinstance(path, list) and ("checkSuite" in path or "workflowRun" in path)


def _ran_before_merge(nd, merged_at):
    """Whether one check of a merged head ran before the merge, for the learning list: anything started before `merged_at` (a status context by its
    creation time) whatever its event (review, comment, nightly or manual runs count; a hidden or unknown event counts, so it can never make a check
    look merge-time), but not a merge_group run, an EXPECTED status context or a run that never started."""
    if _node_group(nd)[1] == "missing":
        return False
    if nd.get("__typename") == "StatusContext":
        stamp = nd.get("createdAt")
    else:
        suite = nd.get("checkSuite")
        wf = suite.get("workflowRun") if isinstance(suite, dict) else None
        if isinstance(wf, dict) and wf.get("event") == "merge_group":
            return False
        stamp = nd.get("startedAt")
        if not stamp or stamp in ZERO_TIME:
            return False
    t = _stamp(stamp)
    return t is None or t < merged_at


def _head_commit(nd):
    """The head commit (the last commit) of one merged pull request node, or None."""
    commits = nd.get("commits")
    cn = commits.get("nodes") if isinstance(commits, dict) else None
    return cn[0].get("commit") if isinstance(cn, list) and cn and isinstance(cn[0], dict) else None


def baseline_names(node, alias, base, errs):
    """The check names the newest merged pull requests into `base` ran, from the `merged` field of one repository answer: {"names": [...]}
    (at most 100; the union over the newest three human-authored merged pull requests by merge time, a bot's author is skipped before the cut; empty when none has that base or none is human) or {"error": True} when the list or a merged
    head's commit or check list could not be read. An error under one check's check suite or workflow run only drops that run.
    `learn` {"ran": [...], "merged": n} (every check name started before the merge on the merged heads read, at most 200, and how many heads were read)
    is added only when that list is complete: no error under the merged path at all, no head with more checks than were read, the cap not reached,
    and at least one merged head of that base; otherwise the base is not learnable and the key is absent."""
    all_mine = [x for x in errs if isinstance(x.get("path"), list) and x["path"][:2] == [alias, "merged"]]
    mine = [x for x in all_mine if not _is_run_error(x)]
    merged = node.get("merged") if isinstance(node, dict) else None
    nodes = merged.get("nodes") if isinstance(merged, dict) else None
    if mine or not isinstance(nodes, list):
        return {"error": True}
    cand = []
    for nd in nodes:
        at = _stamp(nd.get("mergedAt")) if isinstance(nd, dict) else None
        if at is not None and nd.get("baseRefName") == base:
            cand.append((at, nd))
    cand.sort(key=lambda c: -c[0])
    human = [c for c in cand if not is_bot(c[1].get("author"), login(c[1].get("author")))]
    names = []
    ran = []
    complete = not all_mine and bool(cand)
    for at, nd in cand[:BASELINE_MERGED]:
        commit = _head_commit(nd)
        roll = commit.get("statusCheckRollup") if isinstance(commit, dict) else None
        if commit is None:
            complete = False
        elif isinstance(roll, dict):
            ctx = roll.get("contexts")
            total = ctx.get("totalCount") if isinstance(ctx, dict) else None
            if not isinstance(total, int) or isinstance(total, bool) or total > len(_rollup_nodes(roll)):
                complete = False
        for c in _latest_nodes(roll):
            name = title_or_none(_node_group(c)[0])
            if name and name not in ran and _ran_before_merge(c, at):
                ran.append(name)
    for at, nd in human[:BASELINE_MERGED]:
        commit = _head_commit(nd)
        roll = commit.get("statusCheckRollup") if isinstance(commit, dict) else None
        for c in _latest_nodes(roll):
            name = title_or_none(_node_group(c)[0])
            if name and name not in names and _counts_expected(c, at):
                names.append(name)
    out = {"names": names[:MAX_BASELINE]}
    if complete and len(ran) < MAX_LEARN:
        out["learn"] = {"ran": ran, "merged": min(len(cand), BASELINE_MERGED)}
    return out


def required_checks(pr, errs):
    """The check names the base branch requires: classic branch protection plus rulesets. None when unreadable
    (the fields were not asked for, the host hid them, or the request reported an error under baseRef)."""
    base = pr.get("baseRef")
    if not isinstance(base, dict) or any(isinstance(x.get("path"), list) and "baseRef" in x["path"] for x in errs):
        return None
    rules = base.get("rules")
    nodes = rules.get("nodes") if isinstance(rules, dict) else None
    if not isinstance(nodes, list) or "branchProtectionRule" not in base:
        return None
    rule = base.get("branchProtectionRule")
    names = [c for c in (rule.get("requiredStatusCheckContexts") if isinstance(rule, dict) else None) or [] if isinstance(c, str)]
    for nd in nodes:
        params = nd.get("parameters") if isinstance(nd, dict) else None
        checks = params.get("requiredStatusChecks") if isinstance(params, dict) else None
        for c in checks if isinstance(checks, list) else []:
            if isinstance(c, dict) and isinstance(c.get("context"), str):
                names.append(c["context"])
    out = []
    for n in names:
        n = title_or_none(n)
        if n and n not in out:
            out.append(n)
    return out[:50]


def _merged_query():
    # the newest merged pull requests of the repository by update time (the host cannot order by merge time): base, merge time and the head's checks
    nodes = ("__typename ... on CheckRun { name status conclusion startedAt completedAt checkSuite { app { slug } workflowRun { event workflow { name } } } } "
             "... on StatusContext { context state createdAt }")
    return (" merged: pullRequests(states: MERGED, first: 10, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { baseRefName mergedAt "
            "author { __typename login } commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { totalCount nodes { %s } } } } } } } }" % nodes)


THREADS_QUERY = "reviewThreads(first: 100) { pageInfo { hasNextPage } nodes { isResolved comments(first: 1) { nodes { body } } } } "
THREAD_LINES = 5


def open_threads(pr):
    """The open review threads of a pull request node read with THREADS_QUERY: {"open": n, "more": bool, "lines": [first line of each of the first few]}, or None when
    the node carries none (the host did not know the field: the count is unknown). Only the first page of 100 threads is counted; `more` then says "at least"."""
    rt = pr.get("reviewThreads") if isinstance(pr, dict) else None
    nodes = rt.get("nodes") if isinstance(rt, dict) else None
    if not isinstance(nodes, list):
        return None
    opened = [t for t in nodes if isinstance(t, dict) and t.get("isResolved") is False]
    lines = []
    for t in opened[:THREAD_LINES]:
        cs = t.get("comments")
        cn = cs.get("nodes") if isinstance(cs, dict) else None
        body = cn[0].get("body") if isinstance(cn, list) and cn and isinstance(cn[0], dict) else None
        lines.append(first_line(body) if isinstance(body, str) else "no detail")
    page = rt.get("pageInfo")
    return {"open": len(opened), "more": bool(isinstance(page, dict) and page.get("hasNextPage") is True), "lines": lines}


def _pr_query(count, watch=False, policy=True, runs=False, merged=(), threads=False, branch=False):
    # watch: the extra fields pr_watch reads (head, base, head repository, updatedAt, run identity and link);
    # policy: with them, the merge state and the base branch's required checks (a host without these fields is asked again without);
    # runs: each check's check suite app and workflow run event; merged: the entry indexes that also ask the merged pull requests
    pr_extra = "headRefOid baseRefName headRepository { nameWithOwner } updatedAt " if watch else ""
    if watch and policy:
        pr_extra += ("mergeStateStatus baseRef { branchProtectionRule { requiredStatusCheckContexts } rules(first: 30) { nodes { "
                     "parameters { ... on RequiredStatusChecksParameters { requiredStatusChecks { context } } } } } } ")
    if watch and threads:
        pr_extra += THREADS_QUERY
    run_extra = "databaseId detailsUrl completedAt " if watch else ""
    if watch and runs:
        run_extra += "checkSuite { %sapp { slug } workflowRun { databaseId event workflow { name } } } " % ("branch { name } " if branch else "")
    ctx_extra = "createdAt targetUrl " if watch else ""
    decl = ", ".join("$owner%d: String!, $name%d: String!, $n%d: Int!" % (i, i, i) for i in range(count))
    parts = []
    for i in range(count):
        parts.append(
            "r%d: repository(owner: $owner%d, name: $name%d) { pullRequest(number: $n%d) { number url title state "
            "isDraft mergeable reviewDecision headRefName bodyText %s commits(last: 1) { nodes { commit { statusCheckRollup { state "
            "contexts(first: 100) { totalCount nodes { __typename ... on CheckRun { name status conclusion startedAt %s"
            "isRequired(pullRequestNumber: $n%d) } ... on StatusContext { context state %s"
            "isRequired(pullRequestNumber: $n%d) } } } } } } } }%s }" % (i, i, i, i, pr_extra, run_extra, i, ctx_extra, i, _merged_query() if i in merged else ""))
    return "query(%s) { %s }" % (decl, " ".join(parts))


MAX_BODY_CHARS = 2000
MAX_BODY_JSON = 4000  # bytes of the ASCII-escaped JSON form (json.dumps, as safe_ops writes the answer)


def _bounded_body(v):
    """The PR's plain-text body for the answer: at most MAX_BODY_CHARS characters and an escaped JSON form of at most MAX_BODY_JSON
    bytes (a character outside the BMP costs 12), so 50 PRs stay far below the 1 MB the caller reads. None when empty or not text.
    A body that needs a cut first has its whitespace runs joined to one space (the reader does the same) and loses a trailing partial
    word, so the cut never leaves a token prefix below the reader's redaction floor. A cut whose kept text holds no whitespace has no word
    boundary to cut back to: it answers None (an empty body), so no partial token survives."""
    if not isinstance(v, str) or not v:
        return None
    full = _fit(v)
    if len(full) == len(v):
        return full or None
    joined = re.sub(r"\s+", " ", v)
    out = _fit(joined)
    if len(out) < len(joined) and not joined[len(out)].isspace():
        if not any(c.isspace() for c in out):
            return None
        out = out[:max(i for i, c in enumerate(out) if c.isspace())]
    return out or None


def _fit(v):
    size = 2  # the quotes
    out = []
    for ch in v[:MAX_BODY_CHARS]:
        size += len(json.dumps(ch)) - 2
        if size > MAX_BODY_JSON:
            break
        out.append(ch)
    return "".join(out)


def _batch_args(args):
    prs = args.get("prs")
    if not isinstance(prs, list) or not 1 <= len(prs) <= MAX_BATCH:
        raise _bad("prs must be a list of 1 to %d entries" % MAX_BATCH)
    out = []
    for e in prs:
        if not isinstance(e, dict) or not {"repo", "n"} <= set(e) <= {"repo", "n", "baseline"} or not isinstance(e.get("baseline", False), bool):
            raise _bad("each pr is {repo, n[, baseline]}")
        repo, n = e["repo"], e["n"]
        if not isinstance(repo, str) or len(repo) > 200 or not REPO_PATH_RE.match(repo) \
                or any(s in (".", "..") for s in repo.split("/")) or two_part(repo) is None:
            raise _bad("repo must be owner/name")
        if not isinstance(n, int) or isinstance(n, bool) or not 1 <= n <= 10 ** 9:
            raise _bad("n must be an integer from 1 to 1000000000")
        out.append((repo, n))
    return out


def _batch_flags(args):
    """Per entry of `prs`: the optional `baseline` flag (this entry also asks for the check names of the newest merged pull requests into its base)."""
    return [e.get("baseline") is True for e in args["prs"]]


MERGE_STATES = ("behind", "blocked", "clean", "dirty", "draft", "has_hooks", "unknown", "unstable")


def _enum(v, allowed):
    v = str(v or "").lower()
    return v if v in allowed else None


BRANCH_FIELDS = ("branch",)
THREAD_FIELDS = ("reviewThreads", "isResolved")
POLICY_FIELDS = ("mergeStateStatus", "baseRef", "branchProtectionRule", "requiredStatusCheckContexts", "RequiredStatusChecksParameters",
                 "requiredStatusChecks", "rules", "parameters")
# the fields of the expected-checks facts: the merged pull requests and each check's check suite app and workflow run event
EXPECT_FIELDS = ("pullRequests", "mergedAt", "checkSuite", "workflowRun", "WorkflowRun", "app", "event")


def _rejects_fields(e, fields):
    """An undefined-field style GraphQL error that names one of `fields`."""
    msg = str(e.get("message") or "")
    undefined = e.get("type") in ("undefinedField", "UNDEFINED_FIELD") or re.search(r"doesn't exist on type|unknown field|undefined field|no such field", msg, re.I)
    return bool(undefined) and re.search(r"\b(%s)\b" % "|".join(fields), msg) is not None


def _rejects_policy_fields(e):
    return _rejects_fields(e, POLICY_FIELDS)


def op_pr_batch(req):
    args, cfg, pr_host = _setup(req, ("host", "prs", "watch"))
    hostname = arg_host(args)
    entries = _batch_args(args)
    flags = _batch_flags(args)
    watch = args.get("watch", False)
    if not isinstance(watch, bool):
        raise _bad("watch must be true or false")
    root = _repoless_root(req)
    host = _gh_only(pr_host, root, "batch")
    host.name_query(entries, hostname)  # always repos: no host argument asks the CLI default host
    variables = {}
    for i, (repo, n) in enumerate(entries):
        owner, name = two_part(repo)
        variables.update({"owner%d" % i: owner, "name%d" % i: name, "n%d" % i: n})
    def ask(policy, runs, merged, threads, branch):
        path = _body_file(json.dumps({"query": _pr_query(len(entries), watch, policy, runs, [i for i, f in enumerate(flags) if f] if merged else [], threads, branch), "variables": variables}))
        try:   # the body goes through a file: 50 queries overflow the Windows command line
            argv = [host.program, "api", "graphql"] + (["--hostname", hostname] if hostname else []) + \
                ["--input", _argpath(path)]
            code, out, err = run_host(argv, root, [_argpath(path)])
        finally:
            _unlink(path)
        try:
            d = json.loads(out)
        except ValueError:
            d = None
        errs = [x for x in d.get("errors") if isinstance(x, dict)] if isinstance(d, dict) and isinstance(d.get("errors"), list) else []
        return code, err, d, errs

    def has_data(a):
        return isinstance(a[2], dict) and isinstance(a[2].get("data"), dict)

    def rate_limited(a):
        return any(x.get("type") == "RATE_LIMITED" for x in a[3])

    cfg = {"policy": True, "runs": watch, "merged": watch and any(flags), "threads": watch, "branch": watch}
    dropped = None   # why the merged field was left out: "rejected" (the host does not know it) or "failed" (any other failure)
    first = ask(**cfg)
    last, tried = first, 0
    while watch and not has_data(last) and not rate_limited(last) and tried < 4:
        # a host that does not know the merge state and required check fields: without them, required unreadable; one that does not know the
        # run or merged fields: without them, no check counts as expected and no baseline comes back; any other failure with the merged
        # field asked: once without it (that poll's baseline stays unknown); any other failure (auth, network, rate limit) is not retried,
        # and a retry that fails too leaves the first error
        if cfg["branch"] and any(_rejects_fields(x, BRANCH_FIELDS) for x in last[3]):
            cfg = dict(cfg, branch=False)  # cancellation evidence only; keep every previous CI query field
        elif cfg["policy"] and any(_rejects_policy_fields(x) for x in last[3]):
            cfg = dict(cfg, policy=False)
        elif cfg["threads"] and any(_rejects_fields(x, THREAD_FIELDS) for x in last[3]):
            cfg = dict(cfg, threads=False)   # a host without review threads: no count (unknown, no hold)
        elif (cfg["runs"] or cfg["merged"]) and any(_rejects_fields(x, EXPECT_FIELDS) for x in last[3]):
            dropped = "rejected" if cfg["merged"] else dropped
            cfg = dict(cfg, runs=False, merged=False, branch=False)
        elif cfg["merged"]:
            dropped = "failed"
            cfg = dict(cfg, merged=False)
        else:
            break
        last, tried = ask(**cfg), tried + 1
    code, err, d, errs = last if has_data(last) else first
    if not isinstance(d, dict):
        if code != 0:
            host_error(host, "batch", code, err)
        raise ActionError("pr_host_failed", "%s: printed no JSON" % host.label)
    if any(x.get("type") == "RATE_LIMITED" for x in errs):
        raise ActionError("pr_host_failed", "%s: GraphQL RATE_LIMITED" % host.label)
    data = d.get("data")
    if not isinstance(data, dict):
        if code != 0:
            host_error(host, "batch", code, err)
        msg = first_line(str(errs[0].get("message"))) if errs else "no data"
        raise ActionError("pr_host_failed", "%s: %s" % (host.label, msg))
    prs, errors = [], []
    for i, (repo, n) in enumerate(entries):
        alias = "r%d" % i
        node = data.get(alias)
        pr = node.get("pullRequest") if isinstance(node, dict) else None
        if not isinstance(pr, dict):
            mine = [x for x in errs if isinstance(x.get("path"), list) and x["path"][:1] == [alias]]
            kind = "pr_host_failed" if mine and not any(x.get("type") == "NOT_FOUND" for x in mine) else "pr_not_found"
            errors.append({"repo": repo, "number": n, "kind": kind})
            continue
        commits = pr.get("commits")
        nodes = commits.get("nodes") if isinstance(commits, dict) else None
        commit = nodes[0].get("commit") if isinstance(nodes, list) and nodes and isinstance(nodes[0], dict) else None
        roll = commit.get("statusCheckRollup") if isinstance(commit, dict) else None
        mer = str(pr.get("mergeable") or "").upper()
        item = {"repo": repo, "number": n, "url": s_or_none(pr.get("url"), 1024), "title": title_or_none(pr.get("title")),
                    "state": _enum(pr.get("state"), ("open", "closed", "merged")),
                    "draft": pr.get("isDraft") if isinstance(pr.get("isDraft"), bool) else None,
                    "mergeable": "mergeable" if mer == "MERGEABLE" else "conflicting" if mer == "CONFLICTING" else "unknown",
                    "reviewDecision": _enum(pr.get("reviewDecision"), ("approved", "changes_requested", "review_required")),
                    "headRefName": s_or_none(pr.get("headRefName"), 200), "checks": map_rollup(roll)}
        body = _bounded_body(pr.get("bodyText"))
        if body is not None:
            item["bodyText"] = body
        if watch:
            required = required_checks(pr, [x for x in errs if isinstance(x.get("path"), list) and x["path"][:1] == [alias]])
            runs = watch_runs(roll, required)
            hr = pr.get("headRepository")
            item.update({"headSha": s_or_none(pr.get("headRefOid"), 64), "baseRef": s_or_none(pr.get("baseRefName"), 200),
                         "headRepo": s_or_none(hr.get("nameWithOwner"), 140) if isinstance(hr, dict) else None,
                         "updatedAt": s_or_none(pr.get("updatedAt"), 40), "runs": runs,
                         "required": readable_required(required, roll, runs),
                         "mergeState": _enum(pr.get("mergeStateStatus"), MERGE_STATES)})
            if run_list_cut(roll, runs):
                item["cut"] = True
            th = open_threads(pr) if cfg["threads"] else None
            if th and th["open"] > 0:
                item["threads"] = th
            if flags[i] and cfg["merged"]:
                item["baseline"] = baseline_names(node, alias, pr.get("baseRefName"), errs)
            elif flags[i] and dropped == "failed":
                item["baseline"] = {"error": True}
        prs.append(item)
    return {"action": "pr_batch", "prs": prs, "errors": errors}


def op_pr_draft(req):
    """Put a pull request into draft (`draft` true: `gh pr ready --undo`) or out of it (`gh pr ready`). GitHub only (gh); a GitLab or template host answers
    pr_unsupported. Not a model-facing tool: the session's PR watch calls it for the PRs its own pr_create opened, with the watch's repository and host."""
    args, cfg, pr_host = _setup(req, ("number", "repo", "host", "draft"))
    number = arg_number(args)
    if number is None:
        raise _bad("number is required")
    draft = args.get("draft")
    if not isinstance(draft, bool):
        raise _bad("draft must be a boolean")
    repo, hostname = arg_repo(args), arg_host(args)
    root = workspace_root(req.get("cwd"))
    host = _gh_only(pr_host, root, "pr_draft")
    host.name_query(repo, hostname)
    argv = [host.program, "pr", "ready", str(number)] + repo_flag(host, repo, hostname) + (["--undo"] if draft else [])
    code, out, err = run_host(argv, root, [repo or ""])
    if code != 0:
        host_error(host, "draft", code, err)
    return {"action": "pr_draft", "number": number, "draft": draft}


RERUN_MAX = 5
RUN_ID_RE = re.compile(r"^[0-9]{1,20}$")
HEAD_SHA_RE = re.compile(r"^[0-9a-f]{7,64}$")
JOB_OK = ("success", "skipped", "neutral", "cancelled")


def _rerun_refusal(view, head):
    """Why the workflow run is not rerun, or None when it is: completed, for `head`, with a cancelled job, and every other failed job a plain
    `failure` that started at or after the last cancelled job ended (it waited on it, like an aggregate job with `needs`)."""
    if not isinstance(view, dict) or view.get("status") != "completed" or str(view.get("headSha") or "").lower() != head:
        return "not a completed run of the head"
    jobs = [j for j in view.get("jobs") or [] if isinstance(j, dict)]
    cancelled = [j for j in jobs if j.get("conclusion") == "cancelled"]
    if not cancelled:
        return "no cancelled job"
    ends = [_stamp(j.get("completedAt")) for j in cancelled]
    if any(t is None for t in ends):
        return "a cancelled job has no end time"
    last = max(ends)
    for j in jobs:
        c = j.get("conclusion")
        if c in JOB_OK:
            continue
        t = _stamp(j.get("startedAt"))
        if c != "failure" or t is None or t < last:
            return "a failed job is not a plain failure that waited on the cancelled ones"
    return None


def op_pr_rerun(req):
    """Rerun the failed jobs of workflow runs of `head` whose failure is cancelled jobs only (`gh run rerun <id> --failed`). Every run must be eligible
    or none is rerun. GitHub only (gh). Not a model-facing tool: the session's PR watch calls it once per run, for the PRs its own pr_create opened."""
    args, cfg, pr_host = _setup(req, ("number", "repo", "host", "head", "runs"))
    number = arg_number(args)
    if number is None:
        raise _bad("number is required")
    repo, hostname = arg_repo(args), arg_host(args)
    if not repo:
        raise _bad("repo is required")
    head = args.get("head")
    if not isinstance(head, str) or not HEAD_SHA_RE.match(head.lower()):
        raise _bad("head must be a commit hash")
    head = head.lower()
    runs = args.get("runs")
    if not isinstance(runs, list) or not 1 <= len(runs) <= RERUN_MAX or len(set(map(str, runs))) != len(runs) \
            or not all(isinstance(r, str) and RUN_ID_RE.match(r) for r in runs):
        raise _bad("runs must be 1 to %d distinct run ids (digits)" % RERUN_MAX)
    root = workspace_root(req.get("cwd"))
    host = _gh_only(pr_host, root, "pr_rerun")
    host.name_query(repo, hostname)
    rflag = repo_flag(host, repo, hostname)
    refused = {}
    for rid in runs:
        code, out, err = run_host([host.program, "run", "view", rid, "--json", "headSha,status,jobs"] + rflag, root, [repo])
        why = _rerun_refusal(host_json(host, code, out, err, "rerun"), head)
        if why:
            refused[rid] = why
    if refused:
        return {"action": "pr_rerun", "number": number, "rerun": [], "refused": refused}
    for rid in runs:
        code, out, err = run_host([host.program, "run", "rerun", rid, "--failed"] + rflag, root, [repo])
        if code != 0:
            host_error(host, "rerun", code, err)
    return {"action": "pr_rerun", "number": number, "rerun": list(runs), "refused": {}}


def _label_arg(args):
    v = args.get("label")
    if not isinstance(v, str) or not 1 <= len(v) <= 50 or v.startswith("-") or "," in v \
            or any(unicodedata.category(c) == "Cc" for c in v):
        raise _bad("label must be 1 to 50 characters, no control character or comma, no leading -")
    return v


def op_pr_label(req):
    """Put a label on a pull request (`on` true) or take it off (`on` false). GitHub only (gh); a GitLab or template host answers pr_unsupported.
    The PR's labels are read first: a label already in the wanted state answers `changed: false` and nothing is written. An add that fails
    while the repository has no label of that name creates it (never with --force, so an existing label is not altered) and adds again once; a create that fails answers the precondition `label_missing`.
    Not a model-facing tool: the session's PR watch calls it with the watch's repository and host."""
    args, cfg, pr_host = _setup(req, ("number", "repo", "host", "label", "on"))
    number = arg_number(args)
    if number is None:
        raise _bad("number is required")
    label = _label_arg(args)
    on = args.get("on")
    if not isinstance(on, bool):
        raise _bad("on must be a boolean")
    repo, hostname = arg_repo(args), arg_host(args)
    root = workspace_root(req.get("cwd"))
    host = _gh_only(pr_host, root, "pr_label")
    host.name_query(repo, hostname)
    rflag = repo_flag(host, repo, hostname)
    subst = [repo or "", label]
    view = host_json(host, *run_host([host.program, "pr", "view", str(number)] + rflag + ["--json", "labels"], root, subst), "label")
    names = view.get("labels") if isinstance(view, dict) else None
    if not isinstance(names, list):
        raise ActionError("pr_host_failed", "%s: printed no labels" % host.label)
    present = any(isinstance(x, dict) and str(x.get("name", "")).casefold() == label.casefold() for x in names)
    answer = {"action": "pr_label", "number": number, "label": label, "on": on}
    if present == on:
        return {**answer, "changed": False}
    edit = [host.program, "pr", "edit", str(number)] + rflag + ["--add-label" if on else "--remove-label", label]
    code, out, err = run_host(edit, root, subst)
    if code != 0 and on:
        lcode, lout, lerr = run_host([host.program, "label", "list"] + rflag + ["--search", label, "--json", "name", "--limit", "100"], root, subst)
        listed = [] if lcode == 0 and not lout.strip() else host_json(host, lcode, lout, lerr, "label")  # gh prints nothing when no label matches
        if not isinstance(listed, list):
            raise ActionError("pr_host_failed", "%s: printed no label list" % host.label)
        if any(isinstance(x, dict) and str(x.get("name", "")).casefold() == label.casefold() for x in listed):
            host_error(host, "label", code, err)
        code, out, err = run_host([host.program, "label", "create", label] + rflag, root, subst)
        if code != 0:
            raise Precondition("label_missing", "the repository has no label %s and it could not be created: %s" % (label, first_line(err)))
        code, out, err = run_host(edit, root, subst)
    if code != 0:
        host_error(host, "label", code, err)
    return {**answer, "changed": True}


REVIEWS_OPEN = "<!-- pi-foreman:reviews -->"
REVIEWS_CLOSE = "<!-- /pi-foreman:reviews -->"
BODY_MAX = 65536
BLOCK_MAX = 4000


def _block_arg(args):
    v = args.get("block")
    if not isinstance(v, str) or not 1 <= len(v) <= BLOCK_MAX or "\0" in v:
        raise _bad("block must be a string of 1 to %d characters" % BLOCK_MAX)
    if not (v.startswith(REVIEWS_OPEN) and v.endswith(REVIEWS_CLOSE)) or v.count(REVIEWS_OPEN) != 1 or v.count(REVIEWS_CLOSE) != 1:
        raise _bad("block must be one reviews block: %s ... %s" % (REVIEWS_OPEN, REVIEWS_CLOSE))
    return v


def merge_reviews_block(body, block):
    """The PR body with the reviews block in place: the lines from the last opening marker line before the first closing marker line that follows an
    opening one are replaced. A marker counts only as a whole line (prose naming the marker strings is never rewritten); a stray closing marker line is
    skipped, so a second update finds the block the first one appended. Without a block the `## Reviews` section is appended. Every line outside stays."""
    lines = body.split("\n")
    opened = -1
    for i, line in enumerate(lines):
        s = line.strip()
        if s == REVIEWS_OPEN + REVIEWS_CLOSE:  # an empty block on one line
            return "\n".join(lines[:i] + [block] + lines[i + 1:])
        if s == REVIEWS_OPEN:
            opened = i
        elif s == REVIEWS_CLOSE and opened >= 0:
            return "\n".join(lines[:opened] + [block] + lines[i + 1:])
    lead = "" if body == "" else ("" if body.endswith("\n") else "\n") + "\n"
    return body + lead + "## Reviews\n\n" + block + "\n"


def op_pr_body(req):
    """Write the reviews block into the body of a pull request: read the body, replace the block between the markers (or append the `## Reviews`
    section when they are missing) and write the body back; a body that does not change is not written (`changed: false`). GitHub only (gh); a GitLab or
    template host answers pr_unsupported. Not a model-facing tool: the session's PR watch calls it with the watch's repository and host."""
    args, cfg, pr_host = _setup(req, ("number", "repo", "host", "block"))
    number = arg_number(args)
    if number is None:
        raise _bad("number is required")
    block = _block_arg(args)
    repo, hostname = arg_repo(args), arg_host(args)
    root = workspace_root(req.get("cwd"))
    host = _gh_only(pr_host, root, "pr_body")
    host.name_query(repo, hostname)
    rflag = repo_flag(host, repo, hostname)
    subst = [repo or ""]
    view = host_json(host, *run_host([host.program, "pr", "view", str(number)] + rflag + ["--json", "body"], root, subst), "body")
    old = view.get("body") if isinstance(view, dict) else None
    if not isinstance(old, str):
        raise ActionError("pr_host_failed", "%s: printed no body" % host.label)
    new = merge_reviews_block(old, block)
    answer = {"action": "pr_body", "number": number}
    if new == old:
        return {**answer, "changed": False}
    if len(new.encode("utf-8")) > BODY_MAX:
        raise _bad("the body with the reviews block would exceed %d bytes" % BODY_MAX)
    path = _body_file(new)
    try:
        edit = [host.program, "pr", "edit", str(number)] + rflag + ["--body-file", _argpath(path)]
        code, out, err = run_host(edit, root, subst + [_argpath(path)])
        if code != 0:
            host_error(host, "body", code, err)
    finally:
        _unlink(path)
    return {**answer, "changed": True}


def op_pr_attach(req):
    """Post images as one comment on a pull request: `gh pr comment [<number>] --body-file <caption> --attach=<path>[#caption]...` (gh 2.99.0 or newer, github.com or GitHub
    Enterprise Cloud). `attach` entries are paths relative to the checkout (the TS side checked the files against the review). A host that is not gh, a gh older than
    ATTACH_MIN_GH or an `attach_degrade` reason from the TS side posts nothing and answers `attach_degraded: <reason>` (no error). `number` defaults to the current branch's PR."""
    args, cfg, pr_host = _setup(req, ("number", "attach", "attach_degrade", "caption"))
    number = arg_number(args)
    attach = _attach_arg(args)
    if not attach:
        raise _bad("attach is required")
    caption = args.get("caption", "Screenshots")
    if not isinstance(caption, str) or not 1 <= len(caption) <= 200 or CONTROL_RX.search(caption) or "\n" in caption or "\r" in caption:
        raise _bad("caption must be one line of 1 to 200 characters")
    degrade = _attach_degrade_arg(args)
    root = workspace_root(req.get("cwd"))
    try:
        host = _gh_only(pr_host, root, "pr_attach")
    except Precondition as exc:
        if exc.name != "pr_unsupported":
            raise
        return {"action": "pr_attach", "attach_degraded": "not GitHub"}
    reason = degrade or _gh_attach_reason(host, root)
    if reason:
        return {"action": "pr_attach", "attach_degraded": reason}
    path = _body_file(caption)
    try:
        argv = [host.program, "pr", "comment"] + ([str(number)] if number is not None else []) + ["--body-file", _argpath(path)] + ["--attach=" + a for a in attach]
        code, out, err = run_host(argv, root, [_argpath(path)] + attach)
        partial = None
        if code != 0:
            partial = _partial_attach(out, err)
            if partial is None:
                host_error(host, "attach", code, err)
    finally:
        _unlink(path)
    lines = [x.strip() for x in out.splitlines() if x.strip()]
    url = lines[-1] if lines and re.match(r"^https?://", lines[-1]) else None
    return {"action": "pr_attach", "number": number, **({"attach_requested": len(attach), "attach_partial": partial} if partial else {"attached": len(attach)}), "url": s_or_none(url, 1024)}


# --------------------------------------------------- CI state of one commit (the close report's base CI line; report only)

CI_RUNNING = ("queued", "in_progress", "waiting", "pending", "requested")
CI_RED = ("failure", "timed_out", "action_required", "startup_failure")
CI_CANCELLED = ("cancelled", "stale")


def classify_check_runs(runs, total=None):
    """`{state, failed, cancelled, total}` of GitHub check runs. Precedence: red, running, cancelled, green; none when there are no runs.
    A run cancelled, stale, or completed without ever starting (no runner was assigned) is `cancelled`, not red."""
    failed, cancelled, running, ok = [], [], 0, 0
    for r in runs:
        if not isinstance(r, dict):
            continue
        name = clean_text(r.get("name"), 80)[0] or "(unnamed)"
        status, concl = str(r.get("status") or "").lower(), str(r.get("conclusion") or "").lower()
        if status != "completed":
            running += 1
        elif concl in CI_RED:
            failed.append(name)
        elif concl in CI_CANCELLED or never_started(r.get("started_at")):
            cancelled.append(name)
        else:
            ok += 1
    n = len(failed) + len(cancelled) + running + ok
    state = "none" if n == 0 else "red" if failed else "running" if running else "cancelled" if cancelled else "green"
    return {"state": state, "failed": failed[:MAX_NAMES], "cancelled": cancelled[:MAX_NAMES], "total": total if isinstance(total, int) and total >= n else n}


def op_commit_ci(req):
    """CI state of the commit `sha` (GitHub check runs). glab and template hosts answer `{state: "unsupported"}`."""
    args, cfg, pr_host = _setup(req, ("sha", "repo", "host"))
    sha = args.get("sha")
    if not isinstance(sha, str) or not SHA_RE.fullmatch(sha):
        raise _bad("sha must be a commit sha")
    repo, hostname = arg_repo(args), arg_host(args)
    root = workspace_root(req.get("cwd"))
    host = None if isinstance(pr_host, dict) else resolve_host(pr_host, "status", root)
    if host is None or host.kind != "gh":
        return {"action": "commit_ci", "state": "unsupported", "sha": sha.lower(), "failed": [], "cancelled": [], "total": 0}
    hostname = fallback_host(cfg, host, repo, hostname)
    api_host = hostname if repo or hostname else derived_api_host(cfg, host, root)
    host.name_query(repo, api_host)
    path = "repos/%s/commits/%s/check-runs" % (repo, sha) if repo else "repos/{owner}/{repo}/commits/%s/check-runs" % sha
    extra = ["--hostname", api_host] if api_host else []
    code, out, err = run_host([host.program, "api", "--method", "GET"] + extra + [path, "-f", "per_page=100"], root)
    d = host_json(host, code, out, err, "commit_ci")
    runs = d.get("check_runs") if isinstance(d, dict) else None
    if not isinstance(runs, list):
        raise ActionError("pr_host_failed", "%s: printed no check_runs list" % host.label)
    res = classify_check_runs(runs, d.get("total_count"))
    res.update({"action": "commit_ci", "sha": sha.lower()})
    return res


OPS = {"pr_create": op_pr_create, "pr_status": op_pr_status, "pr_checks": op_pr_checks, "pr_comments": op_pr_comments,
       "pr_repo": op_pr_repo, "pr_find": op_pr_find, "pr_batch": op_pr_batch, "pr_draft": op_pr_draft, "pr_rerun": op_pr_rerun, "pr_label": op_pr_label, "pr_body": op_pr_body, "pr_attach": op_pr_attach, "commit_ci": op_commit_ci}
