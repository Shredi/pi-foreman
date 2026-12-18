#!/usr/bin/env python3
"""PreToolUse guard (Write): stop a fresh Write from clobbering an
EXISTING live ledger that belongs to another session or a previous
task.

.workflow/ is shared, session-agnostic, and not git-tracked: nothing
stops a chair from `Write`-ing straight over a ledger a concurrent
session (or an earlier task in this same repo) is still tracking
state in — the tool has no notion of "this file already has content
I did not write." A Write is a full-file replace, unlike Edit's
surgical patch, so this is exactly the operation that destroys that
other task's ledger outright. This guard closes that gap the same
way the spawn/stop guards close the discovery gap: by refusing the
call, once, when it looks unowned.

DENY only when EVERY one of these holds:
    - the Write target already exists on disk (an in-place overwrite,
      not a brand-new ledger)
    - it is a live-named ledger (`_is_live_ledger_name`, the same
      filter `ledger_bind.py` and both spawn/stop guards use:
      "ledger" a whole leading segment, case-insensitive,
      *-archive.md/_archive.md excluded)
    - its parent directory is literally named `.workflow` (raw OR
      realpath parent, exactly like `ledger_bind.py` — a symlinked
      `.workflow/` must still count)
    - this session has a marker (an injected session), AND
    - the marker's `ledger` binding does not resolve to this exact
      path (`os.path.normcase(os.path.realpath(...))` on both sides —
      Windows paths are case-insensitive and may carry 8.3 short
      forms or drive-letter case differences that raw string
      comparison would miss)

ALLOW (return with no output) in every other case: the target does
not exist yet (this IS how a new ledger gets created); the session is
bound to exactly this path (continuing its own ledger via Write, e.g.
a full rewrite after heavy edits); there is no session marker at all
(manual install, or before this session's first SessionStart fire —
fail open rather than block on a signal we don't have); the target
is not a live ledger name or not under `.workflow/` (none of this
guard's business); or `LEDGER_WRITE_GUARD=0`.

No file is written or locked here — only read — so no fcntl is
needed, and the guard runs identically on macOS/Linux/Windows
(Git Bash `python3`, per the shim documented in ledger_guard_spawn.py
and friends).

Always exits 0. Every failure mode (malformed stdin, unreadable
marker, a realpath that raises, ...) is swallowed — this hook must
never block or fail a Write it can't fully reason about.

Configuration:
    LEDGER_WRITE_GUARD=0      disables this guard entirely
    FABLE_ORCH_METRICS=0      disables the local metrics log
"""
import json
import os
import re
import stat
import sys
import tempfile
import time

# A ledger item's full line (text and notes) holds at most this many characters.
ITEM_LINE_MAX = 1000
_ITEM_LINE_RE = re.compile(r"^\s*[-*] \[.\]\s+(?:deferred:.*? — )?(?P<id>\d+|V)\.(?:\s|$)")


def item_line_refusal(ident, length):
    """The refusal text for an item line of `length` characters."""
    return (f"item {ident} would be {length} characters, over the limit of "
            f"{ITEM_LINE_MAX} for an item line (text and notes); keep "
            "evidence in a file and link it")


def _item_lengths(text):
    """{id: [line length, ...]} of the item lines outside ``` fences."""
    out = {}
    fenced = False
    for line in text.splitlines():
        if line.lstrip().startswith("```"):
            fenced = not fenced
            continue
        m = None if fenced else _ITEM_LINE_RE.match(line)
        if m:
            out.setdefault(m.group("id"), []).append(len(line))
    return out


def over_limit(old_text, new_text):
    """(id, length) of the first item line of `new_text` that is longer than
    ITEM_LINE_MAX and is new or longer than the line of that id in
    `old_text`; None when every long line is unchanged or shorter (a
    checkbox flip on an item already over the limit passes)."""
    old = _item_lengths(old_text or "")
    seen = {}
    fenced = False
    for line in new_text.splitlines():
        if line.lstrip().startswith("```"):
            fenced = not fenced
            continue
        m = None if fenced else _ITEM_LINE_RE.match(line)
        if not m or len(line) <= ITEM_LINE_MAX:
            continue
        ident = m.group("id")
        k = seen.get(ident, 0)
        seen[ident] = k + 1
        before = old.get(ident, [])
        if k >= len(before) or len(line) > before[k]:
            return ident, len(line)
    return None


def session_marker_path(session_id):
    """Path of the per-session injector marker, or None without an id.
    Same helper as ledger_bind.py's copy."""
    if not session_id:
        return None
    safe = "".join(c for c in str(session_id) if c.isalnum() or c in "-_")
    return os.path.join(tempfile.gettempdir(), f"fable-orch-model-{safe}.json")


def _is_live_ledger_name(name):
    """Same live-name filter as active_ledger_in()/ledger_bind.py:
    `LEDGER*.md`, case-insensitive, "ledger" a whole segment, and not
    retired via a trailing -archive.md/_archive.md/.done.md."""
    low = name.lower()
    if not (low.startswith("ledger") and low.endswith(".md")):
        return False
    if low[6:7] not in (".", "-", "_"):
        return False
    if low.endswith("-archive.md") or low.endswith("_archive.md") or low.endswith(".done.md"):
        return False
    return True


def done_path_of(path):
    """Sibling `.done.md` path for a ledger path."""
    if path.lower().endswith(".md"):
        return path[:-3] + ".done.md"
    return path + ".done.md"


def log_path_of(path):
    """Sibling `.log` path for a ledger path."""
    if path.lower().endswith(".md"):
        return path[:-3] + ".log"
    return path + ".log"


REF_HEADER_RE = re.compile(r"^\s*(?:Done|Log)\s*:")
_TIER_HEADER_RE = re.compile(r"^\s*Tier\s*:", re.IGNORECASE)
_TITLE_HEADER_RE = re.compile(r"^#\s+")


def insert_ledger_refs(lines, ledger_path, eol):
    """Insert `Done: ... | Log: ...` once under Tier:, else # Title, else index 0."""
    head = lines[:40]
    if any(REF_HEADER_RE.match(line) for line in head):
        return False
    ref_line = (
        f"Done: {os.path.basename(done_path_of(ledger_path))} "
        f"| Log: {os.path.basename(log_path_of(ledger_path))}{eol}"
    )
    idx = None
    for i, line in enumerate(head):
        if _TIER_HEADER_RE.match(line):
            idx = i + 1
            break
    if idx is None:
        for i, line in enumerate(head):
            if _TITLE_HEADER_RE.match(line):
                idx = i + 1
                break
    if idx is None:
        idx = 0
    if idx > 0 and idx == len(lines) and eol and not lines[idx - 1].endswith(("\n", "\r")):
        lines[idx - 1] += eol
    lines.insert(idx, ref_line)
    return True


def _item_ids(text):
    """Set of normalized item IDs outside ``` fences (`V` or canonical int strings)."""
    ids = set()
    fenced = False
    for line in text.splitlines():
        if line.lstrip().startswith("```"):
            fenced = not fenced
            continue
        m = None if fenced else _ITEM_LINE_RE.match(line)
        if m:
            raw = m.group("id")
            ids.add("V" if raw.upper() == "V" else str(int(raw)))
    return ids


def _metric(event, session_id=None, **extra):
    """Append one event line to ~/.claude/fable-orch/metrics.jsonl (best
    effort). Stamped `"harness": <FABLE_ORCH_HARNESS>` when that env var
    is set (unset -> key omitted, output unchanged for Claude Code) so an
    external adapter (e.g. a Codex CLI harness) can tell its own events
    apart without rewriting this file's bytes after the fact."""
    if (os.environ.get("FABLE_ORCH_METRICS") or "").strip() == "0":
        return
    try:
        d = os.path.expanduser((os.environ.get("FABLE_ORCH_METRICS_DIR") or "").strip()) or \
            os.path.join(os.path.expanduser("~"), ".claude", "fable-orch")
        os.makedirs(d, exist_ok=True)
        rec = {"ts": round(time.time(), 3), "event": event}
        if session_id:
            rec["session"] = str(session_id)[:8]
        rec.update(extra)
        harness = (os.environ.get("FABLE_ORCH_HARNESS") or "").strip()
        if harness:
            rec["harness"] = harness
        with open(os.path.join(d, "metrics.jsonl"), "a", encoding="utf-8") as f:
            f.write(json.dumps(rec) + "\n")
    except Exception:
        pass


def _paths_equal(a, b):
    """True when `a` and `b` name the same file, compared the way the
    guard must on Windows: `os.path.normcase(os.path.realpath(...))`
    on BOTH sides. normcase is a no-op on POSIX (case-sensitive
    filesystems) but folds case (and forward/back slashes) on nt —
    this is what lets a session bound to `C:\\...\\Ledger.md` still
    match a Write to `c:\\...\\ledger.md`. Any resolution failure
    (bad path, permissions) answers False rather than raise."""
    try:
        return (os.path.normcase(os.path.realpath(a))
                == os.path.normcase(os.path.realpath(b)))
    except Exception:
        return False


def _bound_path(session_id):
    """The realpath this session's marker is bound to, or None — no
    marker, unreadable marker, or no `ledger` key all return None
    (the caller's fail-open cases)."""
    cache = session_marker_path(session_id)
    if not cache or not os.path.isfile(cache):
        return None
    try:
        with open(cache, encoding="utf-8") as f:
            marker = json.load(f)
    except Exception:
        return None
    if not isinstance(marker, dict):
        return None
    ledger = marker.get("ledger")
    if not isinstance(ledger, str) or not ledger:
        return None
    return ledger


def _guard(data):
    if (os.environ.get("LEDGER_WRITE_GUARD") or "").strip() == "0":
        return

    tool_input = data.get("tool_input")
    if not isinstance(tool_input, dict):
        return
    file_path = tool_input.get("file_path")
    if not isinstance(file_path, str) or not file_path:
        return

    real = os.path.realpath(file_path)
    exists = os.path.isfile(real)

    if not _is_live_ledger_name(os.path.basename(real)):
        return

    # Same raw-OR-realpath-parent acceptance as ledger_bind.py: a
    # symlinked .workflow/ resolves its realpath parent to the
    # symlink's TARGET directory name.
    raw_parent = os.path.basename(os.path.dirname(file_path)).lower()
    real_parent = os.path.basename(os.path.dirname(real)).lower()
    if raw_parent != ".workflow" and real_parent != ".workflow":
        return

    # The item-line limit applies to every Write of a live ledger, new or
    # existing, bound or not: a line over the limit that is new or longer
    # than before is refused.
    content = tool_input.get("content")
    if isinstance(content, str):
        old = ""
        if exists:
            try:
                with open(real, encoding="utf-8", errors="replace") as f:
                    old = f.read()
            except OSError:
                old = ""
        hit = over_limit(old, content)
        if hit:
            _metric("write_deny_item_limit", data.get("session_id"),
                    path=os.path.basename(real), item=hit[0])
            print(json.dumps({
                "hookSpecificOutput": {
                    "hookEventName": "PreToolUse",
                    "permissionDecision": "deny",
                    "permissionDecisionReason":
                        "LEDGER GUARD: " + item_line_refusal(*hit) + ".",
                }
            }))
            return

        done_path = done_path_of(real)
        try:
            st = os.lstat(done_path)
        except OSError:
            st = None
        if st is not None and stat.S_ISREG(st.st_mode):
            done_text = None
            try:
                with open(done_path, encoding="utf-8", errors="replace") as f:
                    done_text = f.read()
            except OSError:
                done_text = None
            if done_text is not None:
                done_ids = _item_ids(done_text)
                written_ids = _item_ids(content)
                overlap = done_ids & written_ids
                if overlap:
                    colliding = sorted(
                        overlap,
                        key=lambda x: (1, 0) if x == "V" else (0, int(x)),
                    )
                    nums = [int(x) for x in (done_ids | written_ids) if x != "V"]
                    next_id = max(nums, default=0) + 1
                    done_basename = os.path.basename(done_path)
                    _metric("write_deny_closed_id", data.get("session_id"),
                            path=os.path.basename(real), ids=colliding)
                    print(json.dumps({
                        "hookSpecificOutput": {
                            "hookEventName": "PreToolUse",
                            "permissionDecision": "deny",
                            "permissionDecisionReason": (
                                f"Ledger write denied: item id(s) {', '.join(colliding)} "
                                f"already exist in {done_basename} (next free id: {next_id}). "
                                f"Keep closed items in {done_basename} and use {next_id} or "
                                "higher for new items."
                            ),
                        }
                    }))
                    return

    if not exists:
        return  # brand-new file: this IS how a ledger gets created

    session_id = data.get("session_id")
    cache = session_marker_path(session_id)
    if not cache or not os.path.isfile(cache):
        return  # no marker at all -> fail open (manual install)

    bound = _bound_path(session_id)
    if bound and _paths_equal(bound, real):
        return  # this session's own ledger -> Write is fine

    bound_name = os.path.basename(bound) if bound else None
    _metric("write_deny", session_id,
            path=os.path.basename(real), bound=bound_name)
    print(json.dumps({
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": (
                f"LEDGER GUARD: {real} is an EXISTING live ledger — "
                "likely another session's or a previous task's. "
                "Overwriting it destroys that task's state (.workflow/ "
                "is shared and not git-tracked). Create a NEW "
                "topic-named ledger at ./.workflow/LEDGER-<topic>.md "
                "instead. If you genuinely mean to continue THIS "
                "ledger, use Edit (surgical, content-preserving) "
                "rather than Write. Set LEDGER_WRITE_GUARD=0 to "
                "disable this guard."
            ),
        }
    }))


def plain_mode():
    """True when FABLE_ORCH_MODE=plain (case-insensitive) is set.

    Plain mode turns the orchestration layer off for a session — no chair
    profile, no ledger gates, no cold-cache guard — while the
    destructive-command guard stays fully active (its scripts never read
    this switch). Any other value, or unset, is the normal behaviour.
    Duplicated verbatim in every hook it affects: the hooks run as
    standalone scripts with no shared module to import from."""
    return (os.environ.get("FABLE_ORCH_MODE") or "").strip().lower() == "plain"


def main():
    try:
        data = json.load(sys.stdin)
    except Exception:
        return  # malformed input -> never block
    if not isinstance(data, dict):
        return
    if plain_mode():
        return  # plain mode: no ledger overwrite gate
    try:
        _guard(data)
    except Exception:
        return  # fail open; this hook never crashes the pipeline


if __name__ == "__main__":
    main()
