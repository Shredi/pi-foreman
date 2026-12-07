"""Suite guard: point the agent dir at a per-run temp dir before any test runs, so retro/backlog/sync
code that falls back to the default never writes into the real ~/.pi/agent. Imported by every test
module that reaches scripts/ (and by tests/__init__.py)."""
import atexit
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

# A child sandbox or a running session leaks its own settings into the suite (git url rewrites,
# the session model, subagent markers); tests assume a clean environment.
# The session variables and prefix families come from session-env.json, the list the node preload
# also reads. Test switches (PI_FOREMAN_LIVE_SMOKE, PI_FOREMAN_DOCS_ROOT, PI_FOREMAN_PYTHON, ...) survive.
# PI_CODING_AGENT_DIR is not scrubbed here: the guard below sets it.
_SPEC = json.loads((Path(__file__).resolve().parent.parent / "extensions" / "core-adapter" / "test" / "session-env.json").read_text("utf-8"))
SESSION_VARS = tuple(k for k in _SPEC["keys"] if k != "PI_CODING_AGENT_DIR")
SESSION_PREFIXES = tuple(_SPEC["prefixes"])
for _k in list(os.environ):
    if (_k.startswith(("GIT_CONFIG_KEY_", "GIT_CONFIG_VALUE_", *SESSION_PREFIXES)) or _k == "GIT_CONFIG_COUNT"
            or _k in SESSION_VARS):
        del os.environ[_k]

# A direct run (no foreman_test_run.mjs, no node preload above it) gets its own run root, removed at exit; the Node runner does the sweep.
if not os.environ.get("FOREMAN_TEST_TMP_ROOT"):
    _base = tempfile.gettempdir()
    if sys.platform == "win32" or os.path.realpath(_base) == "/tmp" or os.path.realpath(_base).startswith("/tmp/"):
        _base = os.path.join(os.path.expanduser("~"), ".cache", "pi-foreman-tests")
    os.makedirs(_base, exist_ok=True)
    _root = tempfile.mkdtemp(prefix="pf-run-", dir=_base)
    os.environ["FOREMAN_TEST_TMP_ROOT"] = _root
    os.environ["PI_FOREMAN_TEST_TMP"] = _root
    if sys.platform != "win32":
        for _v in ("TMPDIR", "TMP", "TEMP"):
            os.environ[_v] = _root
    tempfile.tempdir = None
    atexit.register(shutil.rmtree, _root, True)

if not os.environ.get("PI_FOREMAN_TEST_AGENT_DIR"):
    _dir = tempfile.mkdtemp(prefix="pi_foreman_test_agent_")
    os.environ["PI_FOREMAN_TEST_AGENT_DIR"] = _dir
    os.environ["PI_CODING_AGENT_DIR"] = _dir
    atexit.register(shutil.rmtree, _dir, True)
AGENT_DIR = os.environ["PI_CODING_AGENT_DIR"]

# Cover switch (scripts/parity_cov.mjs): with the key set, every Python child a test starts that does not run through the parity hook is noted to
# <key>/not-followed-<pid>.jsonl ({argv, caller}), so the coverage report can list what its cover run does not follow. Unset: nothing else happens.
# Best effort: no failure here may reach a test. The file loads under two names (_isolation, tests._isolation), so a marker on sys installs the hook once.
_COVER_DIR = os.environ.get("PI_FOREMAN_PARITY_COVER")
_COVER_MARK = "_pi_foreman_cover_audit"
if _COVER_DIR and not hasattr(sys, _COVER_MARK):
    try:
        setattr(sys, _COVER_MARK, True)
        _HERE = os.path.normcase(os.path.realpath(__file__))
        _TESTS = os.path.dirname(_HERE) + os.sep
        _HOOK = os.path.realpath(os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(__file__))), "scripts", "parity_hook.py"))

        def _cover_audit(event, args):
            try:
                if event != "subprocess.Popen":
                    return
                executable, argv = args[0], args[1]
                if isinstance(argv, (str, bytes, os.PathLike)):
                    argv = os.fsdecode(argv).split()
                argv = [os.fsdecode(a) for a in argv]
                first = os.fsdecode(executable) if executable else (argv[0] if argv else "")
                names = (os.path.basename(first).lower(), os.path.basename(argv[0]).lower() if argv else "")
                if not any("python" in n for n in names) and os.path.normcase(first) != os.path.normcase(sys.executable):
                    return
                if any(os.path.realpath(a) == _HOOK for a in argv):
                    return
                caller = None
                f = sys._getframe(1)
                while f is not None:
                    n = os.path.normcase(os.path.realpath(f.f_code.co_filename))
                    if n.startswith(_TESTS) and n != _HERE:
                        caller = "%s:%d" % (os.path.relpath(n, os.path.dirname(os.path.dirname(_HERE))).replace(os.sep, "/"), f.f_lineno)
                        break
                    f = f.f_back
                os.makedirs(_COVER_DIR, exist_ok=True)
                with open(os.path.join(_COVER_DIR, "not-followed-%d.jsonl" % os.getpid()), "a", encoding="utf-8") as fh:
                    fh.write(json.dumps({"argv": argv, "caller": caller}) + "\n")
            except Exception:
                pass

        sys.addaudithook(_cover_audit)
    except Exception:
        pass
