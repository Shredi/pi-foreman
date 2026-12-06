"""Parity recorder hook of the ts move (temporary: deleted when the harness Python is removed).

record mode: parity_hook.py record --dir <abs parity dir> --entry <adapter|launcher:name> [--detached] -- <script> <args...>
    Runs <script> in this process (runpy.run_path, __main__) and writes one record per call to <dir>/corpus: input, files read, effects, output.
cover mode:  parity_hook.py cover --out <dir> -- <script> <args...>   |   cover --out <dir> -m <module> <args...>
    Runs the target under sys.monitoring line events and writes <dir>/<pid>-<n>.json with {file: [lines]} for files under the package root.

A fault in the hook never changes what the script does: every hook action sits in a try, a fault stops capture for the call and adds one line to
<dir>/hook-errors.log. Records are never written inside a git work tree. Standard library only.
"""
import os
import sys

# ---- caps (constants) ----
BLOB_CAP = 256 * 1024
RECORD_CAP = 2 * 1024 * 1024
HASH_MAX = RECORD_CAP  # a file above this is not even hashed (size only)
DAY_CAP = 2000
TOTAL_CAP = 500 * 1024 * 1024
TIME_LIMIT_S = 0.2
LIST_CAP = 2000
FORMAT_VERSION = 1

HOOK_FILE = os.path.abspath(__file__)
PKG_ROOT = os.path.dirname(os.path.dirname(HOOK_FILE))
ENV_ALLOW_EXACT = {"PI_CODING_AGENT_DIR", "CLAUDE_CODE_SESSION_ID", "PI_SESSION_ID", "NO_COLOR", "TMPDIR", "TEMP", "TMP", "HOME", "USERPROFILE"}
ENV_ALLOW_PREFIX = ("PI_FOREMAN_", "FABLE_ORCH_", "LEDGER", "HERDR_", "HC_")
WRITE_MODE_CHARS = set("wax+")

def apply_test_caps(spec):
    """Test only (PI_FOREMAN_TEST_AGENT_DIR set and the parity dir inside it): `blob=N,record=N,day=N,total=N` shrinks the caps."""
    global BLOB_CAP, RECORD_CAP, DAY_CAP, TOTAL_CAP
    for part in spec.split(","):
        k, _, v = part.partition("=")
        if v.isdigit():
            if k == "blob":
                BLOB_CAP = int(v)
            elif k == "record":
                RECORD_CAP = int(v)
            elif k == "day":
                DAY_CAP = int(v)
            elif k == "total":
                TOTAL_CAP = int(v)


# ---- masking (port of trace.ts redactWith and safe_ops.py TOKEN_RX / REDACT) ----
# JS `\s` (also NBSP, U+FEFF and the other Unicode spaces); the trace.ts rules compile with re.ASCII, so `\s` is written out.
_WS = r"\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
_S = "[" + _WS + "]"
_NS = "[^" + _WS + "]"
_PH_RX = None


def _rx(pattern, flags=0):
    import re
    return re.compile(pattern, flags)


_RX_CACHE = {}


def _cached(key, pattern, flags=0):
    r = _RX_CACHE.get(key)
    if r is None:
        r = _RX_CACHE[key] = _rx(pattern, flags)
    return r


def _is_placeholder(v):
    return v.startswith("\u00abmasked:") and v.endswith("\u00bb") and len(v) == 26


def redact_with(text, file_text, ph):
    """The rules of trace.ts redactWith (home replacement excluded) with `ph(secret)` as the replacement of a hit; `ph` returns the text."""
    import re
    A = re.ASCII
    I = re.ASCII | re.IGNORECASE
    low = text.lower()
    out = text

    def keyish(m):
        t = m.group(0)
        return ph(t) if len(set(t)) >= 6 else t

    # authorization; file text keeps a value that starts a command substitution
    if "authorization" in low:
        def auth(m):
            val = m.group(3)
            if file_text and (val.startswith("$(") or val.startswith("${") or val.startswith("`")):
                return m.group(0)
            return m.group(1) + ph(val)
        out = _cached("auth", "(authorization" + _S + "*[:=]" + _S + "*)((?:(?:bearer|basic|token)" + _S + "*)?)([^" + _WS + "'\"]+)", I).sub(auth, out)
    if "bearer" in low:
        out = _cached("bearer", r"\bbearer" + _S + r"+[A-Za-z0-9._~+/=-]+", I).sub(lambda m: "Bearer " + ph(m.group(0)), out)
    if any(w in low for w in ("token", "key", "password", "passwd", "secret", "pwd")):
        if file_text:
            words = r"token|password|passwd|secret|pwd|[_-]key|api-?key|access-?key|private-?key"
            value = "(?:\"(?:\\\\.|[^\"\\\\])*\"?|'[^']*'?|[^" + _WS + "'\"&;|<>]+)"
            rx = _cached("assign_t", "(?<![A-Za-z0-9_-])((?:[A-Za-z0-9_-]*(?:" + words + "))" + _S + "*[=:]" + _S + "*)(" + value + ")", I)
        else:
            value = "(?:\"(?:\\\\.|[^\"\\\\])*\"?|'[^']*'?|[^" + _WS + "'\"&;]+)"
            rx = _cached("assign", "(?<![A-Za-z0-9_-])((?:[A-Za-z0-9_-]*(?:token|key|password|passwd|secret|pwd))" + _S + "*[=:]" + _S + "*)(" + value + ")", I)
        out = rx.sub(lambda m: m.group(1) + ph(m.group(2)), out)
    if "://" in low:
        # fixed-width lookbehind of the variable-length trace.ts rule: one scheme character before `://` is enough, no length limit on the userinfo
        out = _cached("userinfo", "(?<=[a-z0-9+.-]://)[^" + _WS + "/@'\"]+@", I).sub(lambda m: ph(m.group(0)[:-1]) + "@", out)
    if "-" in low:  # the flag is `-` plus up to 8 letters plus u/U (`-vu`, `-sU`, `-Xu`) or `--user`: the only literal every form shares is the dash
        # curl/wget `-u`/`-U`/`-vu user:pass` (quoted or not), `--user[=]`, `--proxy-user[=]`
        lead = "(?:^|[" + _WS + ";|&(])"
        ws8 = _S + "{0,8}"
        nq = "[^\"" + _WS + ":]{0,256}"
        ns = "[^'" + _WS + ":]{0,256}"
        nn = "[^" + _WS + ":'\"]{0,256}"
        rx = _cached("curlu", "(" + lead + "(?:-[A-Za-z]{0,8}[uU]" + ws8 + "|--(?:proxy-)?user(?:" + _S + "{1,8}|=)))(?:(\"" + nq + ":)(?:\\\\.|[^\"\\\\])*|('" + ns + ":)[^']*|((?:\"" + nq + "\"|'" + ns + "'|" + nn + "):)(?:\"[^\"]*\"?|'[^']*'?|(?:\\\\.|[^" + _WS + "'\"\\\\])+))", A)

        def curlu(m):
            p = m.group(1)
            keep = m.group(2) or m.group(3) or m.group(4) or ""
            return p + keep + ph(m.group(0)[len(p) + len(keep):])
        out = rx.sub(curlu, out)
    if "password" in low:
        lead = "(?:^|[" + _WS + ";|&(])"
        out = _cached("pwflag", "(" + lead + "--(?:http-|ftp-|proxy-)?password(?:" + _S + "{1,8}|=))(\"(?:\\\\.|[^\"\\\\])*\"?|'[^']*'?|[^" + _WS + "'\"]+)", A).sub(lambda m: m.group(1) + ph(m.group(2)), out)
    if "authorization" in low and ("response" in low or "signature" in low):
        # on an Authorization line the Digest `response=` and AWS4 `Signature=` values are the credential (file text rule; applied to all text, masking more is allowed)
        rx = _cached("digest", "(authorization" + _S + "*[:=][^\\n]{0,300}?\\b(?:response|signature)" + _S + "*=" + _S + "*)(\"[^\"]*\"?|'[^']*'?|[^" + _WS + "'\",;]+)", I)
        out = rx.sub(lambda m: m.group(1) + ph(m.group(2)), out)
    if file_text:
        return out
    if "akia" in low or "asia" in low:
        out = _cached("akia", r"\b(?:AKIA|ASIA)[A-Z0-9]{12,}\b", A).sub(lambda m: ph(m.group(0)), out)
    if any(w in low for w in ("ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "npm_", "glpat-", "sk-", "xox")):
        out = _cached("tokens", r"\b(?:gh[pousr]_|github_pat_|npm_|glpat-|sk-|xox[abprs]-)[A-Za-z0-9_-]{6,}", A).sub(lambda m: ph(m.group(0)), out)
    if "aiza" in low:
        out = _cached("aiza", r"\bAIza[A-Za-z0-9_-]{6,}", A).sub(lambda m: ph(m.group(0)), out)
    if _cached("hex24", r"[0-9a-fA-F]{24}", A).search(out):
        out = _cached("hexrun", r"\b[0-9a-fA-F]{24,}\b", A).sub(keyish, out)
    if _cached("run24", r"[A-Za-z0-9+]{24}", A).search(out):
        out = _cached("b64run", r"[A-Za-z0-9+]{24,}={0,2}", A).sub(keyish, out)
    return out


def redact_safe_ops(text, ph):
    """scripts/safe_ops.py TOKEN_RX and REDACT with Unicode semantics; the userinfo rule has a fixed-width lookbehind (the original is quadratic)."""
    low = text.lower()
    out = text
    if "://" in low:
        out = _cached("so_userinfo", r"(?<=[\w+.\-]://)[^/@\s]+@", 0).sub(lambda m: ph(m.group(0)[:-1]) + "@", out)
    token_rx = r"(?<![A-Za-z0-9_])(?:ghp_|gho_|ghs_|ghu_|ghr_|AIza|github_pat_|npm_|glpat-|sk-ant-|xox[bap]-|xoxe[.-])[A-Za-z0-9_\-]{16,}"
    if any(w in out for w in ("ghp_", "gho_", "ghs_", "ghu_", "ghr_", "AIza", "github_pat_", "npm_", "glpat-", "sk-ant-", "xox")):
        out = _cached("so_token", token_rx, 0).sub(lambda m: ph(m.group(0)), out)
    if "AKIA" in out:
        out = _cached("so_akia", r"(?<![A-Z0-9])AKIA[0-9A-Z]{16}(?![A-Z0-9])", 0).sub(lambda m: ph(m.group(0)), out)
    return out


try:
    from _sha2 import sha256 as _sha256  # the hashlib import costs 3 ms (OpenSSL), the builtin module a fraction
except ImportError:  # pragma: no cover
    from hashlib import sha256 as _sha256


def hmac_sha256(key, msg):
    if len(key) > 64:
        key = _sha256(key).digest()
    key = key.ljust(64, b"\0")
    inner = _sha256(bytes(b ^ 0x36 for b in key) + msg).digest()
    return _sha256(bytes(b ^ 0x5C for b in key) + inner).digest()


class Masker:
    def __init__(self, key_path=None, key=None):
        self.key_path = key_path
        self._key = key
        self.hits = 0
        self._seen = None
        self.tick = None  # called between masking steps; raises when the hook's per-call budget is spent

    def key(self):
        if self._key is None:
            self._key = load_or_create_key(self.key_path)
        return self._key

    def ph(self, value):
        if _is_placeholder(value):
            return value
        if self._seen is not None:  # harvesting: remember the secret, the final replacement computes the keyed placeholder once per secret
            self._seen[value] = None
            return "\u00abmasked:0000000000000000\u00bb"
        self.hits += 1
        return "\u00abmasked:" + hmac_sha256(self.key(), value.encode("utf-8", "surrogatepass")).hex()[:16] + "\u00bb"

    def text(self, s):
        out = redact_with(s, False, self.ph)
        return redact_safe_ops(out, self.ph)

    def secret_key_name(self, k):
        import re
        return isinstance(k, str) and _cached("keyname", "(?:token|key|password|passwd|pass|secret|pwd|credentials?|auth|authorization)$|secret", re.ASCII | re.IGNORECASE).search(k) is not None

    def env_value(self, k, v):
        """An environment value masked with its key name in view: a secret-ish name masks the whole value."""
        if self.secret_key_name(k) and v:
            return self.ph(v)
        return self.text(v)

    def _harvest(self, fn, *args):
        """Run `fn` with every secret a rule match would replace collected (in ph) into self._seen."""
        self._seen = {}
        try:
            fn(*args)
            return self._seen
        finally:
            self._seen = None

    def _tick(self):
        if self.tick is not None:
            self.tick()

    def _views(self, s, depth):
        """Harvest the secrets of every view of `s`: the text itself, each JSON string literal decoded (own context, recursively), the whole text with JSON escapes decoded (repeatedly)."""
        self._tick()
        self.text(s)
        if "\\" not in s and '"' not in s:
            return
        import json
        lit = r'"(?:[^"\\\n]|\\.)*"'
        rx = _cached("jsonlit", "(" + lit + ")(" + _S + "*:" + _S + "*)(" + lit + ")|(" + lit + ")", 0)

        def dec(t):
            if "\\" not in t:
                return t[1:-1]
            try:
                v = json.loads(t)
            except ValueError:
                return None
            return v if isinstance(v, str) else None

        def one(v):
            self._tick()
            if v:
                self._views(v, depth - 1) if depth > 0 else self.text(v)

        for m in rx.finditer(s):
            self._tick()
            if m.group(4) is not None:
                if "\\" in m.group(4):
                    one(dec(m.group(4)))
                continue
            k, v = dec(m.group(1)), dec(m.group(3))
            if v and k is not None and self.secret_key_name(k):
                self.ph(v)
            elif "\\" in m.group(3):
                one(v)
            if k and "\\" in m.group(1):
                one(k)
        run = _cached("jsonrun", "(?:" + lit + ")(?:" + _S + "*," + _S + "*" + lit + ")+", 0)  # a JSON array of strings is an argv: its elements space-joined are one view
        for m in run.finditer(s):
            self._tick()
            vals = [dec(t) for t in _cached("jsonlit1", lit, 0).findall(m.group(0))]
            if None not in vals:
                one(" ".join(vals))
        cur = s
        for _ in range(depth):
            nxt = _cached("jsonesc", r'\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})', 0).sub(_unesc, cur)
            if nxt == cur:
                break
            cur = nxt
            self._tick()
            self.text(cur)

    def mask_views(self, s, extra=()):
        """`s` with every secret any view of it (and of the `extra` views) masks replaced, in all its JSON-escaped forms; untouched bytes stay as they are."""
        def run():
            self._views(s, DEPTH)
            for e in extra:
                self._views(e, DEPTH)
        seen = self._harvest(run)
        return _replace_secrets(s, seen, self.ph, self._tick)

    def argv(self, args):
        """A list of arguments: each masked with the secrets of the whole space-joined argv in view (`--password` `x` as two elements)."""
        args = list(args)
        if len(args) < 2:
            return [self.mask_views(a) for a in args]
        joined = " ".join(args)
        seen = self._harvest(lambda: ([self._views(a, DEPTH) for a in args], self._views(joined, DEPTH)))
        return [_replace_secrets(a, seen, self.ph, self._tick) for a in args]

    def data(self, b):
        """Bytes in, bytes out; unchanged bytes come back byte-exact. Harvest the secrets of all views, then replace them in the stored bytes."""
        if not b:
            return b
        s = b.decode("utf-8", "surrogateescape")
        out = self.mask_views(s)
        return b if out == s else out.encode("utf-8", "surrogateescape")


DEPTH = 6  # nested JSON escaping followed: one level more than the nested5 probe needs
_UNESC = {'"': '"', "\\": "\\", "/": "/", "b": "\b", "f": "\f", "n": "\n", "r": "\r", "t": "\t"}


def _unesc(m):
    t = m.group(0)[1:]
    return chr(int(t[1:], 16)) if t[0] == "u" else _UNESC[t]


def _replace_unicode_escaped(s, secrets, ph, tick=None):
    """A secret written with `\\uXXXX` escapes for some of its characters (at any nesting) is still the secret: each ASCII character matches itself or its escape."""
    import json
    import re

    def esc(x, d):
        for _ in range(d):
            x = json.dumps(x, ensure_ascii=False)[1:-1]
        return x

    present = {int(h, 16) for h in _cached("uesc", r"\\u([0-9a-fA-F]{4})", 0).findall(s)}  # only the escapes the text holds can hide a character
    todo = [x for x in dict.fromkeys(secrets) if len(x) <= 256 and x.isascii() and x.isprintable() and any(ord(c) in present for c in x)]
    todo.sort(key=len, reverse=True)
    for sec in todo[:300]:
        for d in range(DEPTH + 1):
            if tick is not None:
                tick()
            parts = []
            for c in sec:
                alts = [esc(c, d)]
                for h in ("%04x" % ord(c), "%04X" % ord(c)):
                    alts.extend(esc("\\u" + h, d - k) for k in range(1, d + 1))  # the escape written at layer k is escaped d-k more times
                parts.append("(?:" + "|".join(re.escape(a) for a in dict.fromkeys(alts)) + ")")
            rx = "".join(parts)
            if len(sec) < 6:
                rx = "(?<![A-Za-z0-9])" + rx + "(?![A-Za-z0-9])"
            s = re.sub(rx, lambda m, sec=sec: ph(sec), s)
    return s


def _unquote(x):
    if x[:1] in ("\"", "'"):
        q = x[0]
        x = x[1:-1] if len(x) > 1 and x.endswith(q) else x[1:]
    return x[:-1] if x.endswith("\\") else x  # a trailing backslash is the escape of the next character (the closing `\"` of a JSON string)


def _replace_secrets(s, seen, ph, tick=None):
    """Every occurrence of each harvested secret and of its JSON-escaped forms (up to 4 nestings) becomes its placeholder, longest first; one pass, so a placeholder is never rescanned."""
    import json
    seen = dict.fromkeys(_unquote(x) for x in seen)  # the quotes around a value are syntax of the text, kept so a JSON text stays valid
    forms = {}
    for sec in seen:
        if not sec or _is_placeholder(sec) or not any(c.isalnum() for c in sec):
            continue
        for ascii_only in (False, True):
            f = sec
            for _ in range(DEPTH + 1):
                forms.setdefault(f, sec)
                f = json.dumps(f, ensure_ascii=ascii_only)[1:-1]
    if "\\u" in s:
        s = _replace_unicode_escaped(s, [x for x in seen if x and any(c.isalnum() for c in x) and not _is_placeholder(x)], ph, tick)
    # every occurrence of every form in one scan (a trie walked from each position, so thousands of secrets cost no more than a few), then longest first: an occurrence that overlaps a taken one is dropped
    root = {}
    for f in forms:
        node = root
        for c in f:
            node = node.setdefault(c, {})
        node[""] = f
    spans = []
    n = len(s)
    get = root.get
    for i in range(n):
        if tick is not None and not i & 4095:
            tick()
        node = get(s[i])
        if node is None:
            continue
        j = i + 1
        while True:
            f = node.get("")
            if f is not None and (len(f) >= 6 or not ((i > 0 and s[i - 1].isalnum() and s[i - 1].isascii()) or (j < n and s[j].isalnum() and s[j].isascii()))):
                spans.append((i, j, f))
            if j >= n:
                break
            node = node.get(s[j])
            if node is None:
                break
            j += 1
    if not spans:
        return s
    spans.sort(key=lambda t: (t[0] - t[1], t[0]))
    taken = bytearray(len(s))
    keep = []
    for i, j, f in spans:
        if taken.find(1, i, j) < 0:
            taken[i:j] = b"\1" * (j - i)
            keep.append((i, j, f))
    keep.sort()
    out, pos = [], 0
    for i, j, f in keep:
        out.append(s[pos:i])
        out.append(ph(forms[f]))
        pos = j
    out.append(s[pos:])
    return "".join(out)


def load_or_create_key(path):
    """The mask key: at least 32 bytes. A missing key is created; a shorter one (truncated, racing writer) is replaced atomically. Raises when no valid key can be had."""
    try:
        with open(path, "rb") as f:
            k = f.read()
        if len(k) >= 32:
            return k
    except FileNotFoundError:
        pass
    k = os.urandom(32)
    mkdirs700(os.path.dirname(path))
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        with open(path, "rb") as f:
            k2 = f.read()
        if len(k2) >= 32:
            return k2
        write_atomic(path, k)  # a short key is replaced, never used
        return k
    with os.fdopen(fd, "wb") as f:
        f.write(k)
    return k


# ---- small file helpers ----
def mkdirs700(path):
    path = os.path.abspath(path)
    todo = []
    while path and not os.path.isdir(path):
        todo.append(path)
        parent = os.path.dirname(path)
        if parent == path:
            break
        path = parent
    for p in reversed(todo):
        try:
            os.mkdir(p, 0o700)
        except FileExistsError:
            pass


def write_atomic(path, data):
    tmp = path + ".tmp%d" % os.getpid()
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def inside_git_tree(path):
    """True when the path, or its real path (symlinks resolved; the nearest existing parent's when the dir does not exist yet), lies in a git work tree."""
    for p in (os.path.abspath(path), os.path.realpath(path)):
        while True:
            if os.path.lexists(os.path.join(p, ".git")):
                return True
            parent = os.path.dirname(p)
            if parent == p:
                break
            p = parent
    return False


def now_iso(t=None):
    import time
    t = time.time() if t is None else t
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(t)) + ".%03dZ" % int((t % 1) * 1000)


def log_error(parity_dir, module, exc, masker=None):
    """One line to <dir>/hook-errors.log; never inside a git work tree; never raises."""
    try:
        if not parity_dir or inside_git_tree(parity_dir):
            return
        msg = "%s: %s" % (type(exc).__name__, exc) if isinstance(exc, BaseException) else str(exc)
        msg = msg.replace("\r", " ").replace("\n", " ")
        try:
            if masker is not None:
                msg = masker.text(msg)
        except BaseException:
            msg = type(exc).__name__
        mkdirs700(parity_dir)
        with open(os.path.join(parity_dir, "hook-errors.log"), "a", encoding="utf-8", errors="replace") as f:
            f.write("%s %s %s\n" % (now_iso(), module, msg[:300]))
    except BaseException:
        pass


# ---- state of one recorded call ----
class Budget(Exception):
    pass


def inside_dir(path, root):
    """True when `path` is `root` or lies below it (a path-component check, not a string prefix)."""
    if not root:
        return False
    try:
        return os.path.commonpath([os.path.abspath(path), os.path.abspath(root)]) == os.path.abspath(root)
    except ValueError:
        return False


class Rec:
    def __init__(self, parity_dir, entry, detached, script, args):
        import time
        self.dir = parity_dir
        self.entry = entry
        self.detached = detached
        self.script = script
        self.args = list(args)
        self.module = os.path.splitext(os.path.basename(script))[0]
        self.perf = time.perf_counter
        self.spent = 0.0
        self.busy = False
        self._t0 = 0.0
        self.active = False
        self.off = False
        self.logged = False
        self.faults = []
        self.masker = Masker(os.path.join(parity_dir, "mask.key"))
        self.masker.tick = self._budget_tick
        self.reads = []
        self.read_paths = set()
        self.write_paths = set()
        self.listed = set()
        self.lists = []
        self.effects = []
        self.children = []
        self.flags2 = {"masked": False, "capped": False, "interactive": False, "detached": detached, "network": False, "partialIO": False}
        self.depth = 0
        self.streams = {}
        self.secret_paths = None
        self.env_secret_paths = set()
        self.prefixes = None
        self.test_agent = inside_dir(parity_dir, os.environ.get("PI_FOREMAN_TEST_AGENT_DIR"))
        self.fault_injection = os.environ.get("PI_FOREMAN_PARITY_TEST_FAULT") if self.test_agent else None
        self.sleep_ms = 0
        if self.test_agent:
            apply_test_caps(os.environ.get("PI_FOREMAN_PARITY_TEST_CAPS") or "")
            try:
                self.sleep_ms = int(os.environ.get("PI_FOREMAN_PARITY_TEST_SLEEP_MS") or 0)
            except ValueError:
                self.sleep_ms = 0

    # -- budget and faults --
    def fault(self, exc):
        if not self.off:
            self.off = True
        if not self.logged:
            self.logged = True
            log_error(self.dir, self.module, exc, self.masker)

    def check(self):
        live = self.spent + (self.perf() - self._t0 if self.busy else 0.0)
        if live > TIME_LIMIT_S and not self.off:
            self.fault(Budget("hook time limit of %d ms exceeded" % int(TIME_LIMIT_S * 1000)))
        return self.off

    def _budget_tick(self):
        if self.check():
            raise Budget("hook time limit of %d ms exceeded" % int(TIME_LIMIT_S * 1000))

    def guarded(self, fn, *a):
        """Run one hook action: timed, reentrancy-guarded, any exception is a fault."""
        if self.off or self.busy:
            return None
        t = self._t0 = self.perf()
        self.busy = True
        try:
            return fn(*a)
        except BaseException as e:  # noqa: BLE001 - the failure rule: nothing the hook does may reach the script
            self.fault(e)
            return None
        finally:
            self.busy = False
            self.spent += self.perf() - t
            self.check()

    # -- paths --
    def _prefixes(self):
        if self.prefixes is None:
            ps = {sys.prefix, sys.base_prefix, sys.exec_prefix, sys.base_exec_prefix, os.path.dirname(os.__file__)}
            self.prefixes = [os.path.normcase(os.path.abspath(p)) + os.sep for p in ps if p]
            self.harness = [os.path.normcase(os.path.join(PKG_ROOT, d)) + os.sep for d in ("scripts", os.path.join("core", "scripts"))]
            self.harness += [os.path.normcase(os.path.join(os.path.realpath(PKG_ROOT), d)) + os.sep for d in ("scripts", os.path.join("core", "scripts"))]
        return self.prefixes

    def is_import(self, apath):
        n = os.path.normcase(apath)
        for p in self._prefixes():
            if n.startswith(p):
                return True
        if "__pycache__" in n.split(os.sep):
            return True
        if n.endswith((".py", ".pyc")):
            for p in self.harness:
                if n.startswith(p):
                    return True
        return False

    def is_secret_path(self, apath):
        if self.secret_paths is None:
            pats = []
            try:
                import json
                with open(os.path.join(PKG_ROOT, "config", "secret-paths.json"), encoding="utf-8") as f:
                    pats = [p for p in json.load(f) if isinstance(p, str)]
            except BaseException:
                pats = []
            self.secret_paths = pats
            for k, v in os.environ.items():
                if v and (k.upper().endswith("_TOKEN_FILE") or k.upper().endswith("_AUTH_FILE")):
                    self.env_secret_paths.add(os.path.normcase(os.path.abspath(v)))
        import fnmatch
        base = os.path.basename(apath)
        if base == "auth.json" or os.path.normcase(apath) in self.env_secret_paths:
            return True
        return any(fnmatch.fnmatchcase(base, p) for p in self.secret_paths)

    # -- blobs --
    def put_blob(self, data):
        """Content-addressed blob of already-masked bytes; returns {blob, size}."""
        h = _sha256(data).hexdigest()
        self.pending_blobs[h] = data
        return {"blob": h, "size": len(data)}

    def content(self, data):
        """Entry for a content of known bytes: masked blob, or hash only when capped; never read beyond the caps."""
        if len(data) > BLOB_CAP:
            self.flags2["capped"] = True
            return {"hash": _sha256(data).hexdigest(), "size": len(data), "capped": True}
        return self.put_blob(self.masker.data(data))

    def file_entry(self, apath):
        """What a file holds now; stat first, a regular file only, size checked before any read or hash."""
        import stat
        try:
            st = os.stat(apath)
        except FileNotFoundError:
            return {"absent": True}
        except OSError as e:
            return {"error": type(e).__name__}
        if not stat.S_ISREG(st.st_mode):
            return None
        secret = self.is_secret_path(apath)
        size = st.st_size
        if size > HASH_MAX:
            self.flags2["capped"] = True
            return {"size": size, "capped": True}
        if size > BLOB_CAP or secret:
            with open(apath, "rb") as f:
                data = f.read(HASH_MAX + 1)
            if len(data) > HASH_MAX:
                self.flags2["capped"] = True
                return {"size": len(data), "capped": True}
            e = {"hash": hmac_sha256(self.masker.key(), data).hex() if secret else _sha256(data).hexdigest(), "size": len(data)}
            if secret:
                e["hashOnly"] = True
            else:
                e["capped"] = True
                self.flags2["capped"] = True
            return e
        with open(apath, "rb") as f:
            data = f.read(BLOB_CAP + 1)
        return self.content(data)

    # -- audit events --
    def on_open(self, args):
        path, mode, flags = args[0], args[1], args[2]
        if isinstance(path, int) or path is None:
            return
        try:
            apath = os.path.abspath(os.fsdecode(path))
        except (TypeError, ValueError):
            return
        if isinstance(mode, str):
            writing = bool(WRITE_MODE_CHARS & set(mode))
        else:
            fl = flags if isinstance(flags, int) else 0
            writing = bool(fl & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND))
        if self.is_import(apath) or apath == os.path.abspath(self.script):
            return
        if writing:
            self.write_paths.add(apath)
            self.effects.append({"op": "write", "path": apath})
            if not (isinstance(mode, str) and "r" in mode and "+" in mode):
                return
        if apath in self.read_paths:
            return
        self.read_paths.add(apath)
        e = self.file_entry(apath)
        if e is not None:
            e["path"] = apath
            self.reads.append(e)

    def on_list(self, args):
        path = args[0] if args else None
        if isinstance(path, int):
            return
        apath = os.path.abspath(os.fsdecode(path) if path is not None else ".")
        if apath in self.listed:
            return
        f = sys._getframe(1)
        for _ in range(8):  # the import system's FileFinder lists sys.path folders (the script's own too): not the script's doing
            if f is None:
                break
            if f.f_code.co_filename.startswith("<frozen importlib"):
                return
            f = f.f_back
        n = os.path.normcase(apath) + os.sep
        self._prefixes()
        if any(n.startswith(p) for p in self.prefixes) or any(n == h or n.startswith(h) for h in self.harness) or "__pycache__" in n.split(os.sep):
            return  # the import system listing a folder
        self.listed.add(apath)
        try:
            names = sorted(os.listdir(apath))
        except OSError as e:
            self.lists.append({"path": apath, "error": type(e).__name__})
            return
        entry = {"path": apath, "names": names[:LIST_CAP]}
        if len(names) > LIST_CAP:
            entry["capped"] = True
            self.flags2["capped"] = True
        self.lists.append(entry)

    def _eff(self, op, *paths):
        e = {"op": op}
        for k, p in zip(("path", "to"), paths, strict=False):
            if isinstance(p, (str, bytes, os.PathLike)):
                e[k] = os.path.abspath(os.fsdecode(p))
        self.effects.append(e)

    def on_remove(self, args):
        self._eff("remove", args[0])

    def on_rename(self, args):
        self._eff("rename", args[0], args[1])

    def on_mkdir(self, args):
        self._eff("mkdir", args[0])

    def on_rmdir(self, args):
        self._eff("rmdir", args[0])

    def on_rmtree(self, args):
        self._eff("rmtree", args[0])

    def on_copyfile(self, args):
        self._eff("copyfile", args[0], args[1])

    def on_move(self, args):
        self._eff("move", args[0], args[1])

    def on_popen(self, args):
        if self.depth > 0:
            return
        argv = args[1]
        try:
            argv = [os.fsdecode(a) for a in argv] if not isinstance(argv, (str, bytes)) else [os.fsdecode(argv)]
        except TypeError:
            argv = [str(argv)]
        self.children.append({"argv": self.masker.argv(argv), "cwd": os.fsdecode(args[2]) if isinstance(args[2], (str, bytes, os.PathLike)) else None, "output": "none"})
        self.flags2["partialIO"] = True

    def on_system(self, args):
        self.children.append({"argv": [self.masker.text(os.fsdecode(args[0]))], "cwd": None, "output": "none"})
        self.flags2["partialIO"] = True

    def on_connect(self, args):
        self.flags2["network"] = True

    def handlers(self):
        return {
            "open": self.on_open, "os.listdir": self.on_list, "os.scandir": self.on_list,
            "os.remove": self.on_remove, "os.rename": self.on_rename, "os.mkdir": self.on_mkdir, "os.rmdir": self.on_rmdir,
            "shutil.rmtree": self.on_rmtree, "shutil.copyfile": self.on_copyfile, "shutil.move": self.on_move,
            "subprocess.Popen": self.on_popen, "os.system": self.on_system, "socket.connect": self.on_connect,
        }

    # -- child wrap --
    def install_child_wraps(self):
        """Wrap subprocess.run when the module is imported (importing it costs about 9 ms, so it is never imported just for the wrap)."""
        if "subprocess" in sys.modules:
            self._wrap_subprocess(sys.modules["subprocess"])
            return
        rec = self

        class Finder:
            def find_spec(self, name, path=None, target=None):
                if name != "subprocess":
                    return None
                try:
                    sys.meta_path.remove(self)
                    import importlib.util
                    spec = importlib.util.find_spec(name)
                    loader = spec.loader if spec is not None else None
                    if loader is None or not hasattr(loader, "exec_module"):
                        return spec
                    orig = loader.exec_module

                    def exec_module(module):
                        orig(module)
                        try:
                            rec._wrap_subprocess(module)
                        except BaseException as e:  # noqa: BLE001
                            rec.fault(e)
                    loader.exec_module = exec_module
                    return spec
                except BaseException as e:  # noqa: BLE001
                    rec.fault(e)
                    return None
        sys.meta_path.insert(0, Finder())

    def _wrap_subprocess(self, subprocess):
        rec = self
        orig_run = subprocess.run

        def run(*popenargs, **kwargs):
            if rec.off or rec.depth > 0 or not rec.active:
                return orig_run(*popenargs, **kwargs)
            rec.depth += 1
            info = rec.guarded(rec._child_begin, popenargs, kwargs)
            result = exc = None
            try:
                result = orig_run(*popenargs, **kwargs)
                return result
            except BaseException as e:
                exc = e
                raise
            finally:
                rec.depth -= 1
                rec.guarded(rec._child_end, info, result, exc)
        subprocess.run = run  # check_output calls run, so it is logged once too (the depth guard)

    def _child_begin(self, popenargs, kwargs):
        args = popenargs[0] if popenargs else kwargs.get("args")
        if isinstance(args, (list, tuple)):
            argv = [os.fsdecode(a) for a in args]
        else:
            argv = [os.fsdecode(args)] if isinstance(args, (str, bytes, os.PathLike)) else [repr(args)]
        env = kwargs.get("env")
        delta = {}
        if isinstance(env, dict):
            for k, v in env.items():
                if os.environ.get(k) != v:
                    delta[os.fsdecode(k)] = self.masker.env_value(os.fsdecode(k), os.fsdecode(v))
        stdin = kwargs.get("input")
        e = {"argv": self.masker.argv(argv), "cwd": os.fsdecode(kwargs["cwd"]) if kwargs.get("cwd") is not None else None,
             "envDelta": delta, "stdin": self._blob_of(stdin) if stdin is not None else None}
        captured = bool(kwargs.get("capture_output")) or (kwargs.get("stdout") is not None and kwargs.get("stdout") != -3) or kwargs.get("stderr") is not None
        if not captured:
            self.flags2["partialIO"] = True
        return e

    def _blob_of(self, v):
        if v is None:
            return None
        if isinstance(v, str):
            v = v.encode("utf-8", "replace")
        elif not isinstance(v, (bytes, bytearray)):
            return None
        return self.content(bytes(v))

    def _child_end(self, info, result, exc):
        if info is None:
            return
        if result is not None:
            info["exit"] = result.returncode
            info["stdout"] = self._blob_of(result.stdout)
            info["stderr"] = self._blob_of(result.stderr)
        elif exc is not None:
            info["exit"] = getattr(exc, "returncode", None)
            info["stdout"] = self._blob_of(getattr(exc, "stdout", None))
            info["stderr"] = self._blob_of(getattr(exc, "stderr", None))
            info["error"] = type(exc).__name__
        info["output"] = "captured" if (info.get("stdout") or info.get("stderr")) else "none"
        self.children.append(info)

    pending_blobs = None


# ---- byte-layer stream tee ----
class Tee:
    """Forwards every call to the original binary buffer and copies the bytes that pass; never closes the real buffer."""

    def __init__(self, buf, rec, name):
        self._b = buf
        self._rec = rec
        self._name = name
        self._data = bytearray()
        self._size = 0
        self._sha = None
        self._on = True

    def _see(self, b):
        rec = self._rec
        if not self._on or rec.off:
            return
        t = rec.perf()
        try:
            if self._sha is None:
                self._sha = _sha256()
            if rec.fault_injection == "tee":
                raise RuntimeError("injected tee fault")
            self._sha.update(b)
            self._size += len(b)
            if len(self._data) <= BLOB_CAP:
                self._data += b[: BLOB_CAP + 1 - len(self._data)]
        except BaseException as e:  # noqa: BLE001
            rec.fault(e)
        finally:
            rec.spent += rec.perf() - t
            rec.check()

    def write(self, b):
        n = self._b.write(b)
        self._see(bytes(memoryview(b)[: n if isinstance(n, int) else len(b)]))
        return n

    def read(self, *a):
        d = self._b.read(*a)
        if d:
            self._see(bytes(d))
        return d

    def read1(self, *a):
        d = self._b.read1(*a)
        if d:
            self._see(bytes(d))
        return d

    def readline(self, *a):
        d = self._b.readline(*a)
        if d:
            self._see(bytes(d))
        return d

    def readlines(self, *a):
        ls = self._b.readlines(*a)
        for d in ls:
            self._see(bytes(d))
        return ls

    def readinto(self, buf):
        n = self._b.readinto(buf)
        if n:
            self._see(bytes(memoryview(buf)[:n]))
        return n

    def readinto1(self, buf):
        n = self._b.readinto1(buf)
        if n:
            self._see(bytes(memoryview(buf)[:n]))
        return n

    def __iter__(self):
        return self

    def __next__(self):
        d = self.readline()
        if not d:
            raise StopIteration
        return d

    def close(self):
        pass  # the real buffer stays open: its owner (the original text wrapper) closes it at interpreter exit

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return None

    def __getattr__(self, name):
        return getattr(self._b, name)


def _newline_setting():
    return None if os.name == "nt" else "\n"


def install_streams(rec):
    import io
    for name in ("stdin", "stdout", "stderr"):
        orig = getattr(sys, name)
        if not isinstance(orig, io.TextIOWrapper) or getattr(orig, "buffer", None) is None:
            rec.flags2["partialIO"] = True
            continue
        tee = Tee(orig.buffer, rec, name)
        wrapper = io.TextIOWrapper(tee, encoding=orig.encoding, errors=orig.errors, newline=_newline_setting(), line_buffering=orig.line_buffering, write_through=orig.write_through)
        rec.streams[name] = (orig, wrapper, tee)
        setattr(sys, name, wrapper)


def end_streams(rec):
    for name, (orig, wrapper, tee) in rec.streams.items():
        cur = getattr(sys, name)
        try:
            if cur is not wrapper and cur is not None:
                cur.flush()
        except BaseException:
            pass
        try:
            wrapper.flush()
        except BaseException:
            pass
        try:
            wrapper.detach()  # so garbage collection never closes the real buffer
        except BaseException:
            pass
        if cur is wrapper:
            setattr(sys, name, orig)
        # a replacement text layer the script made keeps working through the tee, unrecorded
        tee._on = False


# ---- record write ----
def parse_until(path):
    try:
        with open(path, encoding="utf-8") as f:
            for line in f.read().splitlines():
                k, _, v = line.partition("=")
                if k.strip() == "until":
                    return v.strip()
    except OSError:
        return None
    return None


def script_hash(script):
    h = _sha256()
    with open(script, "rb") as f:
        h.update(f.read())
    root = os.path.normcase(os.path.realpath(PKG_ROOT)) + os.sep
    seen = {}
    for m in list(sys.modules.values()):
        f = getattr(m, "__file__", None)
        if isinstance(f, str) and f.endswith(".py"):
            rp = os.path.realpath(f)
            n = os.path.normcase(rp)
            if n.startswith(root) and rp != os.path.realpath(HOOK_FILE) and rp != os.path.realpath(script):
                seen[rp] = None
    for rp in sorted(seen):
        try:
            with open(rp, "rb") as f:
                h.update(_sha256(f.read()).digest())
        except OSError:
            pass
    return h.hexdigest()


def env_record(rec):
    out = {}
    for k, v in sorted(os.environ.items()):
        ku = k.upper()
        if ku == "PATH":
            out[k] = "sha256:" + _sha256(v.encode("utf-8", "surrogateescape")).hexdigest()
        elif ku in ENV_ALLOW_EXACT or ku.startswith(ENV_ALLOW_PREFIX):
            out[k] = rec.masker.env_value(k, v)
    return out


def stream_entry(rec, tee, mask=True):
    if tee is None:
        return None
    if tee._size > BLOB_CAP:
        rec.flags2["capped"] = True
        return {"hash": tee._sha.hexdigest(), "size": tee._size, "capped": True}
    return rec.put_blob(rec.masker.data(bytes(tee._data)))


def build_record(rec, exit_code, started, t_run, extra_stderr=b"", envelope=False):
    stdin = stdout = stderr = None
    if not envelope:
        t_in = rec.streams.get("stdin", (None, None, None))[2]
        t_out = rec.streams.get("stdout", (None, None, None))[2]
        t_err = rec.streams.get("stderr", (None, None, None))[2]
        stdin = stream_entry(rec, t_in)
        stdout = stream_entry(rec, t_out)
        if extra_stderr and t_err is not None:
            t_err._data += extra_stderr
            t_err._size += len(extra_stderr)
        stderr = stream_entry(rec, t_err)
    cwd = os.getcwd()
    top = cwd
    while True:
        if os.path.lexists(os.path.join(top, ".git")):
            break
        parent = os.path.dirname(top)
        if parent == top:
            top = None
            break
        top = parent
    tmp = os.environ.get("TMPDIR") or os.environ.get("TEMP") or os.environ.get("TMP") or ("/tmp" if os.name != "nt" else r"C:\Windows\Temp")
    r = {
        "v": FORMAT_VERSION, "module": rec.module, "scriptHash": script_hash(rec.script), "entry": rec.entry,
        "flags": {n: getattr(sys.flags, n, None) for n in ("debug", "inspect", "interactive", "optimize", "dont_write_bytecode", "no_user_site", "no_site", "ignore_environment", "verbose", "bytes_warning", "quiet", "isolated", "dev_mode", "utf8_mode", "safe_path")},
        "python": sys.version.split()[0], "os": sys.platform,
        "argv": rec.masker.argv(rec.args), "stdin": stdin, "env": env_record(rec), "cwd": cwd,
        "roots": {"home": os.path.expanduser("~"), "agentDir": os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(rec.dir)))), "cwd": cwd, "repoTop": top, "tmp": tmp},
        "clock": now_iso(started), "reads": [] if envelope else rec.reads, "lists": [] if envelope else rec.lists,
        "children": [] if envelope else rec.children, "effects": [] if envelope else rec.effects,
        "exit": exit_code, "stdout": stdout, "stderr": stderr, "ms": int(t_run * 1000), "flags2": rec.flags2,
    }
    return r


def effect_contents(rec):
    """After the run: the final content of every file the script opened for writing."""
    done = {}
    for e in rec.effects:
        if e["op"] != "write":
            continue
        p = e["path"]
        if p not in done:
            done[p] = rec.file_entry(p)
        d = done[p]
        if d is not None:
            e.update(d)


def write_record(rec, record):
    """Blobs, the record file (temp + replace) and the index line, with the caps. Returns True when something was written."""
    import json
    import time
    if rec.off:
        return False
    started = time.time()
    day = time.strftime("%Y%m%d", time.gmtime(started))
    ddir = os.path.join(rec.dir, "corpus", rec.module, day)
    size_path = os.path.join(rec.dir, "size.json")
    size = {"bytes": 0, "records": 0}
    try:
        with open(size_path, encoding="utf-8") as f:
            size.update(json.load(f))
    except (OSError, ValueError):
        pass
    over_total = size["bytes"] >= TOTAL_CAP
    blobs = rec.pending_blobs

    def ident(r):
        keyed = [r["module"], r["scriptHash"], r["argv"], r["stdin"], r["env"], [(x.get("path"), x.get("blob") or x.get("hash") or ("absent" if x.get("absent") else x.get("size"))) for x in r["reads"]]]
        return _sha256(json.dumps(keyed, sort_keys=True, separators=(",", ":")).encode()).hexdigest()

    envelope = over_total or bool(rec.flags2["network"])  # a network connect keeps the envelope only
    if not envelope:
        total = sum(len(v) for v in blobs.values()) + len(json.dumps(record, separators=(",", ":")))
        if total > RECORD_CAP:
            envelope = True
            rec.flags2["capped"] = True
    if envelope:
        record["reads"], record["lists"], record["children"], record["effects"] = [], [], [], []
        record["stdin"] = record["stdout"] = record["stderr"] = None
        blobs = {}
    record["flags2"]["masked"] = rec.masker.hits > 0
    rid = ident(record)
    rec.inject_sleep()
    mkdirs700(ddir)
    index = os.path.join(ddir, "index.jsonl")
    rpath = os.path.join(ddir, rid + ".json")
    if os.path.exists(rpath):
        with open(index, "a", encoding="utf-8") as f:
            f.write(json.dumps({"id": rid, "count": 1}) + "\n")
        return True
    new_today = 0
    try:
        with open(index, encoding="utf-8") as f:
            new_today = sum(1 for line in f if '"new":true' in line.replace(" ", ""))
    except OSError:
        pass
    if new_today >= DAY_CAP:
        rec.flags2["capped"] = True
        return False
    added = 0
    bdir = os.path.join(rec.dir, "blobs")
    if blobs:
        mkdirs700(bdir)
    for h, data in blobs.items():
        p = os.path.join(bdir, h)
        if not os.path.exists(p):
            write_atomic(p, data)
            added += len(data)
        rec.inject_sleep()
        if rec.check():
            return False
    body = json.dumps(record, sort_keys=True, separators=(",", ":")).encode("utf-8")
    write_atomic(rpath, body)
    added += len(body)
    with open(index, "a", encoding="utf-8") as f:
        f.write(json.dumps({"id": rid, "count": 1, "new": True}) + "\n")
    size["bytes"] += added
    size["records"] += 1
    write_atomic(size_path, json.dumps(size).encode())
    return True


def _inject_sleep(self):
    if self.sleep_ms > 0:
        import time
        end = self.perf() + self.sleep_ms / 1000
        while self.perf() < end:
            time.sleep(0.01)
            if self.check():
                raise Budget("hook time limit exceeded during a write")
    if self.fault_injection == "write":
        raise RuntimeError("injected write fault")


Rec.inject_sleep = _inject_sleep


# ---- run ----
def direct_run_path0(script):
    """sys.path[0] of `python <script>`: the script's folder, symlinks resolved on POSIX; none under -I / -P."""
    if sys.flags.isolated or getattr(sys.flags, "safe_path", False):
        return None
    if os.name == "nt":
        return os.path.dirname(os.path.abspath(script))
    return os.path.dirname(os.path.realpath(script))


def set_direct_run_state(script, args):
    p0 = direct_run_path0(script)
    if p0 is not None and sys.path:
        sys.path[0] = p0
    sys.argv = [script, *args]


def trimmed_traceback(exc, script):
    tb = exc.__traceback__
    sc = os.path.normcase(os.path.abspath(script))
    while tb is not None and os.path.normcase(os.path.abspath(tb.tb_frame.f_code.co_filename)) != sc:
        tb = tb.tb_next
    return tb


def exec_main(sabs):
    """runpy.run_path(sabs, run_name="__main__") for a source file, without the runpy import (it pulls in pkgutil and typing, 4 ms): a temporary __main__ module, __file__ absolute, sys.argv untouched."""
    import io
    import types
    with io.open_code(sabs) as f:
        code = compile(f.read(), sabs, "exec")
    mod = types.ModuleType("__main__")
    mod.__dict__.update(__name__="__main__", __file__=sabs, __cached__=None, __doc__=None, __loader__=None, __package__="", __spec__=None)
    old = sys.modules.get("__main__")
    sys.modules["__main__"] = mod
    try:
        exec(code, mod.__dict__)
    finally:
        if old is not None:
            sys.modules["__main__"] = old


def run_script(script, args):
    """The script as a direct run does: the exception it ended with (SystemExit included) or None; an uncaught exception has its traceback printed by sys.excepthook."""
    exc = None
    sabs = os.path.abspath(script)
    try:
        exec_main(sabs)
    except SystemExit as e:
        exc = e
    except BaseException as e:  # noqa: BLE001
        e.__traceback__ = trimmed_traceback(e, sabs)
        exc = e
        try:
            sys.excepthook(type(e), e, e.__traceback__)
        except BaseException:
            pass
    return exc


def exit_code_of(exc):
    if exc is None:
        return 0
    if isinstance(exc, SystemExit):
        c = exc.code
        if c is None:
            return 0
        if isinstance(c, int):
            return c
        return 1
    if isinstance(exc, KeyboardInterrupt):
        return 0xC000013A if os.name == "nt" else 130
    return 1


def finish_exit(exc):
    if exc is None:
        return
    if isinstance(exc, SystemExit):
        raise exc
    if isinstance(exc, KeyboardInterrupt) and os.name != "nt":
        import signal
        try:
            sys.stdout.flush()
            sys.stderr.flush()
        except BaseException:
            pass
        signal.signal(signal.SIGINT, signal.SIG_DFL)
        os.kill(os.getpid(), signal.SIGINT)
    sys.exit(exit_code_of(exc))


def parse_record_args(argv):
    out = {"dir": None, "entry": None, "detached": False}
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "--":
            rest = argv[i + 1:]
            if not rest or out["dir"] is None or out["entry"] is None:
                raise ValueError("record needs --dir, --entry and a script after --")
            out["script"], out["args"] = rest[0], rest[1:]
            return out
        if a == "--dir" and i + 1 < len(argv):
            out["dir"] = argv[i + 1]
            i += 2
        elif a == "--entry" and i + 1 < len(argv):
            out["entry"] = argv[i + 1]
            i += 2
        elif a == "--detached":
            out["detached"] = True
            i += 1
        else:
            raise ValueError("unknown argument " + a)
    raise ValueError("record needs -- <script> <args>")


def run_unrecorded(script, args):
    set_direct_run_state(script, args)
    exc = run_script(script, args)
    finish_exit(exc)


def record_main(argv):
    try:
        p = parse_record_args(argv)
    except ValueError as e:
        sys.stderr.write("parity_hook: %s\n" % e)
        return 2
    import time
    script, args, pdir = p["script"], p["args"], os.path.abspath(p["dir"])
    set_direct_run_state(script, args)
    rec = None
    try:
        if os.path.isabs(p["dir"]) is False or inside_git_tree(pdir):
            raise Budget("skip")
        until = parse_until(os.path.join(pdir, "record.on"))
        if not until or until < time.strftime("%Y-%m-%d"):
            raise Budget("skip")
        rec = Rec(pdir, p["entry"], p["detached"], script, args)
        rec.pending_blobs = {}
        if p["detached"]:
            rec.guarded(write_envelope_only, rec)
            rec = None
        elif (sys.stdin is not None and sys.stdin.isatty()):
            rec = None  # interactive: never recorded
    except Budget:
        rec = None
    except BaseException as e:  # noqa: BLE001
        log_error(pdir, os.path.splitext(os.path.basename(script))[0], e)
        rec = None
    if rec is None:
        exc = run_script(script, args)
        finish_exit(exc)
        return 0
    started = time.time()
    h = rec.handlers()

    def audit(event, a, _h=h, _rec=rec):
        fn = _h.get(event)
        if fn is not None and _rec.active and not _rec.busy and not _rec.off:
            if _rec.fault_injection == "audit":
                _rec.guarded(_raise_injected)
            else:
                _rec.guarded(fn, a)
    try:
        rec.guarded(rec.masker.key)  # fail closed: an unusable key is a fault now, not only when a secret happens to need masking
        rec.active = True
        rec.guarded(install_streams, rec)
        rec.guarded(rec.install_child_wraps)
        sys.addaudithook(audit)
    except BaseException as e:  # noqa: BLE001
        rec.fault(e)
    t0 = rec.perf()
    exc = run_script(script, args)
    t_run = rec.perf() - t0
    rec.active = False
    code = exit_code_of(exc)
    extra = b""
    if isinstance(exc, SystemExit) and exc.code is not None and not isinstance(exc.code, int):
        extra = (str(exc.code) + "\n").encode("utf-8", "backslashreplace")
    try:
        end_streams(rec)
    except BaseException as e:  # noqa: BLE001
        rec.fault(e)
    rec.guarded(finish_record, rec, code, started, t_run, extra)
    finish_exit(exc)
    return 0


def _raise_injected():
    raise RuntimeError("injected audit fault")


def finish_record(rec, code, started, t_run, extra):
    effect_contents(rec)
    record = build_record(rec, code, started, t_run, extra)
    write_record(rec, record)


def write_envelope_only(rec):
    import time
    rec.active = False
    record = build_record(rec, None, time.time(), 0, envelope=True)
    record["flags2"]["detached"] = True
    write_record(rec, record)


# ---- cover mode ----
def cover_main(argv):
    out = None
    mod = None
    i = 0
    while i < len(argv):
        if argv[i] == "--out" and i + 1 < len(argv):
            out = argv[i + 1]
            i += 2
        elif argv[i] == "-m" and i + 1 < len(argv):
            mod = argv[i + 1]
            i += 2
            break
        elif argv[i] == "--":
            i += 1
            break
        else:
            sys.stderr.write("parity_hook: unknown argument %s\n" % argv[i])
            return 2
    rest = argv[i:]
    if out is None or (mod is None and not rest):
        sys.stderr.write("parity_hook: cover needs --out <dir> and -m <module> or -- <script>\n")
        return 2
    hits = {}
    mon = sys.monitoring
    root = os.path.normcase(os.path.realpath(PKG_ROOT)) + os.sep
    me = os.path.normcase(os.path.realpath(HOOK_FILE))
    cache = {}

    def on_line(code, line):
        fn = code.co_filename
        ok = cache.get(fn)
        if ok is None:
            n = os.path.normcase(os.path.realpath(fn)) if os.path.isabs(fn) else ""
            ok = cache[fn] = bool(n) and n.startswith(root) and n != me
        if ok:
            hits.setdefault(fn, set()).add(line)
        return mon.DISABLE

    mon.use_tool_id(mon.COVERAGE_ID, "parity-cover")
    mon.register_callback(mon.COVERAGE_ID, mon.events.LINE, on_line)
    install_cover_popen(out)
    seq = [0]

    def flush():
        try:
            mon.set_events(mon.COVERAGE_ID, 0)
            os.makedirs(out, exist_ok=True)
            import json
            seq[0] += 1
            data = {os.path.realpath(f): sorted(ls) for f, ls in hits.items()}
            write_atomic(os.path.join(out, "%d-%d.json" % (os.getpid(), seq[0])), json.dumps(data).encode())
        except BaseException:
            pass
    import atexit
    atexit.register(flush)
    mon.set_events(mon.COVERAGE_ID, mon.events.LINE)
    exc = None
    if mod is not None:
        import runpy
        if not (sys.flags.isolated or getattr(sys.flags, "safe_path", False)):
            sys.path[0] = os.getcwd()
        sys.argv = [mod, *rest]
        try:
            runpy.run_module(mod, run_name="__main__", alter_sys=True)
        except SystemExit as e:
            exc = e
    else:
        set_direct_run_state(rest[0], rest[1:])
        exc = run_script(rest[0], rest[1:])
    flush()
    atexit.unregister(flush)
    finish_exit(exc)
    return 0


def install_cover_popen(out):
    """Cover mode only: a child `python <flags> <harness script>.py ...` runs through this hook too."""
    import subprocess
    orig_init = subprocess.Popen.__init__
    harness = [os.path.normcase(os.path.realpath(os.path.join(PKG_ROOT, d))) + os.sep for d in ("scripts", os.path.join("core", "scripts"))]

    def rewrite(args):
        if not isinstance(args, (list, tuple)) or len(args) < 2:
            return args
        try:
            first = os.fsdecode(args[0])
        except TypeError:
            return args
        if "python" not in os.path.basename(first).lower() and os.path.normcase(first) != os.path.normcase(sys.executable):
            return args
        i = 1
        while i < len(args):
            a = os.fsdecode(args[i]) if isinstance(args[i], (str, bytes, os.PathLike)) else ""
            if a in ("-X", "-W", "--check-hash-based-pycs"):
                i += 2
            elif a.startswith("-") and a not in ("-c", "-m", "-"):
                i += 1
            else:
                break
        if i >= len(args):
            return args
        target = os.fsdecode(args[i]) if isinstance(args[i], (str, bytes, os.PathLike)) else ""
        if not target.endswith(".py"):
            return args
        n = os.path.normcase(os.path.realpath(target))
        if n == os.path.normcase(os.path.realpath(HOOK_FILE)) or not any(n.startswith(h) for h in harness):
            return args
        return [*args[:i], HOOK_FILE, "cover", "--out", out, "--", *args[i:]]

    def init(self, args, *a, **kw):
        try:
            args = rewrite(args)
        except BaseException:
            pass
        return orig_init(self, args, *a, **kw)
    subprocess.Popen.__init__ = init


def main(argv):
    if argv and argv[0] == "record":
        return record_main(argv[1:])
    if argv and argv[0] == "cover":
        return cover_main(argv[1:])
    sys.stderr.write("usage: parity_hook.py record --dir <dir> --entry <entry> [--detached] -- <script> <args...> | cover --out <dir> (-m <module> | -- <script>) <args...>\n")
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
