#!/usr/bin/env python3
"""Host pressure sampler: load per core, free memory, free workspace disk, swap and RAM. Stdlib only, Python 3.13+.

sample() never raises: a probe that fails yields None. classify() turns a sample and the
resources limits into {level, reasons, severe, at, host}; the load reason needs both the 5-minute and the 1-minute
load per core over the limit (a load that has already dropped does not gate); write_state()/read_state() keep it in
<agentDir>/pi-foreman/state/pressure.json.
"""
import argparse
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
from datetime import datetime, timedelta, timezone

MIB = 1024 ** 2
# Gate lines shared with extensions/core-adapter/swaplines.ts (checked in test_pressure.py).
SWAP_RED = 0.5
SWAP_HOLD = 0.4
SWAP_ENTER_FREE = 0.125
SWAP_EXIT_FREE = 0.1875


def _load_per_core(window=1):
    """Load average per core; `window` indexes os.getloadavg(): 0 = 1 minute, 1 = 5 minutes. The gate needs both."""
    try:
        cores = os.cpu_count() or 0
        if cores < 1:
            return None
        return os.getloadavg()[window] / cores
    except (AttributeError, OSError):
        return None


def _mem_linux():
    with open("/proc/meminfo", "r", encoding="ascii", errors="replace") as fh:
        for line in fh:
            if line.startswith("MemAvailable:"):
                return int(line.split()[1]) // 1024  # kB -> MB
    return None


def _mem_macos():
    result = subprocess.run(["vm_stat"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            stdin=subprocess.DEVNULL, timeout=5, universal_newlines=True)
    if result.returncode != 0:
        return None
    out = result.stdout
    free = re.search(r"^Pages free:[ \t]+(\d+)", out, re.M)
    if not free:
        return None
    size = re.search(r"page size of (\d+) bytes", out)
    page = int(size.group(1)) if size else 4096
    pages = int(free.group(1))
    for name in ("Pages inactive", "Pages speculative"):
        m = re.search(r"^%s:[ \t]+(\d+)" % name, out, re.M)
        if m:
            pages += int(m.group(1))
    return pages * page // MIB


def _windows_memory_status():
    import ctypes

    class Status(ctypes.Structure):
        _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]

    st = Status()
    st.dwLength = ctypes.sizeof(Status)
    if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(st)):
        return None
    return st


def _mem_windows():
    st = _windows_memory_status()
    return st.ullAvailPhys // MIB if st else None


def _swap_linux():
    with open("/proc/meminfo", "r", encoding="ascii", errors="replace") as fh:
        values = {key: int(kb) for key, kb in re.findall(r"^(MemTotal|SwapTotal|SwapFree):[ \t]+([0-9]+) kB$", fh.read(), re.M)}
    total, free, ram = (values.get(k) for k in ("SwapTotal", "SwapFree", "MemTotal"))
    return (total - free) // 1024 if total is not None and free is not None and total >= free else None, ram // 1024 if ram else None


def _swap_macos():
    result = subprocess.run(["/usr/sbin/sysctl", "-n", "hw.memsize", "vm.swapusage"], stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL, timeout=5,
                            universal_newlines=True, env=dict(os.environ, LC_ALL="C"))
    if result.returncode != 0:
        return None, None
    ram = re.match(r"^([0-9]+)[ \t]*\n", result.stdout)
    used = re.search(r"\bused[ \t]*=[ \t]*([0-9]+)(?:[.,]([0-9]+))?([BKMGT])\b", result.stdout)
    swap = None
    if used:
        whole, decimals, unit = used.groups()
        decimals = decimals or ""
        swap = int(whole + decimals) * 1024 ** "BKMGT".index(unit) // (10 ** len(decimals) * MIB)
    return swap, int(ram.group(1)) // MIB if ram else None


def _swap_windows():
    import ctypes
    from ctypes import wintypes

    class SystemInfo(ctypes.Structure):
        _fields_ = [("dwOemId", wintypes.DWORD), ("dwPageSize", wintypes.DWORD),
                    ("lpMinimumApplicationAddress", wintypes.LPVOID), ("lpMaximumApplicationAddress", wintypes.LPVOID),
                    ("dwActiveProcessorMask", ctypes.c_size_t), ("dwNumberOfProcessors", wintypes.DWORD),
                    ("dwProcessorType", wintypes.DWORD), ("dwAllocationGranularity", wintypes.DWORD),
                    ("wProcessorLevel", wintypes.WORD), ("wProcessorRevision", wintypes.WORD)]

    class PageFileInfo(ctypes.Structure):
        _fields_ = [("cb", wintypes.DWORD), ("Reserved", wintypes.DWORD), ("TotalSize", ctypes.c_size_t),
                    ("TotalInUse", ctypes.c_size_t), ("PeakUsage", ctypes.c_size_t)]

    callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.LPVOID, ctypes.POINTER(PageFileInfo), wintypes.LPCWSTR)
    pages = 0

    @callback_type
    def collect(_context, info, _filename):
        nonlocal pages
        pages += info.contents.TotalInUse
        return True

    info = SystemInfo()
    ctypes.windll.kernel32.GetSystemInfo(ctypes.byref(info))
    enum = ctypes.windll.psapi.EnumPageFilesW
    enum.argtypes = [callback_type, wintypes.LPVOID]
    enum.restype = wintypes.BOOL
    if not enum(collect, None) or not info.dwPageSize:
        return None
    return pages * info.dwPageSize // MIB


def _swap_and_total_mb():
    try:
        if sys.platform.startswith("linux"):
            return _swap_linux()
        if sys.platform == "darwin":
            return _swap_macos()
        if sys.platform == "win32":
            try:
                st = _windows_memory_status()
                ram = st.ullTotalPhys // MIB if st else None
            except Exception:
                ram = None
            try:
                swap = _swap_windows()
            except Exception:
                swap = None
            return swap, ram
    except Exception:
        pass
    return None, None


def _free_mem_mb():
    try:
        if sys.platform.startswith("linux"):
            return _mem_linux()
        if sys.platform == "darwin":
            return _mem_macos()
        if sys.platform == "win32":
            return _mem_windows()
    except Exception:
        pass
    return None


def _free_disk_gb(workspace):
    try:
        return shutil.disk_usage(workspace).free / float(1024 ** 3)
    except Exception:
        return None


def sample(workspace):
    """Probe the host. Each field is None when its probe is unavailable; never raises."""
    host = {"loadPerCore": _load_per_core(1), "load1PerCore": _load_per_core(0), "freeMemMB": _free_mem_mb(),
            "freeDiskGB": _free_disk_gb(workspace)}
    host["swapUsedMB"], host["totalMemMB"] = _swap_and_total_mb()
    return host


def _iso(now):
    return now.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def classify(host, limits, now=None, prev=None):
    """{level, reasons, severe, at, host} from a sample and the resources limits.

    `severe` lists the reasons that are critical. `prev` is the previous fresh record: a reason that was severe in it stays severe
    until its value passes the exit line (load 1.5x the limit, free memory and disk 0.75x), so a short dip does not end critical.
    """
    now = now or datetime.now(timezone.utc)
    reasons, severe_tokens, level = [], [], "ok"
    held = set(prev.get("severe") or []) if isinstance(prev, dict) and prev.get("level") == "critical" else set()

    def hit(token, crossed, severe, holds):
        nonlocal level
        if not crossed:
            return
        reasons.append(token)
        if severe or (token in held and holds):
            severe_tokens.append(token)
            level = "critical"
        elif level == "ok":
            level = "high"

    load, load1 = host.get("loadPerCore"), host.get("load1PerCore")
    mem, disk = host.get("freeMemMB"), host.get("freeDiskGB")
    max_load, min_mem, min_disk = (limits.get(k) for k in ("maxLoadPerCore", "minFreeMemMB", "minFreeDiskGB"))
    if load is not None and load1 is not None and max_load is not None:
        hit("load", load > max_load and load1 > max_load, load >= 2 * max_load and load1 >= 2 * max_load,
            load >= 1.5 * max_load and load1 >= 1.5 * max_load)
    if mem is not None and min_mem is not None:
        hit("mem", mem < min_mem, mem < min_mem / 2.0, mem < min_mem * 0.75)
    if disk is not None and min_disk is not None:
        hit("disk", disk < min_disk, disk < min_disk / 2.0, disk < min_disk * 0.75)
    swap, ram = host.get("swapUsedMB"), host.get("totalMemMB")
    if all(isinstance(v, (int, float)) for v in (swap, ram, mem)) and ram > 0:
        enter = swap >= SWAP_RED * ram and mem < SWAP_ENTER_FREE * ram
        hold = "swap" in held and swap >= SWAP_HOLD * ram and mem < SWAP_EXIT_FREE * ram
        if enter or hold:
            hit("swap", True, True, True)
    return {"level": level, "reasons": reasons, "severe": severe_tokens, "at": _iso(now), "host": host}


def write_state(path, rec):
    """Atomic write: temp file in the same directory, then os.replace."""
    d = os.path.dirname(os.path.abspath(path))
    os.makedirs(d, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=os.path.basename(path) + ".", suffix=".tmp", dir=d)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(rec, fh)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def read_state(path, sample_seconds, now=None):
    """The stored record; ok/missing when unreadable, ok/stale when older than 3x sample_seconds."""
    now = now or datetime.now(timezone.utc)
    try:
        with open(path, "r", encoding="utf-8") as fh:
            rec = json.load(fh)
        at = datetime.strptime(rec["at"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        if rec["level"] not in ("ok", "high", "critical"):
            raise ValueError("level")
    except Exception:
        return {"level": "ok", "reasons": ["missing"], "at": _iso(now), "host": {}}
    if now - at > timedelta(seconds=3 * sample_seconds):
        return dict(rec, level="ok", reasons=["stale"])
    return rec


def main(argv=None):
    p = argparse.ArgumentParser(prog="foreman_pressure")
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("sample")
    s.add_argument("--workspace", default=".")
    s.add_argument("--state", required=True)
    s.add_argument("--limits", required=True)
    s.add_argument("--fixture")
    s.add_argument("--sample-seconds", type=int, default=30)
    r = sub.add_parser("read")
    r.add_argument("--state", required=True)
    r.add_argument("--sample-seconds", type=int, default=30)
    args = p.parse_args(argv)
    if args.cmd == "sample":
        try:
            limits = json.loads(args.limits)
            if not isinstance(limits, dict):
                raise ValueError("limits")
            if args.fixture:
                with open(args.fixture, "r", encoding="utf-8") as fh:
                    host = json.load(fh)
            else:
                host = sample(args.workspace)
        except (ValueError, OSError) as exc:
            print("foreman_pressure: %s" % exc, file=sys.stderr)
            return 2
        rec = classify(host, limits, prev=read_state(args.state, args.sample_seconds))
        if sys.platform != "win32":
            # A stop kills the sampler: unwind through write_state so its temp file is unlinked.
            # Not on Windows: Node's kill terminates the process outright, so a handler is useless there.
            signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
        write_state(args.state, rec)
    else:
        rec = read_state(args.state, args.sample_seconds)
    print(json.dumps(rec))
    return 0


if __name__ == "__main__":
    sys.exit(main())
