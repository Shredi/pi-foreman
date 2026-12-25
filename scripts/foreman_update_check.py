#!/usr/bin/env python3
"""Report newer versions of the pinned packages (stdlib, 3.13+). Changes nothing.

    python scripts/foreman_update_check.py [--lock FILE] [--json]

Reads packages.lock.json, asks the npm registry (10 s timeout) for each package and prints the
pinned version, the latest version, up to five newer versions with publish dates and the release
notes URL of the latest. Offline or an HTTP error gives one line per package and exit 0; exit 2
only when the lock is unreadable. A pin to a commit of a GitHub fork asks the GitHub API instead: how
many commits and which stable releases of the fork's parent repository the pin lacks. Packages that are not pinned in the lock (the Claude bridge) are
listed as "not pinned" with their latest version.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REGISTRY = "https://registry.npmjs.org/"
GITHUB_API = "https://api.github.com"
TIMEOUT = 10
SOURCE_BUDGET = 20  # seconds for all GitHub calls of one run: Pi stops this script after 60 s and it prints only at the end
FOOTER = "Nothing was changed. To update, update the package (pi update git:github.com/Shredi/pi-foreman) and run foreman setup. A pinned install (@<tag>) is not moved by pi update: move the pin by hand (pi remove and pi install with the new tag)."

# Packages the harness works with but does not pin in the lock.
UNPINNED = [
    {"name": "pi-claude-bridge", "notes": "https://github.com/elidickinson/pi-claude-bridge/tree/v{version}"},
]


def vkey(v):
    return [int(x) if x.isdigit() else 0 for x in re.split(r"[.\-+]", v.split("-", 1)[0])] + [1 if "-" not in v else 0]


def is_stable(v):
    return re.fullmatch(r"\d+\.\d+\.\d+", v) is not None


def fetch(name):
    url = REGISTRY + urllib.parse.quote(name, safe="@").replace("/", "%2F")  # scoped: @scope%2Fname
    req = urllib.request.Request(url, headers={"Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:  # noqa: S310 (fixed https registry)
        return json.loads(resp.read().decode("utf-8"))


# The source of a fork pin; the same rules as extensions/core-adapter/forksource.ts.
ADDRESS = re.compile(r"(?:github:|git\+https://github\.com/|git\+ssh://git@github\.com/)([^/]+/[^/]+?)(?:\.git)?")
REPO = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,99}/(?!\.\.?\Z)[A-Za-z0-9._-]{1,100}")
REF = re.compile(r"[A-Za-z0-9_.+@#=,][A-Za-z0-9_./+@#=,-]{0,199}")
LISTED = 30
COMPARED = 5


class NotChecked(Exception):
    """A source question without an answer; the text is the reason."""


def fetch_github(path, timeout):
    """(status, x-ratelimit-remaining, body); the body is None without a 200 and when it is not UTF-8."""
    end = time.monotonic() + timeout
    req = urllib.request.Request(GITHUB_API + path, headers={"Accept": "application/vnd.github+json"})
    try:
        resp = urllib.request.urlopen(req, timeout=timeout)  # noqa: S310 (fixed https address)
    except urllib.error.HTTPError as exc:
        with exc:
            return exc.code, exc.headers.get("x-ratelimit-remaining"), None
    with resp:
        remaining = resp.headers.get("x-ratelimit-remaining")
        if resp.status != 200:
            return resp.status, remaining, None
        body = b""
        while chunk := resp.read1(65536):  # the socket timeout counts per read, so the whole is checked here
            body += chunk
            if time.monotonic() > end:
                raise TimeoutError
        if resp.length:
            raise ConnectionError("incomplete answer")
    try:
        return 200, remaining, body.decode("utf-8")
    except UnicodeDecodeError:
        return 200, remaining, None


def source_budget(clock=time.monotonic):
    return {"left": SOURCE_BUDGET, "clock": clock}


def _no_constant(_name):
    raise ValueError("no JSON")


def _ask(path, get, budget):
    if budget["left"] <= 0:
        raise NotChecked("no answer")
    started = budget["clock"]()
    try:
        status, remaining, body = get(path, min(TIMEOUT, budget["left"]))
    except Exception:  # every transport error, without its name
        raise NotChecked("no answer") from None
    finally:
        budget["left"] -= budget["clock"]() - started
    if status == 429 or (status == 403 and remaining == "0"):
        raise NotChecked("rate limited")
    if status != 200:
        raise NotChecked("HTTP %d" % status)
    try:
        if body is not None:
            return json.loads(body, parse_constant=_no_constant)
    except (ValueError, RecursionError):
        pass
    raise NotChecked("unexpected answer")


def _is_repo(v):
    return isinstance(v, str) and REPO.fullmatch(v) is not None


def _is_ref(v):
    return isinstance(v, str) and REF.fullmatch(v) is not None and ".." not in v and all(part not in ("", ".") for part in v.split("/"))


def _range(commit, repo, ref):
    return "%s...%s:%s" % (commit, repo.replace("/", ":"), urllib.parse.quote(ref, safe=""))


def _ahead_by(fork, commit, repo, ref, get, budget):
    """The number of commits of repo's ref that the fork's commit lacks."""
    # page 2 leaves the file patches out
    doc = _ask("/repos/%s/compare/%s?per_page=1&page=2" % (fork, _range(commit, repo, ref)), get, budget)
    n = doc.get("ahead_by") if isinstance(doc, dict) else None
    if isinstance(n, bool) or not isinstance(n, (int, float)) or not 0 <= n < 2 ** 53 or n != int(n):
        raise NotChecked("unexpected answer")
    return int(n)


def _missing_releases(fork, commit, repo, get, budget):
    listed = _ask("/repos/%s/releases?per_page=%d" % (repo, LISTED), get, budget)
    if not isinstance(listed, list) or not all(isinstance(e, dict) and isinstance(e.get("draft"), bool) and isinstance(e.get("prerelease"), bool) for e in listed):
        raise NotChecked("unexpected answer")
    listed = listed[:LISTED]
    stable = [e for e in listed if not e["draft"] and not e["prerelease"]]
    newest = stable[:COMPARED]
    if not all(_is_ref(e.get("tag_name")) for e in newest):
        raise NotChecked("unexpected answer")
    releases = []
    for e in newest:
        tag, at = e["tag_name"], e.get("published_at")
        if _ahead_by(fork, commit, repo, tag, get, budget) == 0:
            break
        day = re.match(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", at) if isinstance(at, str) else None
        releases.append({"version": tag, "published": day and day.group(), "url": "https://github.com/%s/releases/tag/%s" % (repo, urllib.parse.quote(tag, safe=""))})
    return {"releases": releases, "releasesListed": len(listed), "stableListed": len(stable)}


def ask_source(pin, get, budget):
    """What the fork's parent repository has that the pinned commit lacks."""
    address, _, commit = pin.partition("#")
    m = ADDRESS.fullmatch(address)
    fork = m.group(1) if m and _is_repo(m.group(1)) else None
    commit = commit if re.fullmatch(r"[0-9a-f]{7,40}", commit) else None
    out = {"fork": fork, "commit": commit, "repo": None, "branch": None, "newCommits": None, "releases": [],
           "releasesListed": None, "stableListed": None, "url": None, "error": None, "releasesError": None}
    try:
        if not fork:
            raise NotChecked("not a GitHub address")
        if not commit:
            raise NotChecked("the pin names no commit")
        doc = _ask("/repos/" + fork, get, budget)
        if not isinstance(doc, dict) or not isinstance(doc.get("fork"), bool):
            raise NotChecked("unexpected answer")
        if not doc["fork"]:
            raise NotChecked("not a fork on GitHub")
        parent = doc.get("parent")
        if not isinstance(parent, dict) or not _is_repo(parent.get("full_name")) or not _is_ref(parent.get("default_branch")):
            raise NotChecked("unexpected answer")
        repo, branch = out["repo"], out["branch"] = parent["full_name"], parent["default_branch"]
        out["newCommits"] = _ahead_by(fork, commit, repo, branch, get, budget)
        out["url"] = "https://github.com/%s/compare/%s" % (fork, _range(commit, repo, branch))
    except NotChecked as exc:
        out["error"] = str(exc)
        return out
    try:
        out.update(_missing_releases(fork, commit, repo, get, budget))
    except NotChecked as exc:
        out["releasesError"] = str(exc)
    return out


def _count(n, word):
    return "%d new %s%s" % (n, word, "" if n == 1 else "s")


def commits_text(s):
    return "%s on %s" % (_count(s["newCommits"], "commit") if s["newCommits"] else "no new commits", s["branch"])


def releases_text(s):
    if s["releasesError"]:
        return "releases not checked (%s)" % s["releasesError"]
    n = len(s["releases"])
    if n:
        more = n == COMPARED and (s["stableListed"] > COMPARED or s["releasesListed"] == LISTED)
        return "%s%s: %s" % ("at least " if more else "", _count(n, "release"), ", ".join("%s (%s)" % (r["version"], r["published"] or "?") for r in s["releases"]))
    if s["releasesListed"] == 0:
        return "the source has no GitHub releases"
    return "no stable GitHub release among the newest %d" % LISTED if s["stableListed"] == 0 else "no new GitHub release"


def source_lines(name, s):
    if s["repo"]:
        lines = ["%s: fork pin %s of %s, source %s" % (name, s["commit"][:8], s["fork"], s["repo"])]
    elif s["fork"] and s["commit"]:
        lines = ["%s: git pin %s of %s" % (name, s["commit"][:8], s["fork"])]
    else:
        lines = ["%s: git pin" % name]
    if s["error"]:
        return lines + ["  source not checked (%s)" % s["error"]]
    lines += ["  " + commits_text(s) + (": " + s["url"] if s["newCommits"] else ""), "  " + releases_text(s)]
    return lines + ["  to take them, see docs/install.md"] if s["newCommits"] or s["releases"] else lines


def check(entry, fetcher=fetch, source_fetcher=fetch_github, budget=None):
    name, pinned, tmpl = entry["name"], entry.get("version"), entry.get("notes")
    row = {"name": name, "pinned": pinned, "latest": None, "newer": [], "notes": None, "error": None}
    if isinstance(pinned, str) and pinned.startswith(("github:", "git+https://", "git+ssh://")):
        row["fork"] = True  # a git pin is not on the registry's version line: GitHub is asked instead
        row["source"] = ask_source(pinned, source_fetcher, budget or source_budget())
        return row
    try:
        doc = fetcher(name)
    except Exception as exc:  # offline, DNS, HTTP error, bad JSON: one line, exit 0
        code = getattr(exc, "code", None)
        row["error"] = "HTTP %s" % code if code else "registry unreachable (%s)" % type(exc).__name__
        return row
    tags = doc.get("dist-tags") if isinstance(doc, dict) else None
    latest = tags.get("latest") if isinstance(tags, dict) else None
    if not isinstance(latest, str):
        row["error"] = "no latest version in the registry answer"
        return row
    row["latest"] = latest
    times = doc.get("time") if isinstance(doc.get("time"), dict) else {}
    versions = doc.get("versions") if isinstance(doc.get("versions"), dict) else {}
    if pinned:
        newer = [v for v in (versions or times) if is_stable(v) and vkey(v) > vkey(pinned)]
        newer.sort(key=vkey)
        row["newer"] = [{"version": v, "published": str(times.get(v, ""))[:10] or None} for v in newer]
    if tmpl:
        row["notes"] = tmpl.replace("{version}", latest)
    return row


def entries(lock):
    out = []
    pi = lock.get("pi")
    if isinstance(pi, dict) and pi.get("name"):
        out.append(pi)
    out += [p for p in lock.get("packages") or [] if isinstance(p, dict) and p.get("mode") != "local" and p.get("name")]
    return out


def harness_id(root=ROOT):
    """{version, commit} of the package at root (None where unreadable); the twin of extensions/core-adapter/harnessid.mjs."""
    version = commit = None
    try:
        v = json.loads((Path(root) / "package.json").read_text(encoding="utf-8")).get("version")
        version = v if isinstance(v, str) and v else None
    except (OSError, ValueError, AttributeError):
        pass
    try:
        r = subprocess.run(["git", "-C", str(root), "rev-parse", "HEAD"], capture_output=True, text=True, timeout=3)
        c = r.stdout.strip() if r.returncode == 0 else ""
        commit = c if re.fullmatch(r"[0-9a-f]{7,64}", c) else None
    except (OSError, subprocess.SubprocessError):
        pass
    return {"version": version, "commit": commit}


def _pid_alive(pid):
    """True when `pid` is a running process. Never signals it: os.kill(pid, 0) is CTRL_C_EVENT on Windows."""
    if pid <= 0:
        return False
    if os.name == "nt":
        import ctypes
        k32 = ctypes.windll.kernel32
        h = k32.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
        if not h:
            return k32.GetLastError() != 87  # only ERROR_INVALID_PARAMETER means no such pid; access denied is alive
        try:
            return k32.WaitForSingleObject(h, 0) == 258  # WAIT_TIMEOUT: still running
        finally:
            k32.CloseHandle(h)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except (PermissionError, OverflowError, ValueError):
        return True
    except OSError:
        return False
    return True


def _agent_dir_flag(agent_dir):
    """` --agent-dir '<dir>'` when the dir is not the default <home>/.pi/agent (same rule as extensions/core-adapter/harnessid.mjs)."""
    if not agent_dir or os.path.abspath(str(agent_dir)) == os.path.abspath(os.path.join(os.path.expanduser("~"), ".pi", "agent")):
        return ""
    return " --agent-dir '%s'" % re.sub(r"[\x00-\x1f\x7f]+", " ", str(agent_dir)).replace("'", "'\\''")


def older_sessions(agent_dir, current, now=None, alive=_pid_alive, me=None):
    """Running sessions (fresh heartbeat, live pid) whose live-file `harness` stamp differs from current or is missing:
    [{sessionId, label, cwd, pid, restart}]. The twin of olderSessions in harnessid.mjs."""
    now = time.time() if now is None else now
    me = os.getpid() if me is None else me
    out = []
    live = Path(agent_dir) / "pi-foreman" / "state" / "live"
    try:
        names = sorted(n for n in os.listdir(live) if n.endswith(".json"))
    except OSError:
        return out
    from datetime import datetime
    for n in names:
        try:
            f = json.loads((live / n).read_text(encoding="utf-8"))
            beat = datetime.fromisoformat(str(f["heartbeatAt"]).replace("Z", "+00:00")).timestamp()
        except (OSError, ValueError, KeyError, TypeError):
            continue
        if not isinstance(f, dict) or not isinstance(f.get("sessionId"), str) or not isinstance(f.get("pid"), int) or f["pid"] == me:
            continue
        if now - beat > 90 or f.get("state") == "done" or not alive(f["pid"]):
            continue
        h = f.get("harness")
        if isinstance(h, dict) and h.get("version") == current["version"] and h.get("commit") == current["commit"]:
            continue
        label = f.get("label") if isinstance(f.get("label"), str) else None
        cwd = f.get("cwd") if isinstance(f.get("cwd"), str) else ""
        if label and isinstance(f.get("parentIntercom"), str):
            restart = "foreman session restart %s" % label
        else:
            restart = "quit it (/quit), then in %s: pi --session %s%s" % (cwd, f["sessionId"], _agent_dir_flag(agent_dir))
        out.append({"sessionId": f["sessionId"], "label": label, "cwd": cwd, "pid": f["pid"], "restart": restart})
    return out


def older_lines(sessions):
    if not sessions:
        return []
    k = len(sessions)
    return ["%d running session%s still run%s older pi-foreman code (an update does not reach a running session); restart %s:" % (k, "" if k == 1 else "s", "s" if k == 1 else "", "it" if k == 1 else "each")] + ["  %s: %s" % (s["label"] or s["sessionId"], s["restart"]) for s in sessions]


def render(rows):
    lines = []
    for r in rows:
        if r.get("fork"):
            lines += source_lines(r["name"], r["source"])
            continue
        if r["error"]:
            lines.append("%s: could not check (%s)" % (r["name"], r["error"]))
            continue
        lines.append("%s: %s, latest %s" % (r["name"], "pinned " + r["pinned"] if r["pinned"] else "not pinned", r["latest"]))
        n = r["newer"]
        if n:
            shown = ", ".join("%s (%s)" % (x["version"], x["published"] or "?") for x in n[-5:])
            lines.append("  %d newer: %s%s" % (len(n), "... " if len(n) > 5 else "", shown))
        elif r["pinned"]:
            lines.append("  up to date")
        if r["notes"]:
            lines.append("  notes: " + r["notes"])
    lines.append(FOOTER)
    return "\n".join(lines)


def main(argv=None, fetcher=fetch, source_fetcher=fetch_github, clock=time.monotonic):
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("--lock", default=str(ROOT / "packages.lock.json"))
    p.add_argument("--json", action="store_true")
    args = p.parse_args(argv)
    try:
        lock = json.loads(Path(args.lock).read_text(encoding="utf-8"))
        if not isinstance(lock, dict):
            raise ValueError("not an object")
    except (OSError, ValueError) as exc:
        print("cannot read %s: %s" % (args.lock, getattr(exc, "strerror", None) or exc), file=sys.stderr)
        return 2
    pinned = entries(lock)
    names = {e.get("name") for e in pinned}
    budget = source_budget(clock)
    rows = [check(e, fetcher, source_fetcher, budget) for e in pinned + [e for e in UNPINNED if e["name"] not in names]]
    agent = os.environ.get("PI_CODING_AGENT_DIR") or str(Path.home() / ".pi" / "agent")
    older = older_sessions(agent, harness_id())
    if args.json:
        print(json.dumps({"packages": rows, "note": FOOTER, "olderSessions": older}, indent=2))
    else:
        print(render(rows))
        for line in older_lines(older):
            print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
