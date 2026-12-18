#!/usr/bin/env python3
"""ledger — tick, defer, add and annotate Requirements Ledger items in place.

Replaces the ad-hoc `python3 -` heredocs chairs used to edit
.workflow/LEDGER-<topic>.md. Stdlib only, Python 3.9+.

    ledger status                 open items + count
    ledger mark N ["note"]        - [ ] -> - [x]   (note appended as " — note")
    ledger mark V --verifier      only the fresh verifier closes V.
    ledger defer N "reason"       -> - [~] deferred: reason — <item text>
    ledger add "text"             new - [ ] M. text before the V. line
    ledger note N "text"          append " — text", state unchanged

Ledger: `-f PATH`, else env LEDGER, else this session's bound ledger
(the hooks' marker, key "ledger", via CLAUDE_CODE_SESSION_ID) if it is
still live. Nothing else: no fallback to whatever ledger sits in
./.workflow/ — an unbound session gets an error telling it to write a
new LEDGER-<topic>.md (writing or editing a ledger binds the session).
Parsing shares the stop guard's fence handling and open-item regex, so
items inside ``` fences are never touched. Edits are atomic (temp file
in the same directory + os.replace), keep the file's line endings and
trailing newline, and never create a ledger. Exit 0 on success, 1 on
any refusal (file unchanged), 2 on usage errors.
"""
import argparse
import errno
import json
import os
import re
import stat
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ledger_guard_stop import OPEN_ITEM_RE, _fence_mask  # noqa: E402
from ledger_guard_write import (  # noqa: E402
    ITEM_LINE_MAX, _is_live_ledger_name, done_path_of, insert_ledger_refs,
    item_line_refusal, log_path_of, session_marker_path)

# Any item line: indent, bullet, box, optional "deferred: <reason> — ",
# then the id ("7." or "V.").
ITEM_RE = re.compile(
    r"^(?P<pre>\s*[-*] )\[(?P<box>.)\](?P<sp>\s+)"
    r"(?:deferred:.*? — )?(?P<id>\d+|V)\.(?:\s|$)"
)
ID_RE = re.compile(r"^(?P<pre>\s*[-*] \[.\]\s+)(?P<rest>(?P<id>\d+|V)\..*)$")
HINT_RE = re.compile(r"^\s+>")
_CLOSED_BOXES = ("x", "X", "~")
RENAME_DELAYS_MS = (10, 20, 40, 80, 160, 200, 200, 200, 200)
_RETRY_ERRNOS = (errno.EPERM, errno.EACCES, errno.EBUSY)


class LedgerError(Exception):
    pass


def _session_ledger():
    """This session's bound ledger from the hooks' marker, or None."""
    marker = session_marker_path(os.environ.get("CLAUDE_CODE_SESSION_ID"))
    if not marker:
        return None
    try:
        with open(marker, encoding="utf-8") as f:
            bound = json.load(f).get("ledger")
    except (OSError, ValueError, AttributeError):
        return None
    if not isinstance(bound, str) or not bound:
        return None
    bound = os.path.abspath(bound)  # absolute as written; relative -> cwd
    if _is_live_ledger_name(os.path.basename(bound)) and os.path.isfile(bound):
        return bound
    return None


def resolve(path_arg):
    path_arg = path_arg or os.environ.get("LEDGER") or None
    if path_arg:
        if not os.path.isfile(path_arg):
            raise LedgerError(f"no such ledger file: {path_arg} (ledger never creates one)")
        return path_arg
    bound = _session_ledger()
    if bound:
        return bound
    raise LedgerError(
        "this session has no ledger of its own — write a new "
        ".workflow/LEDGER-<topic>.md (writing it binds this session; never "
        "reuse another session's ledger). To continue an existing ledger on "
        "purpose, Edit it once (that binds it); `-f PATH` for one-off access.")


def split_eol(line):
    body = line.rstrip("\r\n")
    return body, line[len(body):]


def _item_rest(line):
    body = split_eol(line)[0]
    m = ITEM_RE.match(body)
    if not m:
        return None
    raw_id = m.group("id")
    norm_id = "V" if raw_id.upper() == "V" else str(int(raw_id))
    return f"{norm_id}.{body[m.end():].strip()}"


def _rest_matches(done_rest, live_rest):
    return (
        done_rest == live_rest
        or done_rest.startswith(live_rest + " — ")
        or live_rest.startswith(done_rest + " — ")
    )


def _replace_with_retry(src, dst):
    for delay_ms in RENAME_DELAYS_MS:
        try:
            os.replace(src, dst)
            return
        except OSError as e:
            if os.name != "nt" or (
                getattr(e, "winerror", None) not in (5, 32)
                and e.errno not in _RETRY_ERRNOS
            ):
                raise
            time.sleep(delay_ms / 1000.0)
    os.replace(src, dst)


def _save_file(path, lines):
    d = os.path.dirname(os.path.abspath(path))
    fd, tmp = tempfile.mkstemp(prefix=".ledger-", suffix=".tmp", dir=d)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as f:
            f.write("".join(lines))
        try:
            os.chmod(tmp, stat.S_IMODE(os.stat(path).st_mode))
        except OSError:
            pass
        _replace_with_retry(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


class Ledger:
    def __init__(self, path):
        self.path = path
        with open(path, encoding="utf-8", newline="") as f:
            self.text = f.read()
        self.lines = self.text.splitlines(keepends=True)
        self.mask = _fence_mask(self.lines)
        self.eol = "\r\n" if "\r\n" in self.text else "\n"
        self.done_path = done_path_of(self.path)
        try:
            st = os.lstat(self.done_path)
        except FileNotFoundError:
            st = None
        if st is not None:
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                raise LedgerError(f"done file is not a regular file: {self.done_path}")
            with open(self.done_path, encoding="utf-8", newline="") as f:
                done_text = f.read()
            self.done_lines = done_text.splitlines(keepends=True)
            self.done_mask = _fence_mask(self.done_lines)
            self.done_eol = "\r\n" if "\r\n" in done_text else self.eol
            self.done_exists = True
        else:
            self.done_lines = []
            self.done_mask = []
            self.done_eol = self.eol
            self.done_exists = False
        self.live_dirty = False
        self.done_dirty = False

    def _items_in(self, lines, mask):
        for i, line in enumerate(lines):
            if mask[i]:
                m = ITEM_RE.match(split_eol(line)[0])
                if m:
                    yield i, m

    def items(self):
        """(index, match) for every item line outside fences in live."""
        return self._items_in(self.lines, self.mask)

    def done_items(self):
        """(index, match) for every item line outside fences in .done.md."""
        return self._items_in(self.done_lines, self.done_mask)

    def _block_end(self, lines, mask, i):
        j = i + 1
        while j < len(lines) and mask[j]:
            line = lines[j]
            body = split_eol(line)[0]
            if (
                HINT_RE.match(body)
                and not ITEM_RE.match(body)
                and not line.lstrip().startswith("```")
            ):
                j += 1
            else:
                break
        return j

    def find(self, ident, prefer_live=False):
        ident = str(ident).upper() if str(ident).lower() == "v" else str(int(ident))
        live_hits = [i for i, m in self.items() if m.group("id") == ident]
        done_hits = [i for i, m in self.done_items() if m.group("id") == ident]
        if len(live_hits) > 1:
            raise LedgerError(
                f"item {ident} is ambiguous in {self.path} (lines "
                + ", ".join(str(i + 1) for i in live_hits) + ")"
            )
        if not live_hits and not done_hits:
            raise LedgerError(f"item {ident} not found in {self.path}")
        if not live_hits:
            if len(done_hits) > 1:
                raise LedgerError(
                    f"item {ident} is ambiguous in {self.done_path} (lines "
                    + ", ".join(str(i + 1) for i in done_hits) + ")"
                )
            return ("done", done_hits[0]), ident
        if not done_hits:
            return ("live", live_hits[0]), ident
        if prefer_live:
            return ("live", live_hits[0]), ident
        li = live_hits[0]
        if self.is_open(li, "live"):
            return ("live", li), ident
        if len(done_hits) == 1:
            di = done_hits[0]
            if _rest_matches(_item_rest(self.done_lines[di]), _item_rest(self.lines[li])):
                return ("live", li), ident
        if len(done_hits) > 1:
            raise LedgerError(
                f"item {ident} is ambiguous in {self.done_path} (lines "
                + ", ".join(str(i + 1) for i in done_hits) + ")"
            )
        raise LedgerError(
            f"item {ident} is ambiguous (in {self.path} line {li + 1} "
            f"and {self.done_path} line {done_hits[0] + 1})"
        )

    def is_open(self, i, kind="live"):
        lines = self.lines if kind == "live" else self.done_lines
        return bool(OPEN_ITEM_RE.match(split_eol(lines[i])[0]))

    def set_line(self, i, body, kind="live"):
        lines = self.lines if kind == "live" else self.done_lines
        lines[i] = body + split_eol(lines[i])[1]

    def sweep_closed(self):
        self.mask = _fence_mask(self.lines)
        extracted = []
        kept = []
        i = 0
        n = len(self.lines)
        while i < n:
            line = self.lines[i]
            if self.mask[i]:
                m = ITEM_RE.match(split_eol(line)[0])
                if m and m.group("box") in _CLOSED_BOXES:
                    end = self._block_end(self.lines, self.mask, i)
                    raw_id = m.group("id")
                    norm_id = "V" if raw_id.upper() == "V" else str(int(raw_id))
                    extracted.append((norm_id, line, self.lines[i:end]))
                    i = end
                    continue
            kept.append(line)
            i += 1
        if not extracted:
            return False
        self.lines = kept
        for norm_id, item_line, block_lines in extracted:
            norm_block = [split_eol(l)[0] + self.done_eol for l in block_lines]
            item_rest = _item_rest(item_line)
            replaced = False
            for di, dm in self.done_items():
                d_raw = dm.group("id")
                d_norm = "V" if d_raw.upper() == "V" else str(int(d_raw))
                if d_norm == norm_id and _rest_matches(_item_rest(self.done_lines[di]), item_rest):
                    dj = self._block_end(self.done_lines, self.done_mask, di)
                    self.done_lines[di:dj] = norm_block
                    self.done_mask = _fence_mask(self.done_lines)
                    replaced = True
                    break
            if not replaced:
                if self.done_lines and not self.done_lines[-1].endswith(("\n", "\r")):
                    self.done_lines[-1] += self.done_eol
                self.done_lines.extend(norm_block)
                self.done_mask = _fence_mask(self.done_lines)
        insert_ledger_refs(self.lines, self.path, self.eol)
        self.mask = _fence_mask(self.lines)
        self.done_mask = _fence_mask(self.done_lines)
        self.live_dirty = True
        self.done_dirty = True
        return True

    def save(self):
        if self.done_dirty:
            _save_file(self.done_path, self.done_lines)
            self.done_dirty = False
        if self.live_dirty:
            _save_file(self.path, self.lines)
            self.live_dirty = False


def _check_len(body, ident):
    """Refuse an item line over the limit (text and notes together)."""
    if len(body) > ITEM_LINE_MAX:
        raise LedgerError(item_line_refusal(ident, len(body)))


def _require_open(led, loc, ident, verb):
    kind, i = loc
    if kind != "live" or not led.is_open(i, "live"):
        lines = led.lines if kind == "live" else led.done_lines
        box = ITEM_RE.match(split_eol(lines[i])[0]).group("box")
        state = {"x": "already done", "X": "already done", "~": "deferred"}.get(box, f"[{box}]")
        raise LedgerError(f"item {ident} is not open ({state}); cannot {verb} it")


def cmd_status(led, args):
    # Same open-item test as the stop guard, id or not.
    rows = [split_eol(l)[0].strip() for i, l in enumerate(led.lines)
            if led.mask[i] and OPEN_ITEM_RE.match(split_eol(l)[0])]
    print(f"{led.path}: {len(rows)} open item(s)")
    for r in rows:
        print(f"  {r}")
    return None


def cmd_mark(led, args):
    loc, ident = led.find(args.n, prefer_live=True)
    if ident == "V" and not args.verifier:
        raise LedgerError("V. is closed only by the fresh verifier — "
                          "it runs `ledger mark V --verifier`")
    _require_open(led, loc, ident, "mark")
    i = loc[1]
    body = split_eol(led.lines[i])[0].replace("[ ]", "[x]", 1)
    if args.note:
        body += f" — {args.note}"
        _check_len(body, ident)
    led.set_line(i, body, "live")
    led.live_dirty = True
    led.sweep_closed()
    return f"marked {ident}: {body.strip()}"


def cmd_defer(led, args):
    loc, ident = led.find(args.n, prefer_live=True)
    _require_open(led, loc, ident, "defer")
    i = loc[1]
    m = ID_RE.match(split_eol(led.lines[i])[0])
    pre = m.group("pre").replace("[ ]", "[~]", 1)
    body = f"{pre}deferred: {args.reason} — {m.group('rest')}"
    _check_len(body, ident)
    led.set_line(i, body, "live")
    led.live_dirty = True
    led.sweep_closed()
    return f"deferred {ident}: {body.strip()}"


def cmd_add(led, args):
    items = list(led.items())
    done_items = list(led.done_items())
    nums = [int(m.group("id")) for _, m in items + done_items if m.group("id") != "V"]
    new_n = max(nums, default=0) + 1
    v = [(i, m) for i, m in items if m.group("id") == "V"]
    if v:
        at, indent = v[0][0], v[0][1].group("pre")[:-2]
    elif items:
        at = led._block_end(led.lines, led.mask, items[-1][0])
        indent = items[-1][1].group("pre")[:-2]
    else:
        at, indent = len(led.lines), ""
    new = f"{indent}- [ ] {new_n}. {args.text}"
    _check_len(new, new_n)
    if at == len(led.lines):
        # Appending at EOF: keep the file's trailing-newline state.
        if led.lines and not split_eol(led.lines[-1])[1]:
            led.lines[-1] += led.eol
            led.lines.append(new)
        else:
            led.lines.append(new + led.eol)
    else:
        led.lines.insert(at, new + led.eol)
    led.live_dirty = True
    led.sweep_closed()
    return f"added {new_n}: {new.strip()}"


def cmd_note(led, args):
    loc, ident = led.find(args.n, prefer_live=False)
    kind, i = loc
    lines = led.lines if kind == "live" else led.done_lines
    body = split_eol(lines[i])[0] + f" — {args.text}"
    _check_len(body, ident)
    led.set_line(i, body, kind)
    if kind == "live":
        led.live_dirty = True
        led.sweep_closed()
    else:
        led.done_dirty = True
    return f"noted {ident}: {body.strip()}"


def build_parser():
    p = argparse.ArgumentParser(prog="ledger", description=__doc__.split("\n")[0])
    p.add_argument("-f", "--file", dest="file", default=None, help="ledger path")
    sub = p.add_subparsers(dest="cmd")
    sub.required = True

    def sp(name, fn, help_):
        s = sub.add_parser(name, help=help_)
        s.add_argument("-f", "--file", dest="file", default=argparse.SUPPRESS,
                       help="ledger path")
        s.set_defaults(fn=fn)
        return s

    sp("status", cmd_status, "list open items")
    s = sp("mark", cmd_mark, "tick an open item [ ] -> [x]")
    s.add_argument("n")
    s.add_argument("note", nargs="?")
    s.add_argument("--verifier", action="store_true", help="required to tick V.")
    s = sp("defer", cmd_defer, "defer an open item with a reason")
    s.add_argument("n")
    s.add_argument("reason")
    s = sp("add", cmd_add, "append a new open item before V.")
    s.add_argument("text")
    s = sp("note", cmd_note, "append a note, state unchanged")
    s.add_argument("n")
    s.add_argument("text")
    return p


def main(argv=None):
    for stream in (sys.stdout, sys.stderr):
        try:
            # cp1252 consoles on Windows (python -E drops PYTHONUTF8): the callers decode UTF-8
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass
    args = build_parser().parse_args(argv)
    if getattr(args, "n", None) is not None and not re.fullmatch(r"\d+|[vV]", args.n):
        print(f"ledger: item must be a number or V, got {args.n!r}", file=sys.stderr)
        return 2
    for name in ("note", "reason", "text"):
        val = getattr(args, name, None)
        if val is not None and ("\n" in val or "\r" in val):
            print(f"ledger: {name} must not contain \\n or \\r "
                  "(no multi-line text arguments)", file=sys.stderr)
            return 2
    try:
        led = Ledger(resolve(args.file))
        msg = args.fn(led, args)
        if msg:
            led.save()
            print(msg)
    except LedgerError as e:
        print(f"ledger: {e}", file=sys.stderr)
        return 1
    except (OSError, UnicodeDecodeError) as e:
        print(f"ledger: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
