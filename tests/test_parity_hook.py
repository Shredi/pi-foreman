"""scripts/parity_hook.py record mode: a recorded run behaves like a direct run, and failures of the hook never reach the script."""
import json
import os
import re
import time
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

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
        d = self.parity / "corpus"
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
        r = self.hooked(p, "--password", "zebra9")
        self.assertEqual(self.errors(), [])
        blob = "\n".join(f.read_text(encoding="utf-8", errors="replace") for f in self.parity.rglob("*") if f.is_file() and f.name != "mask.key")
        self.assertNotIn("zebra9", blob)
        self.assertNotIn("zeb", blob.replace("zeb_", ""))
        self.assertIn("masked:", blob)

    def test_harvest_pass_grows_linearly_and_worst_cases_stay_fast(self):
        m = self.masker()
        units = ['"k\\"x": "v\\\\" , "\n', 'export DB_PASSWORD="zeb\\"ra7" ' + 'x' * 20 + "\n", '{"command": "curl -u \\"bob:p\\\\\\"q\\" ' + 'password=hunter%d ' + '"}\n', "Authorization: Bearer abcdefghijklmnop1234 \\u0041 tok_%d\n"]
        for unit in units:
            def t(n):
                s = "".join(unit.replace("%d", str(i)) for i in range(max(1, n // len(unit))))
                t0 = time.perf_counter()
                m.data(s.encode())
                return time.perf_counter() - t0
            t(2000)
            small, big = min(t(64 * 1024) for _ in range(5)), min(t(256 * 1024) for _ in range(5))
            self.assertLess(big / max(small, 0.02), 6, unit)
            self.assertLess(big, 1.0, unit)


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


class Failure(Base):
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
                self.parity.mkdir(parents=True, exist_ok=True)
                for f in self.parity.rglob("*"):
                    if f.is_file() and f.name != "record.on":
                        f.unlink()
                self.on()
                p = self.script("s.py", "import sys\nsys.stdout.write(%r)\n" % text)
                t0 = time.perf_counter()
                plain = self.direct(p)
                t_plain = time.perf_counter() - t0
                t0 = time.perf_counter()
                r = self.hooked(p)
                t_hook = time.perf_counter() - t0
                self.assertEqual((r.returncode, r.stdout, r.stderr), (plain.returncode, plain.stdout, plain.stderr))
                if size > 100 * 1024:
                    self.assertLessEqual(t_hook - t_plain, 0.3)
                self.assertEqual(self.records(), [])
                self.assertEqual(len(self.errors()), 1, self.errors())

    def test_slow_injection_ignored_outside_test_agent_dir(self):
        self.on()
        p = self.script("s.py", "print('ok')\n")
        env = {k: v for k, v in self.env.items() if k != "PI_FOREMAN_TEST_AGENT_DIR"}
        env.update(PI_FOREMAN_PARITY_TEST_SLEEP_MS="300", PI_FOREMAN_PARITY_TEST_FAULT="audit")
        self.assertEqual(self.hooked(p, env=env).stdout, "ok\n")
        self.assertEqual(self.errors(), [])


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


if __name__ == "__main__":
    unittest.main()
