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

FIXTURES = ROOT / "tests" / "fixtures" / "pressure"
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


class SwapLevelTest(unittest.TestCase):
    def test_enter_hold_exit_and_unknown(self):
        def take(swap, free, ram=32000, prev=None):
            record = fp.classify(host(swapUsedMB=swap, totalMemMB=ram, freeMemMB=free), LIMITS, NOW, prev)
            return record

        critical = take(16000, 3999)
        self.assertEqual((critical["level"], critical["reasons"], critical["severe"]), ("critical", ["swap"], ["swap"]))
        for swap, free, ram, prev in (
                (8000, 3999, 32000, None), (15999, 3999, 32000, None), (16000, 4000, 32000, None),
                (32000, 6400, 32000, None), (32000, 6400, 32000, critical),
                (12799, 5999, 32000, critical), (12800, 6000, 32000, critical),
                (None, 3999, 32000, critical), (16000, None, 32000, critical), (16000, 3999, None, critical)):
            with self.subTest(swap=swap, free=free, ram=ram, prev=bool(prev)):
                rec = take(swap, free, ram, prev)
                self.assertEqual((rec["level"], rec["reasons"], rec["severe"]), ("ok", [], []))
        self.assertEqual(take(12800, 5999, prev=critical)["severe"], ["swap"])
        self.assertEqual(take(12800, 5999, prev=dict(critical, level="ok", reasons=["stale"]))["level"], "ok")

    def test_swap_classifier_constants_match_typescript(self):
        source = (ROOT / "extensions/core-adapter/swaplines.ts").read_text(encoding="utf-8")
        for key in ("SWAP_RED", "SWAP_HOLD", "SWAP_ENTER_FREE", "SWAP_EXIT_FREE"):
            expected = float(source.split(f"const {key} = ", 1)[1].split(";", 1)[0])
            self.assertEqual(getattr(fp, key), expected)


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
        self.assertEqual(list(got), ["loadPerCore", "load1PerCore", "freeMemMB", "freeDiskGB", "swapUsedMB", "totalMemMB"])

    def test_each_probe_none(self):
        with mock.patch.object(fp.os, "getloadavg", side_effect=OSError, create=True), \
                mock.patch.object(fp, "_mem_linux", side_effect=RuntimeError), \
                mock.patch.object(fp, "_mem_macos", side_effect=RuntimeError), \
                mock.patch.object(fp, "_mem_windows", side_effect=RuntimeError), \
                mock.patch.object(fp, "_swap_and_total_mb", return_value=(None, None)), \
                mock.patch.object(fp.shutil, "disk_usage", side_effect=OSError):
            self.assertEqual(fp.sample("/nonexistent"),
                             {"loadPerCore": None, "load1PerCore": None, "freeMemMB": None, "freeDiskGB": None,
                              "swapUsedMB": None, "totalMemMB": None})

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
        with mock.patch.object(fp.subprocess, "run", return_value=mock.Mock(stdout=out, returncode=0)):
            self.assertEqual(fp._mem_macos(), 3500 * 16384 // (1024 * 1024))

    def test_linux_meminfo_parse(self):
        data = "MemTotal: 16000000 kB\nMemFree: 100 kB\nMemAvailable: 2097152 kB\n"
        with mock.patch("builtins.open", mock.mock_open(read_data=data)):
            self.assertEqual(fp._mem_linux(), 2048)


class SwapProbeTest(unittest.TestCase):
    def test_macos_sysctl_decimal_marks_and_failed_swap(self):
        lines = (FIXTURES / "mac-sysctl.txt").read_text(encoding="utf-8").splitlines()
        for sysctl, code, swap, total in ((lines[:2], 0, 9052, 32768), (lines[2:], 0, 9052, 32768),
                                          ([lines[0], "bad swap"], 0, None, 32768), (lines[:2], 1, None, None)):
            with self.subTest(sysctl=sysctl, code=code), mock.patch.object(fp.sys, "platform", "darwin"), \
                    mock.patch.object(fp.subprocess, "run", side_effect=[mock.Mock(stdout="Pages free: 256.\n", returncode=0),
                                                mock.Mock(stdout="\n".join(sysctl), returncode=code)]) as run:
                got = fp.sample(tempfile.gettempdir())
                self.assertEqual((got["swapUsedMB"], got["totalMemMB"], got["freeMemMB"]), (swap, total, 1))
                self.assertEqual([call.args[0] for call in run.call_args_list], [
                    ["vm_stat"], ["/usr/sbin/sysctl", "-n", "hw.memsize", "vm.swapusage"]])
                self.assertEqual(run.call_args.kwargs["env"], dict(os.environ, LC_ALL="C"))
                self.assertEqual(run.call_args.kwargs["timeout"], 5)

    def test_failed_macos_vm_stat_is_unknown_but_valid_zero_is_critical(self):
        for code, text, free, reasons in ((1, "Pages free: 0.\n", None, []), (0, "", None, []),
                                          (0, "Pages inactive: 100.\n", None, []), (0, "Pages free: 0.\n", 0, ["mem"])):
            with self.subTest(code=code, text=text), mock.patch.object(fp.sys, "platform", "darwin"), \
                    mock.patch.object(fp.subprocess, "run", side_effect=[mock.Mock(stdout=text, returncode=code), OSError()]):
                got = fp.sample(tempfile.gettempdir())
                self.assertEqual((got["freeMemMB"], got["swapUsedMB"], got["totalMemMB"]), (free, None, None))
                self.assertEqual(fp.classify(got, {"minFreeMemMB": 1024}, NOW)["severe"], reasons)

    def test_linux_no_swap_used_swap_and_bad_swap_are_independent(self):
        data = (FIXTURES / "linux-meminfo.txt").read_text(encoding="utf-8")
        for src, swap in ((data, 0), (data.replace("SwapTotal:             0", "SwapTotal:          3000")
                                             .replace("SwapFree:              0", "SwapFree:            952"), 2),
                          (data.replace("SwapFree:", "Missing:"), None)):
            with self.subTest(src=src), mock.patch.object(fp.sys, "platform", "linux"), \
                    mock.patch("builtins.open", mock.mock_open(read_data=src)):
                got = fp.sample(tempfile.gettempdir())
                self.assertEqual((got["swapUsedMB"], got["totalMemMB"], got["freeMemMB"]), (swap, 48274, 47348))

    def test_windows_pagefile_sums_in_use_not_capacity_and_fails_alone(self):
        # Exercise the callback and status structs on every test host, using the captured Win32 values.
        import ctypes
        import re

        cim, total, raw = (FIXTURES / "win-pagefile.txt").read_text(encoding="utf-8").splitlines()
        _, size, used, peak, page, total_raw, free = map(int, re.findall(r"\d+", raw))
        self.assertEqual(int(total), total_raw)
        kernel = mock.Mock()
        def status(ptr):
            ptr._obj.ullTotalPhys = total_raw
            ptr._obj.ullAvailPhys = free
            return 1
        kernel.GlobalMemoryStatusEx.side_effect = status
        def system(ptr):
            ptr._obj.dwPageSize = page
        kernel.GetSystemInfo.side_effect = system
        psapi = mock.Mock()
        for success, rows, expected in ((True, [(size, used, peak)], int(cim)), (True, [], 0), (False, [], None)):
            def enum(callback, context, rows=rows, success=success):
                info_type = callback.argtypes[1]._type_
                for row in rows:
                    callback(context, ctypes.pointer(info_type(ctypes.sizeof(info_type), 0, *row)), None)
                return success
            psapi.EnumPageFilesW.side_effect = enum
            with self.subTest(success=success, rows=rows), mock.patch.object(fp.sys, "platform", "win32"), \
                    mock.patch.object(ctypes, "windll", mock.Mock(kernel32=kernel, psapi=psapi), create=True), \
                    mock.patch.object(ctypes, "WINFUNCTYPE", getattr(ctypes, "WINFUNCTYPE", ctypes.CFUNCTYPE), create=True):
                got = fp.sample(tempfile.gettempdir())
                self.assertEqual((got["swapUsedMB"], got["totalMemMB"], got["freeMemMB"]), (expected, total_raw // 2**20, free // 2**20))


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
                mock.patch.object(fp, "_swap_and_total_mb", return_value=(0, 32000)), \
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
