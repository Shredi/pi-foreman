"""The radar's disposable usage store, incremental reads, and per-load pane listing."""
import contextlib
import datetime
import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPTS = Path(__file__).resolve().parent.parent / "scripts"
sys.path.insert(0, str(SCRIPTS))
import foreman_config as fc  # noqa: E402
import foreman_radar as fr  # noqa: E402

NOW = 1_800_000_000.0


def row(i=1, launch="run", padding=0):
    return (json.dumps({"testUsageRow": True, "input": i, "launchId": launch, "cost": {"total": i / 10},
                        "cacheRead": 2, "cacheWrite": 3, "output": 1, "padding": "x" * padding}) + "\n").encode("utf-8")


def signed(payload):
    return hashlib.sha256(payload).hexdigest().encode("ascii") + b"\n" + payload + b"\n"


class UsageStoreTests(unittest.TestCase):
    def setUp(self):
        self.adir = Path(self.enterContext(tempfile.TemporaryDirectory())) / "agent"
        self.state = self.adir / "pi-foreman" / "state"
        self.store = self.state / "radar-usage-v1.json"
        (self.state / "usage").mkdir(parents=True)
        (self.state / "live").mkdir()

    def path(self, sid="a"):
        return self.state / "usage" / (sid + ".jsonl")

    def presence(self, sid, state="working", ago=0, **extra):
        stamp = datetime.datetime.fromtimestamp(NOW - ago, datetime.timezone.utc).isoformat()
        p = self.state / "live" / (sid + ".json")
        p.write_text(json.dumps({"sessionId": sid, "intercomId": "fm-" + sid, "state": state,
                                 "heartbeatAt": stamp, "lastEventAt": stamp, **extra}), "utf-8")
        return p

    def seed(self, sid="a", large=True):
        self.presence(sid)
        # Different run keys and non-exact sums also exercise JSON order and float round trips.
        first = row(1, "second", 2048) + row(2, "first", 2048)
        self.path(sid).write_bytes(first * (80 if large else 1))

    def append(self, data, sid="a"):
        with self.path(sid).open("ab") as f:
            f.write(data)

    def main(self, *args, out=None):
        out = io.StringIO() if out is None else out
        with contextlib.redirect_stdout(out), mock.patch.object(fr.time, "time", return_value=NOW), \
                mock.patch.object(fr.shutil, "get_terminal_size", return_value=os.terminal_size((100, 25))):
            self.assertEqual(fr.main(["--agent-dir", str(self.adir), *args]), 0)
        return out.getvalue()

    def count_rows(self):
        loads = json.loads
        hits = []

        def counted(text, *args, **kwargs):
            if isinstance(text, str) and text.startswith('{"testUsageRow":'):
                hits.append(1)
            return loads(text, *args, **kwargs)

        return mock.patch.object(fr.json, "loads", counted), hits

    def assert_full(self, actual, sid="a"):
        expected = fr.UsageCache().read(self.path(sid))

        def totals(entry):
            return json.dumps((entry["tot"], entry["runs"])) if entry is not None else None

        self.assertEqual(totals(actual), totals(expected))

    def persisted(self):
        self.seed()
        self.main("--json")
        self.assertTrue(self.store.is_file())

    def test_json_cost_reads_only_unsaved_lines(self):
        self.seed()
        count, hits = self.count_rows()
        with count:
            self.main("--json")
            self.assertEqual(len(hits), 160)
            hits.clear()
            self.main("--json")
            self.assertEqual(len(hits), 0)
            self.append(row(42))
            self.main("--json")
            self.assertEqual(len(hits), 1)
            hits.clear()
            self.main("--json")
            self.assertEqual(len(hits), 1)

    def test_once_cost_reads_only_unsaved_lines(self):
        self.seed()
        count, hits = self.count_rows()
        with count:
            self.main("--once")
            self.assertEqual(len(hits), 160)
            hits.clear()
            self.main("--once")
            self.assertEqual(len(hits), 0)
            self.append(row(42))
            self.main("--once")
            self.assertEqual(len(hits), 1)
            hits.clear()
            self.main("--once")
            self.assertEqual(len(hits), 1)

    def test_follow_starts_warm(self):
        self.seed()
        self.main("--json")
        count, hits = self.count_rows()
        with count:
            self.main("--follow", "--max-ticks", "1")
        self.assertEqual(len(hits), 0)

    def test_loop_starts_warm_and_uses_same_cache_next_draw(self):
        self.seed()
        self.main("--json")
        out = io.StringIO()
        out.isatty = lambda: True
        count, hits = self.count_rows()

        def keys():
            self.append(row(42))
            yield "r"
            yield "r"
            yield "q"

        with count, mock.patch.object(fr, "read_key", side_effect=keys()), \
                mock.patch.object(fr.sys.stdin, "isatty", return_value=False):
            self.main(out=out)
        self.assertEqual(out.getvalue().count("\x1b[2J"), 3)
        self.assertEqual(len(hits), 1)

    def test_json_output_matches_full_read(self):
        self.check_output("--json")

    def test_once_output_matches_full_read(self):
        self.check_output("--once")

    def check_output(self, mode):
        self.seed()
        with mock.patch.object(fc, "write_text_atomic", side_effect=PermissionError):
            full = self.main(mode)
        self.assertFalse(self.store.exists())
        self.assertEqual(self.main(mode), full)
        self.assertTrue(self.store.is_file())
        self.assertEqual(self.main(mode), full)
        self.append(row(42))
        from_delta = self.main(mode)
        self.store.unlink()
        self.assertEqual(self.main(mode), from_delta)

    def test_append(self):
        self.persisted()
        self.append(row(42))
        self.assert_full(fr.UsageCache(store=self.store).read(self.path()))

    def test_partial_last_line(self):
        self.persisted()
        previous = fr.UsageCache().read(self.path())["tot"]
        line = row(42, "new")
        self.append(line[:-1])
        cache = fr.UsageCache(store=self.store)
        partial = cache.read(self.path())
        self.assertEqual(partial["tot"], previous)
        self.assert_full(partial)
        self.append(line[-1:])
        complete = cache.read(self.path())
        self.assertIn("new", complete["runs"])
        self.assert_full(complete)

    def test_truncate(self):
        self.persisted()
        self.path().write_bytes(row(42))
        self.assert_full(fr.UsageCache(store=self.store).read(self.path()))

    def test_truncate_and_regrow_past_offset(self):
        self.seed()
        cache = fr.UsageCache()
        old = cache.read(self.path())
        self.path().write_bytes(row(42, "new", 2048) * 170)
        self.assertGreater(self.path().stat().st_size, old["offset"])
        self.assertEqual(self.path().stat().st_ino, old["ino"])
        self.assert_full(cache.read(self.path()))
        self.seed()
        self.main("--json")
        self.path().write_bytes(row(42, "new", 2048) * 170)
        self.assert_full(fr.UsageCache(store=self.store).read(self.path()))

    def test_replace(self):
        self.persisted()
        replacement = self.state / "replacement"
        # Change the prefix, keeping the old offset's tail intact so only the inode invalidates it.
        original = self.path().read_bytes()
        replacement.write_bytes(original.replace(b'"input": 1,', b'"input": 9,', 1) + row(42, "new"))
        os.replace(replacement, self.path())
        self.assert_full(fr.UsageCache(store=self.store).read(self.path()))

    def test_deleted_usage_file(self):
        self.persisted()
        self.seed("b")
        self.path().unlink()
        cache = fr.UsageCache(store=self.store)
        self.assert_full(cache.read(self.path()))
        fr.load(self.adir, cache)
        payload = json.loads(self.store.read_bytes().splitlines()[1])
        self.assertEqual(set(payload), {"b.jsonl"})

    def test_corrupt_json(self):
        self.check_corrupt_store(signed(b"{invalid JSON"))

    def test_wrong_checksum(self):
        self.persisted()
        self.check_corrupt_store(b"0" * 64 + b"\n" + self.store.read_bytes().splitlines()[1] + b"\n", seed=False)

    def test_wrong_shape(self):
        self.persisted()
        payload = json.loads(self.store.read_bytes().splitlines()[1])
        payload["a.jsonl"]["runs"]["second"] = [999]
        self.check_corrupt_store(signed(json.dumps(payload).encode("utf-8")), seed=False)

    def test_invalid_utf8_store(self):
        self.check_corrupt_store(signed(b'{"a.jsonl":"\xff"}'))

    def check_corrupt_store(self, contents, seed=True):
        if seed:
            self.persisted()
        self.store.write_bytes(contents)
        count, hits = self.count_rows()
        with count:
            cache = fr.UsageCache(store=self.store)
            self.assertEqual(len(hits), 0)
            fr.load(self.adir, cache)
        self.assertEqual(len(hits), 160)
        self.assertNotEqual(self.store.read_bytes(), contents)
        self.assert_full(fr.UsageCache(store=self.store).read(self.path()))

    def test_unwritable_store_path_is_a_directory(self):
        self.seed()
        self.store.mkdir()
        cache = fr.UsageCache(store=self.store)
        self.assert_full(fr.load(self.adir, cache)["usage"]["a"])
        self.assertTrue(self.store.is_dir())

    def test_unwritable_store_permission_error_preserves_old_store(self):
        self.persisted()
        saved = self.store.read_bytes()
        self.append(row(42, "new", 2048) * 160)
        cache = fr.UsageCache(store=self.store)
        with mock.patch.object(fc, "write_text_atomic", side_effect=PermissionError) as write:
            self.assert_full(fr.load(self.adir, cache)["usage"]["a"])
        write.assert_called_once()
        self.assertEqual(self.store.read_bytes(), saved)
        self.assert_full(fr.UsageCache(store=self.store).read(self.path()))

    def test_unchanged_usage_file_is_not_opened(self):
        self.seed(large=False)
        cache = fr.UsageCache()
        cache.read(self.path())
        with mock.patch("builtins.open", wraps=open) as read:
            unchanged = cache.read(self.path())
        read.assert_not_called()
        self.assert_full(unchanged)

    def test_stat_is_from_open_handle(self):
        self.persisted()
        cache = fr.UsageCache(store=self.store)
        self.append(row())
        replacement = self.state / "replacement"
        replacement.write_bytes(row(42, "new", 2048) * 170)
        real_open = open

        def replace_and_open(path, mode):
            os.replace(replacement, path)
            return real_open(path, mode)

        with mock.patch("builtins.open", side_effect=replace_and_open):
            actual = cache.read(self.path())
        info = self.path().stat()
        self.assertEqual((actual["ino"], actual["size"], actual["mtime"]), (info.st_ino, info.st_size, info.st_mtime_ns))
        self.assert_full(actual)

    def test_bytes_appended_after_fstat_are_read_next_time(self):
        self.seed(large=False)
        cache = fr.UsageCache()
        before = cache.read(self.path())["tot"][0]
        added = row(42, "new")
        self.append(added)
        size = self.path().stat().st_size
        fstat = os.fstat

        def append_after_stat(fd):
            info = fstat(fd)
            self.append(added)
            return info

        with mock.patch.object(fr.os, "fstat", side_effect=append_after_stat):
            actual = cache.read(self.path())
        self.assertEqual(actual["size"], size)
        self.assertEqual(actual["tot"][0], before + 47)
        self.assertEqual(self.path().stat().st_size, size + len(added))
        self.assert_full(cache.read(self.path()))

    def test_short_read_does_not_hide_unread_bytes(self):
        self.check_failed_read(short=True)

    def test_failed_read_does_not_hide_unread_bytes(self):
        self.check_failed_read(short=False)

    def check_failed_read(self, short):
        self.seed(large=False)
        cache = fr.UsageCache()
        before = cache.read(self.path())["tot"][:]
        line = row(42, "new", 2048)
        self.append(line * 2)
        with self.path().open("rb") as stream:
            reader = mock.MagicMock(wraps=stream)
            reader.__enter__.return_value = reader

            def fail(n):
                if n == len(line) * 2:
                    if short:
                        return stream.read(len(line))
                    raise OSError("read failed")
                return stream.read(n)

            reader.read.side_effect = fail
            with mock.patch("builtins.open", return_value=reader):
                actual = cache.read(self.path())
        self.assertEqual(actual["tot"], before)
        self.assert_full(cache.read(self.path()))

    def test_small_installation_does_not_write(self):
        self.seed(large=False)
        with mock.patch.object(fc, "write_text_atomic", wraps=fc.write_text_atomic) as write:
            self.main("--json")
        write.assert_not_called()
        self.assertFalse(self.store.exists())

    def test_load_without_cache_does_not_write(self):
        self.seed()
        self.assert_full(fr.load(self.adir)["usage"]["a"])
        self.assertFalse(self.store.exists())

    def test_warm_call_without_news_does_not_rewrite(self):
        self.persisted()
        old = self.store.stat()
        with mock.patch.object(fc, "write_text_atomic", wraps=fc.write_text_atomic) as write:
            self.main("--json")
        write.assert_not_called()
        new = self.store.stat()
        self.assertEqual((new.st_ino, new.st_mtime_ns), (old.st_ino, old.st_mtime_ns))

    def test_only_keeps_unvisited_entries_but_full_save_drops_them(self):
        self.persisted()
        self.seed("b")
        self.main("--json")
        (self.state / "live" / "b.json").unlink()
        burst = row(42, "new", 2048) * 160
        self.append(burst)
        with mock.patch.object(fr.time, "time", return_value=NOW):
            fr.load(self.adir, fr.UsageCache(store=self.store), only="a")
        payload = json.loads(self.store.read_bytes().splitlines()[1])
        self.assertEqual(set(payload), {"a.jsonl", "b.jsonl"})
        self.assert_full(fr.UsageCache(store=self.store).read(self.path("b")), "b")
        self.append(burst)
        self.main("--json")
        payload = json.loads(self.store.read_bytes().splitlines()[1])
        self.assertEqual(set(payload), {"a.jsonl"})
        self.assert_full(fr.UsageCache(store=self.store).read(self.path()))

    def test_interrupted_cold_read_resumes_after_between_files_checkpoint(self):
        self.seed("a", large=False)
        self.seed("b", large=False)
        cache = fr.UsageCache(store=self.store)
        read = cache.read

        def interrupted(path):
            if path == self.path("b"):
                raise KeyboardInterrupt
            return read(path)

        with mock.patch.object(fr, "USAGE_SAVE_BYTES", 512), mock.patch.object(fr, "USAGE_CHECKPOINT_BYTES", 4096), \
                mock.patch.object(cache, "read", side_effect=interrupted), self.assertRaises(KeyboardInterrupt):
            fr.load(self.adir, cache)
        payload = json.loads(self.store.read_bytes().splitlines()[1])
        self.assertEqual(set(payload), {"a.jsonl"})
        count, hits = self.count_rows()
        with count:
            resumed = fr.load(self.adir, fr.UsageCache(store=self.store))["usage"]
        self.assertEqual(len(hits), 2)
        for sid in ("a", "b"):
            self.assert_full(resumed[sid], sid)

    def test_checkpoint_retains_unvisited_entries(self):
        self.seed("z")
        self.main("--json")
        self.seed("a", large=False)
        self.seed("b", large=False)
        cache = fr.UsageCache(store=self.store)
        read = cache.read

        def check(path):
            if path == self.path("b"):
                payload = json.loads(self.store.read_bytes().splitlines()[1])
                self.assertIn("z.jsonl", payload)
                self.assertIn("a.jsonl", payload)
            return read(path)

        with mock.patch.object(fr, "USAGE_SAVE_BYTES", 512), mock.patch.object(fr, "USAGE_CHECKPOINT_BYTES", 4096), \
                mock.patch.object(cache, "read", side_effect=check):
            fr.load(self.adir, cache)
        self.assert_full(fr.UsageCache(store=self.store).read(self.path("z")), "z")

    def test_two_callers_while_usage_is_appended(self):
        self.seed()
        # Pause the first caller after it has made its snapshot, then let its older complete store win.
        first = """
import sys
sys.path.insert(0, sys.argv[1])
import foreman_config as fc
import foreman_radar as fr
write = fc.write_text_atomic
def pause(path, text):
    print('ready', flush=True)
    sys.stdin.readline()
    write(path, text)
fc.write_text_atomic = pause
sys.exit(fr.main(['--json', '--agent-dir', sys.argv[2]]))
"""
        args = [sys.executable, str(SCRIPTS / "foreman_radar.py"), "--json", "--agent-dir", str(self.adir)]
        with subprocess.Popen([sys.executable, "-c", first, str(SCRIPTS), str(self.adir)], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, encoding="utf-8") as proc:
            try:
                self.assertEqual(proc.stdout.readline().strip(), "ready")
                self.append(row(42, "new"))
                subprocess.run(args, capture_output=True, check=True, timeout=30)
                payload = json.loads(self.store.read_bytes().splitlines()[1])
                self.assertEqual(payload["a.jsonl"]["offset"], self.path().stat().st_size)
                self.assert_full(fr.UsageCache(store=self.store).read(self.path()))
                _, err = proc.communicate("go\n", timeout=30)
                self.assertEqual(proc.returncode, 0, err)
            finally:
                if proc.poll() is None:
                    proc.kill()
        count, hits = self.count_rows()
        with count:
            result = fr.UsageCache(store=self.store).read(self.path())
        self.assertEqual(len(hits), 1)
        self.assert_full(result)

    def test_pane_listing_none_shared_and_nothing_pruned(self):
        self.check_panes(None)

    def test_pane_listing_set_shared_with_registry_check(self):
        self.check_panes({"keep"})

    def check_panes(self, panes):
        files = [self.presence(f"done-{i}", "done", 7200, pid=123, paneId="keep" if i == 0 else "closed")
                 for i in range(20)]
        if panes is not None:
            (self.state / "sessions.json").write_text(json.dumps({"sessions": [
                {"child": "fm-reg", "status": "open", "pane": "closed"}]}), "utf-8")
        with mock.patch.object(fr, "pid_dead", return_value=True), mock.patch.object(fr, "herdr_panes", return_value=panes) as listing:
            data = fr.load(self.adir, now=NOW, done_ttl=30.0, closed=fr.provably_closed)
        self.assertEqual(listing.call_count, 1)
        self.assertTrue(files[0].exists())
        self.assertEqual(sum(p.exists() for p in files), 20 if panes is None else 1)
        if panes is not None:
            self.assertTrue(data["registry"][0]["gone"])

    def test_live_pid_does_not_trigger_pane_listing(self):
        p = self.presence("done", "done", 7200, pid=123, paneId="closed")
        with mock.patch.object(fr, "pid_dead", return_value=False), mock.patch.object(fr, "herdr_panes") as listing:
            fr.load(self.adir, now=NOW, done_ttl=30.0, closed=fr.provably_closed)
        listing.assert_not_called()
        self.assertTrue(p.exists())


if __name__ == "__main__":
    unittest.main()
