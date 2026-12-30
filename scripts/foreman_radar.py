#!/usr/bin/env python3
"""Radar: a tree of the running pi-foreman sessions and their subagent runs (stdlib, 3.13+).

    python scripts/foreman_radar.py [--once] [--agent-dir D] [--interval SECONDS] [--since HOURS] [--done-ttl MINUTES] [--no-color]

Shows top sessions, the sessions they opened and every session's subagent runs, with state, last-event
age and the tokens and cost of each subtree. Display only, no control actions; works without Herdr.
Sources (all under <agent dir>/pi-foreman/, all optional, missing or corrupt files are skipped):
  state/live/<sessionId>.json   presence file written by the extension (see docs/sessions.md)
  state/sessions.json           registry of sessions opened with `foreman session open`
  handoffs/*/{parent,child}     handoff dirs
  state/usage/<sessionId>.jsonl usage lines; state/trace-<sessionId>.jsonl mtime = extra last-event signal
  state/radar-usage-v1.json     derived usage totals and offsets; safe to delete. Saved at the end of a pass
                              if at least 256 KiB were parsed, or between files every 32 MiB during a long pass.

No curses (absent on Windows): the screen is redrawn with ANSI codes every --interval seconds.
`q` or Ctrl-C quits, r refreshes, c toggles cost, up/down select, enter shows the session path. Without a TTY on stdout, or with --once, one plain snapshot is printed.
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import unicodedata
from functools import lru_cache, partial
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from foreman_session import MACHINE_RE, agent_dir, session_config, usable_argv, entry_gone, hc_terminal_addresses, process_alive, restart_refusal, number_of

LOST_AFTER = 90.0
STALE_AFTER = 900.0
DONE_TTL_MINUTES = 30.0
NOTE_KEEP_SECONDS = 14 * 86400.0  # a live record named by a pane note outlives the TTL this long (the note sweep uses the same bound)
RECENT_RUN_SECONDS = 8
STARTING_WINDOW = 120.0
REMOTE_STALE_S = 180  # a remote child the parent has not heard from this long is drawn stale
SYMBOLS_PATH = Path(__file__).resolve().parent.parent / "config" / "symbols.json"
SYM_ORDER = ("working", "waiting", "asking", "blocked", "done", "lost")
SYM_COLORS = {"working": "32", "waiting": "90", "asking": "33", "blocked": "33", "done": "90", "lost": "31"}
PRESENCE_KEYS = ("waiting-owner", "waiting-external", "idle", "needs-you")  # R11 P4 state icons; header counts stay on SYM_ORDER
FALLBACK_SYMBOLS = {"working": "⏳", "waiting": "⏸", "asking": "?", "blocked": "✋", "done": "✓", "lost": "✗",
                    "waiting-owner": "✋", "waiting-external": "↻", "idle": "⏸", "needs-you": "❓"}
SYMBOL_SETS = ("unicode", "emoji", "nerd", "ascii")
# Activity glyphs of the sidebar rows (agent run, task, wait, ask, finished run); the spinner is a list of frames.
FALLBACK_ACTIVITY = {"review": "◎", "agent": "◆", "task": "⚙", "wait": "◷", "ask": "?", "recent": "✓"}
FALLBACK_SPINNER = ("⣾", "⣽", "⣻", "⢿", "⡿", "⣟", "⣯", "⣷")
COLORS = {"working": "32", "blocked": "33", "starting": "36", "idle": "90", "lost": "31"}
ACTIVE = ("working", "blocked", "starting")


def leaf(path):
    """Last component of a path written on any platform (both separators)."""
    return re.split(r"[\\/]+", str(path or "").rstrip("\\/"))[-1]


def base_name(path, platform=None):
    """Display name of a directory; never the full path (so no home dir in output)."""
    import ntpath
    import posixpath
    mod = ntpath if (platform or sys.platform) == "win32" else posixpath
    return mod.basename(str(path).rstrip("\\/")) or str(path)


def parse_ts(value):
    if not isinstance(value, str) or not value:
        return None
    s = value.strip()
    if s.endswith(("Z", "z")):
        s = s[:-1] + "+00:00"
    try:
        return datetime.datetime.fromisoformat(s).timestamp()  # naive = local time
    except ValueError:
        return None


SAFE_URL = re.compile(r"https://[A-Za-z0-9][A-Za-z0-9\-._~:/?#\[\]@!$()*+,;=%]*\Z")


def safe_https_url(value):
    """An https URL of URL characters only (no whitespace, control characters or " ' < > ^ | & backslash)."""
    return isinstance(value, str) and len(value) <= 2048 and SAFE_URL.match(value) is not None


def num(value):
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else 0


def read_json(path):
    try:
        return json.loads(Path(path).read_text("utf-8"))
    except (OSError, ValueError):
        return None


def read_line(path):
    try:
        return Path(path).read_text("utf-8").strip().splitlines()[0].strip()
    except (OSError, IndexError, ValueError):
        return ""


def mtime(path):
    try:
        return Path(path).stat().st_mtime
    except OSError:
        return None


def newest_mtime(path):
    """The newest mtime of a directory and the files directly in it (None when the directory cannot be read)."""
    newest = mtime(path)
    try:
        for f in os.scandir(path):
            m = mtime(f.path)
            if m is not None and (newest is None or m > newest):
                newest = m
    except OSError:
        pass
    return newest


# Bump the version in the file name when the meaning of a total changes.
USAGE_STORE_NAME = "radar-usage-v1.json"
USAGE_SAVE_BYTES = 256 * 1024
USAGE_CHECKPOINT_BYTES = 32 * 1024 * 1024
USAGE_TAIL_BYTES = 256


class UsageCache:
    """Skip unchanged files by inode, size and mtime; check the tail at the offset before resuming.
    The optional state/radar-usage-v1.json store is derived and can be deleted. The final save requires 256 KiB
    parsed since loading or saving; checkpoints run between files every 32 MiB. Totals are [in, out, cost, uncached]:
    in counts fresh input + cache reads + cache writes, uncached only fresh input + cache writes."""

    def __init__(self, files=None, store=None):
        self.files = files if isinstance(files, dict) else {}
        self.store = Path(store) if store is not None else None
        self.parsed_bytes = 0
        if self.store is not None:
            try:
                checksum, payload = self.store.read_bytes().splitlines()
                if checksum == hashlib.sha256(payload).hexdigest().encode("ascii"):
                    entries = json.loads(payload.decode("utf-8"))
                    if isinstance(entries, dict) and all(self._valid_entry(st) for st in entries.values()):
                        self.files = entries
            except Exception:  # noqa: BLE001 - a broken store is just a cold cache
                pass

    @staticmethod
    def _valid_entry(st):
        def totals(value):
            return (isinstance(value, list) and len(value) == 4
                    and all(type(n) in (int, float) for n in value))

        return (isinstance(st, dict) and all(type(st.get(k)) is int for k in ("offset", "size", "ino", "mtime"))
                and 0 <= st["offset"] <= st["size"] and st["ino"] >= 0
                and isinstance(st.get("tail"), str) and re.fullmatch(r"[0-9a-f]{64}", st["tail"]) is not None
                and totals(st.get("tot")) and isinstance(st.get("runs"), dict)
                and all(totals(t) for t in st["runs"].values()))

    def save(self, visited=None):
        if self.store is None or self.parsed_bytes < USAGE_SAVE_BYTES:
            return
        try:
            import foreman_config
            entries = self.files if visited is None else {k: v for k, v in self.files.items() if k in visited}
            payload = json.dumps(entries, separators=(",", ":"))
            checksum = hashlib.sha256(payload.encode("utf-8")).hexdigest()
            foreman_config.write_text_atomic(self.store, checksum + "\n" + payload + "\n")
            self.files = entries
            self.parsed_bytes = 0
        except Exception:  # noqa: BLE001 - a failed store write must not stop the radar
            pass

    def read(self, path):
        path = Path(path)
        key = path.name if self.store is not None else str(path)
        old = self.files.get(key)
        try:
            info = path.stat()
        except OSError:
            self.files.pop(key, None)
            return None
        if old is not None and (info.st_ino, info.st_size, info.st_mtime_ns) == (old["ino"], old["size"], old["mtime"]):
            return old
        offset, prefix = 0, b""
        try:
            with open(path, "rb") as f:
                info = os.fstat(f.fileno())
                size, ino, mtime_ns = info.st_size, info.st_ino, info.st_mtime_ns
                if old is not None and ino == old["ino"] and size >= old["offset"]:
                    offset = old["offset"]
                    length = min(offset, USAGE_TAIL_BYTES)
                    f.seek(offset - length)
                    prefix = f.read(length)
                    if len(prefix) != length:
                        return old
                    if hashlib.sha256(prefix).hexdigest() != old["tail"]:
                        offset, prefix = 0, b""
                        f.seek(0)
                chunk = f.read(size - offset)
        except OSError:
            return old
        if len(chunk) != size - offset:
            return old

        total, runs = (old["tot"][:], {k: v[:] for k, v in old["runs"].items()}) if offset else ([0, 0, 0.0, 0], {})
        end = chunk.rfind(b"\n") + 1
        for raw in chunk[:end].splitlines():
            try:
                row = json.loads(raw.decode("utf-8", "replace"))
            except ValueError:
                continue
            if not isinstance(row, dict) or row.get("kind") == "tool-usage":
                continue  # a tool-usage line is no model call (source of truth: foreman_retro.is_cost_line)
            cost = row.get("cost")
            cost = num(cost.get("total")) if isinstance(cost, dict) else 0
            tin = num(row.get("input")) + num(row.get("cacheRead")) + num(row.get("cacheWrite"))
            tout = num(row.get("output"))
            unc = num(row.get("input")) + num(row.get("cacheWrite"))
            for tot in (total, runs.setdefault(str(row.get("launchId")), [0, 0, 0.0, 0])):
                tot[0] += tin
                tot[1] += tout
                tot[2] += cost
                tot[3] += unc
        tail = (prefix + chunk[max(0, end - USAGE_TAIL_BYTES):end])[-USAGE_TAIL_BYTES:]
        st = {"offset": offset + end, "tot": total, "runs": runs, "ino": ino, "size": size, "mtime": mtime_ns,
              "tail": hashlib.sha256(tail).hexdigest()}
        self.files[key] = st
        self.parsed_bytes += end
        return st


def config_done_ttl(adir):
    """radar.doneTtlMinutes of the merged config (user/organisation layers); the default on any failure."""
    try:
        import foreman_config
        v = (foreman_config.load_config(agent_dir=str(adir))["config"].get("radar") or {}).get("doneTtlMinutes")
        if isinstance(v, (int, float)) and not isinstance(v, bool) and v >= 0:
            return float(v)
    except Exception:  # noqa: BLE001 - display tool: a broken config must not stop the radar
        pass
    return DONE_TTL_MINUTES


def config_recent_runs(adir):
    """radar.recentRunSeconds of the merged config; the default on any failure."""
    try:
        import foreman_config
        v = (foreman_config.load_config(agent_dir=str(adir))["config"].get("radar") or {}).get("recentRunSeconds")
        if isinstance(v, int) and not isinstance(v, bool) and v >= 0:
            return v
    except Exception:  # noqa: BLE001 - display tool: a broken config must not stop the radar
        pass
    return RECENT_RUN_SECONDS


def config_open_prs(adir):
    """True unless radar.openPrs.enabled is false in the merged config (on by default); False on any failure."""
    try:
        import foreman_config
        v = ((foreman_config.load_config(agent_dir=str(adir))["config"].get("radar") or {}).get("openPrs") or {}).get("enabled")
        return v is not False
    except Exception:  # noqa: BLE001 - display tool: a broken config must not stop the radar
        return False


def config_machines(adir):
    """{name: {"foremanArgv": argv}} of the usable `sessions.machines` entries (rules of foreman_session.machine_entry)."""
    machines = session_config(adir).get("machines")
    out = {}
    for name, entry in (machines.items() if isinstance(machines, dict) else []):
        if not (isinstance(name, str) and MACHINE_RE.match(name) and isinstance(entry, dict)):
            continue
        argv = entry.get("foremanArgv", ["foreman"])
        if usable_argv(argv):
            out[name] = {"foremanArgv": list(argv)}
    return out


WATCH_NAME_RE = re.compile(r"^[a-z0-9._-]{1,40}$")
WATCH_MAX_SOURCES = 10
WATCH_MAX_ITEMS = 50


def config_sidebar(adir):
    """One merged-config load for the radar's sidebar fields: (strip flag, number of watch sources, openPrs authors).
    The strip flag is True unless sidebar.strip.enabled is false; any failure gives (False, 0, [])."""
    try:
        import foreman_config
        cfg = foreman_config.load_config(agent_dir=str(adir))["config"]
        sidebar = cfg.get("sidebar") or {}
        strip = (sidebar.get("strip") or {}).get("enabled") is not False
        srcs = ((sidebar.get("watch") or {}).get("sources")) or {}
        n = 0
        if isinstance(srcs, dict):
            for name, v in sorted(srcs.items()):
                if n < WATCH_MAX_SOURCES and WATCH_NAME_RE.match(str(name)) and isinstance(v, dict) \
                        and isinstance(v.get("command"), str) and v["command"].strip():
                    n += 1
        authors = ((cfg.get("radar") or {}).get("openPrs") or {}).get("authors")
        authors = [a for a in authors if isinstance(a, str) and a.strip()] if isinstance(authors, list) else []
        return strip, n, authors
    except Exception:  # noqa: BLE001 - display tool: a broken config must not stop the radar
        return False, 0, []


def read_watch(adir):
    """The watch sources (state/watch.json, written by extensions/core-adapter/watch-cli.ts): {name: {lastRun, ok, error?, items}};
    {} when the file is missing or unusable. Display data only."""
    d = read_json(Path(adir) / "pi-foreman" / "state" / "watch.json")
    if not isinstance(d, dict) or d.get("v") != 1 or not isinstance(d.get("sources"), dict):
        return {}
    out = {}
    for name, s in d["sources"].items():
        if not WATCH_NAME_RE.match(str(name)) or not isinstance(s, dict) or not isinstance(s.get("items"), list) or not isinstance(s.get("ok"), bool):
            continue
        ent = {"ok": s["ok"], "items": [i for i in s["items"] if isinstance(i, dict)][:WATCH_MAX_ITEMS]}
        if isinstance(s.get("lastRun"), (int, float)) and not isinstance(s.get("lastRun"), bool):
            ent["lastRun"] = s["lastRun"]
        if isinstance(s.get("error"), str):
            ent["error"] = s["error"][:80]
        if s.get("kind") == "issues":
            ent["kind"] = "issues"
        out[name] = ent
    return out


# --- package updates: the reader rule of extensions/core-adapter/pkgupdates.ts (`currentUpdates`, `interruptedRuns`), kept equal by pkgupdates.radar.test.ts.
# Every field of the state file is checked again: it holds text from package servers.
UPDATES_READ_CAP = 256 * 1024
UPDATES_MAX_AGE_MS = 14 * 86400 * 1000
PKG_NAME_RE = re.compile(r"(?:@[a-z0-9~][a-z0-9._~-]*/)?[a-z0-9~][a-z0-9._~-]*", re.I | re.A)
REF_NAME_RE = re.compile(r"[\w.+@#=,][\w./+@#=,-]{0,199}", re.A)
TAG_NAME_RE = re.compile(r"[\w.+-]{1,64}", re.A)
COMMIT_RE = re.compile(r"[0-9a-f]{40}")
FEED_HOST_RE = re.compile(r"(?:[A-Za-z0-9][A-Za-z0-9.-]*|\[[0-9A-Fa-f:.]+\])(?::[0-9]+)?")
_NUM = r"(?:0|[1-9][0-9]*)"
_PRE = r"(?:%s|[0-9]*[A-Za-z-][0-9A-Za-z-]*)" % _NUM
SEMVER_RE = re.compile(r"(%s)\.(%s)\.(%s)(?:-(%s(?:\.%s)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?" % (_NUM, _NUM, _NUM, _PRE, _PRE))
UPDATE_DIR_RE = re.compile(r"([a-z0-9-]+-[0-9a-f]{6})-[0-9TZ]+")
UPDATE_PINS = ("none", "git-ref", "git-branch", "npm-exact", "npm-other")


def full(rx, value, cap=2048):
    return isinstance(value, str) and len(value) <= cap and rx.fullmatch(value) is not None


def semver_key(text):
    """A sort key by semver 2.0 precedence, or None for anything but a semver string of at most 64 characters."""
    m = SEMVER_RE.fullmatch(text) if isinstance(text, str) and len(text) <= 64 else None
    if not m:
        return None
    pre = tuple((0, int(i), "") if i.isdigit() else (1, 0, i) for i in m.group(4).split(".")) if m.group(4) else ()
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)), not pre, pre)


def is_feed_url(url):
    if not (isinstance(url, str) and re.fullmatch(r"[\x21-\x7e]{1,2048}", url)):
        return False
    if re.match(r"git@[A-Za-z0-9][A-Za-z0-9.-]*:[^:]", url):
        return "::" not in url
    m = re.match(r"(https|ssh)://([^/?#\\]+)[/?#]", url)
    if not m:
        return False
    user, at, host = m.group(2).rpartition("@")
    if at and (m.group(1) == "https" or not re.fullmatch(r"[A-Za-z0-9._][A-Za-z0-9._-]*", user)):
        return False
    return FEED_HOST_RE.fullmatch(host) is not None


def is_plain_source(source):
    if not (isinstance(source, str) and re.fullmatch(r"[\x20-\x7e]{1,2048}", source)):
        return False
    if source.startswith("npm:"):
        m = re.fullmatch(r"npm:\s*(@?[^@]+)(?:@(.+))?", source.strip())
        spec = (m.group(2) or "").strip() if m else ""
        return bool(m) and full(PKG_NAME_RE, m.group(1).strip(), 214) and re.fullmatch(r"(?!-)[\w .*+<>=~^|-]{0,128}", spec, re.A) is not None
    url = re.sub(r"^git:(?!//)\s*", "", source.strip())
    return is_feed_url(url if re.match(r"[a-z][a-z0-9+.-]*:|git@", url, re.I) else "https://" + url)


def read_capped_object(path, cap=UPDATES_READ_CAP):
    try:
        if cap is not None and os.stat(path).st_size > cap:
            return None
        doc = json.loads(Path(path).read_text("utf-8-sig", errors="replace"))
    except (OSError, ValueError, RecursionError):
        return None
    return doc if isinstance(doc, dict) else None


def update_row_ok(r):
    if not isinstance(r, dict):
        return False
    name, checked, version = r.get("name"), r.get("checkedAt"), lambda v: v == "" or semver_key(v) is not None
    if not (full(PKG_NAME_RE, name, 214) and is_plain_source(r.get("source")) and isinstance(r.get("installedPath"), str) and os.path.isabs(r["installedPath"])
            and version(r.get("installed")) and version(r.get("latest")) and (r.get("tag") == "" or full(TAG_NAME_RE, r.get("tag"))) and r.get("pin") in UPDATE_PINS
            and (r.get("feed") == "npm:" + name or is_feed_url(r.get("feed"))) and isinstance(checked, (int, float)) and not isinstance(checked, bool) and abs(checked) < 1e18):
        return False
    if "branch" not in r:
        return r["installed"] != ""
    return full(REF_NAME_RE, r["branch"]) and full(COMMIT_RE, r.get("headCommit")) and full(COMMIT_RE, r.get("localHead"))


def git_head(path, platform=sys.platform):
    git = "git"
    if platform == "win32":  # a bare name is searched in the current folder first: git.exe by its path from PATH
        from pr_ops import find_program
        git = find_program("git", path, {"PATH": os.environ.get("PATH"), "PATHEXT": ".EXE"}, platform)
        if not git:
            return None
    try:
        r = subprocess.run([git, "-C", path, "rev-parse", "HEAD"], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=5.0, stdin=subprocess.DEVNULL)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    return r.stdout.strip() if r.returncode == 0 else None


def waiting_update(row, sources, now):
    """The sidebar's fields of a stored row when its update still waits, else None. git is asked only for a branch that had new commits."""
    if now * 1000 - row["checkedAt"] > UPDATES_MAX_AGE_MS or row["source"] not in sources:
        return None
    manifest = read_capped_object(os.path.join(row["installedPath"], "package.json"))
    if not manifest or manifest.get("name") != row["name"]:
        return None
    version = manifest.get("version")
    installed = semver_key(version)
    if "branch" in row:
        if row["headCommit"] == row["localHead"] or git_head(row["installedPath"]) != row["localHead"]:
            return None
        return {"name": row["name"], "installed": version if installed else "", "latest": row["latest"], "branch": row["branch"]}
    latest = semver_key(row["latest"])
    return {"name": row["name"], "installed": version, "latest": row["latest"]} if installed and latest and installed < latest else None


def update_running(adir):
    """True while a running process holds the update lock (`<pid>-<milliseconds>`)."""
    pid = read_line(Path(adir) / "pi-foreman" / "updates" / ".lock").split("-")[0]
    return re.fullmatch(r"[0-9]{1,15}", pid) is not None and process_alive(int(pid))


def interrupted_updates(adir):
    """The update runs that stopped halfway, each with the line that undoes it. The caller has checked that no update runs."""
    base = os.path.join(adir, "pi-foreman", "updates")
    try:
        dirs = sorted(os.listdir(base))
    except OSError:
        return []
    out = []
    for d in dirs:
        m = UPDATE_DIR_RE.fullmatch(d)
        run = os.path.join(base, d, "run")
        try:
            if not m or Path(run, "phase").read_text("utf-8", errors="replace").strip() in ("done", "undone"):
                continue
        except OSError:
            continue  # a run without a phase has changed nothing yet
        slug = m.group(1)
        name = (read_capped_object(os.path.join(run, "old.json")) or {}).get("name")
        if not (full(PKG_NAME_RE, name, 214) and re.sub(r"[^a-z0-9-]", "-", name) + "-" + hashlib.sha256(name.encode("utf-8")).hexdigest()[:6] == slug):
            name = slug[:-7]
        script = os.path.join(run, "update-%s.sh" % slug)
        if os.name == "nt":
            script = script.replace("\\", "/")
        quoted = "'%s'" % script.replace("'", "'\\''") if re.search(r'["$`\\!]', script) else '"%s"' % script
        out.append({"name": name, "installed": "", "latest": "", "interrupted": True, "undoLine": "sh %s undo" % quoted})
    return out


def config_updates(adir):
    """The names of `updates.packages`; none when the config has an error, so a broken file cannot bring the default back."""
    try:
        import foreman_config
        r = foreman_config.load_config(agent_dir=str(adir))
        names = [] if r["errors"] or r["safetyFallback"] else (r["config"].get("updates") or {}).get("packages")
        return [n for n in names if full(PKG_NAME_RE, n, 214)] if isinstance(names, list) else []
    except Exception:  # noqa: BLE001 - display tool: a broken config must not stop the radar
        return []


def read_updates(adir, names, now):
    """(entries, blocked): the user's packages with an update and the runs that stopped halfway; blocked while one of these or a running update exists."""
    running = update_running(adir)
    entries = [] if running else interrupted_updates(adir)
    blocked = running or bool(entries)
    state = read_capped_object(Path(adir) / "pi-foreman" / "state" / "updates-state.json") if names else None
    rows = [r for r in state["packages"] if update_row_ok(r) and r["name"] in names] if state and isinstance(state.get("packages"), list) else []
    if rows:
        packages = (read_capped_object(Path(adir) / "settings.json", None) or {}).get("packages")
        sources = [p.get("source") if isinstance(p, dict) else p for p in packages] if isinstance(packages, list) else []
        entries += [u for u in (waiting_update(r, sources, now) for r in rows) if u]
    return entries, blocked


STRIP_SECONDS = 10


def read_strip(adir, now):
    """The status strip (state/strip.json, written by extensions/core-adapter/strip.ts) without its forecast samples,
    or {"stale": true} when the file is missing, unusable or older than 3 x its sampleSeconds."""
    d = read_json(Path(adir) / "pi-foreman" / "state" / "strip.json")
    if not isinstance(d, dict) or d.get("version") != 1:
        return {"stale": True}
    secs = d.get("sampleSeconds")
    secs = secs if isinstance(secs, (int, float)) and not isinstance(secs, bool) and secs >= 5 else STRIP_SECONDS
    try:
        at = datetime.datetime.strptime(str(d.get("at")), "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc).timestamp()
    except ValueError:
        return {"stale": True}
    if now - at > 3 * secs:
        return {"stale": True}
    return {k: v for k, v in d.items() if k != "samples"}


OPEN_PR_STATES = ("fail", "run", "ok", "none")
GATE_STATES = ("waiting", "running", "failed", "passed")


def _phase_fields(src):
    """The tracker's `tools.prPhases` result of a snap or search entry (gate state, gated, ruled), passed through as written: nothing is classified here."""
    out = {}
    g = src.get("gate")
    if isinstance(g, dict) and g.get("state") in GATE_STATES:
        out["gate"] = {"state": g["state"]}
        w = g.get("waiting")
        if isinstance(w, list) and w and all(isinstance(n, str) for n in w):
            out["gate"]["waiting"] = [n[:120] for n in w[:10]]
    for key in ("gated", "ruled"):
        if src.get(key) is True:
            out[key] = True
    return out

RADAR_HOST_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(?::\d{1,5})?$")  # pr_ops.py HOST_RE


def read_open_prs(adir):
    """(entries, fetched-at stamp) from state/open-prs.json, re-validated; None when the file is absent or unusable.
    The file is written by the extension (extensions/core-adapter/openprs.ts); this reads it and never uses the network."""
    d = read_json(Path(adir) / "pi-foreman" / "state" / "open-prs.json")
    if not isinstance(d, dict) or not isinstance(d.get("openPrs"), list):
        return None
    at = parse_ts(d.get("fetchedAt"))
    if at is None:
        return None
    out = []
    for p in d["openPrs"][:100]:
        if not isinstance(p, dict) or not safe_https_url(p.get("url")):
            continue
        num_ = p.get("number")
        repo, title, author = p.get("repo"), p.get("title"), p.get("author")
        if isinstance(num_, bool) or not isinstance(num_, int) or not all(isinstance(x, str) for x in (repo, title, author)) or not repo:
            continue
        checks = []
        for c in (p.get("checks") if isinstance(p.get("checks"), list) else [])[:20]:
            if isinstance(c, dict) and c.get("state") in OPEN_PR_STATES and isinstance(c.get("n"), str) and isinstance(c.get("label"), str):
                checks.append({"n": c["n"][:120], "state": c["state"], "label": c["label"][:20]})
                if c.get("phase") in (2, "ignore") and not isinstance(c.get("phase"), bool):
                    checks[-1]["phase"] = c["phase"]
        state = p.get("state") if p.get("state") in ("open", "draft") else "open"
        out.append({"repo": repo[:140], "number": num_, "title": title[:200], "url": p["url"], "state": state,
                    "author": author[:60], "checks": checks, **_phase_fields(p)})
        host = p.get("host")
        if isinstance(host, str) and RADAR_HOST_RE.match(host.lower()):
            out[-1]["host"] = host.lower()
        head, body, mergeable = p.get("headRefName"), p.get("bodyText"), p.get("mergeable")
        if isinstance(head, str) and head:
            out[-1]["headRefName"] = head[:255]
        base = p.get("baseRefName")
        if isinstance(base, str) and base:
            out[-1]["baseRefName"] = base[:255]
        head_repo = p.get("headRepo")
        if isinstance(head_repo, str) and head_repo:
            out[-1]["headRepo"] = head_repo[:140]
        if isinstance(body, str) and body:
            out[-1]["bodyText"] = body[:500]
        if mergeable in ("MERGEABLE", "CONFLICTING", "UNKNOWN"):
            out[-1]["mergeable"] = mergeable
        if p.get("hiddenRepo") is True:  # the PR tracker's mark (radar.openPrs.hideRepos); passed through, never computed here
            out[-1]["hiddenRepo"] = True
    return out, datetime.datetime.fromtimestamp(at, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


TRACKED_DISPLAY_FRESH_S = 15 * 60
TRACKED_BUCKET = {"failed": "fail", "pending": "run", "passed": "ok", "missing": "run"}
PR_URL_REPO = re.compile(r"https://[^/\s]+/([A-Za-z0-9_.\-]+/[A-Za-z0-9_.\-]+)/pull/\d+")


def _tracked_entries(adir):
    """Open PRs of `foreman prs poll` (state/tracked-prs-state.json) as (radar entry, okAt ms or None, time ms or None); [] while the file's `off` is true.
    The time is okAt when present, else the entry's `at` when it carries no `error` (an errored entry without okAt has no time).
    A `waiting` list (the required checks without a run of a waiting pass) is passed through, at most 10 names.
    Ended (merged/closed) entries are not open and are skipped. Reads files only."""
    d = read_json(Path(adir) / "pi-foreman" / "state" / "tracked-prs-state.json")
    if not isinstance(d, dict) or d.get("v") != 1 or d.get("off") is True or not isinstance(d.get("prs"), dict):
        return []
    out = []
    for skey, e in d["prs"].items():
        if not isinstance(e, dict) or "endedAt" in e:
            continue
        snap, meta, number = e.get("snap"), e.get("meta"), e.get("number")
        if not isinstance(snap, dict) or snap.get("state") != "open" or not isinstance(meta, dict):
            continue
        title, url = meta.get("title"), meta.get("url")
        if isinstance(number, bool) or not isinstance(number, int) or not isinstance(title, str) or not safe_https_url(url):
            continue
        m = PR_URL_REPO.match(url)
        repo = m.group(1) if m else e.get("repo")
        if not isinstance(repo, str) or not repo:
            continue
        checks = []
        for r in (snap.get("runs") if isinstance(snap.get("runs"), list) else [])[:20]:
            if isinstance(r, dict) and isinstance(r.get("name"), str):
                checks.append({"n": r["name"][:120], "state": TRACKED_BUCKET.get(r.get("bucket"), "run"), "label": r["name"][:20]})
                if r.get("phase") in (2, "ignore") and not isinstance(r.get("phase"), bool):
                    checks[-1]["phase"] = r["phase"]
        ent = {"repo": repo[:140], "number": number, "title": title[:200], "url": url,
               "state": "draft" if meta.get("draft") is True else "open", "author": "", "checks": checks}
        ent.update(_phase_fields(snap))
        if e.get("unsettled") is True:  # the poll holds a pass until the PR watch's settle rule is met: the display shows pending
            ent["unsettled"] = True
        waiting = e.get("waiting")
        if isinstance(waiting, list) and waiting and all(isinstance(n, str) for n in waiting):
            ent["waiting"] = [n[:120] for n in waiting[:10]]
        if isinstance(snap.get("updatedAt"), str) and snap["updatedAt"]:
            ent["updated"] = snap["updatedAt"][:40]
        mergeable = snap.get("mergeable")
        if isinstance(mergeable, str) and mergeable.upper() in ("MERGEABLE", "CONFLICTING", "UNKNOWN"):
            ent["mergeable"] = mergeable.upper()
        for key, dst in (("head", "head"), ("mergeState", "mergeState")):  # the host's head and merge state: the pill's inputs
            v = snap.get(key)
            if isinstance(v, str) and v:
                ent[dst] = v[:64]
        for src, key, dst in ((meta, "headRefName", "headRefName"), (meta, "headRepo", "headRepo"), (snap, "base", "baseRefName")):
            v = src.get(key)
            if isinstance(v, str) and v:
                ent[dst] = v[:255]
        body = meta.get("bodyText")  # the tracker's cleaned body (at most 500 characters); a search twin's bodyText still wins
        if isinstance(body, str) and body:
            ent["bodyText"] = body[:500]
        if e.get("hiddenRepo") is True:  # the PR tracker's mark (radar.openPrs.hideRepos)
            ent["hiddenRepo"] = True
        # the host is the store key's prefix (`<host>/o/r#n`); a key without one is github.com
        kparts = skey.split("#")[0].split("/") if isinstance(skey, str) else []
        if len(kparts) == 3 and RADAR_HOST_RE.match(kparts[0].lower()) and kparts[0].lower() != "github.com":
            ent["host"] = kparts[0].lower()
        def _num(v):
            return v if isinstance(v, (int, float)) and not isinstance(v, bool) else None
        ok = _num(e.get("okAt"))
        out.append((ent, ok, ok if ok is not None else (None if "error" in e else _num(e.get("at")))))
    return out


def _join_key(p):
    """The join key of a feed entry: host without the https default port `:443`, lowercased repo, number."""
    host = p.get("host", "github.com")
    if host.endswith(":443"):
        host = host[:-4]
    return (host, p["repo"].lower(), p["number"])


def tracked_meta(adir):
    """(trackedAt ISO stamp or None, tracked list size, tracker off) of the PR poll: `trackedAt` of state/tracked-prs-state.json (None when missing or 0) and the number of
    lines in state/tracked-prs.json. The sidebar marks the PR list stale from these; reads files only."""
    sdir = Path(adir) / "pi-foreman" / "state"
    st = read_json(sdir / "tracked-prs-state.json")
    t = st.get("trackedAt") if isinstance(st, dict) else None
    at = None
    if isinstance(t, (int, float)) and not isinstance(t, bool) and t > 0:
        try:
            at = datetime.datetime.fromtimestamp(t / 1000.0, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        except (OverflowError, OSError, ValueError):
            at = None
    lst = read_json(sdir / "tracked-prs.json")
    n = len([x for x in lst["prs"] if isinstance(x, dict)]) if isinstance(lst, dict) and isinstance(lst.get("prs"), list) else 0
    return at, n, isinstance(st, dict) and st.get("off") is True


def read_pr_feed(adir, now):
    """(entries, search fetched-at stamp or None, (trackedAt, trackedN, trackedOff)), or None when neither source has anything.
    All search entries are listed; a tracked entry replaces its search twin while display-fresh (okAt within 15 min) or when its time (okAt, else the
    state `at` of an entry without `error`) is not older than the search file's fetchedAt, keeping the twin's author and, when it has one, its bodyText
    (a tracked entry carries its own `bodyText` from the poll's meta; a non-empty twin body wins). A tracked entry without a twin is listed whatever its age, with `tracked: true`. Sorted by repo (case-insensitive), number."""
    search = read_open_prs(adir)
    tracked = _tracked_entries(adir)
    if search is None and not tracked:
        return None
    entries = list(search[0]) if search else []
    at = search[1] if search else None
    index = {_join_key(p): i for i, p in enumerate(entries)}
    fetched = parse_ts(at) if at else None
    for ent, ok, when in tracked:
        k = _join_key(ent)
        i = index.get(k)
        if i is None:
            ent["tracked"] = True
            index[k] = len(entries)
            entries.append(ent)
        elif (ok is not None and now - ok / 1000.0 <= TRACKED_DISPLAY_FRESH_S) or (when is not None and fetched is not None and when / 1000.0 >= fetched):
            twin = entries[i]
            ent["author"] = twin.get("author", "")
            if twin.get("bodyText"):
                ent["bodyText"] = twin["bodyText"]
            if "headRepo" not in ent and twin.get("headRepo"):
                ent["headRepo"] = twin["headRepo"]
            if twin.get("hiddenRepo"):  # both are tracker marks: hidden when either side is
                ent["hiddenRepo"] = True
            entries[i] = ent
    entries.sort(key=lambda p: (p["repo"].lower(), p["number"]))
    return entries, at, tracked_meta(adir)


def config_symbols(adir):
    """ui.symbols of the merged config: one of SYMBOL_SETS ("unicode" is the default, also for any unknown value or failure)."""
    try:
        import foreman_config
        v = (foreman_config.load_config(agent_dir=str(adir))["config"].get("ui") or {}).get("symbols")
        if v in SYMBOL_SETS:
            return v
    except Exception:  # noqa: BLE001 - display tool: a broken config must not stop the radar
        pass
    return "unicode"


def load_symbols(name="unicode"):
    """State-symbol table of one set from config/symbols.json; the built-in unicode set when unreadable."""
    d = read_json(SYMBOLS_PATH)
    table = d.get(name) if isinstance(d, dict) and isinstance(d.get(name), dict) else None
    if table is None:
        table = d.get("unicode") if isinstance(d, dict) and isinstance(d.get("unicode"), dict) else {}
    out = {k: table[k] if isinstance(table.get(k), str) else FALLBACK_SYMBOLS[k] for k in SYM_ORDER + PRESENCE_KEYS}
    out.update({k: table[k] if isinstance(table.get(k), str) else v for k, v in FALLBACK_ACTIVITY.items()})
    frames = table.get("spinner")
    out["spinner"] = list(frames) if isinstance(frames, list) and frames and all(isinstance(f, str) and f for f in frames) \
        else list(FALLBACK_SPINNER)
    return out


def sym_key(n):
    """Symbol key of a node (working, waiting, asking, blocked, done, lost)."""
    st = n["state"]
    if st == "stale":
        return "waiting"
    if n["glyph"] == "lost":
        return "lost"
    if st in ("working", "starting", "pending"):
        return "working"
    if st == "ask":
        return "asking"
    if st in ("done", "closed"):
        return "done"
    if st == "failed":
        return "lost"
    return "blocked" if st == "blocked" else "waiting"


def asks_you(n):
    """An open ask waits for the owner on this session: a remote child's pending ask from the registry, or a
    child run or session that asks (a forwarded permission prompt) and has not ended."""
    return bool(n.get("asks")) or any(c["state"] == "ask" and c.get("ended") is None for c in n["children"])


def icon_key(n):
    """Symbol key for a row: `needs-you` while an own dialog or ask, a remote child's pending ask or a forwarded child ask
    waits for the owner (it beats every other state but done and lost), else the presence state of a live session when
    its file has one, else sym_key."""
    key = sym_key(n)
    p = n.get("presence")
    if n["kind"] == "session" and n["glyph"] != "lost" and key not in ("done", "lost") and (p == "needs-you" or asks_you(n)):
        return "needs-you"
    if n["glyph"] != "lost" and key in ("waiting", "blocked", "working") and p in PRESENCE_KEYS + ("working",):
        return p
    return key


def cell_width(text):
    """Terminal cells of a string: wide and fullwidth characters count 2, combining marks 0."""
    w = 0
    prev = 0
    for ch in str(text):
        if ch == "\ufe0f":  # VS16 makes the character before it 2 cells
            w += 2 - prev if prev == 1 else 0
            prev = 2
            continue
        if unicodedata.combining(ch) or unicodedata.category(ch) in ("Mn", "Me", "Cf"):
            continue
        prev = 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1
        w += prev
    return w


def herdr_panes():
    """Pane ids of `herdr pane list`; None when Herdr cannot be asked (then nothing is provably gone)."""
    try:
        out = subprocess.run(["herdr", "pane", "list"], capture_output=True, text=True, timeout=3.0,
                             stdin=subprocess.DEVNULL, check=True).stdout
        panes = json.loads(out)["result"]["panes"]
        return {p["pane_id"] for p in panes if isinstance(p, dict) and isinstance(p.get("pane_id"), str)}
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        return None


def pid_dead(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    except (OSError, OverflowError, ValueError):
        return False
    return False


def provably_closed(d, panes):
    """A session's presence file may go only when its pid is dead AND its pane is gone from `herdr pane list`."""
    pid = d.get("pid")
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0 or not pid_dead(pid):
        return False
    listed = panes()
    if listed is None:
        return False
    pane = d.get("paneId")
    return not (isinstance(pane, str) and pane in listed)


def noted_sessions(adir):
    """Session ids that a pane note (state/panes/<terminal>.json) names: their live record is what a restart after a crash reads."""
    out = set()
    panes = Path(adir) / "pi-foreman" / "state" / "panes"
    try:
        names = os.listdir(panes)
    except OSError:
        return out
    for name in names:
        if not name.endswith(".json"):
            continue
        d = read_json(panes / name)
        if isinstance(d, dict) and isinstance(d.get("sessionId"), str):
            out.add(d["sessionId"])
    return out


def prune_done(path, d, now, ttl_min, closed=None, noted=None):
    """Delete one presence file whose state is done and whose last activity is older than the TTL; with `closed`
    (a predicate on the file's data) only when that also holds. A session id in `noted` (a pane note names it) is kept
    for NOTE_KEEP_SECONDS."""
    if d.get("state") != "done":
        return False
    return _prune_aged(path, d, now, ttl_min, closed, noted)


def prune_dead(path, d, now, ttl_min, closed=None, noted=None):
    """Delete the presence file of a closed session whose heartbeat went late (state not done) under the rule of
    prune_done; `closed` (a predicate on the file's data) is required."""
    hb = parse_ts(d.get("heartbeatAt"))
    if closed is None or d.get("state") == "done" or (hb is not None and now - hb <= LOST_AFTER):
        return False
    return _prune_aged(path, d, now, ttl_min, closed, noted)


def _prune_aged(path, d, now, ttl_min, closed, noted=None):
    times = [t for t in (parse_ts(d.get("heartbeatAt")), parse_ts(d.get("lastEventAt"))) if t is not None]
    last = max(times) if times else mtime(path)
    if last is None or now - last <= ttl_min * 60:
        return False
    if noted and d.get("sessionId") in noted and now - last <= NOTE_KEEP_SECONDS:
        return False
    if closed is not None and not closed(d):
        return False
    try:
        os.remove(path)
    except OSError:
        return False
    return True


RADAR_LISTING_TIMEOUT = 3.0


def mark_gone(reg, live, now, panes=None):
    """Flag `gone` on each local open/closing registry entry whose process and terminal are provably gone (a terminal
    listing that cannot be read, or that times out, leaves it present)."""
    cands = [e for e in reg if e.get("status") in ("open", "closing") and not e.get("machine")]
    if not cands:
        return reg
    hc = hc_terminal_addresses(RADAR_LISTING_TIMEOUT) if any(isinstance(e.get("hc"), dict) for e in cands) else None
    listed = (panes or herdr_panes)() if any(not isinstance(e.get("hc"), dict) and e.get("pane") for e in cands) else None
    return [dict(e, gone=True) if e in cands and entry_gone(e, live, now, hc, listed) else e for e in reg]


def load(adir, cache=None, now=None, done_ttl=None, only=None, closed=None):
    """Read every source into plain data. No clock, no printing; with now and done_ttl (minutes) it also deletes
    the presence files of sessions that finished longer ago than the TTL, and the dead file of a closed session (prune_dead).
    With `only` (a session id) usage and trace files are read only for that session's subtree."""
    base = Path(adir) / "pi-foreman"
    cache = cache if cache is not None else UsageCache()

    @lru_cache(maxsize=1)
    def panes():
        return herdr_panes()

    prune_closed = partial(closed, panes=panes) if closed is not None else None
    live, usage, trace = [], {}, {}
    try:
        names = sorted(os.listdir(base / "state" / "live"))
    except OSError:
        names = []
    reg = read_json(base / "state" / "sessions.json")
    reg = [s for s in (reg.get("sessions") if isinstance(reg, dict) else None) or [] if isinstance(s, dict)]
    closed_ids = set()
    noted = noted_sessions(adir) if now is not None and done_ttl is not None else None
    for s in reg:
        if s.get("status") != "closed":
            continue
        if isinstance(s.get("child"), str) and s["child"]:
            closed_ids.add(s["child"])
        if isinstance(s.get("handoff"), str) and s["handoff"]:
            closed_ids.add(leaf(s["handoff"]))
    for name in names:
        if not name.endswith(".json"):
            continue
        d = read_json(base / "state" / "live" / name)
        if not isinstance(d, dict):
            continue
        if now is not None and done_ttl is not None:
            path = base / "state" / "live" / name
            if prune_done(path, d, now, done_ttl, prune_closed, noted):
                continue
            iid, ho = d.get("intercomId"), d.get("handoff")
            matched = (isinstance(iid, str) and iid in closed_ids) or (isinstance(ho, str) and ho and leaf(ho) in closed_ids)
            if matched and prune_dead(path, d, now, done_ttl, prune_closed, noted):
                continue
        sid = d.get("sessionId") if isinstance(d.get("sessionId"), str) and d.get("sessionId") else name[:-5]
        d["sessionId"] = sid
        live.append(d)
    if closed is not None and now is not None:  # a real run, not a pure read: registry entries may be over
        reg = mark_gone(reg, live, now, panes)
    handoffs = {}
    try:
        dirs = sorted(os.listdir(base / "handoffs"))
    except OSError:
        dirs = []
    for dn in dirs:
        p = base / "handoffs" / dn
        if not p.is_dir():
            continue
        live_id = read_json(p / "live.json")  # R46: the child's own {intercomId, piSessionId}
        live_id = live_id if isinstance(live_id, dict) else {}
        handoffs[dn] = {"parent": read_line(p / "parent"), "child": read_line(p / "child"), "mtime": mtime(p), "activity": newest_mtime(p),
                        "path": str(p),
                        "piSessionId": live_id.get("piSessionId") if isinstance(live_id.get("piSessionId"), str) else None,
                        "has": [f for f in ("result.md", "plan.md", "brief.md") if (p / f).exists()]}
    for e in reg:  # the parent's last contact with a remote child's terminal (`remotewatch` writes it; none from an older parent)
        child = e.get("child")
        if e.get("machine") and isinstance(child, str) and child and "/" not in child and "\\" not in child and child != "..":
            c = read_json(base / "state" / "remote-contact" / (child + ".json"))
            at = parse_ts(c.get("contactAt")) if isinstance(c, dict) else None
            if at is not None:
                e["contactAt"] = at
    data = {"live": live, "registry": reg, "handoffs": handoffs, "usage": usage, "trace": trace}
    keep = None if only is None else subtree_sids(data, only)
    visited = set() if cache.store is not None and only is None else None
    checkpoint_at = 0
    for d in live:
        sid = d["sessionId"]
        if keep is not None and sid not in keep:
            continue
        if cache.store is not None and trace and cache.parsed_bytes - checkpoint_at >= USAGE_CHECKPOINT_BYTES:
            cache.save()  # another file remains; keep unvisited entries in this checkpoint
            checkpoint_at = cache.parsed_bytes  # even on a failed write, space out checkpoint attempts
        path = base / "state" / "usage" / (sid + ".jsonl")
        u = cache.read(path)
        if u:
            usage[sid] = u
        if visited is not None:
            visited.add(path.name)
        trace[sid] = mtime(base / "state" / ("trace-" + sid + ".jsonl"))
    cache.save(visited)
    return data


def find_sid(roots, sid):
    for n in roots:
        if n.get("sid") == sid:
            return n
        hit = find_sid([c for c in n["children"] if c["kind"] == "session"], sid)
        if hit is not None:
            return hit
    return None


def subtree_sids(data, sid):
    """Session ids of the subtree rooted at session `sid` (tree built without usage files)."""
    root = find_sid(build(dict(data, usage={}, trace={}), time.time()), sid)
    out = set()

    def visit(n):
        if n.get("sid"):
            out.add(n["sid"])
        for c in n["children"]:
            if c["kind"] == "session":
                visit(c)

    if root is not None:
        visit(root)
    return out


SHOW_DIR_MAX = 1024


def clean_show(x):
    """The live file's `show` pointer: only `dir`, `plan` and `note`, each type-checked. A `dir` over SHOW_DIR_MAX chars
    drops the whole field (a truncated path is a wrong path); a bad version number is omitted."""
    if not isinstance(x, dict):
        return None
    d = x.get("dir")
    if not isinstance(d, str) or not d or len(d) > SHOW_DIR_MAX:
        return None
    out = {"dir": d}
    for k in ("plan", "note"):
        v = x.get(k)
        if isinstance(v, int) and not isinstance(v, bool) and v >= 0:
            out[k] = v
    return out


def new_node(kind, key, name):
    # own/tot: [in, out, cost, uncached]; uncached None = unknown (no usage file with the cache split)
    return {"kind": kind, "key": key, "name": name, "glyph": "idle", "state": "", "last": None, "started": None,
            "own": [0, 0, 0.0, 0], "children": [], "tot": [0, 0, 0.0, 0], "parent": None, "path": "",
            "role": None, "rung": None, "model": None, "waits": [], "tasks": [], "pane": None, "hcTerminal": None, "pid": None, "cwd": None, "blockedSince": None, "pressure": None, "away": False, "owner": None,
            "sid": None, "ended": None, "unc_self": 0}


def live_glyph(d, now):
    state = d.get("state")
    hb = parse_ts(d.get("heartbeatAt"))
    if state != "done" and (hb is None or now - hb > LOST_AFTER):
        return "lost", "stale" if hb is None or now - hb > STALE_AFTER else "lost"
    if state == "blocked":
        return "blocked", "blocked"
    if state == "working":
        return "working", "working"
    if state == "waiting":  # a long wait is pending; Herdr's own status stays working
        return "working", "waiting"
    return "idle", "done" if state == "done" else "idle"


def reg_glyph(status, opened, now, has_result=False):
    young = opened is not None and now - opened < STARTING_WINDOW
    if status == "pending":
        return "starting", "pending"
    if status == "open":
        if has_result:  # no live file, but the child has reported: idle, not lost
            return "idle", "idle"
        return ("starting", "starting") if young else ("lost", "lost")
    if status == "failed":
        return "lost", "failed"
    return "idle", status if status in ("closing", "closed") else "idle"


REMOTE_LIVE = {"blocked": ("blocked", "blocked"), "working": ("working", "working"), "idle": ("idle", "idle"),
               "done": ("idle", "idle"), "lost": ("idle", "finished")}  # state "done" would hide the row in the mod


RESULT_IDLE = "result delivered, idle"


def remote_glyph(e, opened, now):
    """(glyph, state) of a registry entry on a remote machine: an open ask first, then the hc terminal state the parent's
    watcher stored in `remoteLive` (no freshness window: the watcher writes it on change), else the registry status."""
    status = e.get("status")
    if status in ("open", "pending") and isinstance(e.get("ask"), dict):
        return "blocked", "ask"
    live = e.get("remoteLive")
    word = live.get("state") if isinstance(live, dict) else None
    if status in ("open", "pending", "closing") and word in REMOTE_LIVE:
        last = e.get("last")
        if status == "open" and word in ("idle", "done") and isinstance(last, dict) and last.get("kind") == "result":
            return "idle", RESULT_IDLE  # the remote terminal stays up after the result; the parent closes it
        return REMOTE_LIVE[word]
    return reg_glyph(status, opened, now)


def closes_dead(e, n):
    """A closed registry entry ends a node whose live file went lost or stale; a fresh heartbeat keeps the live state."""
    return e.get("status") == "closed" and n.get("glyph") == "lost" and n.get("state") in ("lost", "stale") and bool(n.get("sid"))


def mark_restartable(e, n):
    """Flag `restartable` on the node of a registry entry that `foreman session restart` accepts and whose Pi is not running
    (the sidebar shows the Restart action from this flag; it decides nothing itself). A local child: the node is over
    (`closed`), or its heartbeat is lost and its process is gone. A child on another machine: only its terminal state
    `finished` (a late or unknown one is not over: the parent cannot tell). An entry the restart refuses (closed by a close
    flow, parent on another machine, working folder gone) never is."""
    if restart_refusal(e):
        return
    if e.get("machine"):
        ok = n["state"] == "finished"
    else:
        pid = n.get("pid")
        ok = n["state"] == "closed" or (n["glyph"] == "lost" and isinstance(pid, int) and not isinstance(pid, bool) and not process_alive(pid))
    if ok and isinstance(e.get("child"), str) and e["child"]:
        n["restartable"] = e["child"]  # the id `foreman session restart` takes (the node key can be the published id of the live file)


def build(data, now):
    """Join live files, registry entries and handoff dirs into session nodes; return the list of roots."""
    nodes, by_sid, by_handoff = {}, {}, {}
    live_claims, registry_claims = {}, {}
    ended_states = ("done", "closed", "failed", "gone")
    never = float("-inf")
    handoff_by_leaf = data["handoffs"]
    for d in data["live"]:
        sid = d["sessionId"]
        key = d.get("intercomId") if isinstance(d.get("intercomId"), str) and d.get("intercomId") else "sid:" + sid
        n = nodes.get(key) or new_node("session", key, "")
        cwd_name = base_name(d["cwd"]) + " " if isinstance(d.get("cwd"), str) and d.get("cwd") else ""
        n["name"] = (d.get("label") if isinstance(d.get("label"), str) and d.get("label") else "") or n["name"] or cwd_name + sid[:8]
        n["glyph"], n["state"] = live_glyph(d, now)
        n["presence"] = d.get("presence")
        n["sid"] = sid
        times = [parse_ts(d.get("lastEventAt")), data["trace"].get(sid)]
        times = [t for t in times if t is not None]
        n["last"] = max(times) if times else parse_ts(d.get("heartbeatAt"))
        n["event"] = parse_ts(d.get("lastEventAt"))  # the live file's own event time: no trace mtime (keepalive warms write traces)
        n["started"] = parse_ts(d.get("startedAt"))
        n["path"] = next((d[k] for k in ("sessionFile", "cwd", "handoff") if isinstance(d.get(k), str) and d[k]), "")
        n["pane"] = d["paneId"] if isinstance(d.get("paneId"), str) and d["paneId"] else None
        n["hcTerminal"] = d["hcTerminal"] if isinstance(d.get("hcTerminal"), str) and d["hcTerminal"] else None
        n["pid"] = d["pid"] if isinstance(d.get("pid"), int) and not isinstance(d.get("pid"), bool) else None
        n["cwd"] = d["cwd"] if isinstance(d.get("cwd"), str) and d["cwd"] else None
        n["repo"] = d["repo"][:200] if isinstance(d.get("repo"), str) and d["repo"] else None  # owner/name of origin
        n["branch"] = d["branch"][:200] if isinstance(d.get("branch"), str) and d["branch"] else None
        n["blockedSince"] = parse_ts(d.get("blockedSince"))
        pr = d.get("pressure")
        n["pressure"] = ({"level": pr["level"], "reasons": [r for r in (pr.get("reasons") or []) if isinstance(r, str)]}
                         if isinstance(pr, dict) and pr.get("level") in ("high", "critical") else None)
        n["away"] = d.get("away") is True
        n["owner"] = d.get("owner") if d.get("owner") in ("present", "away", "grace", "unknown") else None
        n["parent"] = d.get("parentIntercom") if isinstance(d.get("parentIntercom"), str) and d.get("parentIntercom") else n["parent"]
        ho = handoff_by_leaf.get(leaf(d.get("handoff")))
        if ho and not n["parent"] and ho["parent"]:
            n["parent"] = ho["parent"]
        hb = parse_ts(d.get("heartbeatAt"))
        if n["hcTerminal"]:
            live_claims[key] = (hb if hb is not None else never, d.get("state") in ended_states)
        since_hb = max(0.0, now - hb) if hb is not None else 0.0
        for w in d.get("waits") or []:
            if isinstance(w, dict):  # ageSeconds is as of the heartbeat
                wn = {"id": str(w.get("id") or ""), "kind": str(w.get("kind") or ""),
                      "note": str(w.get("note") or ""),
                      "age_s": int(num(w.get("ageSeconds")) + since_hb),
                      "left_s": max(0, int(num(w.get("leftSeconds")) - since_hb))}
                if w.get("bg") is True:  # additive fields, copied only when present
                    wn["bg"] = True
                prs = [p for p in (w.get("prs") or []) if isinstance(p, int) and not isinstance(p, bool)]
                if prs:
                    wn["prs"] = prs
                refs = [{"n": u["n"], "repo": str(u["repo"]), "host": str(u.get("host") or "")}
                        for u in (w.get("prRefs") or []) if isinstance(w.get("prRefs"), list)
                        if isinstance(u, dict) and isinstance(u.get("n"), int) and not isinstance(u.get("n"), bool)
                        and isinstance(u.get("repo"), str) and u["repo"]]
                if refs:  # the watched PRs with their repository (a PR of another repository than the session's)
                    wn["prRefs"] = refs
                unrev = [{"n": u["n"], "repo": str(u.get("repo") or ""), "host": str(u.get("host") or "")}
                         for u in (w.get("unreviewed") or [])
                         if isinstance(u, dict) and isinstance(u.get("n"), int) and not isinstance(u.get("n"), bool)]
                if unrev:  # PRs whose head moved past the session's last reviewer PASS
                    wn["unreviewed"] = unrev
                rev = [{"n": u["n"], "repo": str(u.get("repo") or ""), "host": str(u.get("host") or ""), "head": u["head"][:64], "state": u["state"],
                        **({"noChecks": True} if u.get("noChecks") is True else {})}
                       for u in (w.get("review") or [])
                       if isinstance(u, dict) and isinstance(u.get("n"), int) and not isinstance(u.get("n"), bool)
                       and isinstance(u.get("head"), str) and u.get("state") in ("ok", "wip", "unreviewed")]
                if rev:  # the session's review facts of its owned PRs (the pill)
                    wn["review"] = rev
                n["waits"].append(wn)
        for t in d.get("tasks") or []:
            if isinstance(t, dict):
                n["tasks"].append({"id": str(t.get("id") or ""), "label": str(t.get("label") or ""),
                                   "pid": t["pid"] if isinstance(t.get("pid"), int) and not isinstance(t.get("pid"), bool) else None,
                                   "ageSeconds": int(num(t.get("ageSeconds")) + since_hb)})
        dots = []
        # a live file nobody refreshes (heartbeat older than LOST_AFTER, the lost rule) or of a finished session keeps
        # PR dots from before a merge: its dots are not trusted
        dots_fresh = d.get("state") != "done" and live_glyph(d, now)[0] != "lost"
        for x in (d.get("dots") or []) if dots_fresh else []:
            if not isinstance(x, dict) or len(dots) >= 14:
                continue
            dn, label = x.get("n"), x.get("label")
            if not (dn is None or (isinstance(dn, int) and not isinstance(dn, bool))):
                continue
            if x.get("state") not in ("fail", "run", "ok", "none") or x.get("src") != "pr":
                continue
            if not isinstance(label, str) or not label:
                continue
            dot = {"n": dn, "state": x["state"], "label": label[:20], "src": x["src"]}
            if safe_https_url(x.get("url")):
                dot["url"] = x["url"]
            dots.append(dot)
        if dots:
            n["dots"] = dots
        show = clean_show(d.get("show"))
        if show:
            n["show"] = show
        u = data["usage"].get(sid)
        runs = [r for r in (d.get("runs") or []) if isinstance(r, dict)]
        for r in runs:
            rn = new_node("run", "run:%s:%s" % (sid, r.get("launchId")), "")
            role = r.get("role") if isinstance(r.get("role"), str) and r.get("role") else "run"
            rn["name"] = role + ("/" + r["rung"] if isinstance(r.get("rung"), str) and r["rung"] else "")
            rs = r.get("state")
            rn["state"] = rs if isinstance(rs, str) else ""
            rn["role"] = role
            rn["rung"] = r["rung"] if isinstance(r.get("rung"), str) and r["rung"] else None
            rn["model"] = r["model"] if isinstance(r.get("model"), str) and r["model"] else None
            rn["glyph"] = "blocked" if rs == "ask" else "working" if rs == "working" else "idle"
            if rn["glyph"] != "idle" and n["glyph"] == "lost":
                rn["glyph"] = "lost"
            rn["last"], rn["path"] = n["last"], n["path"]
            rn["ended"] = parse_ts(r.get("endedAt"))
            ru = (u or {}).get("runs", {}).get(str(r.get("launchId")))
            rn["own"] = list(ru) if ru else [num(r.get("tokensIn")), num(r.get("tokensOut")), num(r.get("cost")), None]
            rn["tot"] = list(rn["own"])
            n["children"].append(rn)
        pres = [d.get("tokensIn"), d.get("tokensOut"), d.get("cost")]
        # uncached: the presence file has no cache split, so it always comes from the usage file, which holds
        # every call of the session and its runs
        n["unc_self"] = u["tot"][3] if u else None
        if any(isinstance(x, (int, float)) and not isinstance(x, bool) for x in pres):
            own_unc = None
            if u:
                own_unc = u["tot"][3] - sum(c["own"][3] for c in n["children"] if c["own"][3] is not None)
            n["own"] = [num(x) for x in pres] + [own_unc]
            n["pres"] = True
        else:
            n["own"] = list(u["tot"]) if u else [sum(c["own"][0] for c in n["children"]),
                                                  sum(c["own"][1] for c in n["children"]),
                                                  sum(c["own"][2] for c in n["children"]), None]
        nodes[key] = n
        by_sid[sid] = n
        if leaf(d.get("handoff")):
            by_handoff[leaf(d.get("handoff"))] = n
    merged = set()
    for order, e in enumerate(data["registry"]):
        key = e.get("child") if isinstance(e.get("child"), str) and e.get("child") else None
        if not key:
            continue
        n = nodes.get(key)
        opened = parse_ts(e.get("opened"))
        live = by_handoff.get(leaf(e.get("handoff"))) if n is None else None
        if not e.get("machine"):
            claim_key = live["key"] if live is not None else key
            earlier, _, ended = registry_claims.get(claim_key, (never, -1, False))
            restarted = number_of(e.get("restartedEpoch"))
            newest = max(earlier, opened if opened is not None else never, restarted if restarted is not None else never)
            registry_claims[claim_key] = (newest, order, ended or bool(e.get("gone")) or e.get("status") in ended_states)
        if live is not None:
            # the child's live file carries its own published id, not the registry child id: same session, one node
            if not live["parent"] and isinstance(e.get("parent"), str) and e["parent"]:
                live["parent"] = e["parent"]
            if e.get("gone") or closes_dead(e, live):
                live["glyph"], live["state"] = "idle", "closed"
            elif e.get("status") == "open":
                live["regOpen"] = True
            mark_restartable(e, live)
            merged.add(key)
            continue
        ho = handoff_by_leaf.get(leaf(e.get("handoff")))
        if n is None:
            n = new_node("session", key, e.get("label") if isinstance(e.get("label"), str) and e.get("label") else key)
            last = e.get("last")
            n["last"] = parse_ts(last.get("at")) if isinstance(last, dict) else None
            addr = (e.get("hc") or {}).get("address") if isinstance(e.get("hc"), dict) else None
            if isinstance(e.get("machine"), str) and e["machine"]:
                n["hcTerminal"] = addr if isinstance(addr, str) and addr else None
                n["machine"] = e["machine"]
                n["name"] += "@" + e["machine"]
                # the local `hc attach` terminal the registry stored for this remote session (the sidebar merges it into the card)
                att = e.get("attach")
                local = att.get("address") if isinstance(att, dict) else None
                n["attach"] = local if isinstance(local, str) and local else None
                n["glyph"], n["state"] = remote_glyph(e, opened, now)
                at = e.get("contactAt")
                if n["state"] != "ask" and e.get("status") in ("open", "pending", "closing") and isinstance(at, float) and now - at > REMOTE_STALE_S:
                    n["remoteStale"] = int(now - at)
                ask = e.get("ask")
                # the number and topic come from the ask.md header the watcher stored; `seq` (the notice counter) is never shown
                if n["state"] == "ask" and isinstance(ask, dict) and isinstance(ask.get("n"), int) and not isinstance(ask["n"], bool):
                    topic = ask.get("topic")
                    n["asks"] = [{"n": ask["n"], "topic": topic if isinstance(topic, str) and topic else "remote"}]
            else:
                n["glyph"], n["state"] = reg_glyph(e.get("status"), opened, now, bool(ho and "result.md" in ho["has"]))
                if e.get("status") == "open" and not e.get("gone"):
                    n["regOpen"] = True
                if isinstance(addr, str) and addr and not e.get("gone") and e.get("status") in ("open", "pending"):
                    n["hcTerminal"] = addr
            if e.get("gone"):  # process and terminal gone: over, not live and not idle
                n["glyph"], n["state"] = "idle", "closed"
            n["last"] = n["last"] or opened
            n["started"] = opened
            n["path"] = e["handoff"] if isinstance(e.get("handoff"), str) else ""
            if ho and ho.get("piSessionId") and not n["sid"]:
                n["sid"] = ho["piSessionId"]
            nodes[key] = n
        elif e.get("gone") or closes_dead(e, n):
            n["glyph"], n["state"] = "idle", "closed"
        elif e.get("status") == "open":
            n["regOpen"] = True
        mark_restartable(e, n)
        if isinstance(e.get("parent"), str) and e["parent"] and not n["parent"]:
            n["parent"] = e["parent"]
        if n["started"] is None:
            n["started"] = opened
        if ho and not n["parent"] and ho["parent"]:
            n["parent"] = ho["parent"]
    reg_keys = set(nodes) | merged
    for dn, ho in handoff_by_leaf.items():
        key = ho["child"]
        if not key or key in reg_keys:
            continue
        # the handoff label (the dir name's slug, `<date>-<time>-<label>`) names the node, not the raw intercom id
        lm = re.match(r"\d{8}-\d{6}-(.+)$", dn)
        n = new_node("session", key, lm.group(1) if lm else key)
        m = re.match(r"(\d{8})-(\d{6})", dn)
        opened = None
        if m:
            try:
                opened = time.mktime(time.strptime(m.group(1) + m.group(2), "%Y%m%d%H%M%S"))
            except (ValueError, OverflowError):
                opened = None
        opened = opened or ho["mtime"]
        n["glyph"], n["state"] = reg_glyph("open", opened, now, "result.md" in ho["has"])
        # no registry entry and no live file: with no handoff-dir activity within STALE_AFTER the session is over
        if dn not in by_handoff and now - (ho.get("activity") or opened or 0) > STALE_AFTER:
            n["glyph"], n["state"] = "idle", "closed"
        n["last"], n["started"], n["parent"] = opened, opened, ho["parent"] or None
        n["path"] = ho.get("path") or ""
        n["sid"] = ho.get("piSessionId") or None
        nodes[key] = n

    # hc reuses addresses. Only eligible local sessions compete, ordered by their newest sign of life.
    local = [n for n in nodes.values() if n["hcTerminal"] and not n.get("machine")]
    owners = {}
    for n in local:
        key, addr, pid = n["key"], n["hcTerminal"], n["pid"]
        heartbeat, live_ended = live_claims.get(key, (never, False))
        registry_time, order, registry_ended = registry_claims.get(key, (never, -1, False))
        if live_ended or registry_ended or (pid is not None and pid > 0 and not process_alive(pid)):
            continue
        priority = (max(heartbeat, registry_time), key in live_claims, order)
        previous = owners.get(addr)
        if previous is None or priority >= previous[0]:
            owners[addr] = (priority, n)
    for n in local:
        owner = owners.get(n["hcTerminal"])
        if owner is not None and owner[1] is not n:
            n["hcTerminal"] = None  # ended sessions may keep an address only if no eligible node owns it

    def parent_of(n):
        """The node a recorded parent id names: a session key (intercom id), else a live session's Pi session id (a
        restarted parent keeps its session id but may publish a new intercom id), else the Pi session id in the
        parent's own handoff live.json."""
        ref = n["parent"]
        if not ref:
            return None
        p = nodes.get(ref) or by_sid.get(ref)
        if p is None:
            for ho in handoff_by_leaf.values():
                if ho.get("piSessionId") and ho["piSessionId"] in by_sid and ref == ho.get("child"):
                    p = by_sid[ho["piSessionId"]]
                    break
        return p

    roots, seen = [], set()
    for n in nodes.values():
        p = parent_of(n)
        if p is not None and p is not n:
            p["children"].append(n)
        else:
            roots.append(n)

    def mark(n):
        seen.add(id(n))
        for c in n["children"]:
            if c["kind"] == "session":
                mark(c)

    for r in roots:
        mark(r)
    for n in nodes.values():  # sessions only in a parent cycle: break it here
        if id(n) not in seen:
            p = parent_of(n)
            if p is not None:
                p["children"] = [c for c in p["children"] if c is not n]
            roots.append(n)
            mark(n)
    return roots


def rank(n):
    return 0 if n["glyph"] in ACTIVE else 1 if n["glyph"] == "idle" else 2


def finish(n, now, since_h, done_ttl=None):
    """Sum subtrees, sort children, prune finished or lost nodes older than since_h and done nodes older than
    done_ttl minutes (a done node with a shown descendant stays). Done runs that ended more than done_ttl minutes ago
    are dropped from the children after the totals are summed. True = keep."""
    kids = [c for c in n["children"] if c["kind"] == "run" or finish(c, now, since_h, done_ttl)]
    runs = [c for c in kids if c["kind"] == "run"]
    subs = sorted([c for c in kids if c["kind"] == "session"],
                  key=lambda c: (rank(c), c["started"] if c["started"] is not None else float("inf")))
    n["children"] = runs + subs
    n["tot"] = [n["own"][0], n["own"][1], n["own"][2], n["own"][3] if n["kind"] == "run" else n["unc_self"]]
    for c in (runs + subs if n.get("pres") else subs):  # presence totals exclude the runs; usage-file totals include them
        for i in range(3):
            n["tot"][i] += c["tot"][i]
    for c in subs:  # unc_self already holds the runs (usage file)
        n["tot"][3] = None if n["tot"][3] is None or c["tot"][3] is None else n["tot"][3] + c["tot"][3]
    if done_ttl is not None:  # after the sums: a dropped run's cost stays in the total
        n["children"] = [c for c in n["children"] if not (
            c["kind"] == "run" and c["state"] == "done" and c.get("ended") is not None
            and now - c["ended"] > done_ttl * 60)]
    if n["glyph"] in ACTIVE or subs:
        return True
    if done_ttl is not None and n["state"] == "done" and n["last"] is not None and now - n["last"] > done_ttl * 60:
        return False
    return n["last"] is None or now - n["last"] <= since_h * 3600


def snapshot(adir, now, since_h=24.0, cache=None, done_ttl=None, only=None, closed=None):
    """Roots of the session tree; with `only` (a session id) just that session's subtree as the one root."""
    roots = build(load(adir, cache, now, done_ttl, only, closed), now)
    if only is not None:
        hit = find_sid(roots, only)
        roots = [hit] if hit is not None else []
    roots = [r for r in roots if finish(r, now, since_h, done_ttl)]
    roots.sort(key=lambda c: (rank(c), c["started"] if c["started"] is not None else float("inf")))
    return roots


def fmt_age(secs):
    if secs is None:
        return "-"
    secs = max(0, int(secs))
    if secs < 60:
        return "%ds" % secs
    if secs < 3600:
        return "%dm" % (secs // 60)
    if secs < 86400:
        return "%dh" % (secs // 3600)
    return "%dd" % (secs // 86400)


def fmt_tok(n):
    n = int(n)
    if n < 1000:
        return str(n)
    if n < 1000000:
        return "%.1fk" % (n / 1000.0)
    return "%.1fM" % (n / 1000000.0)


def rows(roots):
    out = []

    def walk(n, prefix, branch, last):
        out.append((prefix + branch, n))
        child_prefix = prefix + ("" if not branch else "   " if last else "│  ")
        for i, c in enumerate(n["children"]):
            walk(c, child_prefix, "└─ " if i == len(n["children"]) - 1 else "├─ ",
                 i == len(n["children"]) - 1)

    for r in roots:
        walk(r, "", "", True)
    return out


FOOTER = (("q", "quit"), ("r", "refresh"), ("c", "cost on/off"), ("↑↓", "select"), ("enter", "show session path"))
AMBER_AFTER, RED_AFTER = 300, 900


def sgr(codes, text, color):
    return "\x1b[%sm%s\x1b[0m" % (codes, text) if color and codes else text


def render_footer(color=False):
    """Pure: the key legend line. Keys bold, descriptions and separators dim."""
    sep = sgr("2", " · ", color)
    return sep.join(sgr("1", k, color) + sgr("2", " " + d, color) for k, d in FOOTER)


def decode_key(seq):
    """Pure: a raw key sequence (POSIX escape codes or Windows msvcrt prefix + code) -> action name or None."""
    if not seq:
        return None
    if seq in ("q", "Q", "\x03"):
        return "quit"
    if seq in ("r", "R"):
        return "refresh"
    if seq in ("c", "C"):
        return "cost"
    if seq in ("\x1b[A", "\x1bOA", "\xe0H", "\x00H"):
        return "up"
    if seq in ("\x1b[B", "\x1bOB", "\xe0P", "\x00P"):
        return "down"
    if seq in ("\r", "\n", "\r\n"):
        return "enter"
    return None


def node_path(n):
    return n.get("path") or "no path"


def render(roots, now, width=80, color=False, show_cost=True, selected=None, symbols=None):
    """Pure: tree -> list of text lines (no clock reads). `selected` = row index shown as an inverted band."""
    table = rows(roots)
    symbols = symbols or load_symbols()
    counts = dict.fromkeys(SYM_ORDER, 0)
    for _, n in table:
        counts[sym_key(n)] += 1
    stamp = time.strftime("%H:%M:%S", time.localtime(now))
    left_plain = "pi-foreman radar" + " " * 22 + "  ".join("%s %d" % (symbols[g], counts[g]) for g in SYM_ORDER)
    left = sgr("1", "pi-foreman radar", color) + " " * 22 + "  ".join(
        sgr(SYM_COLORS[g] if counts[g] else "2", "%s %d" % (symbols[g], counts[g]), color) for g in SYM_ORDER)
    head = left + " " * max(2, width - cell_width(left_plain) - len(stamp)) + sgr("2", stamp, color)
    nsess = sum(1 for _, n in table if n["kind"] == "session")
    tin = sum(r["tot"][0] for r in roots)
    tout = sum(r["tot"][1] for r in roots)
    tcost = sum(r["tot"][2] for r in roots)
    d = lambda t: sgr("2", t, color)  # noqa: E731
    parts = ["%d session%s" % (nsess, "" if nsess == 1 else "s"), "%d tree%s" % (len(roots), "" if len(roots) == 1 else "s"),
             "↑%s ↓%s" % (fmt_tok(tin), fmt_tok(tout))]
    line2 = d(" · ".join(parts))
    if show_cost:
        line2 += d(" · ") + sgr("34", "$%.2f" % tcost, color)
    ages = [now - n["last"] for _, n in table if n["glyph"] == "blocked" and n["last"] is not None]
    if ages:
        line2 += d(" · oldest block ") + sgr("33", fmt_age(max(ages)), color)
    if not table:
        return [head, line2, "", "no sessions"]
    gw = max(cell_width(symbols[icon_key(n)]) for _, n in table)
    pw = max(cell_width(p) + 2 + cell_width(n["name"]) for p, n in table)
    lines = [head, line2, ""]
    for i, (prefix, n) in enumerate(table):
        lost = n["glyph"] == "lost"
        pad = " " * (pw - cell_width(prefix) - 2 - cell_width(n["name"]))
        name = n["name"]
        m = re.search(r"[0-9a-f]{8}$", name)
        name_c = name if lost or not m or m.start() == 0 else name[:m.start()] + d(m.group(0))
        if lost:
            name_c = d(name)
        sym = symbols[icon_key(n)]
        glyph_c = sgr(COLORS[n["glyph"]], sym, color) + " " * (gw - cell_width(sym))
        sc = COLORS[n["glyph"]] if n["glyph"] in ("working", "blocked") else "2"
        state_c = sgr(sc, "%-9s" % n["state"], color)
        if lost:
            state_c = d("%-9s" % n["state"])
        a = n["last"]
        age = fmt_age(now - a) if a is not None else "-"
        ac = "2"
        if n["glyph"] == "blocked" and a is not None:
            ac = "31" if now - a > RED_AFTER else "33" if now - a > AMBER_AFTER else "2"
        age_c = sgr(ac, "%4s" % age, color)
        if lost:
            age_c = d("%4s" % age)
        tin, tout, cost = n["tot"][:3]
        if tin or tout or cost:
            tok = d("↑%s ↓%s" % (fmt_tok(tin), fmt_tok(tout)))
            usage = tok + (" " + sgr("34", "$%.2f" % cost, color) if show_cost else "")
        else:
            usage = ""
        row = "%s%s %s%s  %s %s" % (d(prefix), glyph_c, name_c, pad, state_c, age_c)
        row = (row + "  " + usage) if usage else row
        wait_txt = ""
        if n["waits"]:  # wait column: first wait's note (else kind), its age, +n for the others
            w0 = n["waits"][0]
            wait_txt = "wait %s %s%s" % (w0["note"] or w0["kind"], fmt_age(w0["age_s"]),
                                       " +%d" % (len(n["waits"]) - 1) if len(n["waits"]) > 1 else "")
            row += "  " + sgr("36", wait_txt, color)
        if not color:
            row = row.rstrip()
        if color and i == selected:
            vis = cell_width(prefix) + gw + 1 + cell_width(name) + len(pad) + 2 + 9 + 1 + 4 + (2 + cell_width(re.sub(r"\x1b\[[0-9;]*m", "", usage)) if usage else 0) + (2 + cell_width(wait_txt) if wait_txt else 0)
            row = "\x1b[7m" + row.replace("\x1b[0m", "\x1b[0m\x1b[7m") + " " * max(0, width - vis) + "\x1b[0m"
        lines.append(row)
    return lines


def read_key(seconds, state):
    """Wait up to `seconds` for one key; return its raw sequence, or "" on timeout."""
    if sys.platform == "win32":
        import msvcrt
        end = time.time() + seconds
        while time.time() < end:
            if msvcrt.kbhit():
                ch = msvcrt.getwch()
                return ch + msvcrt.getwch() if ch in ("\xe0", "\x00") else ch
            time.sleep(0.05)
        return ""
    if not state.get("tty"):
        time.sleep(seconds)
        return ""
    import select
    ready, _, _ = select.select([sys.stdin], [], [], seconds)
    return os.read(sys.stdin.fileno(), 8).decode("utf-8", "replace") if ready else ""


def to_json_node(n, now, symbols):
    key = icon_key(n)
    age = None if n["last"] is None else max(0, int(now - n["last"]))
    blocked = None
    if n["state"] == "blocked":
        since = n["blockedSince"]
        blocked = max(0, int(now - since)) if since is not None else age
    elif n["state"] == "ask":
        blocked = age
    kids = [to_json_node(c, now, symbols) for c in n["children"]]
    cost = lambda t: {"in": int(t[0]), "out": int(t[1]), "cost": round(float(t[2]), 4),  # noqa: E731
                      "uncached": None if t[3] is None else int(t[3])}
    out = {"key": n["key"], "kind": n["kind"], "name": n["name"], "role": n["role"], "rung": n["rung"],
            "state": n["state"], "sym": key, "glyph": symbols[key], "paneId": n["pane"], "hcTerminal": n.get("hcTerminal"), "pid": n["pid"],
            "cwd": n["cwd"], "age_s": age, "blocked_s": blocked, "own": cost(n["own"]), "tot": cost(n["tot"]),
            "done_children": sum(1 for c in n["children"] if c["state"] == "done"), "children": kids}
    if n["kind"] == "session":
        if n.get("machine"):
            out["machine"] = n["machine"]
            if n.get("attach"):
                out["attach"] = n["attach"]
        if n.get("remoteStale"):
            out["remoteStale"] = n["remoteStale"]
        if n.get("regOpen"):
            out["regOpen"] = True
        if n.get("restartable"):
            out["restartable"] = True
            out["child"] = n["restartable"]
        out["sid"] = n["sid"]
        if n.get("event") is not None:
            out["idle_s"] = max(0, int(now - n["event"]))
        out["waits"] = n["waits"]
        out["started"] = n["started"]
        if n.get("tasks"):
            out["tasks"] = n["tasks"]
        if n.get("asks"):
            out["asks"] = n["asks"]
        if n.get("dots"):
            out["dots"] = n["dots"]
        if n.get("show"):
            out["show"] = n["show"]
        if n.get("repo"):  # the mod joins a feed PR to this session by repo and head branch
            out["repo"] = n["repo"]
        if n.get("branch"):
            out["branch"] = n["branch"]
        if n.get("pressure"):
            out["pressure"] = n["pressure"]
        if n.get("away"):
            out["away"] = True
        if n.get("owner"):
            out["owner"] = n["owner"]
    else:
        out["model"] = n["model"]
        out["ended_s"] = None if n["ended"] is None else max(0, int(now - n["ended"]))
    return out


def json_doc(roots, now, sym_name, symbols, recent=RECENT_RUN_SECONDS, open_prs=None, strip=None, watch=None, machines=None, updates=None):
    stamp = datetime.datetime.fromtimestamp(now, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    doc = {"v": 1, "now": stamp, "symbols": sym_name, "recentRunSeconds": recent,
           "roots": [to_json_node(r, now, symbols) for r in roots]}
    if open_prs is not None:
        doc["openPrs"] = open_prs[0]
        if open_prs[1] is not None:
            doc["openPrsAt"] = open_prs[1]
        if len(open_prs) > 2:
            doc["trackedAt"], doc["trackedN"], off = open_prs[2]
            if off:
                doc["trackedOff"] = True
    if strip is not None:
        doc["strip"] = strip
    if watch is not None:
        doc["watch"], doc["watchSources"], doc["prAuthors"] = watch
    if machines:
        doc["machines"] = machines
    if updates is not None:
        doc["updates"], doc["updatesBlocked"] = updates
    return doc


def json_line(roots, now, sym_name, symbols, recent=RECENT_RUN_SECONDS, open_prs=None, strip=None, watch=None, machines=None, updates=None):
    return json.dumps(json_doc(roots, now, sym_name, symbols, recent, open_prs, strip, watch, machines, updates), separators=(",", ":"))


def watch_part(adir, n, authors):
    """The three sidebar fields: the watch sources' state (only while sources are configured), their count, the openPrs authors."""
    return (read_watch(adir) if n > 0 else {}, n, authors)


def follow(adir, interval, since_h, done_ttl, sym_name, symbols, max_ticks=None, recent=RECENT_RUN_SECONDS, closed=None, open_prs=False, strip=False, watch_cfg=(0, []), machines=None, update_names=(), cache=None):
    """One JSON line per refresh, flushed; quiet exit 0 on a closed pipe or Ctrl-C. No TTY handling."""
    cache = cache if cache is not None else UsageCache()
    tick = 0
    try:
        while max_ticks is None or tick < max_ticks:
            now = time.time()
            print(json_line(snapshot(adir, now, since_h, cache, done_ttl, closed=closed), now, sym_name, symbols, recent,
                            read_pr_feed(adir, now) if open_prs else None, read_strip(adir, now) if strip else None,
                            watch_part(adir, *watch_cfg), machines, read_updates(adir, update_names, now)))
            sys.stdout.flush()
            tick += 1
            if max_ticks is None or tick < max_ticks:
                time.sleep(max(0.0, interval))
    except KeyboardInterrupt:
        pass
    except BrokenPipeError:
        try:
            os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())
        except (OSError, ValueError):
            pass
    return 0


def loop(adir, interval, since_h, color, done_ttl=None, symbols=None, closed=None, cache=None):
    if sys.platform == "win32":
        os.system("")  # enable VT escape processing in the console
    state = {"tty": False}
    old = None
    if sys.platform != "win32" and sys.stdin.isatty():
        import termios
        import tty
        fd = sys.stdin.fileno()
        old = termios.tcgetattr(fd)
        tty.setcbreak(fd)
        state["tty"] = True
    cache = cache if cache is not None else UsageCache()
    ui = {"sel": 0, "cost": True, "status": "", "roots": [], "now": time.time()}

    def draw():
        table = rows(ui["roots"])
        ui["sel"] = max(0, min(ui["sel"], len(table) - 1))
        width = shutil.get_terminal_size((80, 24)).columns
        lines = render(ui["roots"], ui["now"], width, color, ui["cost"], ui["sel"] if table else None, symbols)
        out = "\n".join(lines) + "\n\n" + render_footer(color) + "\n" + ui["status"] + "\n"
        sys.stdout.write("\x1b[H\x1b[2J" + out)
        sys.stdout.flush()

    try:
        while True:
            ui["now"] = time.time()
            ui["roots"] = snapshot(adir, ui["now"], since_h, cache, done_ttl, closed=closed)
            draw()
            end = time.time() + interval
            while time.time() < end:
                act = decode_key(read_key(max(0.0, end - time.time()), state))
                if act == "quit":
                    return 0
                if act == "refresh":
                    break
                if act:
                    table = rows(ui["roots"])
                    ui["status"] = ""
                    if act == "cost":
                        ui["cost"] = not ui["cost"]
                    elif act in ("up", "down"):
                        ui["sel"] += -1 if act == "up" else 1
                    elif act == "enter" and table:
                        ui["status"] = node_path(table[max(0, min(ui["sel"], len(table) - 1))][1])
                    draw()
    except KeyboardInterrupt:
        pass
    finally:
        if old is not None:
            import termios
            termios.tcsetattr(sys.stdin.fileno(), termios.TCSADRAIN, old)
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(prog="foreman radar", description="Tree of running pi-foreman sessions (display only).")
    ap.add_argument("--once", action="store_true", help="print one plain snapshot and exit")
    ap.add_argument("--agent-dir")
    ap.add_argument("--interval", type=float, default=3.0)
    ap.add_argument("--since", type=float, default=24.0, help="hours; hide finished or lost sessions older than this")
    ap.add_argument("--done-ttl", type=float, metavar="MINUTES",
                    help="hide done sessions (and delete their presence files) after this many minutes; default radar.doneTtlMinutes")
    ap.add_argument("--no-color", action="store_true")
    ap.add_argument("--json", action="store_true", help="print one JSON snapshot line and exit")
    ap.add_argument("--follow", action="store_true", help="print one JSON line per --interval until interrupted")
    ap.add_argument("--symbols", choices=SYMBOL_SETS, help="state symbol set; default ui.symbols")
    ap.add_argument("--max-ticks", type=int, help=argparse.SUPPRESS)
    a = ap.parse_args(argv)
    for stream in (sys.stdout,):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass
    adir = agent_dir(a.agent_dir)
    cache = UsageCache(store=Path(adir) / "pi-foreman" / "state" / USAGE_STORE_NAME)
    ttl = a.done_ttl if a.done_ttl is not None else config_done_ttl(adir)
    sym_name = a.symbols or config_symbols(adir)
    symbols = load_symbols(sym_name)
    if a.follow or a.json:
        recent = config_recent_runs(adir)
        with_prs = config_open_prs(adir)
        with_strip, n_watch, pr_authors = config_sidebar(adir)
        machines = config_machines(adir)
        update_names = config_updates(adir)
    if a.follow:
        return follow(adir, a.interval, a.since, ttl, sym_name, symbols, a.max_ticks, recent, provably_closed, with_prs, with_strip, (n_watch, pr_authors), machines, update_names, cache)
    if a.json:
        now = time.time()
        print(json_line(snapshot(adir, now, a.since, cache, ttl, closed=provably_closed), now, sym_name, symbols, recent,
                        read_pr_feed(adir, now) if with_prs else None, read_strip(adir, now) if with_strip else None,
                        watch_part(adir, n_watch, pr_authors), machines, read_updates(adir, update_names, now)))
        return 0
    if a.once or not sys.stdout.isatty():
        now = time.time()
        width = shutil.get_terminal_size((80, 24)).columns
        print("\n".join(render(snapshot(adir, now, a.since, cache, ttl, closed=provably_closed), now, width, symbols=symbols) + ["", render_footer()]))
        return 0
    color = not a.no_color and not os.environ.get("NO_COLOR")
    return loop(adir, max(0.5, a.interval), a.since, color, ttl, symbols, provably_closed, cache)


if __name__ == "__main__":
    sys.exit(main())
