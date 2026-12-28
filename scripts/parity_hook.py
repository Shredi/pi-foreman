"""Parity recorder hook of the ts move (temporary: deleted when the harness Python is removed).

record mode: parity_hook.py record --dir <abs parity dir> --entry <adapter|launcher:name> [--detached] -- <script> <args...>
    Runs <script> in this process (runpy.run_path, __main__) and writes one record per call to <dir>/corpus: input, files read, effects, output.
cover mode:  parity_hook.py cover --out <dir> -- <script> <args...>   |   cover --out <dir> -m <module> <args...>
    Runs the target under sys.monitoring line events and writes <dir>/<pid>-<n>.json with {file: [lines]} for files under the package root.

replay mode: parity_hook.py replay --manifest <m.json> --out <dir> [--cover <file>] -- <script> <args...>
    The shadow worker's mode: runs the script again in a sandbox, answers every child process from the recorded children, starts no process and uses
    no network, and writes <dir>/observed.json (see the comment above `ReplayDiverged`). Record and cover mode never reach that code.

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
DAY_BYTES = 5 * 1024 * 1024  # what one module may store in a UTC day; at it the hook leaves the module's calls alone until the next day
LOST_BYTES = 1024 * 1024  # the same stop when the calls of the day that gave no record stored this much for the mask cache ...
LOST_CALLS = 100  # ... or when this many calls ended without a record because of a fault or the time limit
TIME_LIMIT_S = 0.2
LIST_CAP = 2000
FORMAT_VERSION = 1

HOOK_FILE = os.path.abspath(__file__)
PKG_ROOT = os.path.dirname(os.path.dirname(HOOK_FILE))
ENV_ALLOW_EXACT = {"PI_CODING_AGENT_DIR", "CLAUDE_CODE_SESSION_ID", "PI_SESSION_ID", "NO_COLOR", "TMPDIR", "TEMP", "TMP", "HOME", "USERPROFILE"}
ENV_ALLOW_PREFIX = ("PI_FOREMAN_", "FABLE_ORCH_", "LEDGER", "HERDR_", "HC_")
WRITE_MODE_CHARS = set("wax+")

def apply_test_caps(spec):
    """Test only (PI_FOREMAN_TEST_AGENT_DIR set and the parity dir inside it): `blob=N,record=N,day=N,total=N,daybytes=N,lostbytes=N,lostcalls=N` shrinks the caps."""
    global BLOB_CAP, RECORD_CAP, DAY_CAP, TOTAL_CAP, DAY_BYTES, LOST_BYTES, LOST_CALLS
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
            elif k == "daybytes":
                DAY_BYTES = int(v)
            elif k == "lostbytes":
                LOST_BYTES = int(v)
            elif k == "lostcalls":
                LOST_CALLS = int(v)


def apply_test_time_limit(spec):
    """Test only (same guard as apply_test_caps): a whole number of milliseconds replaces the per-call time budget, so a slow runner cannot drop a record a test needs."""
    global TIME_LIMIT_S
    if spec.isdigit() and int(spec) > 0:
        TIME_LIMIT_S = int(spec) / 1000.0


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


def redact_with(text, file_text, ph, heuristic=True):
    """The rules of trace.ts redactWith (home replacement excluded) with `ph(secret)` as the replacement of a hit; `ph` returns the text.
    `heuristic=False` leaves out the two last rules (long hex or base64-like runs): the token rules a root string must pass on its own."""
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
    if not heuristic:
        return out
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

    def set_roots(self, roots):
        """The known root strings of this run (home, repo top, temp root, agent dir, package root): an exact occurrence is spared by the key rules
        (a macOS temp folder holds a 30-character segment they would mask). Only a root that passes the token rules on its own is spared; what
        follows a root (a file name, a token) is still checked. The work (realpath, rule probes, regex) waits for the first text that is masked."""
        self._roots_todo = roots

    def _build_roots(self):
        import re
        roots = self._roots_todo
        self._roots_todo = None
        forms = {}
        win = os.name == "nt"
        for r in roots:
            if not isinstance(r, str):
                continue
            for cand in (r, os.path.realpath(r) if r else r):
                cand = cand.rstrip("/\\")
                if len(cand) < 4 or (len(cand) == 2 and cand[1] == ":"):
                    continue
                spell = {cand}
                if win:
                    spell |= {cand.replace("\\", "/"), cand.replace("/", "\\")}
                    spell |= {x.replace("\\", "\\\\") for x in list(spell)}
                for x in spell:
                    forms[x] = None
        ok = []
        for f in forms:
            hit = []
            def probe(v, hit=hit):
                hit.append(v)
                return v

            redact_safe_ops(redact_with(f, False, probe, heuristic=False), probe)
            if not hit:
                ok.append(f)
        ok.sort(key=len, reverse=True)
        self._root_rx = re.compile("(?:" + "|".join(re.escape(f) for f in ok) + ")(?![A-Za-z0-9_+=-])", re.IGNORECASE if win else 0) if ok else None

    def _spare(self, s):
        """`s` with each known root swapped for a sentinel no rule matches, and the originals to put back (None: nothing swapped)."""
        if getattr(self, "_roots_todo", None) is not None:
            self._build_roots()
        rx = getattr(self, "_root_rx", None)
        if rx is None or "\ue000" in s or "\ue001" in s:
            return s, None
        saved = []

        def sub(m):
            saved.append(m.group(0))
            return "\ue000%d\ue001" % (len(saved) - 1)
        out = rx.sub(sub, s)
        return (out, saved) if saved else (s, None)

    @staticmethod
    def _unspare(s, saved):
        if not saved:
            return s
        return _cached("sentinel", "\ue000(\\d+)\ue001", 0).sub(lambda m: saved[int(m.group(1))] if int(m.group(1)) < len(saved) else m.group(0), s)

    def ph(self, value):
        saved = getattr(self, "_saved", None)
        if saved:
            value = self._unspare(value, saved)
        if _is_placeholder(value):
            return value
        if self._seen is not None:  # harvesting: remember the secret, the final replacement computes the keyed placeholder once per secret
            self._seen[value] = None
            return "\u00abmasked:0000000000000000\u00bb"
        self.hits += 1
        return "\u00abmasked:" + hmac_sha256(self.key(), value.encode("utf-8", "surrogatepass")).hex()[:16] + "\u00bb"

    def text(self, s, saved=None):
        """`s` masked; `saved` are the roots a caller already swapped for sentinels in `s` (see `_views`)."""
        if saved is None:
            s, saved = self._spare(s)
        self._saved = saved
        try:
            out = redact_with(s, False, self.ph)
            out = redact_safe_ops(out, self.ph)
        finally:
            self._saved = None
        return self._unspare(out, saved)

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
        cur, saved = self._spare(s)  # a known root is swapped out first: a Windows path such as `...\\folders\\...` holds `\\f`, a JSON escape that would break it
        for _ in range(depth):
            nxt = _cached("jsonesc", r'\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})', 0).sub(_unesc, cur)
            if nxt == cur:
                break
            cur = nxt
            self._tick()
            self.text(cur, saved)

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


def regular_size(path):
    """The size of a regular file; None for anything else at `path`, or nothing there."""
    import stat
    try:
        st = os.lstat(path)
    except OSError:
        return None
    return st.st_size if stat.S_ISREG(st.st_mode) else None


def read_counts(path, names):
    """The whole numbers `names` of a small JSON file; 0 for each one that is missing or unreadable."""
    import json
    try:
        with open(path, encoding="utf-8") as f:
            j = json.load(f)
    except (OSError, ValueError):
        j = None
    return {n: j[n] if isinstance(j, dict) and isinstance(j.get(n), int) else 0 for n in names}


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


def known_roots(parity_dir):
    """Home, repo top, temp root, agent dir and package root of this run (also spared by the key rules, see `Masker.set_roots`)."""
    top = os.getcwd()
    while not os.path.lexists(os.path.join(top, ".git")):
        parent = os.path.dirname(top)
        if parent == top:
            top = None
            break
        top = parent
    tmp = os.environ.get("TMPDIR") or os.environ.get("TEMP") or os.environ.get("TMP") or ("/tmp" if os.name != "nt" else r"C:\Windows\Temp")
    agent = os.environ.get("PI_CODING_AGENT_DIR") or os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(parity_dir))))
    return [os.path.expanduser("~"), top, tmp, agent, PKG_ROOT]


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
        self.roots_known = known_roots(parity_dir)
        self.masker.set_roots(self.roots_known)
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
        # Limits and mask cache belong to the recording run: `start` switches them on (`live`); in a replay they stay neutral.
        self.live = False
        self.over = False  # the total cap or the record cap is reached: the call keeps an envelope only
        self.raw = set()  # sha256 of each content taken so far (in memory only) ...
        self.raw_bytes = 0  # ... and their size in sum
        self.named = {}  # blob hash -> size of each blob the record names, cache hits included
        self.day_dir = None
        self.day_bytes = self.total_bytes = 0  # stored before this call: by the module today, by all
        self.tally = 0  # bytes this call stored
        self.records = 0  # records this call stored
        self.kept = False  # the call gave a record or an index line
        self.cache_id = None
        self.test_agent = inside_dir(parity_dir, os.environ.get("PI_FOREMAN_TEST_AGENT_DIR"))
        self.fault_injection = os.environ.get("PI_FOREMAN_PARITY_TEST_FAULT") if self.test_agent else None
        self.sleep_ms = 0
        if self.test_agent:
            apply_test_caps(os.environ.get("PI_FOREMAN_PARITY_TEST_CAPS") or "")
            apply_test_time_limit(os.environ.get("PI_FOREMAN_PARITY_TEST_TIME_MS") or "")
            try:
                self.sleep_ms = int(os.environ.get("PI_FOREMAN_PARITY_TEST_SLEEP_MS") or 0)
            except ValueError:
                self.sleep_ms = 0

    # -- limits of the recording run --
    def start(self):
        """Switch the limits on. False: the module reached a limit of the day, the hook leaves this call alone."""
        import time
        self.day_dir = os.path.join(self.dir, "corpus", self.module, time.strftime("%Y%m%d", time.gmtime()))
        day = read_counts(os.path.join(self.day_dir, "day-size"), ("bytes", "lostBytes", "lostCalls"))
        if day["bytes"] >= DAY_BYTES or day["lostBytes"] >= LOST_BYTES or day["lostCalls"] >= LOST_CALLS:
            return False
        self.day_bytes = day["bytes"]
        self.total_bytes = read_counts(os.path.join(self.dir, "size.json"), ("bytes",))["bytes"]
        self.live = True
        if self.total_bytes >= TOTAL_CAP:
            self.close()
        return True

    def close(self):
        """A cap is reached: from here on the call keeps an envelope only."""
        self.over = True
        self.flags2["capped"] = True
        self.pending_blobs.clear()

    @property
    def bare(self):
        """True when the recording run can only give an envelope: no content is read or masked any more."""
        return self.live and (self.over or self.flags2["network"])

    def room(self, data):
        """Count the raw bytes of a content before it is masked (equal contents once, as their blob). False: over the record cap, or bare already."""
        if not self.live:
            return True
        if self.bare:
            return False
        h = _sha256(data).digest()
        if h not in self.raw:
            self.raw.add(h)
            self.raw_bytes += len(data)
        if self.raw_bytes > RECORD_CAP:
            self.close()
            return False
        return True

    def store(self, path, data):
        """Write a blob; a regular file of its size stays, anything else (a file cut short by a crash or a full disk) is replaced. Returns the bytes added."""
        old = regular_size(path)
        if old == len(data):
            return 0
        try:
            write_atomic(path, data)
        except PermissionError:  # Windows: a parallel hook just wrote the same file and it is still in use
            if regular_size(path) == len(data):
                return 0
            raise
        return len(data) - (old or 0)

    def flush_counts(self):
        """End of the call, a stopped one included: add what it stored to the module's day counter and to size.json. Never raises."""
        lost = self.off and not self.kept
        for path, add in (
            (os.path.join(self.day_dir or "", "day-size"), {"bytes": self.tally, "lostBytes": 0 if self.kept else self.tally, "lostCalls": int(lost)}),
            (os.path.join(self.dir, "size.json"), {"bytes": self.tally, "records": self.records}),
        ):
            try:
                if self.live and any(add.values()):
                    import json
                    now = read_counts(path, add)
                    mkdirs700(os.path.dirname(path))
                    write_atomic(path, json.dumps({k: now[k] + v for k, v in add.items()}).encode())
            except BaseException:  # noqa: BLE001 - a lost counter update is accepted, a changed script run is not
                pass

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

    def own_folder(self, apath):
        """True for a folder of the interpreter or the harness scripts, and for a bytecode cache."""
        n = os.path.normcase(apath) + os.sep
        self._prefixes()
        return any(n.startswith(p) for p in self.prefixes) or any(n.startswith(h) for h in self.harness) or "__pycache__" in n.split(os.sep)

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
        self.named[h] = len(data)
        return {"blob": h, "size": len(data)}

    def content(self, data, cache=False):
        """Entry for a content of known bytes: masked blob, or hash only when capped; never read beyond the caps. None once the call is bare."""
        if self.bare:
            return None
        if len(data) > BLOB_CAP:
            self.flags2["capped"] = True
            return {"hash": _sha256(data).hexdigest(), "size": len(data), "capped": True}
        if not self.room(data):
            return None
        return self.cached_blob(data) if cache and self.live else self.put_blob(self.masker.data(data))

    def cached_blob(self, data):
        """`put_blob(masker.data(data))` for a file, with the mask cache: `maskcache/<keyed hash>` names the masked blob of a content masked before.
        The name covers everything `Masker.data` depends on; only the keyed hash and masked bytes reach the disk. A MAC over name and text ends the
        entry: one that is damaged, or was not written for this content, is a miss."""
        if self.cache_id is None:
            with open(HOOK_FILE, "rb") as f:
                rules = _sha256(f.read()).hexdigest()
            # repr keeps the parts apart, so two different lists cannot give one text
            parts = [rules, os.name, sys.version, self.roots_known, [r and os.path.realpath(r) for r in self.roots_known]]
            self.cache_id = _sha256(repr(parts).encode("utf-8", "surrogateescape")).digest()
        key = self.masker.key()
        name = hmac_sha256(key, self.cache_id + _sha256(data).digest()).hex()

        def mac(text):
            return hmac_sha256(key, b"maskcache entry " + name.encode() + b" " + text).hex().encode()
        entry = os.path.join(self.dir, "maskcache", name)
        bdir = os.path.join(self.dir, "blobs")
        try:
            with open(entry, "rb") as f:
                text, _, seal = f.read().rpartition(b" ")
        except OSError:
            text = seal = b""
        if seal == mac(text):
            h, size, hit = text.decode().split()
            if regular_size(os.path.join(bdir, h)) == int(size):
                self.masker.hits += int(hit)
                self.named[h] = int(size)
                return {"blob": h, "size": int(size)}
        before = self.masker.hits
        out = self.masker.data(data)
        e = self.put_blob(out)
        # Stored now, not with the record: a call that runs out of time leaves progress, so a later one finds its files masked.
        if self.tally + len(out) + max(self.day_bytes - DAY_BYTES, self.total_bytes - TOTAL_CAP) <= 0:
            mkdirs700(bdir)
            self.tally += self.store(os.path.join(bdir, e["blob"]), out)
            mkdirs700(os.path.dirname(entry))
            text = ("%s %d %d" % (e["blob"], len(out), self.masker.hits > before)).encode()
            try:
                write_atomic(entry, text + b" " + mac(text))
            except OSError:  # in use by a parallel hook (Windows), or a folder: the next call masks the file again
                pass
        return e

    def file_entry(self, apath):
        """What a file holds now; stat first, a regular file only, size checked before any read or hash."""
        import stat
        if self.bare:
            return None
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
        return self.content(data, cache=True)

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
        if self.own_folder(apath):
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
        if self.depth > 0 or self.bare:
            return
        argv = args[1]
        try:
            argv = [os.fsdecode(a) for a in argv] if not isinstance(argv, (str, bytes)) else [os.fsdecode(argv)]
        except TypeError:
            argv = [str(argv)]
        self.children.append({"argv": self.masker.argv(argv), "cwd": os.fsdecode(args[2]) if isinstance(args[2], (str, bytes, os.PathLike)) else None, "output": "none"})
        self.flags2["partialIO"] = True

    def on_system(self, args):
        if self.bare:
            return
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

    # -- existence checks --
    def wrap_exists(self):
        """Record which files and folders `os.path.lexists`, `exists` and `isdir` found: none raises an audit event, so a replay would not know they existed. Returns the undo."""
        seen = set()  # paths checked before
        gone = set()  # paths the run made or changed, and paths first seen missing
        taken = [0]  # effects already in `gone`

        def wrap(orig):
            def check(path):
                found = orig(path)
                # `shutil.which` looks for a program, which a replay answers itself: an entry for it would put a folder outside the known roots into the record
                if self.active and not self.busy and not self.off and sys._getframe(1).f_globals.get("__name__") != "shutil":
                    self.guarded(self.on_exists, path, seen, gone, taken)
                return found
            return check
        saved = {name: getattr(os.path, name) for name in ("lexists", "exists", "isdir")}

        def undo():
            for name, orig in saved.items():
                setattr(os.path, name, orig)
        for name, orig in saved.items():
            setattr(os.path, name, wrap(orig))
        return undo

    def on_exists(self, path, seen, gone, taken):
        """One `lists` entry per file or plain folder that was there before the run touched it (paths compared with normcase)."""
        import stat
        if self.bare or isinstance(path, int):  # exists and isdir take a file descriptor too
            return
        apath = os.path.abspath(os.fsdecode(path))
        n = os.path.normcase(apath)
        if n in seen:
            return
        seen.add(n)
        gone.update(os.path.normcase(e[k]) for e in self.effects[taken[0]:] for k in ("path", "to") if k in e)
        taken[0] = len(self.effects)
        up, below = n, None
        while up != below:  # the path itself and every folder above it
            if up in gone:
                return  # the run made or changed it, or a child process made it after it was seen missing
            up, below = os.path.dirname(up), up
        if self.own_folder(apath):
            return  # library code looking at the interpreter's or the harness's folders
        try:
            st = os.lstat(apath)
        except (OSError, ValueError):
            gone.add(n)  # decided here, not by the check's answer: isdir also says False for a file
            return
        if getattr(st, "st_file_attributes", 0) & 0x400:  # FILE_ATTRIBUTE_REPARSE_POINT: a junction or another reparse point
            return
        is_dir = stat.S_ISDIR(st.st_mode)
        if not is_dir and not stat.S_ISREG(st.st_mode):
            return
        # The whole path is masked at once: a hidden value can span a separator (`token=x/y`), and its tail must not stay readable. Then the path has lost a part and names nothing.
        masked = self.masker.text(apath)
        if masked.count(os.sep) != apath.count(os.sep):
            return
        if is_dir:
            self.lists.append({"path": masked, "names": []})
        else:
            parent, name = os.path.split(masked)
            self.lists.append({"path": parent, "names": [name]})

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
        if self.bare:
            return None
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


def script_hash(script, tick):
    """The hash of the script and of the package modules it loaded; `tick` runs before each file and raises at the time limit."""
    h = _sha256()
    with open(script, "rb") as f:
        h.update(f.read())
    root = os.path.normcase(os.path.realpath(PKG_ROOT)) + os.sep
    seen = {}
    for m in list(sys.modules.values()):
        f = getattr(m, "__file__", None)
        if isinstance(f, str) and f.endswith(".py"):
            tick()
            rp = os.path.realpath(f)
            n = os.path.normcase(rp)
            if n.startswith(root) and rp != os.path.realpath(HOOK_FILE) and rp != os.path.realpath(script):
                seen[rp] = None
    for rp in sorted(seen):
        tick()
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
    if tee is None or rec.bare:
        return None
    if tee._size > BLOB_CAP:
        rec.flags2["capped"] = True
        return {"hash": tee._sha.hexdigest(), "size": tee._size, "capped": True}
    data = bytes(tee._data)
    return rec.put_blob(rec.masker.data(data)) if rec.room(data) else None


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
        "v": FORMAT_VERSION, "module": rec.module, "scriptHash": script_hash(rec.script, rec._budget_tick), "entry": rec.entry,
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
            rec._budget_tick()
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
    blobs = rec.pending_blobs

    def ident(r):
        keyed = [r["module"], r["scriptHash"], r["argv"], r["stdin"], r["env"], [(x.get("path"), x.get("blob") or x.get("hash") or ("absent" if x.get("absent") else x.get("size"))) for x in r["reads"]]]
        return _sha256(json.dumps(keyed, sort_keys=True, separators=(",", ":")).encode()).hexdigest()

    envelope = rec.bare  # over the total or the record cap, or a network connect
    if not envelope:
        total = sum(rec.named.values()) + len(json.dumps(record, separators=(",", ":")))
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
        rec.kept = True
        for h, data in blobs.items():  # only a blob that is there can belong to the stored record: its output may differ from this call's
            rec.inject_sleep()
            if rec.check():
                break  # the call is on record; a later one repairs the rest
            p = os.path.join(rec.dir, "blobs", h)
            if os.path.lexists(p):
                rec.tally += rec.store(p, data)
        return True
    new_today = 0
    try:
        with open(index, encoding="utf-8") as f:
            for i, line in enumerate(f):  # a line per call of the day
                if not i & 1023 and rec.check():
                    return False
                new_today += '"new":true' in line.replace(" ", "")
    except OSError:
        pass
    if new_today >= DAY_CAP:
        rec.flags2["capped"] = True
        return False
    bdir = os.path.join(rec.dir, "blobs")
    if blobs:
        mkdirs700(bdir)
    for h, data in blobs.items():
        rec.tally += rec.store(os.path.join(bdir, h), data)
        rec.inject_sleep()
        if rec.check():
            return False
    body = json.dumps(record, sort_keys=True, separators=(",", ":")).encode("utf-8")
    write_atomic(rpath, body)
    rec.tally += len(body)
    rec.records += 1
    rec.kept = True
    with open(index, "a", encoding="utf-8") as f:
        f.write(json.dumps({"id": rid, "count": 1, "new": True}) + "\n")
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
        if rec.guarded(rec.start) is False:
            rec = None  # a limit of the day is reached
        elif p["detached"]:
            rec.guarded(write_envelope_only, rec)
            rec.flush_counts()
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
    undo_exists = None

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
        if rec.module == "safe_ops":  # the only module whose replay needs it; the guards run on every tool call
            undo_exists = rec.guarded(rec.wrap_exists)
        sys.addaudithook(audit)
    except BaseException as e:  # noqa: BLE001
        rec.fault(e)
    t0 = rec.perf()
    exc = run_script(script, args)
    t_run = rec.perf() - t0
    rec.active = False
    if undo_exists is not None:
        undo_exists()
    code = exit_code_of(exc)
    extra = b""
    if isinstance(exc, SystemExit) and exc.code is not None and not isinstance(exc.code, int):
        extra = (str(exc.code) + "\n").encode("utf-8", "backslashreplace")
    try:
        end_streams(rec)
    except BaseException as e:  # noqa: BLE001
        rec.fault(e)
    rec.guarded(finish_record, rec, code, started, t_run, extra)
    rec.flush_counts()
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


# ---- cover and replay modes ----
# Record mode is on the hot path of every guard call and Python compiles this file on every start (no bytecode cache for a script), so the code of
# the two other modes (cover, replay: about 900 lines) is kept as source text and compiled only when one of them runs. Record mode never needs it.
_LAZY_SRC = r'''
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


# ---- replay mode ----
# replay --manifest <m.json> --out <dir> [--cover <file>] -- <script> <args...>
# The shadow worker's mode (temporary, like the rest of this file). It runs a script again in a sandbox and answers every child process from the
# recorded children, so no real program and no network is used. Manifest (JSON):
#   v                   1
#   roots               [[record path, sandbox path], ...]  (both spellings of a root are one pair; pairs with the same sandbox path share a placeholder)
#   recordTmp           the temp root of the record (or null)      sandboxTmp   the temp root of this run (default: TMPDIR/TEMP/TMP)
#   recordCreated       paths the record created under recordTmp (mkdir / write effects, first appearance, in order), numbered <tmp:1>, <tmp:2>, ...
#   sandbox             optional: the sandbox directory (writes allowed below it, like every sandbox side of `roots` and the temp root)
#   clock               ISO start time of the record; time.time, time.time_ns and datetime.now/utcnow/today, date.today start there
#   scriptHashRecorded  the record's scriptHash
#   volatile            [{name, pattern, flags?}]: patterns (Python regex) replaced by <name> in the text of both sides of a child match
#   children            the recorded children: {argv, cwd, stdin, envDelta, exit, stdout, stderr, output, error?}; a stream is null,
#                       {blob: hash} (read from <blobs>/<hash>), {file: path}, {text: s} or {b64: s}
#   blobs               directory of the record's blobs (for {blob: hash} streams)
# Result: <out>/observed.json (the shape of a record) and <out>/blobs/, plus scriptHashNow, stale, diverged (index of the first child that
# did not match), unusedChildren, denied (refused actions), and outcome "skipped" with reason child-error | hook-fault.
class ReplayDiverged(Exception):
    pass


class _NullMasker:
    """Replay never masks: the replay's input holds no hidden value (a masked safe_ops record is replayed with made-up values, see parityreplay.ts), so the observed data is the data."""
    hits = 0
    tick = None

    def key(self):
        return b"\0" * 32

    def ph(self, value):
        return value

    def text(self, s):
        return s

    def secret_key_name(self, k):
        return False

    def env_value(self, k, v):
        return v

    def argv(self, args):
        return list(args)

    def data(self, b):
        return b

    def mask_views(self, s, extra=()):
        return s


_PATH_START = r"(?<![\w~./\\-])"
_ROOT_END = r"(?![\w~-]|\.+\w)"
_NAME_END = r"(?=$|[/\\'\"\s])"  # a mapped temp name ends at a path separator, a quote, whitespace or the end of the text


def _win_form(p):
    return len(p) > 2 and p[0].isalpha() and p[1] == ":" and p[2] in "/\\"


def _trim_sep(p):
    t = p.rstrip("/\\")
    return t if t else p


def _path_key(p, ci):
    q = p.replace("\\", "/") if ci else p
    q = q.rstrip("/") or q
    return q.lower() if ci else q


def _under(path, root):
    """True when `path` is `root` or below it; a trailing separator of the root is ignored, a Windows root compares case-insensitively with both slash forms."""
    ci = os.name == "nt" or _win_form(root)
    a, r = _path_key(path, ci), _path_key(root, ci)
    return a == r or a.startswith(r + "/")


class _Mapper:
    """Replaces path prefixes in one pass (longest first), so text that was just rewritten is never mapped again. `pairs`: (from, to, strict)."""

    def __init__(self, pairs):
        import re
        found = {}
        for frm, to, strict in pairs:
            if not isinstance(frm, str) or not frm:
                continue
            f = _trim_sep(frm)
            ci = os.name == "nt" or _win_form(f)
            forms = {f, f.replace("\\", "/"), f.replace("/", "\\")} if ci else {f}
            for form in forms:
                found.setdefault((form.lower() if ci else form, strict), (form, to, strict, ci))
        self.items = sorted(found.values(), key=lambda t: -len(t[0]))
        alts = []
        for i, (form, _to, strict, ci) in enumerate(self.items):
            body = re.escape(form)
            alts.append("%s(?P<g%d>%s)%s" % (_PATH_START, i, "(?i:%s)" % body if ci else body, _NAME_END if strict else _ROOT_END))
        self.rx = re.compile("|".join(alts)) if alts else None

    def sub(self, s):
        if self.rx is None or not isinstance(s, str):
            return s
        return self.rx.sub(lambda m: self.items[int(m.lastgroup[1:])][1], s)


def _parse_iso_ms(s):
    import calendar
    import time
    secs = calendar.timegm(time.strptime(s[:19], "%Y-%m-%dT%H:%M:%S"))
    ms = int(s[20:23]) if len(s) >= 23 and s[19] == "." else 0
    return secs * 1000 + ms


class ReplayRec(Rec):
    """A Rec for replay: no time budget, no fallback to a real call, a fault only marks the run, nothing is masked."""

    def __init__(self, out, script, args, manifest):
        super().__init__(out, "replay", False, script, args)
        self.masker = _NullMasker()
        self.man = manifest
        self.recorded = [c for c in manifest.get("children") or [] if isinstance(c, dict)]
        self.roots = [(a, b) for a, b in (manifest.get("roots") or []) if isinstance(a, str) and isinstance(b, str)]
        gid, firsts = [], {}
        for _a, b in self.roots:
            ci = os.name == "nt" or _win_form(b)
            gid.append(firsts.setdefault(_path_key(b, ci), len(firsts)))
        self.gid = gid
        self.record_tmp = manifest.get("recordTmp")
        self.sandbox_tmp = manifest.get("sandboxTmp") or os.environ.get("TMPDIR") or os.environ.get("TEMP") or os.environ.get("TMP") or None
        self.record_created = [p for p in manifest.get("recordCreated") or [] if isinstance(p, str)]
        self.volatile = []
        self.bad_volatile = None
        import re
        for v in manifest.get("volatile") or []:
            fl = re.IGNORECASE if "i" in (v.get("flags") or "") else 0
            try:
                self.volatile.append((v["name"], re.compile(v["pattern"], fl)))
            except re.error:
                self.bad_volatile = self.bad_volatile or str(v.get("name"))[:80]
        self.calls = 0
        self.diverged = None
        self.skip_reason = None
        self.stopped = False
        self.denied = []
        self.projecting_git_remove = False
        self.fault_info = None

    # -- no budget, no fallback --
    def check(self):
        return self.off

    def _budget_tick(self):
        pass

    def fault(self, exc):
        self.off = True
        if self.fault_info is None:
            self.fault_info = "%s: %s" % (type(exc).__name__, exc)

    # -- temp names and roots --
    def created(self):
        """The paths this run created under its temp root so far (mkdir and write effects, first appearance, in order)."""
        out, seen = [], set()
        tmp = self.sandbox_tmp
        if not tmp:
            return out
        for e in self.effects:
            p = e.get("path")
            if e.get("op") in ("mkdir", "write") and isinstance(p, str) and p not in seen and _under(p, tmp) and not _under(tmp, p):
                seen.add(p)
                out.append(p)
        return out

    def _canon_side(self, side):
        if side == "obs":
            tmps = self.created()
            roots = [(b, "<root:%d>" % self.gid[j], False) for j, (_a, b) in enumerate(self.roots)]
        else:
            tmps = [p for p in self.record_created if not self.record_tmp or _under(p, self.record_tmp)]
            roots = [(a, "<root:%d>" % self.gid[j], False) for j, (a, _b) in enumerate(self.roots)]
        mapper = _Mapper([(p, "<tmp:%d>" % (i + 1), True) for i, p in enumerate(tmps)] + roots)

        def canon(s):
            s = mapper.sub(s)
            for name, rx in self.volatile:
                s = rx.sub("<" + name + ">", s)
            return s
        return canon

    def _stream(self, entry):
        """The bytes of a recorded stream entry, or None for no stream; LookupError when the data is not there."""
        if entry is None:
            return None
        if not isinstance(entry, dict):
            raise LookupError("stream")
        import base64
        if "text" in entry:
            return str(entry["text"]).encode("utf-8")
        if "b64" in entry:
            return base64.b64decode(entry["b64"])
        path = entry.get("file")
        if path is None and entry.get("blob") and self.man.get("blobs"):
            path = os.path.join(self.man["blobs"], entry["blob"])
        if path is None or entry.get("capped"):
            raise LookupError("stream")
        with open(path, "rb") as f:
            return f.read()

    def _replay_git_remove(self, argv, cwd):
        """Project a successful Git child removal into the sandbox, not into the script's observed effects."""
        if not argv or os.path.basename(argv[0]).lower() not in ("git", "git.exe"):
            return
        args = argv[1:]
        # The leading options added by safe_ops.git. A plain Git invocation is also recorded by some scripts.
        if (len(args) >= 6 and args[:5] == ["-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never", "-c"]
                and args[5].startswith("core.hooksPath=")):
            args = args[6:]
        if len(args) != 3 or args[:2] != ["worktree", "remove"]:
            return
        sandbox = self.man.get("sandbox")
        if not isinstance(sandbox, str) or not sandbox:
            return
        parent, name = os.path.split(os.path.join(cwd or os.getcwd(), args[2]))
        if name in ("", ".", ".."):
            return
        import shutil
        import stat
        try:
            raw = os.path.join(parent, name)
            root = os.path.normcase(os.path.abspath(sandbox))  # buildSandbox supplies the real path
            target = os.path.abspath(raw)
            key = os.path.normcase(target)
            if key == root or not inside_dir(key, root) or os.path.normcase(os.path.realpath(raw, strict=True)) != key:
                return
            st = os.lstat(target)
            if stat.S_ISDIR(st.st_mode) and not (getattr(st, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
                self.projecting_git_remove = True
                try:
                    shutil.rmtree(target)  # 3.13 does not descend into directory symlinks or junctions; the audit guard stays on
                finally:
                    self.projecting_git_remove = False
        except (OSError, ValueError):
            pass  # leave anything that could not be removed for replay comparison

    # -- one child call --
    def answer_run(self, popenargs, kwargs):
        import errno
        import subprocess
        k = self.calls
        self.calls += 1
        if self.stopped:
            raise ReplayDiverged("replay stopped before child %d" % k)
        args = popenargs[0] if popenargs else kwargs.get("args")
        if isinstance(args, (list, tuple)):
            argv = [os.fsdecode(a) for a in args]
        else:
            argv = [os.fsdecode(args)] if isinstance(args, (str, bytes, os.PathLike)) else [repr(args)]
        cwd = os.fsdecode(kwargs["cwd"]) if kwargs.get("cwd") is not None else ""
        if cwd and os.path.realpath(cwd) == os.path.realpath(os.getcwd()):
            cwd = ""  # an explicit cwd equal to the script's own folder is the same call as none (the manifest stores both as null)
        stdin = kwargs.get("input")
        stdin = stdin.encode("utf-8", "replace") if isinstance(stdin, str) else (bytes(stdin) if isinstance(stdin, (bytes, bytearray)) else b"")
        env = {}
        if isinstance(kwargs.get("env"), dict):
            for ek, ev in kwargs["env"].items():
                if os.environ.get(ek) != ev:
                    env[os.fsdecode(ek)] = os.fsdecode(ev)
        want = self.recorded[k] if k < len(self.recorded) else None
        if want is None:
            self.diverge(k)
        try:
            w_in = self._stream(want.get("stdin")) or b""
        except (LookupError, OSError):
            self.stopped = True
            self.skip_reason = "child-error"
            raise ReplayDiverged("child %d: recorded stdin is not available" % k) from None
        co, cr = self._canon_side("obs"), self._canon_side("rec")

        def shape(canon, a, c, i, e):
            return {"argv": [canon(x) for x in a], "cwd": canon(c), "stdin": canon(i.decode("utf-8", "surrogateescape")), "env": {x: canon(e[x]) for x in sorted(e)}}
        if shape(co, argv, cwd, stdin, env) != shape(cr, [str(x) for x in want.get("argv") or []], want.get("cwd") or "", w_in, want.get("envDelta") or {}):
            self.diverge(k)
        info = self.guarded(self._child_begin, popenargs, kwargs)
        result = exc = None
        try:
            try:
                so, se = self._stream(want.get("stdout")), self._stream(want.get("stderr"))
            except (LookupError, OSError):
                self.stopped = True
                self.skip_reason = "child-error"
                raise ReplayDiverged("child %d: recorded output is not available" % k) from None
            so, se = self._map_out(so), self._map_out(se)
            text = bool(kwargs.get("text") or kwargs.get("universal_newlines") or kwargs.get("encoding") or kwargs.get("errors"))
            capture = bool(kwargs.get("capture_output"))

            def shaped(b, piped):
                if not piped:
                    return None
                b = b or b""
                return b.decode(kwargs.get("encoding") or "utf-8", "replace") if text else b
            out = shaped(so, capture or kwargs.get("stdout") == subprocess.PIPE)
            err = shaped(se, capture or kwargs.get("stderr") == subprocess.PIPE)
            rc = want.get("exit")
            rc = rc if isinstance(rc, int) else 0
            kind = want.get("error")
            first = args[0] if isinstance(args, (list, tuple)) and args else args
            if kind in (None, ""):
                if kwargs.get("check") and rc != 0:
                    exc = subprocess.CalledProcessError(rc, args, output=out, stderr=err)
                else:
                    result = subprocess.CompletedProcess(args, rc, out, err)
                    if want.get("exit") == 0:
                        self.guarded(self._replay_git_remove, argv, cwd)
            elif kind == "FileNotFoundError":
                # CreateProcess reports WinError 2 (no filename, the system's message), not the C library's ENOENT text
                exc = FileNotFoundError(errno.ENOENT, "The system cannot find the file specified", None, 2) if os.name == "nt" else FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), first)
            elif kind == "PermissionError":
                exc = PermissionError(errno.EACCES, "Access is denied", None, 5) if os.name == "nt" else PermissionError(errno.EACCES, os.strerror(errno.EACCES), first)
            elif kind == "TimeoutExpired":
                exc = subprocess.TimeoutExpired(args, kwargs.get("timeout"), output=so, stderr=se)
            elif kind == "CalledProcessError":
                exc = subprocess.CalledProcessError(rc, args, output=out, stderr=err)
            else:
                self.stopped = True
                self.skip_reason = "child-error"
                raise ReplayDiverged("child %d: recorded error %s cannot be replayed" % (k, kind))
            if exc is not None:
                raise exc
            return result
        except BaseException as e:
            exc = e
            raise
        finally:
            if not isinstance(exc, ReplayDiverged):
                self.guarded(self._child_end, info, result, exc)

    def diverge(self, k):
        self.stopped = True
        if self.diverged is None:
            self.diverged = k
        raise ReplayDiverged("child %d does not match the record" % k)

    def _map_out(self, data):
        """A recorded answer in the sandbox's spelling (record roots and record temp names replaced); binary data stays as recorded."""
        if not data:
            return data
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            return data
        mine = self.created()
        pairs = [(p, mine[i], True) for i, p in enumerate(self.record_created) if i < len(mine)] + [(a, b, False) for a, b in self.roots]
        return _Mapper(pairs).sub(text).encode("utf-8")

    def stub_popen(self, args, kwargs):
        if self.active and not self.off:
            self.guarded(self.on_popen, (None, args, kwargs.get("cwd"), None))

    def stub_system(self, cmd):
        if self.active and not self.off:
            self.guarded(self.on_system, (cmd,))
        return 0


def _install_replay_children(rec):
    import subprocess

    def run(*popenargs, **kwargs):
        return rec.answer_run(popenargs, kwargs)

    class StubPopen:
        """A raw Popen starts nothing."""
        pid = 0

        def __init__(self, args=None, *a, **kw):
            self.args = args
            self.returncode = 0
            self.stdin = self.stdout = self.stderr = None
            self._text = bool(kw.get("text") or kw.get("universal_newlines") or kw.get("encoding") or kw.get("errors"))
            rec.stub_popen(args, kw)

        def wait(self, timeout=None):
            return 0

        def poll(self):
            return 0

        def communicate(self, input=None, timeout=None):
            return ("", "") if self._text else (b"", b"")

        def kill(self):
            pass

        terminate = kill

        def send_signal(self, sig):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return None
    subprocess.run = run  # check_output, getoutput and getstatusoutput call run, so they are answered too
    subprocess.Popen = StubPopen
    os.system = rec.stub_system


_NET_EVENTS = {"socket.connect", "socket.getaddrinfo", "socket.bind", "socket.sendto", "socket.sendmsg", "socket.gethostbyname", "socket.gethostbyaddr", "socket.getnameinfo"}
_START_EVENTS = {"subprocess.Popen", "os.system", "os.exec", "os.spawn", "os.posix_spawn", "os.fork", "os.forkpty", "os.startfile", "pty.spawn"}
# event -> (indexes of the paths that change, indexes of dir_fd arguments)
_WRITE_EVENTS = {
    "os.remove": ((0,), (1,)), "os.rename": ((0, 1), (2, 3)), "os.mkdir": ((0,), (2,)), "os.rmdir": ((0,), (1,)), "shutil.rmtree": ((0,), (1,)),
    "shutil.copyfile": ((1,), ()), "shutil.move": ((0, 1), ()), "os.truncate": ((0,), ()), "os.symlink": ((1,), (2,)), "os.link": ((0, 1), (2, 3)),
    "os.chmod": ((0,), (2,)), "os.utime": ((0,), (3,)), "os.chown": ((0,), (3,)),
}
_SUBINTERPRETER_MODULES = {"_interpreters", "_interpqueues", "_interpchannels", "concurrent.interpreters", "_testcapi", "_testinternalcapi", "_xxsubinterpreters"}
# these raise no audit event: _install_replay_audit wraps them with the same outside-the-sandbox check
_WRAPPED_WRITES = ("mkfifo", "mknod", "setxattr", "removexattr", "chflags", "lchflags")


def _install_replay_audit(rec, allowed, exact):
    """The fail-closed audit hook of replay: refuses starting a process, the network, signals, and every write outside `allowed` (and the file names in `exact`)."""
    import errno
    roots = [os.path.realpath(r) for r in allowed if r]
    tracked = [0]

    def inside(p):
        if isinstance(p, int) or not isinstance(p, (str, bytes, os.PathLike)):
            return False
        s = os.fsdecode(p)
        if s == os.devnull:
            return True
        rp = os.path.realpath(s)
        return rp in exact or any(_under(rp, r) for r in roots)

    def refuse(event, what=""):
        if len(rec.denied) < 20:
            rec.denied.append({"event": event, "what": what[:200]})
        raise PermissionError(errno.EACCES, "parity replay refused " + event)

    def hook(event, a):
        if rec.projecting_git_remove and event in ("shutil.rmtree", "os.scandir", "os.remove", "os.rmdir"):
            p = a[0]
            if isinstance(p, (str, bytes, os.PathLike)) and os.path.isabs(p):
                # The path-based walk must not follow swapped links, even to another directory inside the sandbox.
                anchor = os.path.dirname(p) if event in ("os.remove", "os.rmdir") else p
                if os.path.normcase(os.path.realpath(anchor, strict=True)) != os.path.normcase(os.path.abspath(anchor)):
                    refuse(event, os.fsdecode(p))
        if event in _START_EVENTS or event in _NET_EVENTS or event.startswith("ctypes."):  # ctypes: native code could do anything
            refuse(event)
        if event == "os.kill" or event == "os.killpg":
            if os.name == "nt" or (len(a) > 1 and a[1] != 0):  # on Windows every signal value ends the process, 0 included
                refuse(event)
            return
        if event == "import" and a and a[0] in ("ctypes", "_ctypes"):  # on Linux ctypes swallows a refused dlopen at import: the module itself is refused
            refuse("ctypes.import", str(a[0]))
        if event == "import":  # a subinterpreter runs code without this audit hook: its modules never load in a replay
            if a and a[0] in _SUBINTERPRETER_MODULES:
                refuse(event, "subinterpreter:" + str(a[0]))
            return
        if event == "sqlite3.connect":  # raised by the C module for every connect, however reached: SQL (ATTACH, VACUUM INTO, URIs) can open any file
            refuse(event, "sqlite")
        if event == "open":
            path, mode, flags = a[0], a[1], a[2]
            if isinstance(path, int) or path is None:
                return
            if isinstance(mode, str):
                writing = bool(WRITE_MODE_CHARS & set(mode))
            else:
                writing = bool((flags if isinstance(flags, int) else 0) & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND))
            if writing:
                try:
                    ok = inside(path)
                except BaseException:
                    ok = False
                if not ok:
                    refuse(event, str(path))
            return
        spec = _WRITE_EVENTS.get(event)
        if spec is None:
            return
        try:
            for i in spec[0]:
                p = a[i]
                fds = any(i2 < len(a) and a[i2] is not None for i2 in spec[1])
                if fds and not isinstance(p, int) and not os.path.isabs(os.fsdecode(p)):
                    if event in ("os.remove", "os.rmdir") and tracked[0] > 0:
                        continue  # the steps of a shutil.rmtree whose top was checked inside the sandbox
                    raise PermissionError(errno.EACCES, "dir_fd")
                if not inside(p):
                    raise PermissionError(errno.EACCES, "outside")
        except BaseException:
            refuse(event, str(a[spec[0][0]]) if a else "")
    sys.dont_write_bytecode = True  # a stdlib module imported late would write its .pyc outside the sandbox (writable stdlib on Linux): refused as a denied write
    sys.addaudithook(hook)

    # the audit event "open" carries no dir_fd: a relative path against a descriptor would pass as a sandbox path, so a write open through dir_fd is refused
    orig_open = os.open

    def guarded_open(path, flags, mode=0o777, *, dir_fd=None):
        if dir_fd is not None and flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND):
            refuse("os.open", "dir_fd " + str(path))
        return orig_open(path, flags, mode, dir_fd=dir_fd)
    os.open = guarded_open

    def wrap_write(name):
        orig_fn = getattr(os, name, None)
        if orig_fn is None:
            return

        def wrapped(path, *args, **kw):
            try:
                ok = inside(path)
                if ok and kw.get("dir_fd") is not None and not os.path.isabs(os.fsdecode(path)):
                    ok = False
            except BaseException:
                ok = False
            if not ok:
                refuse("os." + name, str(path))
            return orig_fn(path, *args, **kw)
        setattr(os, name, wrapped)
    for name in _WRAPPED_WRITES:
        wrap_write(name)

    # no process of the multiprocessing module starts (the spawn and forkserver methods use no subprocess.Popen)
    try:
        import multiprocessing.process as mp_process

        def mp_start(self, *args, **kw):
            refuse("multiprocessing.Process.start")
        mp_process.BaseProcess.start = mp_start
    except ImportError:
        pass

    # the multiprocessing resource tracker is a real process started without Process.start (a Lock or Semaphore starts it)
    try:
        import multiprocessing.resource_tracker as mp_tracker

        def tracker_start(*args, **kw):
            refuse("multiprocessing.Process.start", "resource_tracker")
        mp_tracker.ResourceTracker.ensure_running = tracker_start
        mp_tracker.ensure_running = tracker_start
        for meth in ("_launch", "_ensure_running_and_write"):  # newer Pythons launch the tracker through these, not through ensure_running
            if hasattr(mp_tracker.ResourceTracker, meth):
                setattr(mp_tracker.ResourceTracker, meth, tracker_start)
        mp_tracker.spawnv_passfds = tracker_start
    except ImportError:
        pass
    try:
        import _posixsubprocess

        def no_fork_exec(*args, **kw):
            refuse("_posixsubprocess.fork_exec")
        _posixsubprocess.fork_exec = no_fork_exec  # subprocess keeps its own reference (audited and stubbed already)
    except ImportError:
        pass

    import shutil
    orig = shutil.rmtree

    def rmtree(path, *args, **kw):
        ok = False
        try:
            ok = kw.get("dir_fd") is None and inside(path)
        except BaseException:
            ok = False
        if ok:
            tracked[0] += 1
        try:
            return orig(path, *args, **kw)
        finally:
            if ok:
                tracked[0] -= 1
    rmtree.avoids_symlink_attacks = getattr(orig, "avoids_symlink_attacks", False)
    shutil.rmtree = rmtree


def _shift_clock(epoch_ms):
    import datetime
    import operator
    import time
    real_sleep, real_dt, real_date = time.sleep, datetime.datetime, datetime.date
    clock_ns = epoch_ms * 1_000_000

    def sleep(seconds):
        nonlocal clock_ns
        real_sleep(seconds)
        duration = seconds if isinstance(seconds, float) else operator.index(seconds)
        clock_ns += round(duration * 1e9)

    time.time_ns = lambda: clock_ns
    time.time = lambda: clock_ns / 1_000_000_000
    time.sleep = sleep

    class _DT(real_dt):
        @classmethod
        def now(cls, tz=None):
            return cls.fromtimestamp(time.time(), tz)

        @classmethod
        def utcnow(cls):
            return cls.fromtimestamp(time.time(), datetime.timezone.utc).replace(tzinfo=None)

        @classmethod
        def today(cls):
            return cls.fromtimestamp(time.time())

        def __repr__(self):
            r = real_dt.__repr__(self)
            return "datetime.datetime" + r[r.index("("):]

    class _Date(real_date):
        @classmethod
        def today(cls):
            return cls.fromtimestamp(time.time())

        def __repr__(self):
            r = real_date.__repr__(self)
            return "datetime.date" + r[r.index("("):]
    _DT.__name__ = _DT.__qualname__ = "datetime"
    _Date.__name__ = _Date.__qualname__ = "date"
    _DT.__module__ = _Date.__module__ = "datetime"
    datetime.datetime = _DT
    datetime.date = _Date


class _Cover:
    """The line collector of cover mode for a replay: lines of files under the package root, written to one file at the end."""

    def __init__(self, path):
        self.path = os.path.abspath(path)
        self.hits = {}
        self.cache = {}
        self.mon = sys.monitoring
        self.root = os.path.normcase(os.path.realpath(PKG_ROOT)) + os.sep
        self.me = os.path.normcase(os.path.realpath(HOOK_FILE))
        self.mon.use_tool_id(self.mon.COVERAGE_ID, "parity-cover")
        self.mon.register_callback(self.mon.COVERAGE_ID, self.mon.events.LINE, self.on_line)
        self.mon.set_events(self.mon.COVERAGE_ID, self.mon.events.LINE)

    def on_line(self, code, line):
        fn = code.co_filename
        ok = self.cache.get(fn)
        if ok is None:
            n = os.path.normcase(os.path.realpath(fn)) if os.path.isabs(fn) else ""
            ok = self.cache[fn] = bool(n) and n.startswith(self.root) and n != self.me
        if ok:
            self.hits.setdefault(fn, set()).add(line)
        return self.mon.DISABLE

    def flush(self):
        import json
        try:
            self.mon.set_events(self.mon.COVERAGE_ID, 0)
            write_atomic(self.path, json.dumps({os.path.realpath(f): sorted(ls) for f, ls in self.hits.items()}).encode())
        except BaseException:
            pass


def _record_audit(rec):
    """The audit callback of record mode (observation of reads, lists and effects), for replay."""
    h = rec.handlers()

    def audit(event, a):
        fn = h.get(event)
        if fn is not None and rec.active and not rec.busy and not rec.off:
            if rec.fault_injection == "audit":
                rec.guarded(_raise_injected)
            else:
                rec.guarded(fn, a)
    return audit


def parse_replay_args(argv):
    out = {"manifest": None, "out": None, "cover": None}
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "--":
            rest = argv[i + 1:]
            if not rest or out["manifest"] is None or out["out"] is None:
                raise ValueError("replay needs --manifest, --out and a script after --")
            out["script"], out["args"] = rest[0], rest[1:]
            return out
        if a in ("--manifest", "--out", "--cover") and i + 1 < len(argv):
            out[a[2:]] = argv[i + 1]
            i += 2
        else:
            raise ValueError("unknown argument " + a)
    raise ValueError("replay needs -- <script> <args>")


def write_observed(rec, record, out):
    import json
    bdir = os.path.join(out, "blobs")
    if rec.pending_blobs:
        mkdirs700(bdir)
    for h, data in rec.pending_blobs.items():
        write_atomic(os.path.join(bdir, h), data)
    write_atomic(os.path.join(out, "observed.json"), json.dumps(record, sort_keys=True, separators=(",", ":")).encode("utf-8"))


def _guard_fault(out, e):
    """The replay guard (audit hook or child stubs) could not be installed: the script does not run. A skipped result, a non-zero exit."""
    sys.stderr.write("parity_hook: replay: guard fault: %s\n" % type(e).__name__)
    try:
        write_atomic(os.path.join(out, "observed.json"), b'{"outcome":"skipped","reason":"guard-fault"}')
    except BaseException:  # noqa: BLE001
        pass
    return 3


def replay_main(argv):
    import json
    try:
        p = parse_replay_args(argv)
        with open(p["manifest"], encoding="utf-8") as f:
            manifest = json.load(f)
        out = os.path.abspath(p["out"])
        mkdirs700(out)
        script, args = p["script"], p["args"]
        rec = ReplayRec(out, script, args, manifest)
        epoch_ms = _parse_iso_ms(manifest["clock"])
    except (ValueError, OSError, KeyError, TypeError) as e:
        sys.stderr.write("parity_hook: replay: %s\n" % e)
        return 2
    rec.pending_blobs = {}
    cover = None
    allowed = [b for _a, b in rec.roots] + [out, manifest.get("sandbox"), rec.sandbox_tmp]
    try:
        exact = set()
        if p["cover"]:
            c = os.path.abspath(p["cover"])
            exact = {os.path.realpath(c), os.path.realpath(c + ".tmp%d" % os.getpid())}
        _install_replay_audit(rec, allowed, exact)  # first: nothing below runs before the guard stands
    except BaseException as e:  # noqa: BLE001
        return _guard_fault(out, e)
    try:
        if p["cover"]:
            cover = _Cover(p["cover"])
        set_direct_run_state(script, args)
        _shift_clock(epoch_ms)
    except BaseException as e:  # noqa: BLE001
        rec.fault(e)
    try:
        _install_replay_children(rec)
    except BaseException as e:  # noqa: BLE001
        return _guard_fault(out, e)
    try:
        rec.active = True
        rec.guarded(install_streams, rec)
        sys.addaudithook(_record_audit(rec))
    except BaseException as e:  # noqa: BLE001
        rec.fault(e)
    t0 = rec.perf()
    exc = run_script(script, args)
    t_run = rec.perf() - t0
    rec.active = False
    if cover is not None:
        cover.flush()
    code = exit_code_of(exc)
    extra = b""
    if isinstance(exc, SystemExit) and exc.code is not None and not isinstance(exc.code, int):
        extra = (str(exc.code) + "\n").encode("utf-8", "backslashreplace")
    try:
        end_streams(rec)
        effect_contents(rec)
        record = build_record(rec, code, epoch_ms / 1000, t_run, extra)
        record["scriptHashNow"] = record["scriptHash"]
        record["stale"] = record["scriptHash"] != manifest.get("scriptHashRecorded")
        record["unusedChildren"] = max(0, len(rec.recorded) - rec.calls)
        if rec.diverged is not None:
            record["diverged"] = rec.diverged
        if rec.denied:
            record["denied"] = rec.denied
        if os.environ.get("PI_CODING_AGENT_DIR"):
            record["roots"]["agentDir"] = os.environ["PI_CODING_AGENT_DIR"]
        if rec.bad_volatile:
            record["outcome"] = "skipped"
            record["reason"] = "bad-volatile"
            record["badVolatile"] = rec.bad_volatile
        elif rec.skip_reason or rec.off:
            record["outcome"] = "skipped"
            record["reason"] = rec.skip_reason or "hook-fault"
            if rec.off and rec.fault_info:
                record["fault"] = rec.fault_info
        elif rec.denied and all(d["event"].startswith("ctypes.") for d in rec.denied):
            record["outcome"] = "skipped"  # native code never runs in a replay: the record is not comparable, not unfaithful
            record["reason"] = "ctypes"
        elif rec.denied and all(d["event"] == "multiprocessing.Process.start" for d in rec.denied):
            record["outcome"] = "skipped"
            record["reason"] = "multiprocessing"
        elif rec.denied and all(d["event"] == "sqlite3.connect" for d in rec.denied):
            record["outcome"] = "skipped"  # a sqlite database never opens in a replay: the record is not comparable, not unfaithful
            record["reason"] = "sqlite"
        elif rec.denied and all(d["event"] == "import" for d in rec.denied):
            record["outcome"] = "skipped"  # a subinterpreter is not guarded: the record is not comparable, not unfaithful
            record["reason"] = "subinterpreter"
        write_observed(rec, record, out)
    except BaseException as e:  # noqa: BLE001
        sys.stderr.write("parity_hook: replay: could not write the result: %s\n" % e)
    finish_exit(exc)
    return 0
'''


def _load_lazy():
    if "replay_main" not in globals():
        exec(compile(_LAZY_SRC, __file__, "exec"), globals())
    return globals()


def main(argv):
    if argv and argv[0] == "record":
        return record_main(argv[1:])
    if argv and argv[0] in ("cover", "replay"):
        return _load_lazy()[argv[0] + "_main"](argv[1:])
    sys.stderr.write("usage: parity_hook.py record --dir <dir> --entry <entry> [--detached] -- <script> <args...> | cover --out <dir> (-m <module> | -- <script>) <args...> | replay --manifest <m.json> --out <dir> [--cover <file>] -- <script> <args...>\n")
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
