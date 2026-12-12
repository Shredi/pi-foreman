import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import foreman_pressure as fp  # noqa: E402

LIMITS = {"maxLoadPerCore": 1.5, "minFreeMemMB": 1024, "minFreeDiskGB": 5, "sampleSeconds": 30}
OK_HOST = {"loadPerCore": 0.5, "load1PerCore": 0.5, "freeMemMB": 8000, "freeDiskGB": 100.0}
NOW = datetime(2026, 1, 1, 12, 0, 0, tzinfo=timezone.utc)


def host(**kw):
    # a load override moves both windows unless the 1-minute value is given too
    if "loadPerCore" in kw:
        kw.setdefault("load1PerCore", kw["loadPerCore"])
    return dict(OK_HOST, **kw)


class ClassifyTest(unittest.TestCase):
    def test_ok(self):
        rec = fp.classify(OK_HOST, LIMITS, NOW)
        self.assertEqual((rec["level"], rec["reasons"]), ("ok", []))
        self.assertEqual(rec["at"], "2026-01-01T12:00:00Z")
        self.assertEqual(rec["host"], OK_HOST)

    def test_high_each_limit(self):
        for key, val, token in (("loadPerCore", 2.0, "load"), ("freeMemMB", 800, "mem"), ("freeDiskGB", 4.0, "disk")):
            rec = fp.classify(host(**{key: val}), LIMITS, NOW)
            self.assertEqual((rec["level"], rec["reasons"]), ("high", [token]), key)

    def test_critical_each_limit(self):
        for key, val, token in (("loadPerCore", 3.0, "load"), ("freeMemMB", 511, "mem"), ("freeDiskGB", 2.4, "disk")):
            rec = fp.classify(host(**{key: val}), LIMITS, NOW)
            self.assertEqual((rec["level"], rec["reasons"]), ("critical", [token]), key)

    def test_boundaries(self):
        self.assertEqual(fp.classify(host(loadPerCore=1.5), LIMITS, NOW)["level"], "ok")
        self.assertEqual(fp.classify(host(freeMemMB=1024), LIMITS, NOW)["level"], "ok")
        self.assertEqual(fp.classify(host(freeMemMB=512), LIMITS, NOW)["level"], "high")

    def test_mixed_takes_worst(self):
        rec = fp.classify(host(loadPerCore=2.0, freeDiskGB=1.0), LIMITS, NOW)
        self.assertEqual((rec["level"], rec["reasons"]), ("critical", ["load", "disk"]))

    def test_load5_high_load1_low_is_ok(self):
        rec = fp.classify(host(loadPerCore=3.0, load1PerCore=0.5), LIMITS, NOW)
        self.assertEqual((rec["level"], rec["reasons"]), ("ok", []))

    def test_load_both_high(self):
        rec = fp.classify(host(loadPerCore=2.0, load1PerCore=1.6), LIMITS, NOW)
        self.assertEqual((rec["level"], rec["reasons"]), ("high", ["load"]))

    def test_load_both_double_is_critical(self):
        rec = fp.classify(host(loadPerCore=3.0, load1PerCore=3.0), LIMITS, NOW)
        self.assertEqual((rec["level"], rec["reasons"]), ("critical", ["load"]))

    def test_load5_double_load1_just_above_limit_is_high(self):
        rec = fp.classify(host(loadPerCore=3.0, load1PerCore=1.6), LIMITS, NOW)
        self.assertEqual((rec["level"], rec["reasons"]), ("high", ["load"]))

    def test_load1_unknown_takes_no_part(self):
        rec = fp.classify({"loadPerCore": 9.0, "freeMemMB": 8000, "freeDiskGB": 100.0}, LIMITS, NOW)
        self.assertEqual((rec["level"], rec["reasons"]), ("ok", []))
        rec = fp.classify(host(loadPerCore=9.0, load1PerCore=None), LIMITS, NOW)
        self.assertEqual((rec["level"], rec["reasons"]), ("ok", []))

    def test_none_fields_add_no_reason(self):
        rec = fp.classify({"loadPerCore": None, "freeMemMB": None, "freeDiskGB": None}, LIMITS, NOW)
        self.assertEqual((rec["level"], rec["reasons"]), ("ok", []))


class StateTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = os.path.join(self.tmp.name, "a", "b", "pressure.json")

    def test_atomic_write_leaves_no_tmp(self):
        rec = fp.classify(host(loadPerCore=2.0), LIMITS, NOW)
        fp.write_state(self.path, rec)
        fp.write_state(self.path, rec)
        self.assertEqual(os.listdir(os.path.dirname(self.path)), ["pressure.json"])
        self.assertEqual(json.load(open(self.path, encoding="utf-8")), rec)

    def test_failed_write_leaves_no_tmp(self):
        os.makedirs(os.path.dirname(self.path))
        with mock.patch("os.replace", side_effect=OSError("boom")):
            with self.assertRaises(OSError):
                fp.write_state(self.path, {"level": "ok"})
        self.assertEqual(os.listdir(os.path.dirname(self.path)), [])

    def test_read_fresh(self):
        rec = fp.classify(host(freeMemMB=800), LIMITS, NOW)
        fp.write_state(self.path, rec)
        got = fp.read_state(self.path, 30, NOW + timedelta(seconds=89))
        self.assertEqual(got, rec)

    def test_read_stale_is_ok(self):
        fp.write_state(self.path, fp.classify(host(freeMemMB=800), LIMITS, NOW))
        got = fp.read_state(self.path, 30, NOW + timedelta(seconds=91))
        self.assertEqual((got["level"], got["reasons"]), ("ok", ["stale"]))

    def test_read_missing_and_garbage(self):
        got = fp.read_state(self.path, 30, NOW)
        self.assertEqual((got["level"], got["reasons"]), ("ok", ["missing"]))
        os.makedirs(os.path.dirname(self.path))
        for text in ("not json", "[]", '{"level": "bogus", "at": "2026-01-01T12:00:00Z"}', '{"level": "high"}'):
            Path(self.path).write_text(text)
            got = fp.read_state(self.path, 30, NOW)
            self.assertEqual((got["level"], got["reasons"]), ("ok", ["missing"]), text)


class SampleTest(unittest.TestCase):
    def test_real_sample_never_raises_and_has_keys(self):
        got = fp.sample(tempfile.gettempdir())
        self.assertEqual(set(got), {"loadPerCore", "load1PerCore", "freeMemMB", "freeDiskGB"})

    def test_each_probe_none(self):
        with mock.patch.object(fp.os, "getloadavg", side_effect=OSError, create=True), \
                mock.patch.object(fp, "_mem_linux", side_effect=RuntimeError), \
                mock.patch.object(fp, "_mem_macos", side_effect=RuntimeError), \
                mock.patch.object(fp, "_mem_windows", side_effect=RuntimeError), \
                mock.patch.object(fp.shutil, "disk_usage", side_effect=OSError):
            self.assertEqual(fp.sample("/nonexistent"),
                             {"loadPerCore": None, "load1PerCore": None, "freeMemMB": None, "freeDiskGB": None})

    def test_load_attribute_error_and_zero_cpus(self):
        with mock.patch.object(fp.os, "getloadavg", side_effect=AttributeError, create=True):
            self.assertIsNone(fp._load_per_core())
        with mock.patch.object(fp.os, "cpu_count", return_value=None):
            self.assertIsNone(fp._load_per_core())

    def test_windows_shape(self):
        with mock.patch.object(fp.sys, "platform", "win32"), \
                mock.patch.object(fp, "_mem_windows", return_value=4096), \
                mock.patch.object(fp.shutil, "disk_usage", return_value=mock.Mock(free=20 * 1024 ** 3)):
            if hasattr(fp.os, "getloadavg"):
                mock.patch.object(fp.os, "getloadavg", side_effect=AttributeError).start()
                self.addCleanup(mock.patch.stopall)
            got = fp.sample("C:\\work")
        self.assertIsNone(got["loadPerCore"])
        self.assertEqual(got["freeMemMB"], 4096)
        self.assertEqual(got["freeDiskGB"], 20.0)

    def test_macos_vm_stat_parse(self):
        out = ("Mach Virtual Memory Statistics: (page size of 16384 bytes)\n"
               "Pages free:                               1000.\n"
               "Pages active:                             5000.\n"
               "Pages inactive:                           2000.\n"
               "Pages speculative:                        500.\n")
        with mock.patch.object(fp.subprocess, "run", return_value=mock.Mock(stdout=out)):
            self.assertEqual(fp._mem_macos(), 3500 * 16384 // (1024 * 1024))

    def test_linux_meminfo_parse(self):
        data = "MemTotal: 16000000 kB\nMemFree: 100 kB\nMemAvailable: 2097152 kB\n"
        with mock.patch("builtins.open", mock.mock_open(read_data=data)):
            self.assertEqual(fp._mem_linux(), 2048)


class CliTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.state = os.path.join(self.tmp.name, "state", "pressure.json")

    def run_cli(self, *args):
        return subprocess.run([sys.executable, "-E", "-s", str(ROOT / "scripts" / "foreman_pressure.py")] + list(args),
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              universal_newlines=True, timeout=60)

    def test_sample_with_fixture_then_read(self):
        fixture = os.path.join(self.tmp.name, "host.json")
        Path(fixture).write_text(json.dumps(host(freeDiskGB=1.0)))
        p = self.run_cli("sample", "--workspace", self.tmp.name, "--state", self.state,
                         "--limits", json.dumps(LIMITS), "--fixture", fixture)
        self.assertEqual(p.returncode, 0, p.stderr)
        rec = json.loads(p.stdout)
        self.assertEqual((rec["level"], rec["reasons"]), ("critical", ["disk"]))
        self.assertEqual(json.load(open(self.state, encoding="utf-8")), rec)
        p = self.run_cli("read", "--state", self.state, "--sample-seconds", "30")
        self.assertEqual(json.loads(p.stdout), rec)

    def test_sample_probes_real_host(self):
        p = self.run_cli("sample", "--workspace", self.tmp.name, "--state", self.state,
                         "--limits", json.dumps(LIMITS))
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn(json.loads(p.stdout)["level"], ("ok", "high", "critical"))

    def test_read_missing(self):
        p = self.run_cli("read", "--state", self.state, "--sample-seconds", "30")
        self.assertEqual(json.loads(p.stdout)["reasons"], ["missing"])

    def test_bad_limits(self):
        p = self.run_cli("sample", "--state", self.state, "--limits", "nope")
        self.assertEqual(p.returncode, 2)


class FiveMinuteGateTest(unittest.TestCase):
    def sample(self, loadavg, cores=4):
        with mock.patch.object(fp.os, "getloadavg", return_value=loadavg, create=True), \
                mock.patch.object(fp.os, "cpu_count", return_value=cores), \
                mock.patch.object(fp, "_free_mem_mb", return_value=8000), \
                mock.patch.object(fp.shutil, "disk_usage", return_value=mock.Mock(free=100 * 1024 ** 3)):
            return fp.sample(tempfile.gettempdir())

    def test_short_burst_stays_normal(self):
        got = self.sample((12.0, 2.0, 1.0))  # 1-min 3.0/core, 5-min 0.5/core
        self.assertEqual((got["loadPerCore"], got["load1PerCore"]), (0.5, 3.0))
        rec = fp.classify(got, LIMITS, NOW)
        self.assertEqual((rec["level"], rec["reasons"]), ("ok", []))
        self.assertEqual(rec["host"]["load1PerCore"], 3.0)

    def test_sustained_five_minute_load_fires(self):
        got = self.sample((8.0, 8.0, 8.0))  # 5-min 2.0/core, 1-min 2.0/core
        self.assertEqual((got["loadPerCore"], got["load1PerCore"]), (2.0, 2.0))
        rec = fp.classify(got, LIMITS, NOW)
        self.assertEqual((rec["level"], rec["reasons"]), ("high", ["load"]))

    def test_one_minute_value_never_decides(self):
        rec = fp.classify(host(load1PerCore=99.0), LIMITS, NOW)
        self.assertEqual(rec["level"], "ok")


class HysteresisTest(unittest.TestCase):
    """Entry lines stay at 2x / 0.5x; a critical reason is kept until the value passes the exit line (1.5x / 0.75x)."""

    def prev(self, **kw):
        h = host(**kw)
        return fp.classify(h, LIMITS, NOW)

    def test_severe_written(self):
        self.assertEqual(fp.classify(host(loadPerCore=3.0, freeDiskGB=1.0), LIMITS, NOW)["severe"], ["load", "disk"])
        self.assertEqual(fp.classify(host(loadPerCore=2.0), LIMITS, NOW)["severe"], [])
        self.assertEqual(fp.classify(OK_HOST, LIMITS, NOW)["severe"], [])

    def test_enter_at_entry_line_only(self):
        # 1.7x max (2.55) is below the 2x entry line (3.0): high without a previous critical record
        rec = fp.classify(host(loadPerCore=2.55), LIMITS, NOW, prev=None)
        self.assertEqual((rec["level"], rec["reasons"]), ("high", ["load"]))
        rec = fp.classify(host(loadPerCore=3.0), LIMITS, NOW, prev=None)
        self.assertEqual(rec["level"], "critical")

    def test_load_hold_and_leave(self):
        prev = self.prev(loadPerCore=3.2)
        held = fp.classify(host(loadPerCore=2.55), LIMITS, NOW, prev=prev)
        self.assertEqual((held["level"], held["reasons"], held["severe"]), ("critical", ["load"], ["load"]))
        left = fp.classify(host(loadPerCore=2.1), LIMITS, NOW, prev=prev)  # 1.4x
        self.assertEqual((left["level"], left["severe"]), ("high", []))

    def test_load_hold_needs_both_windows(self):
        prev = self.prev(loadPerCore=3.2)
        rec = fp.classify(host(loadPerCore=2.55, load1PerCore=2.0), LIMITS, NOW, prev=prev)
        self.assertEqual(rec["level"], "high")

    def test_mem_hold_and_leave(self):
        prev = self.prev(freeMemMB=400)
        self.assertEqual(fp.classify(host(freeMemMB=700), LIMITS, NOW, prev=prev)["level"], "critical")  # < 768
        self.assertEqual(fp.classify(host(freeMemMB=800), LIMITS, NOW, prev=prev)["level"], "high")

    def test_disk_hold_and_leave(self):
        prev = self.prev(freeDiskGB=2.0)
        self.assertEqual(fp.classify(host(freeDiskGB=3.5), LIMITS, NOW, prev=prev)["level"], "critical")  # < 3.75
        self.assertEqual(fp.classify(host(freeDiskGB=4.0), LIMITS, NOW, prev=prev)["level"], "high")

    def test_hold_only_for_a_reason_that_was_severe(self):
        prev = self.prev(loadPerCore=3.2)  # load severe, disk not
        rec = fp.classify(host(loadPerCore=2.55, freeDiskGB=3.5), LIMITS, NOW, prev=prev)
        self.assertEqual((rec["reasons"], rec["severe"]), (["load", "disk"], ["load"]))

    def test_no_hold_when_prev_was_only_high(self):
        prev = self.prev(loadPerCore=2.0)
        self.assertEqual(fp.classify(host(loadPerCore=2.55), LIMITS, NOW, prev=prev)["level"], "high")

    def test_no_hold_without_severe_field(self):
        prev = dict(self.prev(loadPerCore=3.2))
        del prev["severe"]
        self.assertEqual(fp.classify(host(loadPerCore=2.55), LIMITS, NOW, prev=prev)["level"], "high")

    def test_no_hold_when_prev_not_critical(self):
        prev = dict(self.prev(loadPerCore=3.2), level="ok", reasons=["stale"])
        self.assertEqual(fp.classify(host(loadPerCore=2.55), LIMITS, NOW, prev=prev)["level"], "high")


class SampleHoldCliTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.state = os.path.join(self.tmp.name, "pressure.json")

    def sample(self, load, *extra):
        fixture = os.path.join(self.tmp.name, "host.json")
        Path(fixture).write_text(json.dumps(host(loadPerCore=load)))
        out = io.StringIO()
        argv = ["sample", "--state", self.state, "--limits", json.dumps(LIMITS), "--fixture", fixture, *extra]
        with mock.patch("sys.stdout", out):
            self.assertEqual(fp.main(argv), 0)
        return json.loads(out.getvalue())

    def test_second_sample_holds_critical(self):
        self.assertEqual(self.sample(3.2)["level"], "critical")
        self.assertEqual(self.sample(2.55)["level"], "critical")
        self.assertEqual(self.sample(2.1)["level"], "high")
        self.assertEqual(self.sample(2.55)["level"], "high")

    def test_stale_previous_record_holds_nothing(self):
        self.sample(3.2)
        with open(self.state, encoding="utf-8") as f:
            old = json.load(f)
        old["at"] = (datetime.now(timezone.utc) - timedelta(seconds=200)).strftime("%Y-%m-%dT%H:%M:%SZ")
        Path(self.state).write_text(json.dumps(old))
        self.assertEqual(self.sample(2.55, "--sample-seconds", "30")["level"], "high")
        # a longer configured interval keeps the same record fresh
        Path(self.state).write_text(json.dumps(old))
        self.assertEqual(self.sample(2.55, "--sample-seconds", "100")["level"], "critical")


if __name__ == "__main__":
    unittest.main()
