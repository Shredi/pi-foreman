"""Python side of the parity fuzz targets of step 08 (extensions/core-adapter/test/parity-fuzz-targets.ts).

Each helper takes one string and returns a JSON-able answer that carries what the TypeScript port must reproduce: the value as `repr` (so `1` and `1.0`, key
order and NaN show), the exact exception text of the stdlib, or the path result of one `os.path` flavour. The fuzz bridge (test/_parity-fuzz.ts) loads this
file by path and calls the function named in the registry; the target's `ts` function must return the same answer.
"""

import json
import ntpath
import posixpath
import shlex
import unittest

# The fuzz alphabet has no "/", ".", ".." or "|" token: these control characters stand for them (the TypeScript targets apply the same map).
PATHY = {"\x01": "/", "\x07": "/..", "\x08": "/.", "\x1b": "//", "\x1f": "|"}


def pathy(s):
    return "".join(PATHY.get(c, c) for c in s)


def json_loads_text(s):
    try:
        return "ok:" + repr(json.loads(s))
    except json.JSONDecodeError as e:
        return "err:" + str(e)


def json_loads_quoted(s):
    return json_loads_text('"' + s + '"')


def json_dumps_loaded(s):
    """The input's whitespace runs become commas and the whole is read as a JSON list; then dumps in both layouts."""
    body = s.strip(" \t\r\n")
    for ws in (" ", "\t", "\r", "\n"):
        body = body.replace(ws, " ")
    body = ",".join(part for part in body.split(" ") if part != "")
    try:
        v = json.loads("[" + body + "]")
    except json.JSONDecodeError as e:
        return "err:" + str(e)
    return json.dumps(v) + "\n" + json.dumps(v, indent=2)


def json_dumps_str(s):
    return json.dumps(s) + "\n" + json.dumps({s: [s, 1, 1.0]}, indent=2)


def format_g_text(s):
    """`x|P`: x a JSON number text, P the precision (default 6)."""
    x, _, p = s.partition("|")
    return "%.*g" % (int(p or "6"), json.loads(x))


def shlex_split_text(s):
    try:
        return shlex.split(s)
    except ValueError as e:
        return "err:" + str(e)


def _ops(mod, s):
    s = pathy(s)
    a, _, b = s.partition("|")
    return [mod.isabs(s), mod.normpath(s), list(mod.splitroot(s)), mod.normcase(s), mod.join(a, b), mod.abspath(s)]


def path_ops_posix(s):
    return _ops(posixpath, s)


def path_ops_nt(s):
    return _ops(ntpath, s)


def nt_norm(s):
    """`safe_ops.norm` as it would run on win32: ntpath flavour, lower-cased."""
    return ntpath.normcase(ntpath.abspath(s)).lower()


class HelperTests(unittest.TestCase):
    def test_json_helpers(self):
        self.assertEqual(json_loads_text("[1, 1.0, NaN]"), "ok:[1, 1.0, nan]")
        self.assertEqual(json_loads_text("[1,]"), "err:Illegal trailing comma before end of array: line 1 column 3 (char 2)")
        self.assertEqual(json_dumps_loaded("1\t2"), "[1, 2]\n[\n  1,\n  2\n]")

    def test_shlex_and_paths(self):
        self.assertEqual(shlex_split_text("a 'b c'"), ["a", "b c"])
        self.assertEqual(shlex_split_text("'x"), "err:No closing quotation")
        self.assertEqual(path_ops_posix("a\x07")[1], ".")
        self.assertEqual(path_ops_nt("C:\\x")[0], True)


if __name__ == "__main__":
    unittest.main()
