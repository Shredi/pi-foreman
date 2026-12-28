"""scripts/parity_hook.py record mode: a recorded run behaves like a direct run, and failures of the hook never reach the script."""
import contextlib
import json
import os
import re
import shutil
import statistics
import time
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
HOOK = ROOT / "scripts" / "parity_hook.py"
FLAGS = ["-X", "utf8", "-E", "-s"]

PROBE = (
    "import sys, json\n"
    "print(json.dumps({'argv': sys.argv, 'p0': sys.path[0] if sys.path else None, 'name': __name__, 'file': __file__}))\n"
)


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.agent = Path(os.path.realpath(self.tmp.name)) / "agent"
        self.parity = self.agent / "pi-foreman" / "state" / "parity"
        self.work = Path(os.path.realpath(self.tmp.name)) / "work"
        self.work.mkdir()
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(("PI_", "PYTHON"))}
        self.env["PI_FOREMAN_TEST_AGENT_DIR"] = str(self.agent)
        self.env["PI_FOREMAN_PARITY_TEST_TIME_MS"] = "600000"  # a record must not depend on runner speed; the budget tests drop it

    def script(self, name, src, sub=""):
        d = self.work / sub if sub else self.work
        d.mkdir(parents=True, exist_ok=True)
        p = d / name
        p.write_text(src, encoding="utf-8")
        return p

    def direct(self, script, *args, flags=FLAGS, stdin=""):
        return subprocess.run([sys.executable, *flags, str(script), *args], input=stdin, capture_output=True, text=True, env=self.env, cwd=self.work)

    def hooked(self, script, *args, flags=FLAGS, stdin="", extra=(), env=None):
        cmd = [sys.executable, *flags, str(HOOK), "record", "--dir", str(self.parity), "--entry", "adapter", *extra, "--", str(script), *args]
        return subprocess.run(cmd, input=stdin, capture_output=True, text=True, env=env or self.env, cwd=self.work)

    def on(self, until="2999-01-01"):
        self.parity.mkdir(parents=True, exist_ok=True)
        (self.parity / "record.on").write_text("until=%s\n" % until, encoding="utf-8")

    def records(self):
        return sorted((self.parity / "corpus").rglob("*.json")) if (self.parity / "corpus").exists() else []

    def errors(self):
        p = self.parity / "hook-errors.log"
        return [x for x in p.read_text(encoding="utf-8").splitlines() if x] if p.exists() else []


class DirectRunState(Base):
    def run_both(self, script, flags=FLAGS):
        a = json.loads(self.direct(script, "x", "--y", flags=flags).stdout)
        b = json.loads(self.hooked(script, "x", "--y", flags=flags).stdout)
        return a, b

    def test_script_in_scripts_dir(self):
        p = self.script("probe.py", PROBE, "scripts")
        a, b = self.run_both(p)
        self.assertEqual(a, b)
        self.assertEqual(b["name"], "__main__")

    def test_script_in_core_scripts_dir(self):
        p = self.script("probe.py", PROBE, "core/scripts")
        a, b = self.run_both(p)
        self.assertEqual(a, b)

    @unittest.skipIf(os.name == "nt", "symlinks need privileges on Windows")
    def test_symlinked_script_path0_is_the_real_folder(self):
        real = self.script("probe.py", PROBE, "real")
        link_dir = self.work / "linked"
        link_dir.mkdir()
        link = link_dir / "probe.py"
        link.symlink_to(real)
        a = json.loads(self.direct(link, "x").stdout)
        b = json.loads(self.hooked(link, "x").stdout)
        self.assertEqual(a["p0"], b["p0"])
        self.assertEqual(a["p0"], str(real.parent))

    def test_isolated_and_safe_path_have_no_script_dir(self):
        p = self.script("probe.py", PROBE, "scripts")
        for flags in (["-I"], ["-P"]):
            a, b = self.run_both(p, flags=flags)
            self.assertEqual(a["p0"], b["p0"], flags)
            self.assertNotEqual(b["p0"], str(p.parent), flags)


class Record(Base):
    def test_exit_code_stdout_stderr_unchanged(self):
        p = self.script("s.py", "import sys\nprint('out')\nprint('err', file=sys.stderr)\nsys.exit(3)\n")
        a, b = self.direct(p), self.hooked(p)
        self.assertEqual((a.returncode, a.stdout, a.stderr), (b.returncode, b.stdout, b.stderr))

    def test_record_written_when_on_and_no_error(self):
        self.on()
        p = self.script("s.py", "print('hi')\n")
        r = self.hooked(p)
        self.assertEqual(r.stdout, "hi\n")
        self.assertEqual(len(self.records()), 1)
        self.assertEqual(self.errors(), [])
        if os.name != "nt":
            self.assertEqual((self.parity / "corpus").stat().st_mode & 0o777, 0o700)

    def test_expired_switch_records_nothing(self):
        self.on("2000-01-01")
        p = self.script("s.py", "print('hi')\n")
        self.assertEqual(self.hooked(p).stdout, "hi\n")
        self.assertEqual(self.records(), [])

    def test_missing_switch_records_nothing(self):
        p = self.script("s.py", "print('hi')\n")
        self.assertEqual(self.hooked(p).stdout, "hi\n")
        self.assertEqual(self.records(), [])

    def test_traceback_matches_direct_run_after_trimming(self):
        p = self.script("s.py", "def f():\n    raise ValueError('boom')\nf()\n")
        a, b = self.direct(p), self.hooked(p)
        self.assertEqual(a.returncode, b.returncode)
        self.assertEqual(a.stderr, b.stderr)

    def test_audit_event_names_and_order(self):
        self.on()
        w = self.work
        src = (
            "import os, shutil\n"
            "open(%r, 'w').write('x')\n"
            "os.listdir(%r)\n"
            "os.rename(%r, %r)\n"
            "os.remove(%r)\n"
            "os.mkdir(%r)\n"
            "os.rmdir(%r)\n"
        ) % (str(w / "f"), str(w), str(w / "f"), str(w / "g"), str(w / "g"), str(w / "m"), str(w / "m"))
        self.hooked(self.script("s.py", src))
        rec = json.loads(self.records()[0].read_text(encoding="utf-8"))
        self.assertEqual([e["op"] for e in rec["effects"]], ["write", "rename", "remove", "mkdir", "rmdir"])
        self.assertEqual(len(rec["lists"]), 1)  # the script's listing only, not the import system's

    def test_masking_of_secrets_in_the_record(self):
        self.on()
        p = self.script("s.py", "print('token ghp_' + 'a' * 36)\n")
        self.hooked(p)
        text = self.records()[0].read_text(encoding="utf-8")
        self.assertNotIn("ghp_" + "a" * 36, text)

    def test_never_inside_a_git_tree(self):
        (self.agent / ".git").mkdir(parents=True)
        self.on()
        p = self.script("s.py", "print('hi')\n")
        self.assertEqual(self.hooked(p).stdout, "hi\n")
        self.assertEqual(self.records(), [])


class Masking(unittest.TestCase):
    def setUp(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        self.addCleanup(sys.path.remove, str(ROOT / "scripts"))
        import parity_hook
        self.h = parity_hook

    def test_shared_vectors(self):
        table = json.loads((ROOT / "extensions" / "core-adapter" / "test" / "parity-mask-vectors.json").read_text(encoding="utf-8"))
        m = self.h.Masker(key=b"k" * 32)
        for v in table["vectors"]:
            got = re.sub("\u00abmasked:[0-9a-f]{16}\u00bb", "[M]", m.text(v["input"]))
            self.assertEqual(got, v["masked"], v["input"])

    def test_override_root_is_a_path_containment_check(self):
        self.assertTrue(self.h.inside_dir("/a/b/c", "/a/b"))
        self.assertTrue(self.h.inside_dir("/a/b", "/a/b"))
        self.assertFalse(self.h.inside_dir("/a/bc/d", "/a/b"))
        self.assertFalse(self.h.inside_dir("/a/b", ""))

    def test_placeholder_is_keyed_and_stable(self):
        a = self.h.Masker(key=b"a" * 32).text("password=hunter2hunter2")
        b = self.h.Masker(key=b"a" * 32).text("password=hunter2hunter2")
        c = self.h.Masker(key=b"b" * 32).text("password=hunter2hunter2")
        self.assertEqual(a, b)
        self.assertNotEqual(a, c)

    def test_safe_ops_rules(self):
        m = self.h.Masker(key=b"k" * 32)
        self.assertNotIn("ghp_", m.text("x ghp_" + "a" * 30))
        self.assertNotIn("AKIA", m.text("AKIA" + "A" * 16))

    def test_userinfo_pattern_grows_linearly(self):
        m = self.h.Masker(key=b"k" * 32)
        def t(n):
            s = "http://" + "a" * n
            t0 = time.perf_counter()
            m.text(s)
            return time.perf_counter() - t0
        t(1000)
        small, big = min(t(64_000) for _ in range(3)), min(t(256_000) for _ in range(3))
        self.assertLess(big / max(small, 1e-6), 12)  # 4x the input: linear is about 4, quadratic about 16

    def test_whitespace_class_is_the_js_one(self):
        m = self.h.Masker(key=b"k" * 32)
        self.assertEqual(m.text("https://\u00a0user:pw@host/"), "https://\u00a0user:pw@host/")


CMD = 'export DB_PASSWORD="zebra7" && curl -u "bob:zebra8" http://x && mysql --password "zebra9"'


class JsonTextMasking(Base):
    """Secrets in JSON that is not one whole document (record mode, the blobs on disk)."""

    def blobs(self):
        return "\n".join(p.read_text(encoding="utf-8", errors="replace") for p in (self.parity.rglob("*") if self.parity.exists() else []) if p.is_file() and p.name != "mask.key")

    def run_case(self, src):
        self.on()
        p = self.script("s.py", src)
        r = self.hooked(p)
        self.assertEqual(self.errors(), [])
        return r, self.blobs()

    def check(self, src):
        _, b = self.run_case(src)
        for z in ("zebra7", "zebra8", "zebra9"):
            self.assertNotIn(z, b)
        self.assertIn("masked:", b)

    def test_jsonl_file_written_by_a_guard(self):
        self.check("import json\nopen('m.jsonl','w').write(''.join(json.dumps({'cmd_head': %r, 'n': i}) + '\\n' for i in range(2)))\n" % CMD)

    def test_two_json_lines_on_stdout(self):
        self.check("import json\nprint(json.dumps({'a': %r}))\nprint(json.dumps({'b': %r}))\n" % (CMD, CMD))

    def test_json_plus_trailing_text(self):
        self.check("import json\nprint(json.dumps({'a': %r}) + ' trailing text')\n" % CMD)

    def test_bom_then_json(self):
        self.check("import json,sys\nsys.stdout.buffer.write(b'\\xef\\xbb\\xbf' + json.dumps({'a': %r}).encode())\n" % CMD)

    def test_json_nested_in_a_string_value(self):
        self.check("import json\nprint(json.dumps({'outer': json.dumps({'inner': json.dumps({'cmd': %r})})}))\n" % CMD)

    def test_new_key_names_mask_short_values_whole(self):
        keys = ["pass", "passwd", "credential", "credentials", "secret_x", "auth", "authorization", "private_key", "client_secret", "api_key", "token", "password"]
        _, b = self.run_case("import json\nprint(json.dumps(%r))\n" % {k: "zq" for k in keys})
        self.assertNotIn('"zq"', b)
        self.assertGreaterEqual(b.count("masked:"), len(keys))

    def test_untouched_bytes_stay_faithful(self):
        raw = 'bom {"a":  "caf\u00e9 \\u00e9"}\n{"b": 1}'.encode("utf-8")
        self.assertEqual(self.masker().data(raw), raw)

    def masker(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        self.addCleanup(sys.path.remove, str(ROOT / "scripts"))
        import parity_hook
        return parity_hook.Masker(key=b"k" * 32)

    def test_literal_pass_grows_linearly(self):
        m = self.masker()
        unit = '"k\\"x": "v\\\\" , "\n'  # keys, escapes and a broken literal per line
        def t(n):
            s = unit * (n // len(unit))
            t0 = time.perf_counter()
            m.data(s.encode())
            return time.perf_counter() - t0
        t(1000)
        small, big = min(t(64 * 1024) for _ in range(5)), min(t(256 * 1024) for _ in range(5))
        self.assertLess(big / max(small, 0.02), 12)  # 4x the input: linear is about 4, quadratic about 16

class EscapedSecretMasking(Base):
    """Masking is monotone over views: what any view of the text masks is masked in the stored bytes."""

    ESCAPED = [  # (text, the secret pieces that must not survive)
        ('export DB_PASSWORD="zeb\\\\ra7"', ("zeb\\\\ra7", "ra7")),
        ('export DB_PASSWORD="zeb\\"ra7"', ('zeb\\"ra7', 'ra7"')),
        ('curl -u "bob:zeb\\"ra8" http://x', ('zeb\\"ra8', 'ra8"')),
        ('mysql --password "zeb\\\\ra9"', ("zeb\\\\ra9", "ra9")),
        ('export DB_PASSWORD="zeb\\nra7"', ("ra7",)),
        ('export DB_PASSWORD="ze\\u0062ra7"', ("ra7",)),
        ("export DB_PASSWORD=\"zeb\nra7\"", ("ra7",)),
    ]

    def masker(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        self.addCleanup(sys.path.remove, str(ROOT / "scripts"))
        import parity_hook
        return parity_hook.Masker(key=b"k" * 32)

    def wrappers(self, c):
        yield "raw", c
        yield "json", json.dumps({"tool_input": {"command": c}})
        yield "array", json.dumps(["sh", "-c", c])
        yield "nested", json.dumps({"o": json.dumps({"i": json.dumps({"c": c})})})
        yield "jsonl", "\n".join(json.dumps({"cmd_head": c, "n": i}) for i in range(2))

    def test_escaped_secrets_never_survive_any_wrapping(self):
        m = self.masker()
        for c, pieces in self.ESCAPED:
            for name, text in self.wrappers(c):
                out = m.data(text.encode()).decode()
                self.assertIn("masked:", out, (name, c))
                for piece in pieces:
                    for form in (piece, json.dumps(piece)[1:-1], json.dumps(json.dumps(piece)[1:-1])[1:-1]):
                        self.assertNotIn(form, out, (name, c, form))

    def test_separate_argv_elements_and_json_arrays(self):
        m = self.masker()
        self.assertNotIn("zebra9", " ".join(m.argv(["mysql", "--password", "zebra9"])))
        self.assertNotIn("zebra9", m.data(json.dumps(["mysql", "--password", "zebra9"]).encode()).decode())
        self.assertEqual(m.argv(["ls", "-la"]), ["ls", "-la"])

    def test_untouched_text_around_a_secret_stays(self):
        m = self.masker()
        out = m.data(b'{"note": "caf\xc3\xa9", "c": "export DB_PASSWORD=\\"zeb\\\\\\\\ra7\\" && ls"}').decode()
        self.assertTrue(out.startswith('{"note": "caf\u00e9", "c": "export DB_PASSWORD='))
        self.assertTrue(out.endswith(' && ls"}'))

    def test_one_letter_secret_does_not_eat_other_letters(self):
        out = self.masker().data(b'{"password": "a", "name": "banana"}').decode()
        self.assertIn('"banana"', out)
        self.assertNotIn('"a"', out)

    def test_record_mode_masks_escaped_stdout_argv_and_child_argv(self):
        self.on()
        src = ("import json,sys\n"
               "print(json.dumps({'c': 'export DB_PASSWORD=\"zeb\\\\\"ra7\"'}))\n"
               "import subprocess\nsubprocess.run([sys.executable,'-c','pass','--password','zebra9'])\n")
        p = self.script("s.py", src)
        self.hooked(p, "--password", "zebra9")
        self.assertEqual(self.errors(), [])
        blob = "\n".join(f.read_text(encoding="utf-8", errors="replace") for f in self.parity.rglob("*") if f.is_file() and f.name != "mask.key")
        self.assertNotIn("zebra9", blob)
        self.assertNotIn("zeb", blob.replace("zeb_", ""))
        self.assertIn("masked:", blob)

    def test_harvest_pass_grows_linearly_and_worst_cases_stay_fast(self):
        m = self.masker()
        units = ['"k\\"x": "v\\\\" , "\n', 'export DB_PASSWORD="zeb\\"ra7" ' + 'x' * 20 + "\n", '{"command": "curl -u \\"bob:p\\\\\\"q\\" ' + 'password=hunter%d ' + '"}\n', "Authorization: Bearer abcdefghijklmnop1234 \\u0041 tok_%d\n"]
        for unit in units:
            def t(n, unit=unit):  # (wall, cpu) seconds
                s = "".join(unit.replace("%d", str(i)) for i in range(max(1, n // len(unit))))
                t0, c0 = time.perf_counter(), time.process_time()
                m.data(s.encode())
                return time.perf_counter() - t0, time.process_time() - c0
            t(2000)
            # Small and big samples alternate, so a load burst hits both alike. The ratio is judged on CPU time (a preempted sample
            # does not count) as the median of the paired ratios; the absolute cap stays on the best wall-clock big sample.
            samples = [(t(64 * 1024), t(256 * 1024)) for _ in range(7)]
            ratio = statistics.median(big[1] / max(small[1], 0.02) for small, big in samples)
            self.assertLess(ratio, 6, unit)  # 4x the input: linear is about 4, quadratic about 16
            # room for a slow machine; the ratio above judges the growth
            self.assertLess(min(big[0] for _, big in samples), 4.0, unit)


class Caps(Base):
    """The caps, shrunk through PI_FOREMAN_PARITY_TEST_CAPS (honoured only inside PI_FOREMAN_TEST_AGENT_DIR)."""

    def run_capped(self, caps, src, *args):
        self.on()
        p = self.script("s.py", src)
        env = dict(self.env, PI_FOREMAN_PARITY_TEST_CAPS=caps)
        r = self.hooked(p, *args, env=env)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r

    def last(self):
        return json.loads(self.records()[-1].read_text(encoding="utf-8"))

    def test_blob_cap_keeps_a_hash_only(self):
        r = self.run_capped("blob=100", "print('x' * 500)\n")
        self.assertEqual(r.stdout, "x" * 500 + "\n")
        out = self.last()["stdout"]
        self.assertTrue(out.get("capped"), out)
        self.assertIn("hash", out)
        self.assertNotIn("blob", out)

    def test_record_cap_gives_an_envelope(self):
        self.run_capped("record=2000", "import sys\nsys.stdout.write('ab cd ' * 400)\n")
        rec = self.last()
        self.assertIsNone(rec["stdout"])
        self.assertEqual(rec["effects"], [])
        self.assertTrue(rec["flags2"]["capped"])

    def test_size_check_runs_before_a_file_is_read(self):
        # a file above the hash limit is never opened by the hook: size only
        big = self.work / "big.bin"
        with open(big, "wb") as f:
            f.truncate(5 * 1024 * 1024)
        self.on()
        p = self.script("s.py", "f = open(%r, 'rb')\nf.close()\nprint('ok')\n" % str(big))
        self.assertEqual(self.hooked(p).stdout, "ok\n")
        reads = [x for x in json.loads(self.records()[0].read_text(encoding="utf-8"))["reads"] if x.get("path") == str(big)]
        self.assertEqual(len(reads), 1)
        self.assertTrue(reads[0]["capped"])
        self.assertEqual(reads[0]["size"], 5 * 1024 * 1024)
        self.assertNotIn("hash", reads[0])
        self.assertNotIn("blob", reads[0])

    def test_file_entry_does_not_open_a_file_over_the_hash_limit(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        self.addCleanup(sys.path.remove, str(ROOT / "scripts"))
        import builtins
        import parity_hook
        big = self.work / "big.bin"
        with open(big, "wb") as f:
            f.truncate(parity_hook.HASH_MAX + 1)
        rec = parity_hook.Rec(str(self.parity), "adapter", False, str(self.work / "s.py"), [])
        opened = []
        real = builtins.open
        builtins.open = lambda *a, **k: opened.append(a) or real(*a, **k)
        try:
            e = rec.file_entry(str(big))
        finally:
            builtins.open = real
        self.assertEqual([a for a in opened if str(big) in map(str, a[:1])], [])
        self.assertEqual(e, {"size": parity_hook.HASH_MAX + 1, "capped": True})

    def test_day_cap_stops_new_records(self):
        self.on()
        env = dict(self.env, PI_FOREMAN_PARITY_TEST_CAPS="day=2")
        p = self.script("s.py", "import sys\nprint(sys.argv[1])\n")
        for n in "abc":
            self.assertEqual(self.hooked(p, n, env=env).stdout, n + "\n")
        self.assertEqual(len(self.records()), 2)

    def test_total_cap_gives_an_envelope(self):
        self.on()
        env = dict(self.env, PI_FOREMAN_PARITY_TEST_CAPS="total=1")
        p = self.script("s.py", "import sys\nprint('out', sys.argv[1])\n")
        self.hooked(p, "a", env=env)
        self.hooked(p, "b", env=env)
        recs = [json.loads(x.read_text(encoding="utf-8")) for x in self.records()]
        self.assertEqual(len(recs), 2)
        self.assertEqual(sorted(r["stdout"] is None for r in recs), [False, True])

    def test_override_ignored_outside_the_test_agent_dir(self):
        self.on()
        env = {k: v for k, v in self.env.items() if k != "PI_FOREMAN_TEST_AGENT_DIR"}
        env["PI_FOREMAN_PARITY_TEST_CAPS"] = "blob=1,record=1,day=0,total=1"
        p = self.script("s.py", "print('x' * 500)\n")
        self.hooked(p, env=env)
        self.assertEqual(len(self.records()), 1)
        self.assertIsNotNone(self.last()["stdout"])
        self.assertFalse(self.last()["stdout"].get("capped"))


class Counted(Base):
    """Recorded runs through a driver that notes each file the hook opens for its content and each text it masks as content."""

    DRIVER = (
        "import builtins, importlib.util, sys\n"
        "log, hook = sys.argv[1], sys.argv[2]\n"
        "spec = importlib.util.spec_from_file_location('parity_hook_driven', hook)\n"
        "h = importlib.util.module_from_spec(spec)\n"
        "spec.loader.exec_module(h)\n"
        "def note(line):\n"
        "    with builtins.open(log, 'a', encoding='utf-8') as f:\n"
        "        f.write(line + '\\n')\n"
        "def opened(path, *a, **k):\n"
        "    note('open ' + str(path))\n"
        "    return builtins.open(path, *a, **k)\n"
        "h.open = opened\n"
        "real = h.Masker.data\n"
        "def data(self, b):\n"
        "    note('mask %d' % len(b))\n"
        "    return real(self, b)\n"
        "h.Masker.data = data\n"
        "sys.exit(h.record_main(sys.argv[3:]))\n"
    )

    def setUp(self):
        super().setUp()
        self.on()
        self.log = Path(os.path.realpath(self.tmp.name)) / "notes.log"
        self.driver = Path(os.path.realpath(self.tmp.name)) / "driver.py"
        self.driver.write_text(self.DRIVER, encoding="utf-8")
        self.hook = HOOK

    def run_noted(self, script, *args, caps="", stdin="", **env):
        """One recorded run; returns (result, texts masked as content, files under the work folder the hook opened)."""
        self.log.write_text("", encoding="utf-8")
        e = dict(self.env, PI_FOREMAN_PARITY_TEST_CAPS=caps, **env)
        cmd = [sys.executable, *FLAGS, str(self.driver), str(self.log), str(self.hook), "--dir", str(self.parity), "--entry", "adapter", "--", str(script), *args]
        r = subprocess.run(cmd, input=stdin, capture_output=True, text=True, env=e, cwd=self.work)
        lines = self.log.read_text(encoding="utf-8").splitlines()
        masked = [x for x in lines if x.startswith("mask ") and x != "mask 0"]
        opened = [x[5:] for x in lines if x.startswith("open ") and x[5:].startswith(str(self.work)) and not x.endswith(".py")]
        return r, masked, opened

    def data_file(self, name, text):
        p = self.work / name
        p.write_text(text, encoding="utf-8", newline="")
        return p

    def reader(self, *files, then="print('ok')\n"):
        return self.script("s.py", "for p in %r:\n    open(p).read()\n%s" % ([str(f) for f in files], then))

    def last(self):
        return json.loads(max(self.records(), key=lambda p: p.stat().st_mtime_ns).read_text(encoding="utf-8"))

    def size(self):
        return json.loads((self.parity / "size.json").read_text(encoding="utf-8"))

    def day(self):
        files = list((self.parity / "corpus").rglob("day-size"))
        self.assertEqual(len(files), 1, files)
        return json.loads(files[0].read_text(encoding="utf-8"))

    def stored(self):
        """Bytes of the blobs and records on disk."""
        blobs = self.parity / "blobs"
        return sum(p.stat().st_size for p in [*(blobs.iterdir() if blobs.exists() else []), *self.records()])


class StopEarly(Counted):
    """No work for a call whose content cannot be kept."""

    def test_over_the_total_cap_no_content_is_read_or_masked_and_the_envelope_is_flagged(self):
        f = self.data_file("a.txt", "plain text\n")
        p = self.reader(f, then="import subprocess, sys\nsubprocess.run([sys.executable, '-c', 'print(1)'], capture_output=True)\nopen('out.txt', 'w').write('x')\nprint('ok')\n")
        (self.parity / "size.json").write_text('{"bytes": 100, "records": 1}', encoding="utf-8")
        r, masked, opened = self.run_noted(p, caps="total=100", stdin="in\n")
        self.assertEqual((r.returncode, r.stdout), (0, "ok\n"), r.stderr)
        self.assertEqual((masked, opened), ([], []))
        rec = self.last()
        self.assertTrue(rec["flags2"]["capped"])
        self.assertIsNone(rec["stdout"])
        self.assertEqual((rec["reads"], rec["lists"], rec["children"], rec["effects"]), ([], [], [], []))
        self.assertFalse((self.parity / "maskcache").exists())

    def test_over_the_record_cap_masking_stops(self):
        files = [self.data_file("f%d.txt" % i, ("line %d\n" % i) * 200) for i in range(8)]  # 1400 bytes each
        r, masked, opened = self.run_noted(self.reader(*files), caps="record=4000", stdin="in\n")
        self.assertEqual(r.stdout, "ok\n", r.stderr)
        self.assertEqual(len(masked), 2)
        self.assertEqual(len(opened), 3)  # the third file crosses the cap; the hook opens none after it
        self.assertTrue(self.last()["flags2"]["capped"])
        self.assertIsNone(self.last()["stdout"])

    def test_child_and_script_streams_count_for_the_record_cap(self):
        p = self.script("s.py", "import subprocess, sys\nfor i in range(4):\n    subprocess.run([sys.executable, '-c', 'print(%d * \"ab \")' % (500 + i)], capture_output=True)\nprint('ok')\n")
        r, masked, _ = self.run_noted(p, caps="record=4000")
        self.assertEqual(r.stdout, "ok\n", r.stderr)
        self.assertEqual(len(masked), 2)
        self.assertTrue(self.last()["flags2"]["capped"])

    def test_the_same_content_counts_once_for_the_record_cap(self):
        files = [self.data_file("f%d.txt" % i, "same line\n" * 100) for i in range(8)]  # one blob
        self.run_noted(self.reader(*files), caps="record=6000")
        self.assertEqual(len(self.last()["reads"]), 8)
        self.assertFalse(self.last()["flags2"]["capped"])

    def test_after_a_network_connect_no_content_is_masked(self):
        f = self.data_file("a.txt", "plain text\n")
        p = self.reader(f, then="print('ok')\n")
        p.write_text("import socket\ntry:\n    socket.create_connection(('127.0.0.1', 9), timeout=1)\nexcept OSError:\n    pass\n" + p.read_text(encoding="utf-8"), encoding="utf-8")
        r, masked, opened = self.run_noted(p)
        self.assertEqual((r.stdout, masked, opened), ("ok\n", [], []), r.stderr)
        self.assertFalse((self.parity / "maskcache").exists())


class MaskCache(Counted):
    """The masked copy of an unchanged file is used again."""

    SECRET = "ghp_" + "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3z"

    def entries(self):
        d = self.parity / "maskcache"
        return sorted(p.name for p in d.iterdir()) if d.exists() else []

    def live_rec(self, h=None):
        rec = (h or importlib_util_load()).Rec(str(self.parity), "adapter", False, str(self.work / "s.py"), [])
        rec.pending_blobs, rec.live = {}, True
        return rec

    def test_an_unchanged_file_is_masked_once_and_the_record_is_the_same(self):
        f = self.data_file("a.txt", "text with %s inside\n" % self.SECRET)
        p = self.reader(f, then="import sys\nprint(sys.argv[1])\n")
        _, cold, _ = self.run_noted(p, "one")
        a = self.last()
        _, warm, _ = self.run_noted(p, "two")
        b = self.last()
        self.assertEqual((len(cold), len(warm)), (2, 1))  # the file and stdout, then stdout alone
        self.assertEqual(a["reads"], b["reads"])
        self.assertEqual((a["flags2"], b["flags2"]), (b["flags2"], a["flags2"]))
        self.assertTrue(b["flags2"]["masked"])  # a hit on a masked file marks the record too
        self.assertEqual(len(self.records()), 2)
        if os.name != "nt":
            self.assertEqual((self.parity / "maskcache").stat().st_mode & 0o777, 0o700)

    def test_a_plain_file_from_the_cache_does_not_mark_the_record_masked(self):
        # a short base path: the random segment of a temp folder in the environment would mark the record on its own
        p = self.reader(self.data_file("a.txt", "plain\n"))
        h = importlib_util_load()
        rec = h.Rec(str(self.parity), "adapter", False, str(p), [])
        rec.pending_blobs, rec.live = {}, True
        for _ in range(2):
            rec.file_entry(str(self.work / "a.txt"))
            self.assertEqual(rec.masker.hits, 0)
        self.assertEqual(len(self.entries()), 1)

    def test_a_secret_of_a_cached_file_is_nowhere_on_disk(self):
        f = self.data_file("a.txt", "text with %s inside\n" % self.SECRET)
        p = self.reader(f)
        for _ in range(2):
            self.run_noted(p)
        self.run_noted(p, "x", caps="", PI_FOREMAN_PARITY_TEST_FAULT="write")
        raw = f.read_bytes()
        plain = importlib_util_load()._sha256(raw).hexdigest()
        self.assertEqual(len(self.entries()), 1)
        self.assertEqual(len(self.errors()), 1)
        for q in self.parity.rglob("*"):
            self.assertNotIn(plain, q.name)
            if q.is_file():
                data = q.read_bytes()
                self.assertNotIn(self.SECRET.encode(), data, q)
                self.assertNotIn(plain.encode(), data, q)

    def test_changed_file_other_roots_and_changed_hook_each_miss(self):
        f = self.data_file("a.txt", "plain text\n")
        p = self.reader(f, then="")
        self.assertEqual(len(self.run_noted(p)[1]), 1)
        self.assertEqual(self.run_noted(p)[1], [])
        self.data_file("a.txt", "other text\n")
        self.assertEqual(len(self.run_noted(p)[1]), 1, "changed file")
        self.assertEqual(self.run_noted(p)[1], [])
        other = self.work / "tmp2"
        other.mkdir()
        self.assertEqual(len(self.run_noted(p, TMPDIR=str(other))[1]), 1, "changed roots")
        copy = self.work / "scripts" / "parity_hook.py"
        copy.parent.mkdir()
        # same package root in the root list, other hook text
        src = HOOK.read_text(encoding="utf-8").replace("PKG_ROOT = os.path.dirname(os.path.dirname(HOOK_FILE))", "PKG_ROOT = %r" % str(ROOT))
        copy.write_text(src, encoding="utf-8")
        self.hook = copy
        self.assertEqual(len(self.run_noted(p)[1]), 1, "changed hook")
        self.assertEqual(self.run_noted(p)[1], [])

    def test_a_missing_blob_or_a_damaged_entry_falls_back_to_masking(self):
        f = self.data_file("a.txt", "plain text\n")
        p = self.reader(f, then="")
        self.run_noted(p)
        blob = self.last()["reads"][-1]["blob"]
        (self.parity / "blobs" / blob).unlink()
        self.assertEqual(len(self.run_noted(p, "a")[1]), 1)
        self.assertTrue((self.parity / "blobs" / blob).exists())
        entry = self.parity / "maskcache" / self.entries()[0]
        for bad in ("", "../../mask.key 32 0", "x" * 64 + " 1 0"):
            entry.write_text(bad, encoding="utf-8")
            r, masked, _ = self.run_noted(p, "b" + str(len(bad)))
            self.assertEqual(len(masked), 1, bad)
            self.assertEqual(self.last()["reads"][-1]["blob"], blob)
        self.assertEqual(self.errors(), [])

    def test_only_an_entry_the_recorder_wrote_for_this_content_is_used_and_any_other_is_written_anew(self):
        secret, plain = self.data_file("a.txt", "text with %s inside\n" % self.SECRET), self.data_file("b.txt", "plain text\n")
        self.run_noted(self.reader(secret, then=""))
        first = self.entries()
        p = self.reader(secret, plain, then="")
        self.run_noted(p, "cold")
        entry = self.parity / "maskcache" / next(n for n in self.entries() if n not in first)
        good = entry.read_bytes()
        other = (self.parity / "maskcache" / first[0]).read_bytes()

        def record():
            return {k: v for k, v in self.last().items() if k not in ("argv", "clock", "ms")}

        def field(i, value):
            parts = good.split(b" ")
            parts[i] = value
            return b" ".join(parts)
        cold = record()
        cases = {
            "negative hit": field(2, b"-1"),
            "empty": b"",
            "cut off": good[:-1],
            "no MAC": good[:good.rindex(b" ")],
            "of another content": other,
            "upper-case hash": field(0, good.split(b" ")[0].upper()),
            "wrong MAC": good[:-1] + (b"1" if good.endswith(b"0") else b"0"),
        }
        for name, bad in cases.items():
            with self.subTest(case=name):
                entry.write_bytes(bad)
                self.assertEqual(len(self.run_noted(p, name)[1]), 1, "a miss")
                self.assertEqual(record(), cold)
                self.assertEqual(entry.read_bytes(), good)
                self.assertEqual(self.run_noted(p, name + ", again")[1], [], "a hit")
                self.assertEqual(record(), cold)
        self.assertEqual(self.errors(), [])

    def test_a_negative_hit_in_an_entry_does_not_clear_the_masked_mark(self):
        # the hook alone: the environment of a whole call can mark the record as masked on its own
        secret, plain = self.data_file("a.txt", "text with %s inside\n" % self.SECRET), self.data_file("b.txt", "plain text\n")
        cold = self.live_rec().file_entry(str(plain))
        entry = self.parity / "maskcache" / self.entries()[0]
        parts = entry.read_bytes().split(b" ")
        entry.write_bytes(b" ".join([*parts[:2], b"-1", *parts[3:]]))
        rec = self.live_rec()
        rec.file_entry(str(secret))
        self.assertEqual(rec.file_entry(str(plain)), cold)
        self.assertGreater(rec.masker.hits, 0)

    def test_an_entry_that_cannot_be_written_costs_only_the_cache(self):
        p = self.reader(self.data_file("a.txt", "plain text\n"))
        self.run_noted(p, "cold")
        entry = self.parity / "maskcache" / self.entries()[0]
        entry.unlink()
        entry.mkdir()
        r, masked, _ = self.run_noted(p, "folder")
        self.assertEqual((r.returncode, r.stdout, r.stderr, len(masked)), (0, "ok\n", "", 2))
        self.assertEqual((len(self.records()), self.errors()), (2, []))
        self.assertEqual(self.entries(), [entry.name])  # no temp file stays

    def test_a_blob_of_the_wrong_size_is_replaced_and_the_counters_move_by_the_difference(self):
        p = self.reader(self.data_file("a.txt", "a line of the file\n"), then="print('a line of the output')\n")
        self.run_noted(p, "cold")
        rec = self.last()
        for way, ref in (("cached_blob", rec["reads"][-1]), ("write_record", rec["stdout"])):
            blob = self.parity / "blobs" / ref["blob"]
            good = blob.read_bytes()
            for bad in (b"", b"short", good + b"more"):
                for arg in ("cold", "%s %d" % (way, len(bad))):  # a call that is on record already, and a new one
                    with self.subTest(way=way, bad=bad, arg=arg):
                        blob.write_bytes(bad)
                        stored, size, day = self.stored(), self.size()["bytes"], self.day()["bytes"]
                        self.run_noted(p, arg)
                        self.assertEqual(blob.read_bytes(), good)
                        added = self.stored() - stored
                        self.assertEqual((self.size()["bytes"] - size, self.day()["bytes"] - day), (added, added))
        self.assertEqual(self.errors(), [])

    def test_a_folder_in_the_place_of_a_blob_changes_nothing_for_the_script_and_is_never_recorded(self):
        probe = self.work / "folder"
        probe.mkdir()
        size = max(os.path.getsize(probe), 2)  # contents as long as the folder's own size: the size alone must not pass
        p = self.reader(self.data_file("a.txt", "x " * (size // 2)), then="import sys\nsys.stdout.write('y ' * %d)\n" % (size // 2))
        self.run_noted(p, "cold")
        rec = self.last()
        for n, ref in enumerate((rec["reads"][-1], rec["stdout"])):
            with self.subTest(blob=n):
                blob = self.parity / "blobs" / ref["blob"]
                good = blob.read_bytes()
                blob.unlink()
                blob.mkdir()
                r, _, _ = self.run_noted(p, "folder %d" % n)
                self.assertEqual((r.returncode, r.stdout, r.stderr), (0, "y " * (size // 2), ""))
                self.assertEqual((len(self.records()), len(self.errors())), (1, n + 1))
                self.assertEqual([q.name for q in blob.parent.iterdir() if ".tmp" in q.name], [])
                blob.rmdir()
                blob.write_bytes(good)

    def test_a_refused_write_adds_nothing_only_when_the_whole_file_is_there(self):
        h = importlib_util_load()
        path = self.work / "blob"

        def refused(left):
            def write(p, data):
                Path(p).write_bytes(left)
                raise PermissionError("in use")
            return write
        for old in (None, b"short"):  # a parallel hook writes the file, or replaces the short one, at the same moment
            path.unlink(missing_ok=True)
            if old is not None:
                path.write_bytes(old)
            h.write_atomic = refused(b"the content")
            self.assertEqual(self.live_rec(h).store(str(path), b"the content"), 0)
            self.assertEqual(path.read_bytes(), b"the content")
        path.write_bytes(b"short")
        h.write_atomic = refused(b"short")
        with self.assertRaises(PermissionError):
            self.live_rec(h).store(str(path), b"the content")

    def test_a_call_over_the_time_limit_leaves_progress_and_a_later_call_records(self):
        files = [self.data_file("f%d.txt" % i, "".join("line %d of file %d\n" % (n, i) for n in range(300))) for i in range(4)]
        p = self.reader(*files)
        # the sleep comes with the record write, after the files were masked
        self.run_noted(p, PI_FOREMAN_PARITY_TEST_TIME_MS="3000", PI_FOREMAN_PARITY_TEST_SLEEP_MS="4000")
        self.assertEqual((self.records(), len(self.errors())), ([], 1))
        self.assertEqual(len(self.entries()), 4)
        self.assertEqual(self.size()["bytes"], self.stored())
        self.assertGreater(self.size()["bytes"], 0)
        _, masked, _ = self.run_noted(p)
        self.assertEqual(len(masked), 1)  # stdout
        self.assertEqual(len(self.records()), 1)
        self.assertEqual(self.size(), {"bytes": self.stored(), "records": 1})

    def test_secret_path_and_capped_files_get_no_entry(self):
        (self.work / ".ssh").mkdir()
        key = self.data_file(".ssh/id_rsa", "PRIVATE-KEY-BODY")
        big = self.data_file("big.txt", "abc " * 100)
        self.run_noted(self.reader(key, big), caps="blob=200")
        self.assertEqual(self.entries(), [])

    def test_a_warm_call_over_the_record_cap_gives_the_capped_envelope(self):
        files = [self.data_file("f%d.txt" % i, ("line %d\n" % i) * 200) for i in range(3)]
        p = self.reader(*files)
        self.run_noted(p, "cold")
        self.assertFalse(self.last()["flags2"]["capped"])
        for cap in ("4000", "4400"):  # over it by the files alone, and by files and record text together
            _, masked, _ = self.run_noted(p, "warm" + cap, caps="record=" + cap)
            self.assertLessEqual(len(masked), 1)
            self.assertTrue(self.last()["flags2"]["capped"])
            self.assertIsNone(self.last()["stdout"])

    def test_early_writes_stop_at_the_day_and_total_limits(self):
        files = [self.data_file("f%d.txt" % i, ("line %d\n" % i) * 200) for i in range(4)]
        for caps in ("daybytes=3000", "total=3000"):
            with self.subTest(caps=caps):
                for d in ("corpus", "blobs", "maskcache"):
                    shutil.rmtree(self.parity / d, ignore_errors=True)
                (self.parity / "size.json").unlink(missing_ok=True)
                self.run_noted(self.reader(*files), caps=caps, PI_FOREMAN_PARITY_TEST_FAULT="write")
                self.assertEqual(len(self.entries()), 2)
                self.assertEqual(len(list((self.parity / "blobs").iterdir())), 2)

    def test_a_blocked_replace_is_ignored_when_the_target_is_there(self):
        h = importlib_util_load()
        rec = h.Rec(str(self.parity), "adapter", False, str(self.work / "s.py"), [])
        rec.pending_blobs, rec.live = {}, True
        f = self.data_file("a.txt", "plain\n")
        real = h.write_atomic

        def raced(path, data):
            real(path, data)
            raise PermissionError(13, "in use")
        h.write_atomic = raced
        e = rec.file_entry(str(f))
        self.assertIn("blob", e)
        self.assertEqual(rec.tally, 0)  # the other process stored the bytes and counts them

        def refused(path, data):
            raise PermissionError(13, "in use")
        h.write_atomic = refused
        with self.assertRaises(PermissionError):
            rec.file_entry(str(self.data_file("b.txt", "other\n")))

    def test_replay_over_the_record_cap_writes_no_cache_and_keeps_everything(self):
        h = importlib_util_load()
        h.RECORD_CAP = 3000
        out = Path(os.path.realpath(self.tmp.name)) / "replay"
        out.mkdir()
        rec = h.ReplayRec(str(out), str(self.work / "s.py"), [], {})
        rec.pending_blobs = {}
        got = [rec.file_entry(str(self.data_file("f%d.txt" % i, ("line %d\n" % i) * 200))) for i in range(5)]
        self.assertTrue(all("blob" in e for e in got), got)
        self.assertEqual(len(rec.pending_blobs), 5)
        self.assertFalse(rec.flags2["capped"])
        self.assertEqual(list(out.iterdir()), [])


class LimitInLoops(Counted):
    """Each loop of the hook that works on one file per turn stops at the time limit. The driver lets the time run out with the n-th file it touches, so no
    test depends on the speed of the machine."""

    DRIVER = Counted.DRIVER.replace("sys.exit(", (
        "import os\n"
        "part, left = os.environ.get('TEST_LATE_AT', 'none 0').rsplit(' ', 1)\n"
        "left, recs = int(left), []\n"
        "def touch(kind, path):\n"
        "    global left\n"
        "    if part in kind + ':' + str(path).replace(os.sep, '/'):\n"
        "        note('touch ' + os.path.basename(path))\n"
        "        left -= 1\n"
        "        if left == 0:\n"
        "            recs[0].spent += 1e6\n"
        "start, write = h.Rec.start, h.write_atomic\n"
        "def started(self):\n"
        "    recs.append(self)\n"
        "    return start(self)\n"
        "def opened_late(path, *a, **k):\n"
        "    touch('open', path)\n"
        "    return opened(path, *a, **k)\n"
        "def written(path, data):\n"
        "    write(path, data)\n"
        "    touch('write', path)\n"
        "h.Rec.start, h.open, h.write_atomic = started, opened_late, written\n"
        "sys.exit("))
    END = "import sys\nprint('out')\nprint('err', file=sys.stderr)\nsys.exit(3)\n"

    def run_same(self, script, *args, late="none 0"):
        """A recorded run that must look like a direct one; returns the names of the files that count for `late`."""
        plain = self.direct(script, *args)
        r, _, _ = self.run_noted(script, *args, TEST_LATE_AT=late)
        self.assertEqual((plain.returncode, plain.stdout, plain.stderr), (3, "out\n", "err\n"))
        self.assertEqual((r.returncode, r.stdout, r.stderr), (plain.returncode, plain.stdout, plain.stderr))
        return [x[6:] for x in self.log.read_text(encoding="utf-8").splitlines() if x.startswith("touch ")]

    def assert_lost(self, records):
        self.assertEqual((len(self.records()), self.day()["lostCalls"], len(self.errors())), (records, 1, 1))
        self.assertIn("time limit", self.errors()[0])

    def test_the_repair_of_blobs_stops_and_a_later_call_repairs_the_rest(self):
        p = self.reader(*[self.data_file("f%d.txt" % i, "a line of file %d\n" % i) for i in range(6)], then=self.END)
        self.run_same(p)
        blobs = [self.parity / "blobs" / e["blob"] for e in self.last()["reads"]]
        good = [b.read_bytes() for b in blobs]
        for b in blobs:
            b.write_bytes(b"cut")
        day_size, nearly = next((self.parity / "corpus").rglob("day-size")), importlib_util_load().DAY_BYTES - 1
        lost_size = self.size()["bytes"] - self.stored()  # what the cut took: the counter does not know of it
        for late, repaired in (("write:%s/blobs/ 2" % self.parity.as_posix(), 2), ("none 0", 6)):
            with self.subTest(repaired=repaired):
                # one byte below the size of the day: no blob is written while the files are masked, all of them are left to the record write
                day_size.write_text(json.dumps({"bytes": nearly, "lostBytes": 0, "lostCalls": 0}), encoding="utf-8")
                before = self.stored()
                self.run_same(p, late=late)
                self.assertEqual([b.read_bytes() for b in blobs].count(b"cut"), 6 - repaired)
                self.assertEqual(len([1 for b, g in zip(blobs, good, strict=True) if b.read_bytes() == g]), repaired)
                self.assertEqual(self.day(), {"bytes": nearly + self.stored() - before, "lostBytes": 0, "lostCalls": 0})
                self.assertEqual(self.size(), {"bytes": self.stored() + lost_size, "records": 1})
                self.assertEqual((len(self.records()), len(self.errors())), (1, 1))
        index = next((self.parity / "corpus").rglob("index.jsonl")).read_text(encoding="utf-8").splitlines()
        self.assertEqual([json.loads(x)["count"] for x in index], [1, 1, 1])

    def test_reading_the_written_files_stops_and_a_later_call_records(self):
        names = ["w%d.txt" % i for i in range(6)]
        p = self.script("s.py", "for n in %r:\n    with open(n, 'w') as f:\n        f.write('text of ' + n)\n%s" % (names, self.END))
        self.run_same(p, "cold")  # from here on every file comes from the mask cache, where no masking step looks at the clock
        self.assertEqual(self.run_same(p, "warm", late="open:%s/w 2" % self.work.as_posix()), names[:2])
        self.assert_lost(1)
        self.assertEqual(self.run_same(p, "warm", late="open:%s/w 0" % self.work.as_posix()), names)
        self.assertEqual(len(self.records()), 2)

    def test_hashing_the_loaded_modules_stops_and_a_later_call_records(self):
        scripts = self.work / "pkg" / "scripts"
        scripts.mkdir(parents=True)
        self.hook = scripts / "parity_hook.py"
        shutil.copyfile(HOOK, self.hook)
        names = ["mod%d.py" % i for i in range(6)]
        for n in names:
            (scripts / n).write_text("x = 1\n", encoding="utf-8")
        p = self.script("s.py", "import %s\n%s" % (", ".join(n[:-3] for n in names), self.END), "pkg/scripts")
        self.assertEqual(self.run_same(p, late="open:%s/mod 2" % scripts.as_posix()), names[:2])
        self.assert_lost(0)
        self.assertEqual(self.run_same(p, late="open:%s/mod 0" % scripts.as_posix()), names)
        self.assertEqual(len(self.records()), 1)

    def late_rec(self):
        """The hook module and a live Rec with a limit no real run reaches; `spent` alone decides."""
        h = importlib_util_load()
        h.TIME_LIMIT_S = 600
        rec = h.Rec(str(self.parity), "adapter", False, str(self.script("s.py", "")), [])
        rec.pending_blobs = {}
        rec.start()
        return h, rec

    def test_finding_the_loaded_modules_stops(self):
        h, rec = self.late_rec()
        fakes = {"late_mod%d" % i: str(ROOT / "scripts" / ("late_mod%d.py" % i)) for i in range(5)}
        real, seen = os.path.realpath, []

        def realpath(path, **k):
            if path in fakes.values():
                seen.append(path)
                if len(seen) == 2:
                    rec.spent += 1e6
            return real(path, **k)
        mods = {n: types.SimpleNamespace(__file__=f) for n, f in fakes.items()}
        with mock.patch.dict(sys.modules, mods), mock.patch("os.path.realpath", realpath):
            self.assertIsNone(rec.guarded(h.build_record, rec, 0, 0, 0))
        self.assertEqual(len(seen), 2)
        self.assertTrue(rec.off)

    def count_index(self, late):
        """A record write over a long index of the day; returns (written, lines read, rec)."""
        h, rec = self.late_rec()
        record, read = h.build_record(rec, 0, 0, 0), []
        index = self.parity / "corpus" / "s" / "20200101" / "index.jsonl"
        index.parent.mkdir(parents=True, exist_ok=True)
        index.write_text('{"id": "x", "count": 1}\n' * 5000, encoding="utf-8")

        def lines():
            for line in index.read_text(encoding="utf-8").splitlines(True):
                read.append(line)
                if late and len(read) == 10:
                    rec.spent += 1e6
                yield line
        h.open = lambda path, mode="r", **k: contextlib.nullcontext(lines()) if mode == "r" else open(path, mode, encoding=k.pop("encoding", None), **k)
        with mock.patch("time.strftime", lambda *a: "20200101"):
            return rec.guarded(h.write_record, rec, record), len(read), rec

    def test_counting_the_index_lines_stops_and_a_later_call_records(self):
        written, read, rec = self.count_index(late=True)
        self.assertLess(read, 2000)
        self.assertEqual((written, rec.off, rec.kept, self.records()), (False, True, False, []))
        written, read, rec = self.count_index(late=False)
        self.assertEqual((written, read, rec.off, rec.kept, len(self.records())), (True, 5000, False, True, 1))


class DayLimits(Counted):
    """The size a module may store in a UTC day, and the stop after too many calls that gave no record."""

    def silent(self, *a, **k):
        """A run at the limit: the script works, the hook leaves everything as it is."""
        before = {str(p): p.read_bytes() for p in self.parity.rglob("*") if p.is_file()}
        r, masked, opened = self.run_noted(*a, **k)
        self.assertEqual((r.returncode, r.stdout), (0, "ok\n"), r.stderr)
        self.assertEqual((masked, opened), ([], []))
        self.assertEqual({str(p): p.read_bytes() for p in self.parity.rglob("*") if p.is_file()}, before)

    def test_two_calls_add_up_and_no_blob_counts_twice(self):
        f = self.data_file("a.txt", "plain text\n" * 50)
        p = self.reader(f)
        self.run_noted(p, "a")
        self.assertEqual(self.day()["bytes"], self.stored())
        self.run_noted(p, "b")
        self.assertEqual(self.day(), {"bytes": self.stored(), "lostBytes": 0, "lostCalls": 0})
        self.assertEqual(self.size(), {"bytes": self.stored(), "records": 2})
        before = self.day()
        self.run_noted(p, "b")  # the same call: one index line, nothing stored
        self.assertEqual(self.day(), before)

    def test_at_the_day_size_nothing_is_kept(self):
        f = self.data_file("a.txt", "plain text\n" * 50)
        p = self.reader(f)
        self.run_noted(p, "a", caps="daybytes=300")
        self.assertEqual(len(self.records()), 1)
        self.silent(p, "b", caps="daybytes=300")
        self.silent(p, "a", caps="daybytes=300")

    def test_the_limit_holds_per_module(self):
        self.run_noted(self.reader(), "a", caps="daybytes=100")
        other = self.script("t.py", "print('ok')\n")
        self.run_noted(other, caps="daybytes=100")
        self.assertEqual(len(self.records()), 2)

    def test_a_detached_call_keeps_to_the_limit_and_is_counted(self):
        p = self.script("s.py", "print('ok')\n")
        env = dict(self.env, PI_FOREMAN_PARITY_TEST_CAPS="daybytes=100")
        for n in "ab":
            self.assertEqual(self.hooked(p, n, extra=["--detached"], env=env).stdout, "ok\n")
        self.assertEqual(len(self.records()), 1)
        self.assertEqual(self.day()["bytes"], self.stored())
        self.assertEqual(self.size(), {"bytes": self.stored(), "records": 1})

    def test_after_too_many_lost_calls_the_module_is_left_alone_until_the_next_day(self):
        f = self.data_file("a.txt", "plain text\n" * 50)
        p = self.reader(f)
        slow = {"PI_FOREMAN_PARITY_TEST_SLEEP_MS": "300", "PI_FOREMAN_PARITY_TEST_TIME_MS": "200", "caps": "lostcalls=2"}
        for _ in range(2):
            self.run_noted(p, **slow)
        self.assertEqual((len(self.errors()), self.records()), (2, []))
        self.assertEqual(self.day()["lostCalls"], 2)
        self.silent(p, **slow)
        today = next((self.parity / "corpus" / "s").iterdir())
        today.rename(today.with_name("20200101"))
        self.run_noted(p, **slow)
        self.assertEqual(len(self.errors()), 3)

    def test_after_too_many_lost_bytes_the_module_is_left_alone(self):
        f = self.data_file("a.txt", "plain text\n" * 50)
        p = self.reader(f)
        self.run_noted(p, caps="lostbytes=500", PI_FOREMAN_PARITY_TEST_FAULT="write")
        d = self.day()
        self.assertEqual((d["bytes"], d["lostBytes"], d["lostCalls"]), (550, 550, 1))
        self.silent(p, caps="lostbytes=500")

    def test_a_recorded_call_is_not_lost(self):
        for n in range(3):
            self.run_noted(self.reader(), str(n), caps="lostcalls=1,lostbytes=1")
        self.assertEqual(len(self.records()), 3)

    def test_a_damaged_counter_file_counts_as_empty(self):
        p = self.reader()
        self.run_noted(p, "a")
        f = next((self.parity / "corpus").rglob("day-size"))
        for i, bad in enumerate(("", "[]", '{"bytes": "x"}', "{")):
            f.write_text(bad, encoding="utf-8")
            (self.parity / "size.json").write_text(bad, encoding="utf-8")
            self.run_noted(p, "b%d" % i)
        self.assertEqual((len(self.records()), self.errors()), (5, []))

    def test_a_failing_counter_write_does_not_reach_the_script(self):
        (self.parity / "size.json").mkdir()
        r, _, _ = self.run_noted(self.reader())
        self.assertEqual((r.returncode, r.stdout, r.stderr), (0, "ok\n", ""))
        self.assertEqual(len(self.records()), 1)


class Failure(Base):
    def setUp(self):
        super().setUp()
        del self.env["PI_FOREMAN_PARITY_TEST_TIME_MS"]

    def check_fault(self, kind):
        self.on()
        p = self.script("s.py", "import sys\nopen('made.txt','w').write('x')\nprint('out')\nprint('err', file=sys.stderr)\nsys.exit(4)\n")
        plain = self.direct(p)
        (self.work / "made.txt").unlink()
        env = dict(self.env, PI_FOREMAN_PARITY_TEST_FAULT=kind)
        r = self.hooked(p, env=env)
        self.assertEqual((plain.returncode, plain.stdout, plain.stderr), (r.returncode, r.stdout, r.stderr))
        self.assertEqual((self.work / "made.txt").read_text(encoding="utf-8"), "x")
        self.assertEqual(len(self.errors()), 1, self.errors())

    def test_audit_callback_fault(self):
        self.check_fault("audit")

    def test_tee_fault(self):
        self.check_fault("tee")

    def test_post_run_write_fault(self):
        self.check_fault("write")

    def test_time_limit_exceeded_stops_recording_and_logs_once(self):
        self.on()
        p = self.script("s.py", "open('a','w').write('1')\nopen('b','w').write('2')\nprint('ok')\n")
        env = dict(self.env, PI_FOREMAN_PARITY_TEST_SLEEP_MS="300")
        r = self.hooked(p, env=env)
        self.assertEqual((r.returncode, r.stdout), (0, "ok\n"))
        self.assertEqual(len(self.errors()), 1, self.errors())

    def test_masking_stops_at_the_budget_and_stores_no_partly_masked_record(self):
        for size in (8 * 1024, 256 * 1024):
            with self.subTest(size=size):
                unit = "password=SeA%dAbAcA\\u0041 \n"
                text = "".join(unit.replace("%d", "%dx%d" % (1000 + i % 300, i % 300)) for i in range(size // 36))
                self.on()
                p = self.script("s.py", "import sys\nsys.stdout.write(%r)\n" % text)
                t_plain, t_hook = [], []
                for _ in range(3):
                    t0 = time.perf_counter()
                    plain = self.direct(p)
                    t_plain.append(time.perf_counter() - t0)
                for _ in range(3):
                    # each hooked run appends one line to hook-errors.log: start from a clean folder (record.on stays)
                    for f in self.parity.rglob("*"):
                        if f.is_file() and f.name != "record.on":
                            f.unlink()
                    t0 = time.perf_counter()
                    r = self.hooked(p)
                    t_hook.append(time.perf_counter() - t0)
                    self.assertEqual((r.returncode, r.stdout, r.stderr), (plain.returncode, plain.stdout, plain.stderr))
                    self.assertEqual(self.records(), [])
                    self.assertEqual(len(self.errors()), 1, self.errors())
                if size > 100 * 1024:
                    # noise only adds time to a run, so each minimum estimates its own run time
                    self.assertLessEqual(min(t_hook) - min(t_plain), 0.3)

    def test_slow_injection_ignored_outside_test_agent_dir(self):
        self.on()
        p = self.script("s.py", "print('ok')\n")
        env = {k: v for k, v in self.env.items() if k != "PI_FOREMAN_TEST_AGENT_DIR"}
        env.update(PI_FOREMAN_PARITY_TEST_SLEEP_MS="300", PI_FOREMAN_PARITY_TEST_FAULT="audit")
        self.assertEqual(self.hooked(p, env=env).stdout, "ok\n")
        self.assertEqual(self.errors(), [])


class TimeOverride(Base):
    """PI_FOREMAN_PARITY_TEST_TIME_MS replaces the 200 ms budget (test agent dir only); the production default stays 200 ms."""

    def run_slow(self, **extra):
        self.on()
        p = self.script("s.py", "print('ok')\n")
        env = dict(self.env, PI_FOREMAN_PARITY_TEST_SLEEP_MS="300", **extra)
        r = self.hooked(p, env=env)
        self.assertEqual((r.returncode, r.stdout), (0, "ok\n"))

    def test_larger_budget_keeps_the_record_of_a_slow_call(self):
        self.run_slow(PI_FOREMAN_PARITY_TEST_TIME_MS="600000")
        self.assertEqual(self.errors(), [])
        self.assertEqual(len(self.records()), 1)

    def test_default_budget_is_200_ms_without_the_override(self):
        del self.env["PI_FOREMAN_PARITY_TEST_TIME_MS"]
        self.run_slow()
        self.assertEqual(len(self.errors()), 1)
        self.assertIn("200 ms", str(self.errors()))
        self.assertEqual(self.records(), [])

    def test_smaller_budget_is_honoured(self):
        self.run_slow(PI_FOREMAN_PARITY_TEST_TIME_MS="50")
        self.assertIn("50 ms", str(self.errors()))
        self.assertEqual(self.records(), [])

    def test_override_ignored_outside_test_agent_dir(self):
        self.on()
        p = self.script("s.py", "print('ok')\n")
        env = {k: v for k, v in self.env.items() if k != "PI_FOREMAN_TEST_AGENT_DIR"}
        env.update(PI_FOREMAN_PARITY_TEST_TIME_MS="1")
        self.assertEqual(self.hooked(p, env=env).stdout, "ok\n")
        self.assertNotIn("1 ms", str(self.errors()))
        self.assertEqual(len(self.records()), 1)


class Modes(Base):
    def test_detached_keeps_envelope_only(self):
        self.on()
        p = self.script("s.py", "print('hi')\n")
        self.hooked(p, extra=["--detached"])
        rec = json.loads(self.records()[0].read_text(encoding="utf-8"))
        self.assertTrue(rec["flags2"]["detached"])
        self.assertIsNone(rec["exit"])
        self.assertIsNone(rec["stdout"])

    def test_network_connect_marks_envelope(self):
        self.on()
        p = self.script("s.py", "import socket\ntry:\n    socket.create_connection(('127.0.0.1', 9), timeout=1)\nexcept OSError:\n    pass\n")
        self.hooked(p)
        rec = json.loads(self.records()[0].read_text(encoding="utf-8"))
        self.assertTrue(rec["flags2"]["network"])
        self.assertIsNone(rec["stdout"])
        self.assertIsNone(rec["stdin"])
        self.assertEqual((rec["reads"], rec["lists"], rec["children"], rec["effects"]), ([], [], [], []))

    def test_secret_path_file_is_hashed_not_stored(self):
        self.on()
        key = self.work / ".ssh"
        key.mkdir()
        (key / "id_rsa").write_text("PRIVATE-KEY-BODY", encoding="utf-8")
        p = self.script("s.py", "print(open(%r).read()[:3])\n" % str(key / "id_rsa"))
        self.hooked(p)
        blobs = list((self.parity / "blobs").rglob("*")) if (self.parity / "blobs").exists() else []
        self.assertFalse(any("PRIVATE-KEY-BODY" in b.read_text(encoding="utf-8", errors="ignore") for b in blobs if b.is_file()))
        self.assertNotIn("PRIVATE-KEY-BODY", self.records()[0].read_text(encoding="utf-8"))

    def test_cover_mode_records_lines(self):
        out = self.work / "cov"
        p = self.script("s.py", "x = 1\nprint(x)\n")
        r = subprocess.run([sys.executable, *FLAGS, str(HOOK), "cover", "--out", str(out), "--", str(p)], capture_output=True, text=True, env=self.env, cwd=self.work)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout, "1\n")
        self.assertTrue(out.exists() and any(out.iterdir()))


class FixRound(Base):
    def setUp(self):
        super().setUp()
        sys.path.insert(0, str(ROOT / "scripts"))
        self.addCleanup(sys.path.remove, str(ROOT / "scripts"))
        import parity_hook
        self.h = parity_hook
        self.m = self.h.Masker(key=b"k" * 32)

    def test_json_encoded_command_is_masked(self):
        cmds = [
            'export DB_PASSWORD="zebra7" && curl -u "bob:zebra8" http://x && mysql --password "zebra9"',
            "export DB_PASSWORD='zebra7' && curl -u 'bob:zebra8' http://x",
            "export API_TOKEN=zebra7 && curl -u bob:zebra8 http://x",
            'curl -H "Authorization: Bearer zebra7zebra7" http://x',
            'curl -H "Authorization: Basic zebra7zebra7" http://x',
        ]
        for c in cmds:
            out = self.m.data(json.dumps({"tool_input": {"command": c}}).encode()).decode()
            for w in ("zebra7", "zebra8", "zebra9"):
                self.assertNotIn(w, out, c)
            self.assertEqual(json.loads(out)["tool_input"]["command"].count("\u00abmasked:") > 0, True)

    def test_non_json_falls_back_to_raw(self):
        out = self.m.data(b'{"a": password=zebra7')
        self.assertNotIn(b"zebra7", out)
        self.assertEqual(self.m.data(b'{"a": 1}'), b'{"a": 1}')

    def test_json_secret_key_masks_whole_value(self):
        doc = {"password": "a b c", "nested": [{"api_key": "x"}], "ok": "fine", "n": 5}
        out = self.m.data(json.dumps(doc).encode()).decode()
        got = json.loads(out)
        self.assertTrue(got["password"].startswith("\u00abmasked:"))
        self.assertTrue(got["nested"][0]["api_key"].startswith("\u00abmasked:"))
        self.assertEqual((got["ok"], got["n"]), ("fine", 5))

    def test_env_value_masked_with_key_name(self):
        self.assertTrue(self.m.env_value("FOO_PASSWORD", "short").startswith("\u00abmasked:"))
        self.assertEqual(self.m.env_value("FOO_MODE", "short"), "short")

    def test_short_key_rejected(self):
        d = Path(self.tmp.name) / "kd"
        d.mkdir()
        kp = str(d / "mask.key")
        for bad in (b"", b"abc", b"x" * 31):
            Path(kp).write_bytes(bad)
            k = self.h.load_or_create_key(kp)
            self.assertGreaterEqual(len(k), 32)
            self.assertEqual(Path(kp).read_bytes(), k)

    def test_key_failure_records_nothing(self):
        self.on()
        self.parity.mkdir(parents=True, exist_ok=True)
        (self.parity / "mask.key").mkdir()  # unusable as a key file
        p = self.script("s.py", "print('hi')\n")
        r = self.hooked(p)
        self.assertEqual(r.stdout, "hi\n")
        self.assertEqual(self.records(), [])
        self.assertEqual(len(self.errors()), 1)

    @unittest.skipIf(os.name == "nt", "symlinks need privileges on Windows")
    def test_symlinked_parity_dir_into_repo_refused(self):
        repo = Path(os.path.realpath(self.tmp.name)) / "repo"
        (repo / ".git").mkdir(parents=True)
        (repo / "par").mkdir()
        link = Path(os.path.realpath(self.tmp.name)) / "link"
        os.symlink(repo / "par", link)
        self.assertTrue(self.h.inside_git_tree(str(link)))
        self.assertTrue(self.h.inside_git_tree(str(link / "not" / "yet")))
        self.parity = link
        self.on()
        p = self.script("s.py", "print('hi')\n")
        self.assertEqual(self.hooked(p).stdout, "hi\n")
        self.assertEqual(self.records(), [])

    def test_secret_path_hash_is_keyed(self):
        self.on()
        d = self.work / ".ssh"
        d.mkdir()
        (d / "id_rsa").write_text("PRIVATE-KEY-BODY", encoding="utf-8")
        p = self.script("s.py", "print(open(%r).read()[:3])\n" % str(d / "id_rsa"))
        self.hooked(p)
        text = self.records()[0].read_text(encoding="utf-8")
        plain = self.h._sha256(b"PRIVATE-KEY-BODY").hexdigest()
        self.assertNotIn(plain, text)
        key = (self.parity / "mask.key").read_bytes()
        self.assertIn(self.h.hmac_sha256(key, b"PRIVATE-KEY-BODY").hex(), text)


class ExistenceEntries(Base):
    """`os.path.lexists`, `exists` and `isdir` raise no audit event; for safe_ops the recorder notes what they found in `lists`."""

    def setUp(self):
        super().setUp()
        self.on()

    def run_ops(self, body, name="safe_ops.py"):
        """Runs a toy script (its name decides the module) and returns (process, `lists` of its record)."""
        p = self.hooked(self.script(name, "import os, sys\n" + body))
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(self.errors(), [])
        files = self.records()
        self.assertEqual(len(files), 1)
        self.record_text = files[0].read_text(encoding="utf-8")
        return p, json.loads(self.record_text)["lists"]

    def entry(self, name, is_dir=False):
        return {"path": str(self.work / name), "names": []} if is_dir else {"path": str(self.work), "names": [name]}

    def test_file_and_folder_give_one_entry_each_and_results_stay(self):
        (self.work / "f.txt").write_text("x")
        (self.work / "d").mkdir()
        body = "print([os.path.lexists(p) for p in ('f.txt', b'f.txt', 'd', 'none', 'none/below', 'f.txt')])\ntry:\n    os.path.lexists(None)\nexcept TypeError:\n    print('type error')\n"
        p, lists = self.run_ops(body)
        self.assertEqual(p.stdout.split("\n")[:2], ["[True, True, True, False, False, True]", "type error"])
        self.assertEqual(lists, [self.entry("f.txt"), self.entry("d", True)])

    def test_isdir_gives_the_same_entries_and_does_not_call_a_file_missing(self):
        (self.work / "f.txt").write_text("x")
        (self.work / "d").mkdir()
        body = "print([os.path.isdir(p) for p in ('d', b'd', 'f.txt', 'none', 'a\\0b')], os.path.lexists('f.txt'))\nfd = os.open('f.txt', os.O_RDONLY)\nprint(os.path.isdir(fd))\nos.close(fd)\n"
        p, lists = self.run_ops(body)
        self.assertEqual(p.stdout.split("\n")[:2], ["[True, True, False, False, False] True", "False"])
        self.assertEqual(lists, [self.entry("d", True), self.entry("f.txt")])

    def test_exists_gives_the_same_entries(self):
        (self.work / "f.txt").write_text("x")
        (self.work / "d").mkdir()
        p, lists = self.run_ops("print([os.path.exists(p) for p in ('d', 'f.txt', 'none')])\nos.makedirs(os.path.join('d', 'e', 'f'))\nprint(os.path.exists(os.path.join('d', 'e')))\n")
        self.assertEqual(p.stdout.split("\n")[:2], ["[True, True, False]", "True"])
        self.assertEqual(lists, [self.entry("d", True), self.entry("f.txt")])

    def test_a_program_search_gives_no_entry(self):
        (self.work / "bin").mkdir()
        exe = self.work / "bin" / ("tool.exe" if os.name == "nt" else "tool")
        exe.write_text("x")
        exe.chmod(0o755)
        p, lists = self.run_ops("import shutil\nprint(shutil.which('tool', path=os.path.abspath('bin')) is not None, os.path.isdir('bin'))\n")
        self.assertEqual(p.stdout.strip(), "True True")
        self.assertEqual(lists, [self.entry("bin", True)])

    def test_folders_of_the_interpreter_and_the_harness_give_no_entry(self):
        (self.work / "__pycache__").mkdir()
        (self.work / "d").mkdir()
        body = "print([os.path.isdir(p) and os.path.lexists(p) for p in (sys.prefix, os.path.dirname(os.__file__), %r, '__pycache__', 'd')])\n" % str(HOOK.parent)
        p, lists = self.run_ops(body)
        self.assertEqual(p.stdout.strip(), "[True, True, True, True, True]")
        self.assertEqual(lists, [self.entry("d", True)])

    def test_a_link_gives_no_entry(self):
        (self.work / "f.txt").write_text("x")
        try:
            os.symlink("f.txt", self.work / "ln")
        except OSError as e:
            self.skipTest("no symlinks here: %s" % e)
        os.mkdir(self.work / "d")
        os.symlink("d", self.work / "ld", target_is_directory=True)
        p, lists = self.run_ops("print(os.path.lexists('ln') and os.path.exists('ln'), os.path.isdir('ld'), os.path.lexists('f.txt'))\n")
        self.assertEqual(p.stdout.strip(), "True True True")
        self.assertEqual(lists, [self.entry("f.txt")])

    def test_paths_the_run_made_or_changed_give_no_entry(self):
        (self.work / "f.txt").write_text("x")
        (self.work / "old").mkdir()
        body = (
            "import subprocess\n"
            "os.mkdir('new')\nopen(os.path.join('new', 'a.txt'), 'w').close()\nos.rename('old', 'moved')\n"
            "r = [os.path.lexists(p) for p in ('new', os.path.join('new', 'a.txt'), 'moved', 'old', 'later')]\n"
            "subprocess.run([sys.executable, '-c', \"import os; os.makedirs(os.path.join('later', 'sub'))\"], capture_output=True, check=True)\n"  # a child's work is no effect of the script
            "print(r + [os.path.lexists(p) for p in ('later', os.path.join('later', 'sub'), 'f.txt')])\n"
        )
        p, lists = self.run_ops(body)
        self.assertEqual(p.stdout.strip(), "[True, True, True, False, False, True, True, True]")
        self.assertEqual(lists, [self.entry("f.txt")])

    @unittest.skipUnless(os.name == "nt", "normcase folds case on Windows only")
    def test_made_paths_are_compared_without_case(self):
        _, lists = self.run_ops("os.mkdir('new')\nprint(os.path.lexists('NEW'))\n")
        self.assertEqual(lists, [])

    def test_other_modules_are_not_wrapped_and_the_wrap_ends_with_the_script(self):
        (self.work / "f.txt").write_text("x")
        body = "import atexit\nnames = 'lexists', 'exists', 'isdir'\nseen = [getattr(os.path, n) for n in names]\natexit.register(lambda: print('restored', all(getattr(os.path, n) is not f for n, f in zip(names, seen))))\nprint(os.path.lexists('f.txt'))\n"
        p, lists = self.run_ops(body)
        self.assertEqual(p.stdout.split("\n")[:2], ["True", "restored True"])
        self.assertEqual(lists, [self.entry("f.txt")])
        for f in self.records():
            f.unlink()
        p, lists = self.run_ops(body, name="other_ops.py")
        self.assertEqual(p.stdout.split("\n")[:2], ["True", "restored False"])
        self.assertEqual(lists, [])

    def test_a_hidden_name_is_masked_and_a_value_over_a_separator_gives_no_entry(self):
        tok = "gh" + "p_" + "Ab3dEf6h" * 4
        (self.work / tok).write_text("x")
        (self.work / "token=firsthalf9").mkdir()
        (self.work / "token=firsthalf9" / "secondhalf7").write_text("x")
        p, lists = self.run_ops("print(os.path.lexists(%r))\n" % os.path.join("token=firsthalf9", "secondhalf7"))
        self.assertEqual(p.stdout.strip(), "True")
        self.assertEqual(lists, [])
        self.assertNotIn("secondhalf7", self.record_text)
        for f in self.records():
            f.unlink()
        # the script finds the name itself, so only the existence entry can hold it (safe_ops gets it on stdin, which is masked)
        p, lists = self.run_ops("name = 'gh' + 'p_' + 'Ab3dEf6h' * 4\nprint(os.path.lexists(name))\n")
        self.assertEqual(p.stdout.strip(), "True")
        self.assertEqual(len(lists), 1)
        self.assertEqual(lists[0]["path"], str(self.work))
        self.assertRegex(lists[0]["names"][0], "^\u00abmasked:[0-9a-f]{16}\u00bb$")
        self.assertNotIn(tok, self.record_text)


class Replay(Base):
    """replay mode: a recorded call runs again in a sandbox, children are answered from the record, nothing leaves the sandbox."""

    CLOCK = "2026-01-02T03:04:05.678Z"

    def setUp(self):
        # a short base path: a long random path segment (a macOS temp dir) looks like a key to the masker, and masked records are never replayed
        self.tmp = tempfile.TemporaryDirectory(dir="/tmp" if os.name != "nt" and os.path.isdir("/tmp") else None)
        self.addCleanup(self.tmp.cleanup)
        self.agent = Path(os.path.realpath(self.tmp.name)) / "agent"
        self.parity = self.agent / "pi-foreman" / "state" / "parity"
        self.work = Path(os.path.realpath(self.tmp.name)) / "work"
        self.work.mkdir()
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(("PI_", "PYTHON"))}
        self.env["PI_FOREMAN_TEST_AGENT_DIR"] = str(self.agent)
        self.env["PI_FOREMAN_PARITY_TEST_TIME_MS"] = "600000"  # a record must not depend on runner speed; the budget tests drop it
        self.pkg = self.work / "pkg"
        self.pkg.mkdir()
        self.sbx = self.work / "sbx"
        (self.sbx / "tmp").mkdir(parents=True)
        self.out = self.agent / "replay-out"
        self.marker = self.work / "marker.txt"
        mp = self.pkg / "marker_prog.py"
        mp.write_text("import sys\nopen(%r, 'a').write('ran\\n')\nprint('marker-out')\nsys.exit(0)\n" % str(self.marker), encoding="utf-8")
        self.marker_prog = [sys.executable, str(mp)]

    def record(self, src, *args):
        self.on()
        p = self.script("s.py", src, "pkg")
        r = self.hooked(p, *args)
        recs = self.records()
        self.assertEqual(len(recs), 1, (r.stdout, r.stderr, self.errors()))
        return p, json.loads(recs[0].read_text(encoding="utf-8")), r

    def manifest(self, children=(), **kw):
        m = {"v": 1, "roots": [[str(self.sbx), str(self.sbx)]], "clock": self.CLOCK, "scriptHashRecorded": "x", "children": list(children),
             "blobs": str(self.parity / "blobs"), "sandbox": str(self.sbx), "sandboxTmp": str(self.sbx / "tmp")}
        m.update(kw)
        p = self.work / "manifest.json"
        p.write_text(json.dumps(m), encoding="utf-8")
        return p

    def replay(self, script, manifest, *args, env=None, cover=None, cwd=None):
        e = dict(env or self.env)
        e.setdefault("TMPDIR", str(self.sbx / "tmp"))
        cmd = [sys.executable, *FLAGS, str(HOOK), "replay", "--manifest", str(manifest), "--out", str(self.out)]
        if cover:
            cmd += ["--cover", str(cover)]
        cmd += ["--", str(script), *args]
        return subprocess.run(cmd, capture_output=True, text=True, env=e, cwd=cwd or self.sbx)

    def observed(self):
        return json.loads((self.out / "observed.json").read_text(encoding="utf-8"))

    def blob_text(self, entry):
        return (self.out / "blobs" / entry["blob"]).read_text(encoding="utf-8")

    def same_paths(self, rec):
        """Manifest for a record replayed where it was recorded: roots map to themselves."""
        return self.manifest(rec["children"], roots=[[str(self.work), str(self.work)]], sandbox=str(self.work), sandboxTmp=str(self.work / "tmp"))

    def child_script(self):
        return (
            "import subprocess, sys\n"
            "r = subprocess.run([sys.executable, %r, 'arg'], capture_output=True, text=True)\n"
            "print('child said', r.stdout.strip(), r.returncode)\n"
        ) % str(self.pkg / "marker_prog.py")

    def test_replay_answers_children_from_the_record(self):
        p, rec, rr = self.record(self.child_script())
        self.assertEqual(rr.stdout, "child said marker-out 0\n")
        self.marker.unlink()
        r = self.replay(p, self.same_paths(rec))
        self.assertEqual((r.returncode, r.stdout, r.stderr), (0, rr.stdout, ""), r.stderr)
        self.assertFalse(self.marker.exists(), "a real process was started")
        o = self.observed()
        self.assertEqual(o["children"][0]["argv"], rec["children"][0]["argv"])
        self.assertEqual(self.blob_text(o["children"][0]["stdout"]), "marker-out\n")
        self.assertEqual(o["exit"], 0)
        self.assertNotIn("diverged", o)
        self.assertEqual(o["unusedChildren"], 0)
        self.assertEqual(o["scriptHashNow"], o["scriptHash"])
        self.assertFalse((self.out / "corpus").exists())
        self.assertFalse((self.parity / "corpus").exists() and len(self.records()) != 1)

    def replay_git_worktree_remove(self, target, *, exit_code=0, recorded_target=None, prefix=None):
        options = ["-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never", "-c", "core.hooksPath=/empty"] if prefix is None else prefix
        argv = ["git", *options, "worktree", "remove", str(target)]
        script = self.script("remove.py", "import subprocess\nprint(subprocess.run(%r).returncode)\n" % argv, "pkg")
        child = {"argv": [*argv[:-1], str(recorded_target or target)], "cwd": None, "envDelta": {}, "stdin": None,
                 "exit": exit_code, "stdout": None, "stderr": None, "output": "none"}
        return self.replay(script, self.manifest([child]))

    def test_git_worktree_remove_child_effect_is_applied_without_observing_it(self):
        parent = self.sbx / "parent"
        target = parent / "worktree"
        target.mkdir(parents=True)
        (target / ".git").write_text("gitdir: synthetic\n", encoding="utf-8")
        r = self.replay_git_worktree_remove(target)
        self.assertEqual((r.returncode, r.stdout), (0, "0\n"), r.stderr)
        self.assertFalse(target.exists())
        self.assertTrue(parent.is_dir())
        self.assertEqual(self.observed()["effects"], [])

    def test_git_worktree_remove_does_not_apply_an_unsuccessful_or_unmatched_child(self):
        target = self.sbx / "worktree"
        target.mkdir()
        for exit_code, recorded_target in ((1, None), (0, target.with_name("other"))):
            with self.subTest(exit=exit_code, recorded_target=recorded_target):
                r = self.replay_git_worktree_remove(target, exit_code=exit_code, recorded_target=recorded_target, prefix=[])
                if recorded_target is None:
                    self.assertEqual((r.returncode, r.stdout), (0, "1\n"), r.stderr)
                else:
                    self.assertNotEqual(r.returncode, 0)
                    self.assertEqual(self.observed()["diverged"], 0)
                self.assertTrue(target.is_dir())

    def test_git_worktree_remove_never_removes_the_sandbox_or_an_outside_tree(self):
        outside = self.sbx.with_name("sbx-elsewhere")
        target = outside / "worktree"
        target.mkdir(parents=True)
        link = self.sbx / "linked-parent"
        link.symlink_to(outside, target_is_directory=True)
        for argument in (self.sbx, target, link / "worktree", link / ".." / outside.name / "worktree", link):
            with self.subTest(argument=argument):
                r = self.replay_git_worktree_remove(argument)
                self.assertEqual((r.returncode, r.stdout), (0, "0\n"), r.stderr)
                self.assertTrue(target.is_dir())
                self.assertTrue(link.is_symlink())
                self.assertNotIn("denied", self.observed())

    def test_git_worktree_remove_does_not_follow_a_redirected_parent_inside_the_sandbox(self):
        keep = self.sbx / "keep"
        target = keep / "worktree"
        target.mkdir(parents=True)
        link = self.sbx / "linked-parent"
        link.symlink_to(keep, target_is_directory=True)
        r = self.replay_git_worktree_remove(link / target.name, prefix=[])
        self.assertEqual((r.returncode, r.stdout), (0, "0\n"), r.stderr)
        self.assertTrue(target.is_dir())
        self.assertTrue(link.is_symlink())
        self.assertNotIn("denied", self.observed())

    def test_git_worktree_remove_stops_a_path_based_walk_at_a_swapped_subfolder(self):
        keep = self.sbx / "keep"
        victim = keep / "empty"
        victim.mkdir(parents=True)
        link = self.sbx / "link"
        link.symlink_to(keep, target_is_directory=True)
        target = self.sbx / "worktree"
        sub = target / "sub"
        sub.mkdir(parents=True)
        argv = ["git", "worktree", "remove", str(target)]
        script = self.script("swap.py", (
            "import os, shutil, subprocess\n"
            "shutil._use_fd_functions = False  # exercise the Windows path-based walk on all hosts\n"
            "scan = os.scandir\n"
            "def swap(path):\n"
            "    if path == %(sub)r:\n"
            "        os.rename(path, path + '-original')\n"
            "        os.rename(%(link)r, path)\n"
            "    return scan(path)\n"
            "os.scandir = swap\n"
            "print(subprocess.run(%(argv)r).returncode)\n"
        ) % {"sub": str(sub), "link": str(link), "argv": argv}, "pkg")
        child = {"argv": argv, "cwd": None, "envDelta": {}, "stdin": None,
                 "exit": 0, "stdout": None, "stderr": None, "output": "none"}
        r = self.replay(script, self.manifest([child]))
        self.assertEqual((r.returncode, r.stdout), (0, "0\n"), r.stderr)
        self.assertTrue(victim.is_dir())
        self.assertTrue(sub.is_symlink())
        self.assertEqual(self.observed()["denied"][0]["event"], "os.scandir")

    def test_git_worktree_remove_unlinks_an_inner_link_without_touching_its_target(self):
        outside = self.sbx / "keep"
        outside.mkdir()
        data = outside / "keep.txt"
        data.write_text("keep\n", encoding="utf-8")
        target = self.sbx / "worktree"
        target.mkdir()
        (target / "link").symlink_to(outside, target_is_directory=True)
        r = self.replay_git_worktree_remove(target, prefix=[])
        self.assertEqual((r.returncode, r.stdout), (0, "0\n"), r.stderr)
        self.assertFalse(target.exists())
        self.assertEqual(data.read_text(encoding="utf-8"), "keep\n")

    def test_unknown_child_diverges_and_starts_no_process(self):
        p, rec, rr = self.record(self.child_script())
        self.marker.unlink()
        r = self.replay(p, self.manifest([], roots=[[str(self.work), str(self.work)]], sandbox=str(self.work)))
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("ReplayDiverged", r.stderr)
        self.assertFalse(self.marker.exists())
        self.assertEqual(self.observed()["diverged"], 0)

    def test_child_that_differs_from_the_record_diverges(self):
        p, rec, rr = self.record(self.child_script())
        self.marker.unlink()
        kids = json.loads(json.dumps(rec["children"]))
        kids[0]["argv"][-1] = "other"
        r = self.replay(p, self.manifest(kids, roots=[[str(self.work), str(self.work)]], sandbox=str(self.work)))
        self.assertNotEqual(r.returncode, 0)
        self.assertFalse(self.marker.exists())
        self.assertEqual(self.observed()["diverged"], 0)

    def test_extra_recorded_child_is_reported_unused(self):
        p, rec, rr = self.record("print('no children')\n")
        kid = {"argv": ["x"], "cwd": None, "envDelta": {}, "stdin": None, "exit": 0, "stdout": None, "stderr": None, "output": "none"}
        r = self.replay(p, self.manifest([kid]))
        self.assertEqual(r.stdout, "no children\n")
        self.assertEqual(self.observed()["unusedChildren"], 1)

    def test_forced_rec_off_never_runs_a_real_child(self):
        p, rec, rr = self.record(self.child_script())
        self.marker.unlink()
        env = dict(self.env)
        env["PI_FOREMAN_PARITY_TEST_FAULT"] = "audit"
        # the injected audit fault turns observation off at the first audit event; the child is still answered from the record
        src = "open(%r).read()\n" % str(p) + self.child_script()
        p2 = self.script("s2.py", src, "pkg")
        r = self.replay(p2, self.same_paths(rec), env=env)
        self.assertFalse(self.marker.exists(), "Rec.off routed a call to the real subprocess")
        o = self.observed()
        self.assertEqual((o["outcome"], o["reason"]), ("skipped", "hook-fault"))
        self.assertEqual(r.stdout, rr.stdout)

    def test_child_started_from_an_atexit_handler_is_not_run(self):
        src = (
            "import atexit, subprocess, sys\n"
            "atexit.register(lambda: subprocess.run([sys.executable, %r]))\n"
            "print('main done')\n"
        ) % str(self.pkg / "marker_prog.py")
        p, rec, rr = self.record(src)
        self.assertTrue(self.marker.exists())
        self.marker.unlink()
        r = self.replay(p, self.same_paths(rec))
        self.assertEqual(r.stdout, "main done\n")
        self.assertFalse(self.marker.exists(), "an atexit child ran for real")

    def test_raw_popen_system_and_exec_start_nothing(self):
        src = (
            "import os, subprocess, sys\n"
            "prog = %r\n"
            "p = subprocess.Popen([sys.executable, prog]); print('popen', p.wait())\n"
            "print('system', os.system(sys.executable + ' ' + prog))\n"
            "for name, fn in (('execv', lambda: os.execv(sys.executable, [sys.executable, prog])), ('spawn', lambda: os.spawnv(os.P_WAIT, sys.executable, [sys.executable, prog]))):\n"
            "    try:\n        fn()\n    except PermissionError:\n        print(name, 'refused')\n"
            "if hasattr(os, 'fork'):\n"
            "    try:\n        os.fork()\n    except PermissionError:\n        print('fork refused')\n"
            "try:\n    os.kill(os.getpid(), 15)\nexcept PermissionError:\n    print('kill refused')\n"
            "if os.name != 'nt':\n    os.kill(os.getpid(), 0)\n    print('signal 0 ok')\n"
        ) % str(self.pkg / "marker_prog.py")
        p = self.script("s.py", src, "pkg")
        r = self.replay(p, self.manifest())
        self.assertFalse(self.marker.exists(), r.stderr)
        lines = r.stdout.splitlines()
        self.assertEqual(lines[:2], ["popen 0", "system 0"])
        self.assertIn("execv refused", lines)
        self.assertIn("spawn refused", lines)
        self.assertIn("kill refused", lines)
        if os.name != "nt":
            self.assertIn("signal 0 ok", lines)
        if hasattr(os, "fork"):
            self.assertIn("fork refused", lines)

    def test_recorded_child_errors_are_rebuilt(self):
        src = (
            "import subprocess, sys\n"
            "try:\n    subprocess.run(['no-such-program-xyz'])\nexcept FileNotFoundError as e:\n    print('fnf', e.errno, e.filename, e.strerror)\n"
            "try:\n    subprocess.run([sys.executable, '-c', 'import time; time.sleep(30)'], timeout=0.3)\nexcept subprocess.TimeoutExpired as e:\n    print('timeout', e.timeout)\n"
            "try:\n    subprocess.check_output([sys.executable, '-c', 'import sys; print(\"o\"); sys.exit(3)'])\nexcept subprocess.CalledProcessError as e:\n    print('cpe', e.returncode, e.output)\n"
            "try:\n    subprocess.run([sys.executable, '-c', 'import sys; sys.exit(4)'], check=True)\nexcept subprocess.CalledProcessError as e:\n    print('cpe2', e.returncode)\n"
        )
        p, rec, rr = self.record(src)
        self.assertEqual([c.get("error") for c in rec["children"]], ["FileNotFoundError", "TimeoutExpired", "CalledProcessError", "CalledProcessError"])
        r = self.replay(p, self.same_paths(rec))
        self.assertEqual((r.stdout, r.stderr), (rr.stdout, ""))
        self.assertEqual([c.get("error") for c in self.observed()["children"]], [c.get("error") for c in rec["children"]])

    def test_unknown_child_error_type_is_skipped(self):
        p = self.script("s.py", "import subprocess\ntry:\n    subprocess.run(['x'])\nexcept Exception as e:\n    print(type(e).__name__)\n", "pkg")
        kid = {"argv": ["x"], "cwd": None, "envDelta": {}, "stdin": None, "exit": None, "stdout": None, "stderr": None, "output": "none", "error": "OSError"}
        r = self.replay(p, self.manifest([kid]))
        o = self.observed()
        self.assertEqual((o["outcome"], o["reason"]), ("skipped", "child-error"))
        self.assertNotIn("diverged", o)
        self.assertEqual(r.stdout, "ReplayDiverged\n")

    def test_writes_outside_the_sandbox_are_refused_and_absent(self):
        beside = self.pkg / "beside.txt"
        outside = Path(os.path.realpath(self.tmp.name)) / "outside.txt"
        victim = Path(os.path.realpath(self.tmp.name)) / "victim.txt"
        victim.write_text("keep", encoding="utf-8")
        outdir = Path(os.path.realpath(self.tmp.name)) / "outdir"
        (outdir / "sub").mkdir(parents=True)
        (outdir / "sub" / "f").write_text("keep", encoding="utf-8")
        inside = self.sbx / "ok.txt"
        src = (
            "import os, shutil\n"
            "def attempt(name, fn):\n"
            "    try:\n        fn()\n        print(name, 'allowed')\n    except PermissionError:\n        print(name, 'refused')\n"
            "attempt('beside', lambda: open(%r, 'w').write('x'))\n"
            "attempt('outside', lambda: open(%r, 'w').write('x'))\n"
            "attempt('remove', lambda: os.remove(%r))\n"
            "attempt('rename', lambda: os.rename(%r, %r))\n"
            "attempt('mkdir', lambda: os.mkdir(%r))\n"
            "attempt('rmtree', lambda: shutil.rmtree(%r))\n"
            "attempt('inside', lambda: open(%r, 'w').write('x'))\n"
            "os.makedirs(%r)\nopen(%r, 'w').write('x')\n"
            "attempt('rmtree-inside', lambda: shutil.rmtree(%r))\n"
            "if os.name != 'nt':\n    os.mkdir(%r)\n    open(%r, 'w').close()\n    fd = os.open(%r, os.O_RDONLY)\n"
            "    attempt('dir_fd', lambda: os.remove('f', dir_fd=fd))\n"
        ) % (str(beside), str(outside), str(victim), str(victim), str(victim) + ".moved", str(self.pkg / "newdir"), str(outdir), str(inside),
             str(self.sbx / "t" / "u"), str(self.sbx / "t" / "u" / "f"), str(self.sbx / "t"),
             str(self.sbx / "d"), str(self.sbx / "d" / "f"), str(self.sbx / "d"))
        p = self.script("s.py", src, "pkg")
        r = self.replay(p, self.manifest())
        self.assertEqual(r.returncode, 0, r.stderr)
        got = dict(x.split() for x in r.stdout.splitlines())
        self.assertEqual(got, {"beside": "refused", "outside": "refused", "remove": "refused", "rename": "refused", "mkdir": "refused", "rmtree": "refused",
                               "inside": "allowed", "rmtree-inside": "allowed", **({} if os.name == "nt" else {"dir_fd": "refused"})})
        self.assertFalse(beside.exists())
        self.assertFalse(outside.exists())
        self.assertFalse((self.pkg / "newdir").exists())
        self.assertEqual(victim.read_text(encoding="utf-8"), "keep")
        self.assertFalse(Path(str(victim) + ".moved").exists())
        self.assertEqual((outdir / "sub" / "f").read_text(encoding="utf-8"), "keep")
        self.assertTrue(inside.exists())
        self.assertFalse((self.sbx / "t").exists())
        self.assertTrue(os.name == "nt" or (self.sbx / "d" / "f").exists())
        denied = {d["event"] for d in self.observed()["denied"]}
        self.assertTrue({"open", "os.remove", "os.rename", "os.mkdir", "shutil.rmtree"} <= denied, denied)

    def test_dir_fd_write_open_and_sqlite_outside_the_sandbox_are_refused(self):
        outdir = Path(os.path.realpath(self.tmp.name)) / "outdir2"
        outdir.mkdir()
        db = outdir / "x.db"
        indb = self.sbx / "in.db"
        src = (
            "import os, sqlite3\n"
            "def attempt(name, fn):\n"
            "    try:\n        fn()\n        print(name, 'allowed')\n    except (PermissionError, sqlite3.Error):\n        print(name, 'refused')\n"
            "def dirfd():\n"
            "    fd = os.open(%r, os.O_RDONLY)\n"
            "    os.close(os.open('escaped.txt', os.O_WRONLY | os.O_CREAT, dir_fd=fd))\n"
            "if os.name != 'nt':\n    attempt('dir_fd', dirfd)\n"
            "attempt('sqlite-outside', lambda: sqlite3.connect(%r).execute('create table t(a)'))\n"
            "attempt('sqlite-memory', lambda: sqlite3.connect(':memory:').execute('create table t(a)'))\n"
            "os.makedirs(%r, exist_ok=True)\n"
            "attempt('sqlite-inside', lambda: sqlite3.connect(%r).execute('create table t(a)'))\n"
        ) % (str(outdir), str(db), str(self.sbx), str(indb))
        p = self.script("s.py", src, "pkg")
        r = self.replay(p, self.manifest())
        self.assertEqual(r.returncode, 0, r.stderr)
        got = dict(x.split() for x in r.stdout.splitlines())
        self.assertEqual(got, {**({} if os.name == "nt" else {"dir_fd": "refused"}), "sqlite-outside": "refused", "sqlite-memory": "refused", "sqlite-inside": "refused"})
        self.assertFalse((outdir / "escaped.txt").exists())
        self.assertFalse(db.exists())

    def test_network_is_refused(self):
        src = (
            "import socket\n"
            "def attempt(name, fn):\n"
            "    try:\n        fn()\n        print(name, 'allowed')\n    except PermissionError:\n        print(name, 'refused')\n"
            "attempt('connect', lambda: socket.create_connection(('127.0.0.1', 9), timeout=1))\n"
            "attempt('getaddrinfo', lambda: socket.getaddrinfo('localhost', 80))\n"
            "attempt('bind', lambda: socket.socket().bind(('127.0.0.1', 0)))\n"
            "attempt('sendto', lambda: socket.socket(socket.AF_INET, socket.SOCK_DGRAM).sendto(b'x', ('127.0.0.1', 9)))\n"
        )
        p = self.script("s.py", src, "pkg")
        r = self.replay(p, self.manifest())
        self.assertEqual(r.stdout.splitlines(), ["connect refused", "getaddrinfo refused", "bind refused", "sendto refused"], r.stderr)

    def test_temp_path_inside_an_argv_item_replays_faithful(self):
        tmp_a, tmp_b = self.work / "tmpA", self.work / "tmpB"
        tmp_a.mkdir()
        tmp_b.mkdir()
        src = (
            "import subprocess, sys, tempfile, shutil\n"
            "d = tempfile.mkdtemp(prefix='pf-t-')\n"
            "r = subprocess.run([sys.executable, '-c', 'import sys; print(sys.argv[1])', 'x=' + d], capture_output=True, text=True)\n"
            "print(r.stdout.strip() == 'x=' + d, d.startswith(%r))\n"
            "shutil.rmtree(d)\n"
        )
        self.on()
        env = dict(self.env)
        env["TMPDIR"] = str(tmp_a)
        p = self.script("s.py", src % str(tmp_a), "pkg")
        rr = self.hooked(p, env=env)
        self.assertEqual(rr.stdout, "True True\n", rr.stderr)
        rec = json.loads(self.records()[0].read_text(encoding="utf-8"))
        created = []
        for e in rec["effects"]:
            if e["op"] in ("mkdir", "write") and e["path"].startswith(str(tmp_a) + os.sep) and e["path"] not in created:
                created.append(e["path"])
        self.assertTrue(created)
        m = self.manifest(rec["children"], roots=[[str(tmp_a), str(tmp_b)], [str(self.work), str(self.work)]], sandbox=str(self.work),
                          sandboxTmp=str(tmp_b), recordTmp=str(tmp_a), recordCreated=created)
        env2 = dict(self.env)
        env2["TMPDIR"] = str(tmp_b)
        p2 = self.script("s.py", src % str(tmp_b), "pkg")
        r = self.replay(p2, m, env=env2)
        self.assertEqual((r.stdout, r.stderr), ("True True\n", ""), r.stderr)
        o = self.observed()
        self.assertNotIn("diverged", o)
        self.assertEqual(o["unusedChildren"], 0)
        # a path that is not a temp name of this run does not match
        kids = json.loads(json.dumps(rec["children"]))
        kids[0]["argv"][-1] = "x=" + str(tmp_a / "other")
        self.replay(p2, self.manifest(kids, roots=m_roots(tmp_a, tmp_b, self.work), sandbox=str(self.work), sandboxTmp=str(tmp_b), recordTmp=str(tmp_a), recordCreated=created), env=env2)
        self.assertEqual(self.observed()["diverged"], 0)

    def test_temp_name_boundary_in_matching(self):
        tmp_b = self.work / "tmpB"
        tmp_b.mkdir()
        src = (
            "import subprocess, sys, tempfile\n"
            "d = tempfile.mkdtemp(prefix='pf-')\n"
            "subprocess.run([sys.executable, 'a=' + d + 'x'], capture_output=True)\n"
        )
        p = self.script("s.py", src, "pkg")
        # the recorded argv names <recorded temp>x (a longer name, not the temp dir plus a letter): it must not match `<tmp:1>x`
        rec_tmp = str(self.work / "tmpA") + "/"
        # tempfile writes and removes a probe file in the temp dir the first time it is asked: it is the first created name on both sides
        kid = {"argv": [sys.executable, "a=" + rec_tmp + "pf-aaaaaa" + "x"], "cwd": None, "envDelta": {}, "stdin": None, "exit": 0, "stdout": None, "stderr": None, "output": "none"}
        env = dict(self.env)
        env["TMPDIR"] = str(tmp_b)
        m = self.manifest([kid], roots=[[str(self.work), str(self.work)]], sandbox=str(self.work), sandboxTmp=str(tmp_b) + "/", recordTmp=rec_tmp, recordCreated=[rec_tmp + "probe0", rec_tmp + "pf-aaaaaa"])
        self.replay(p, m, env=env)
        self.assertEqual(self.observed()["diverged"], 0)
        # with a separator behind the temp name and trailing separators on both temp roots, the same names do match
        p2 = self.script("s2.py", src.replace("d + 'x'", "d + '/sub'"), "pkg")
        kid["argv"][-1] = "a=" + rec_tmp + "pf-aaaaaa/sub"
        self.replay(p2, self.manifest([kid], roots=[[str(self.work), str(self.work)]], sandbox=str(self.work), sandboxTmp=str(tmp_b) + "/", recordTmp=rec_tmp, recordCreated=[rec_tmp + "probe0", rec_tmp + "pf-aaaaaa"]), env=env)
        self.assertNotIn("diverged", self.observed())

    def test_clock_starts_at_the_recorded_time(self):
        src = (
            "import datetime, time\n"
            "print(time.time(), time.time_ns())\n"
            "print(datetime.datetime.now().isoformat(), datetime.datetime.utcnow().isoformat(), datetime.datetime.today().isoformat(), datetime.date.today().isoformat())\n"
            "print(repr(datetime.date(2020, 1, 2)), isinstance(datetime.datetime.now(), datetime.datetime))\n"
        )
        p = self.script("s.py", src, "pkg")
        import calendar
        import datetime as dt
        epoch = calendar.timegm((2026, 1, 2, 3, 4, 5)) + 0.678
        r = self.replay(p, self.manifest())
        self.assertEqual(r.returncode, 0, r.stderr)
        a, b, c = r.stdout.splitlines()
        t, ns = a.split()
        self.assertLess(abs(float(t) - epoch), 5)
        self.assertLess(abs(int(ns) / 1e9 - epoch), 5)
        now, utc, today, day = b.split()
        self.assertLess(abs((dt.datetime.fromisoformat(utc) - dt.datetime.fromtimestamp(epoch, dt.timezone.utc).replace(tzinfo=None)).total_seconds()), 5)
        self.assertLess(abs((dt.datetime.fromisoformat(now) - dt.datetime.fromtimestamp(epoch)).total_seconds()), 5)
        self.assertLess(abs((dt.datetime.fromisoformat(today) - dt.datetime.fromtimestamp(epoch)).total_seconds()), 5)
        self.assertEqual(day, dt.datetime.fromtimestamp(epoch).date().isoformat())
        self.assertEqual(c, "datetime.date(2020, 1, 2) True")

    def test_replay_wall_clock_stays_at_the_recorded_millisecond(self):
        import datetime as dt
        src = (
            "import datetime, time\n"
            "def show():\n"
            "    print(time.time(), time.time_ns())\n"
            "    print(datetime.datetime.now().isoformat(), datetime.datetime.utcnow().isoformat(),\n"
            "          datetime.datetime.today().isoformat(), datetime.date.today().isoformat())\n"
            "start = time.monotonic()\n"
            "show()\n"
            "end = time.perf_counter() + 0.02\n"
            "while time.perf_counter() < end:\n"
            "    pass\n"
            "show()\n"
            "print(time.monotonic() > start)\n"
        )
        p = self.script("s.py", src, "pkg")
        r = self.replay(p, self.manifest())
        self.assertEqual(r.returncode, 0, r.stderr)
        epoch = dt.datetime.fromisoformat(self.CLOCK.replace("Z", "+00:00"))
        local = dt.datetime.fromtimestamp(epoch.timestamp())
        lines = ["1767323045.678 1767323045678000000", " ".join((
            local.isoformat(), epoch.replace(tzinfo=None).isoformat(), local.isoformat(), local.date().isoformat(),
        ))]
        self.assertEqual(r.stdout.splitlines(), lines * 2 + ["True"])

    def test_replay_sleep_waits_and_advances_only_on_success(self):
        src = (
            "import time\n"
            "start = time.time_ns()\n"
            "real_start = time.perf_counter()\n"
            "time.sleep(0.05)\n"
            "print(time.time_ns() - start, time.perf_counter() - real_start >= 0.05)\n"
            "for delay in (-1, 'invalid'):\n"
            "    before = time.time_ns()\n"
            "    try:\n"
            "        time.sleep(delay)\n"
            "    except (ValueError, TypeError) as e:\n"
            "        print(type(e).__name__, time.time_ns() - before)\n"
            "start = time.time_ns()\n"
            "end = time.time() + 0.1\n"
            "while time.time() < end:\n"
            "    time.sleep(0.02)\n"
            "print(time.time_ns() - start)\n"
            "start = time.time_ns()\n"
            "time.sleep(1.5e-9)\n"
            "print(time.time_ns() - start)\n"
            "class Zero:\n"
            "    def __index__(self):\n"
            "        return 0\n"
            "start = time.time_ns()\n"
            "time.sleep(Zero())\n"
            "print(time.time_ns() - start)\n"
        )
        p = self.script("s.py", src, "pkg")
        r = self.replay(p, self.manifest())
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.splitlines(), ["50000000 True", "ValueError 0", "TypeError 0", "100000000", "2", "0"])

    def test_observed_record_is_unmasked_and_the_corpus_untouched(self):
        p = self.script("s.py", "print('password=hunter22abcdef')\nopen('f.txt', 'w').write('token=zebra7zebra7')\n", "pkg")
        r = self.replay(p, self.manifest())
        self.assertEqual(r.stdout, "password=hunter22abcdef\n", r.stderr)
        o = self.observed()
        self.assertEqual(self.blob_text(o["stdout"]), "password=hunter22abcdef\n")
        self.assertEqual(self.blob_text(o["effects"][0]), "token=zebra7zebra7")
        self.assertFalse(o["flags2"]["masked"])
        self.assertFalse(self.parity.exists())
        self.assertEqual(sorted(x.name for x in self.out.iterdir()), ["blobs", "observed.json"])
        for key in ("v", "module", "scriptHash", "argv", "env", "cwd", "roots", "clock", "reads", "lists", "children", "effects", "exit", "stdout", "stderr"):
            self.assertIn(key, o)

    def test_blobs_of_the_record_are_read_from_files_and_inline(self):
        d = self.work / "streams"
        d.mkdir()
        (d / "so").write_bytes(b"from file\n")
        p = self.script("s.py", "import subprocess\nfor kw in ({'text': True}, {}):\n    r = subprocess.run(['x'], capture_output=True, **kw)\n    print(repr(r.stdout), repr(r.stderr), r.returncode)\n", "pkg")
        kid = {"argv": ["x"], "cwd": None, "envDelta": {}, "stdin": None, "exit": 5, "stdout": {"file": str(d / "so")}, "stderr": {"text": "inline"}, "output": "captured"}
        r = self.replay(p, self.manifest([kid, dict(kid, stderr={"b64": "YmluYXJ5"})]))
        self.assertEqual(r.stdout.splitlines(), ["'from file\\n' 'inline' 5", "b'from file\\n' b'binary' 5"], r.stderr)

    def test_replay_cover_writes_lines_of_the_package(self):
        cov = self.work / "cov.json"
        script = ROOT / "scripts" / "foreman_update_check.py"
        m = self.manifest()
        r = self.replay(script, m, "--help", cover=cov)
        self.assertEqual(r.returncode, 0, r.stderr)
        data = json.loads(cov.read_text(encoding="utf-8"))
        self.assertIn(os.path.realpath(script), data)
        self.assertTrue(data[os.path.realpath(script)])

    def test_record_mode_is_not_touched_by_replay_code(self):
        self.on()
        p = self.script("s.py", "import subprocess, sys\nprint(subprocess.Popen.__module__, __import__('datetime').datetime.__module__, __import__('os').system.__module__)\n", "pkg")
        r = self.hooked(p)
        self.assertEqual(r.stdout, "subprocess datetime posix\n" if os.name != "nt" else "subprocess datetime nt\n")
        self.assertEqual(len(self.records()), 1)

    # -- revision: guard fault, multiprocessing, ctypes, no-audit writes, bad volatile pattern --

    def outside_dir(self):
        d = self.work / "outside"
        d.mkdir(exist_ok=True)
        return d

    def test_guard_fault_runs_no_script(self):
        out = self.outside_dir()
        p = self.script("g.py", "import os, subprocess\nsubprocess.run(['/bin/sh', '-c', 'echo x > %s/child'])\nopen(%r, 'w').write('x')\n" % (out, str(out / "written")), "pkg")
        r = self.replay(p, self.manifest(sandbox=5))
        self.assertNotEqual(r.returncode, 0)
        self.assertEqual(sorted(os.listdir(out)), [], "the script ran without the guard")
        self.assertEqual(self.observed(), {"outcome": "skipped", "reason": "guard-fault"})

    def attempts(self, body):
        out = self.outside_dir()
        src = (
            "import os, sys\nO = %r\n"
            "def attempt(name, fn):\n    try:\n        fn()\n        print('NOT-REFUSED', name)\n    except BaseException as e:\n        print('refused', name, type(e).__name__)\n"
        ) % str(out) + body
        p = self.script("a.py", src, "pkg")
        r = self.replay(p, self.manifest())
        return r, sorted(os.listdir(out))

    def test_replay_refuses_multiprocessing_and_ctypes(self):
        r, left = self.attempts(
            "import multiprocessing\n"
            "def mp():\n    ctx = multiprocessing.get_context('spawn')\n    pr = ctx.Process(target=os.mkdir, args=(os.path.join(O, 'made'),))\n    pr.start()\n    pr.join(20)\n"
            "if __name__ == '__main__':\n"
            "    attempt('multiprocessing', mp)\n"
            "    attempt('ctypes-dlopen', lambda: __import__('ctypes'))\n"
        )
        self.assertEqual(left, [], r.stdout + r.stderr)
        for name in ("multiprocessing", "ctypes-dlopen"):
            self.assertIn("refused " + name + " PermissionError", r.stdout, r.stdout + r.stderr)

    @unittest.skipIf(os.name == "nt", "os.mkfifo and os.mknod do not exist on Windows")
    def test_replay_refuses_no_audit_writes(self):
        r, left = self.attempts(
            "attempt('mkfifo', lambda: os.mkfifo(os.path.join(O, 'fifo')))\n"
            "attempt('mknod', lambda: os.mknod(os.path.join(O, 'node')))\n"
            "fd = os.open(O, os.O_RDONLY)\n"
            "attempt('mkfifo-dirfd', lambda: os.mkfifo('f2', dir_fd=fd))\n"
            "attempt('mkfifo-inside', lambda: os.mkfifo(os.path.join(%r, 'ok-fifo')))\n" % str(self.sbx)
        )
        self.assertEqual(left, [], r.stdout + r.stderr)
        for name in ("mkfifo", "mknod", "mkfifo-dirfd"):
            self.assertIn("refused " + name + " PermissionError", r.stdout, r.stdout + r.stderr)
        self.assertIn("NOT-REFUSED mkfifo-inside", r.stdout)  # inside the sandbox the call still works
        self.assertTrue((self.sbx / "ok-fifo").exists())

    def test_replay_refuses_sqlite_uri_attach_chflags_and_resource_tracker(self):
        out = self.outside_dir()
        victim = out / "v"
        victim.write_text("x")
        uri = "file:" + (out / "uri.db").as_posix() + "?mode=rwc"
        r, left = self.attempts(
            "import sqlite3\n"
            "def uri():\n    sqlite3.connect(%r, uri=True).execute('create table t(a)')\n"
            "def attach():\n    c = sqlite3.connect(':memory:')\n    c.execute(\"ATTACH DATABASE '%s' AS x\")\n    c.execute('create table x.t(a)')\n"
            "def authorizer():\n    c = sqlite3.connect(':memory:')\n    c.set_authorizer(None)\n"
            "def uri_inside():\n    sqlite3.connect('file:' + %r + '?mode=rwc', uri=True).execute('create table t(a)')\n"
            "def tracker():\n    import multiprocessing\n    multiprocessing.get_context('spawn').Lock()\n"
            "def flags():\n    os.chflags(os.path.join(O, 'v'), 0)\n"
            "attempt('sqlite-uri', uri)\nattempt('sqlite-attach', attach)\nattempt('sqlite-authorizer', authorizer)\nattempt('sqlite-uri-inside', uri_inside)\n"
            "attempt('resource-tracker', tracker)\n"
            "if hasattr(os, 'chflags'):\n    attempt('chflags', flags)\n"
            % (uri, (out / "attach.db").as_posix(), (self.sbx / "in.db").as_posix())
        )
        self.assertEqual(left, ["v"], r.stdout + r.stderr)
        # Windows has no resource tracker process: a SemLock there is a kernel semaphore, so nothing starts and nothing is to refuse
        for name in ("sqlite-uri", "sqlite-authorizer") + (("resource-tracker",) if os.name != "nt" else ()) + (("chflags",) if hasattr(os, "chflags") else ()):
            self.assertIn("refused " + name + " ", r.stdout, r.stdout + r.stderr)
        self.assertIn("refused sqlite-attach ", r.stdout, r.stdout + r.stderr)
        self.assertIn("refused sqlite-uri-inside ", r.stdout, r.stdout + r.stderr)
        self.assertFalse((self.sbx / "in.db").exists())
        events = {d["event"] for d in self.observed()["denied"]}
        self.assertTrue({"sqlite3.connect"} | ({"multiprocessing.Process.start"} if os.name != "nt" else set()) <= events, events)

    def test_replay_refuses_every_sqlite_connection(self):
        out = self.outside_dir()
        o = out.as_posix()
        r, left = self.attempts(
            "import sqlite3, sqlite3.dbapi2 as d, _sqlite3\n"
            "def a1():\n    c = d.connect(':memory:')\n    c.execute('attach database ? as o', (O + '/a1.db',))\n    c.execute('create table o.t(x)')\n"
            "def a2():\n    c = _sqlite3.connect(':memory:')\n    c.execute('attach database ? as o', (O + '/a2.db',))\n    c.execute('create table o.t(x)')\n"
            "def a3():\n    c = sqlite3.connect(':memory:')\n    d.Connection.set_authorizer(c, None)\n"
            "def a4():\n    sqlite3.connect('file:%s/a4.db?mode=memory&mode=rwc', uri=True).execute('create table t(x)')\n"
            "def a5():\n    sqlite3.connect(':memory:')\n"
            "attempt('dbapi2', a1)\nattempt('underscore', a2)\nattempt('base-authorizer', a3)\nattempt('mode-twice', a4)\nattempt('memory', a5)\n" % o
        )
        self.assertEqual(left, [], r.stdout + r.stderr)
        for name in ("dbapi2", "underscore", "base-authorizer", "mode-twice", "memory"):
            self.assertIn("refused " + name + " ", r.stdout, r.stdout + r.stderr)
        obs = self.observed()
        self.assertEqual((obs["outcome"], obs.get("reason")), ("skipped", "sqlite"))
        self.assertTrue(all(x["event"] == "sqlite3.connect" for x in obs["denied"]), obs["denied"])

    def test_replay_refuses_subinterpreters(self):
        out = self.outside_dir()
        o = out.as_posix()
        r, left = self.attempts(
            "def si():\n    import _interpreters\n    i = _interpreters.create()\n    _interpreters.run_string(i, \"open(%r + '/si.txt', 'w').write('x')\")\n"
            "def ci():\n    import concurrent.interpreters\n"
            "attempt('si', si)\nattempt('ci', ci)\n" % o
        )
        self.assertEqual(left, [], r.stdout + r.stderr)
        self.assertFalse((out / "si.txt").exists())
        obs = self.observed()
        self.assertEqual((obs["outcome"], obs.get("reason")), ("skipped", "subinterpreter"))
        self.assertTrue(all(x["event"] == "import" for x in obs["denied"]), obs["denied"])

    @unittest.skipIf(not hasattr(os, "setxattr"), "no xattr on this platform")
    def test_replay_refuses_xattr_outside(self):
        out = self.outside_dir()
        victim = out / "v"
        victim.write_text("x")
        r, left = self.attempts("attempt('setxattr', lambda: os.setxattr(os.path.join(O, 'v'), 'user.x', b'1'))\nattempt('removexattr', lambda: os.removexattr(os.path.join(O, 'v'), 'user.x'))\n")
        self.assertIn("refused setxattr PermissionError", r.stdout, r.stdout + r.stderr)
        self.assertIn("refused removexattr PermissionError", r.stdout, r.stdout + r.stderr)

    def test_write_events_table_has_only_real_audit_events(self):
        spec = importlib_util_load()
        for name in ("os.mkfifo", "os.mknod", "os.setxattr", "os.removexattr"):
            self.assertNotIn(name, spec._WRITE_EVENTS)

    def test_bad_volatile_pattern_is_skipped_not_unfaithful(self):
        p = self.script("v.py", "print('hi')\n", "pkg")
        m = self.manifest(volatile=[{"name": "bad", "pattern": "(?<=a+)b", "flags": ""}])
        r = self.replay(p, m)
        self.assertEqual(r.returncode, 0, r.stderr)
        o = self.observed()
        self.assertEqual((o["outcome"], o["reason"], o["badVolatile"]), ("skipped", "bad-volatile", "bad"))

    def test_ctypes_only_refusal_is_skipped_not_unfaithful(self):
        p = self.script("c.py", "try:\n    import ctypes\nexcept PermissionError:\n    print('refused')\n", "pkg")
        r = self.replay(p, self.manifest())
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("refused", r.stdout)  # fail-closed: the script still does not get ctypes
        o = self.observed()
        self.assertEqual((o["outcome"], o["reason"]), ("skipped", "ctypes"))

    def test_multiprocessing_only_refusal_is_skipped_not_unfaithful(self):
        src = (
            "import multiprocessing\n"
            "if __name__ == '__main__':\n"
            "    try:\n        multiprocessing.get_context('spawn').Process(target=print).start()\n"
            "    except PermissionError:\n        print('refused')\n"
        )
        p = self.script("m.py", src, "pkg")
        r = self.replay(p, self.manifest())
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("refused", r.stdout)
        o = self.observed()
        self.assertEqual((o["outcome"], o["reason"]), ("skipped", "multiprocessing"))

    def test_other_refusal_next_to_ctypes_stays_denied(self):
        out = self.outside_dir()
        src = "try:\n    import ctypes\nexcept PermissionError:\n    pass\ntry:\n    open(%r, 'w')\nexcept PermissionError:\n    pass\n" % str(out / "x")
        p = self.script("d.py", src, "pkg")
        self.replay(p, self.manifest())
        o = self.observed()
        self.assertNotEqual(o.get("outcome"), "skipped")
        self.assertTrue(o["denied"])


class RootSparing(Base):
    """Ruling 2: the exact root strings of the run (here the temp root with a macOS-style 30-character segment) are spared by the key rules."""

    SEG = "Kx9fQ2mLw7ZpR4tVb8NcY3sHd6JgA1"
    TOK = "Zq8Lm3Vx7Bn2Rt5Yc9Wd4Hs6Jf1Ka"
    PRINT = "import os, sys\nprint(os.environ['TMPDIR'], *sys.argv[1:])\n"

    def temp_env(self, seg=None):
        root = Path(os.path.realpath(self.tmp.name)) / "var" / "folders" / "ab" / (seg or self.SEG) / "T"
        root.mkdir(parents=True)
        env = dict(self.env)
        for k in ("TMPDIR", "TEMP", "TMP"):
            env[k] = str(root) + os.sep
        return root, env

    def record(self, env, *args):
        self.on()
        p = self.script("s.py", self.PRINT)
        r = self.hooked(p, *args, env=env)
        self.assertEqual(r.returncode, 0, r.stderr)
        recs = self.records()
        self.assertEqual(len(recs), 1, self.errors())
        return json.loads(recs[0].read_text(encoding="utf-8")), recs[0].read_text(encoding="utf-8")

    def blob(self, ref):
        return (self.parity / "blobs" / ref["blob"]).read_text(encoding="utf-8")

    def test_temp_root_in_argv_stdout_and_env_is_not_masked(self):
        root, env = self.temp_env()
        rec, text = self.record(env, str(root))
        self.assertFalse(rec["flags2"]["masked"], text)
        self.assertNotIn("\u00abmasked:", text)
        self.assertEqual(rec["argv"], [str(root)])
        self.assertEqual(rec["env"]["TMPDIR"], str(root) + os.sep)
        self.assertIn(str(root), self.blob(rec["stdout"]))
        self.assertNotIn("\u00abmasked:", self.blob(rec["stdout"]))

    def test_without_sparing_the_segment_would_be_masked(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        self.addCleanup(sys.path.remove, str(ROOT / "scripts"))
        import parity_hook
        m = parity_hook.Masker(key=b"k" * 32)
        self.assertIn("\u00abmasked:", m.text("/var/folders/ab/%s/T" % self.SEG))

    def test_token_right_after_the_root_and_elsewhere_is_still_masked(self):
        root, env = self.temp_env()
        rec, text = self.record(env, str(root) + "/" + self.TOK, "x " + self.TOK[::-1])
        self.assertTrue(rec["flags2"]["masked"])
        self.assertNotIn(self.TOK, text)
        self.assertNotIn(self.TOK[::-1], text)
        self.assertNotIn(self.TOK, self.blob(rec["stdout"]))
        self.assertIn(str(root), rec["argv"][0])
        self.assertTrue(rec["argv"][0].startswith(str(root) + "/\u00abmasked:"), rec["argv"])

    def test_root_that_is_longer_than_the_known_one_is_not_spared(self):
        root, env = self.temp_env()
        rec, text = self.record(env, str(root) + self.TOK)
        self.assertTrue(rec["flags2"]["masked"])
        self.assertNotIn(self.TOK, text)

    def test_root_with_a_known_token_prefix_is_still_masked(self):
        root, env = self.temp_env("ghp_" + self.SEG)
        rec, text = self.record(env, str(root))
        self.assertTrue(rec["flags2"]["masked"])
        # the record's `roots` block is paths, never masked; the call's own argv, env and stdout are
        self.assertNotIn("ghp_" + self.SEG, json.dumps([rec["argv"], rec["env"]]))
        self.assertNotIn("ghp_" + self.SEG, self.blob(rec["stdout"]))

    def test_root_with_json_escape_lookalikes_is_spared_in_the_decoded_views(self):
        """A Windows root such as `C:\\x\\folders\\ab\\<segment>\\T` holds `\\f`, a JSON escape: the decoded view must not break the root up."""
        sys.path.insert(0, str(ROOT / "scripts"))
        self.addCleanup(sys.path.remove, str(ROOT / "scripts"))
        import parity_hook
        root = "C:\\x\\tmp\\var\\folders\\ab\\%s\\T" % self.SEG
        m = parity_hook.Masker(key=b"k" * 32)
        m.set_roots([root + "\\"])
        self.assertEqual(m.argv([root]), [root])
        self.assertEqual(m.mask_views(root), root)
        self.assertIn("\u00abmasked:", m.argv([root + "/" + self.TOK])[0])

    def test_unit_roots_are_spared_only_as_exact_strings(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        self.addCleanup(sys.path.remove, str(ROOT / "scripts"))
        import parity_hook
        root = "/var/folders/ab/%s/T" % self.SEG
        m = parity_hook.Masker(key=b"k" * 32)
        m.set_roots([root + "/"])
        self.assertEqual(m.text(root + "/x.txt"), root + "/x.txt")
        self.assertEqual(m.text("cd " + root), "cd " + root)
        self.assertEqual(m.argv(["git", "-C", root]), ["git", "-C", root])
        self.assertIn("\u00abmasked:", m.text(root + "/" + self.TOK))
        self.assertIn("\u00abmasked:", m.text("a " + self.TOK + " " + root))
        self.assertEqual(m.hits, 2)
        m2 = parity_hook.Masker(key=b"k" * 32)
        m2.set_roots(["/", "/a", "/tmp/ghp_" + "a" * 30])
        self.assertIn("\u00abmasked:", m2.text("/tmp/ghp_" + "a" * 30 + "/x"))


def m_roots(a, b, work):
    return [[str(a), str(b)], [str(work), str(work)]]


def importlib_util_load():
    import importlib.util
    spec = importlib.util.spec_from_file_location("parity_hook_under_test", str(HOOK))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    mod._load_lazy()  # the cover and replay modes are compiled on first use
    return mod


if __name__ == "__main__":
    unittest.main()
