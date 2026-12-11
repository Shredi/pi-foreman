"""Fuzz bridge of the TypeScript guard ports (scripts/parity_fuzz.mjs): one-string-argument functions over the Python guards.

The fuzz bridge the parity fuzz tests use (it holds no TestCase). The fuzz runner calls `getattr(module, func)(text)` and the guards expose regexes, a list function and a stdin/stdout `main`;
these wrappers give each of them the one-string shape. Temporary migration code (removed with ledger_guard_spawn.py / ledger_guard_stop.py).
"""
import contextlib
import importlib.util
import io
import json
import os
import re
import shutil
import sys
import tempfile
import time

_SCRIPTS = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "core", "scripts")
_MODULES = {}


def _load(name):
    if name not in _MODULES:
        spec = importlib.util.spec_from_file_location(name, os.path.join(_SCRIPTS, name + ".py"))
        mod = importlib.util.module_from_spec(spec)
        sys.modules.setdefault(name, mod)
        spec.loader.exec_module(mod)
        _MODULES[name] = mod
    return _MODULES[name]


_PREFIXES = ["- [ ] 1. ", "* [ ] x", "```", "  - [ ]", "- [x] 2. ", "\t* [ ] ", "- [~] 3. deferred: ", "- [ ]"]


def _ledgerize(text):
    """The fuzz alphabet has no ledger syntax, so each input is turned into ledger-like lines: a bullet or fence prefix at the start and after some characters.
    Deterministic in the text; the TypeScript target (test/parity-fuzz-targets.ts `ledgerize`) does the same."""
    out = [_PREFIXES[len(text) % len(_PREFIXES)]]
    for i, ch in enumerate(text):
        out.append(ch)
        if (ord(ch) + i) % 5 == 0:
            out.append("\n" + _PREFIXES[(ord(ch) * 31 + i) % len(_PREFIXES)])
    return "".join(out)


def spawn_open_item_re(text):
    """ledger_guard_spawn.OPEN_ITEM_RE as the guard applies it (`re.findall(OPEN_ITEM_RE, text, flags=re.M)`)."""
    return re.findall(_load("ledger_guard_spawn").OPEN_ITEM_RE, _ledgerize(text), flags=re.M)


def stop_open_item_re(text):
    """ledger_guard_stop.OPEN_ITEM_RE.findall."""
    return _load("ledger_guard_stop").OPEN_ITEM_RE.findall(_ledgerize(text))


def stop_fence_mask(text):
    """ledger_guard_stop._fence_mask over the lines of the text, as `_outside_fences` calls it."""
    return _load("ledger_guard_stop")._fence_mask(_ledgerize(text).splitlines())


_STARTED_PADS = ["", "\x1c", "\x1f", " ", "\u00a0", "\x1e", "\x1d", "\u2003"]


def _started(text):
    """The marker `started` of the whole-guard runs: the far-future time as text, padded by whitespace-like characters picked from the input (U+001C-U+001F among them: float() keeps them)."""
    n = len(text)
    return _STARTED_PADS[n % len(_STARTED_PADS)] + "4102444800" + _STARTED_PADS[(n * 7 + 3) % len(_STARTED_PADS)]


def _whole(name, payload, text):
    """Runs `main()` of the guard in a fresh sandbox (cwd with a .git and a ledger holding `text`, a bound marker, own temp and home dirs)."""
    mod = _load(name)
    base = os.path.realpath(tempfile.mkdtemp(prefix="pf-fuzz-guard-"))
    saved = (os.getcwd(), dict(os.environ), tempfile.tempdir, sys.stdin, sys.stdout, sys.stderr)
    try:
        cwd, tmp, home = (os.path.join(base, d) for d in ("cwd", "tmp", "home"))
        for d in (cwd, tmp, home, os.path.join(cwd, ".workflow")):
            os.makedirs(d)
        open(os.path.join(cwd, ".git"), "w", encoding="utf-8").close()
        ledger = os.path.join(cwd, ".workflow", "LEDGER-x.md")
        with open(ledger, "w", encoding="utf-8", newline="") as f:
            f.write(_ledgerize(text))
        old = time.time() - 86400  # untouched since before the session: a closed ledger is stale
        os.utime(ledger, (old, old))
        with open(os.path.join(tmp, "fable-orch-model-s1.json"), "w", encoding="utf-8") as f:
            json.dump({"ledger": ".workflow/LEDGER-x.md", "started": _started(text)}, f)
        os.chdir(cwd)
        os.environ.clear()
        os.environ.update({"TMPDIR": tmp, "HOME": home, "FABLE_ORCH_METRICS": "0", "FABLE_ORCH_SWARM_CLEANUP": "0", "FABLE_ORCH_TEAMMATE_STOP": "1"})
        tempfile.tempdir = None
        out, err = io.StringIO(), io.StringIO()
        sys.stdin = io.StringIO(payload)
        rc = 0
        try:
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                mod.main()
        except SystemExit as e:
            rc = e.code or 0
        # the real script writes in text mode: "\n" becomes os.linesep on the wire (CRLF on Windows), as the TS port's wire() does; the StringIO keeps "\n"
        return {"rc": rc, "out": out.getvalue().replace(base, "<d>").replace("\n", os.linesep), "err": err.getvalue().replace(base, "<d>").replace("\n", os.linesep)}
    finally:
        os.chdir(saved[0])
        os.environ.clear()
        os.environ.update(saved[1])
        tempfile.tempdir = saved[2]
        sys.stdin, sys.stdout, sys.stderr = saved[3:]
        shutil.rmtree(base, ignore_errors=True)


SPAWN_PAYLOAD = json.dumps({"tool_name": "Agent", "tool_input": {"prompt": "x" * 2000}, "session_id": "s1"})
STOP_PAYLOAD = json.dumps({"session_id": "s1"})


def whole_spawn(text):
    """The whole spawn gate on a 2000-char Agent prompt, the text being the bound ledger (marker started in the far future: a closed ledger is stale)."""
    return _whole("ledger_guard_spawn", SPAWN_PAYLOAD, text)


def whole_stop(text):
    """The whole Stop gate, the text being the bound ledger."""
    return _whole("ledger_guard_stop", STOP_PAYLOAD, text)
