"""Destination checks in copy and the copy fallback of move, with fixed-point swaps."""

import builtins
import errno
import os
import shutil
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from test_safe_ops import SafeOpsCase, safe_ops
from test_safe_ops_path_identity import link_folder, stat_with


class CopyIdentityTest(SafeOpsCase):
    def setUp(self):
        super().setUp()
        self.root = Path(self.repo)
        self.outside = Path(self.tmp) / "outside"
        self.outside.mkdir()
        self.dst = self.root / "out"

    def swap(self, folder, outside=None):
        saved = folder.with_name(folder.name + "-saved")
        try:
            folder.rename(saved)
            link_folder(folder, outside or self.outside)
        except Exception as exc:  # the copy can answer a swap that failed half way like a whole one
            self.addCleanup(self.fail, f"swap hook failed: {exc!r}")
            raise
        return saved

    def assert_changed(self, result, rel):
        self.assertEqual(result, {
            "ok": False,
            "error": "copy_failed",
            "message": f"copy_failed: the destination changed during the copy: {rel}"
                       " (entries that could not be checked were left in place)",
        })

    def after_stat(self, path, swap):
        copystat = shutil.copystat

        def run(src, dst, **kwargs):
            copystat(src, dst, **kwargs)
            if Path(dst) == path:
                swap()

        return mock.patch.object(shutil, "copystat", side_effect=run)

    def test_swap_before_later_file_create(self):
        self.write("src/a", "a")
        self.write("src/b", "b")
        opened = safe_ops._open_src

        def open_src(path):
            if Path(path).name == "b":
                self.swap(self.dst)
            return opened(path)

        with mock.patch.object(safe_ops, "_open_src", side_effect=open_src):
            result = self.op("copy", src="src", dst="out")
        self.assertFalse((self.outside / "b").exists())
        self.assert_changed(result, "out/b")

    def test_swap_before_first_mkdir(self):
        hold = self.root / "hold"
        hold.mkdir()
        self.write("src/a", "a")
        scan = safe_ops._scan

        def scan_then_swap(*args):
            entries = scan(*args)
            self.swap(hold)
            return entries

        with mock.patch.object(safe_ops, "_scan", side_effect=scan_then_swap):
            result = self.op("copy", src="src", dst="hold/out")
        self.assertFalse((self.outside / "out").exists())
        self.assert_changed(result, "hold/out")

    def test_swap_before_later_mkdir(self):
        self.write("src/a", "a")
        (self.root / "src/sub").mkdir()
        with self.after_stat(self.dst / "a", lambda: self.swap(self.dst)):
            result = self.op("copy", src="src", dst="out")
        self.assertFalse((self.outside / "sub").exists())
        self.assert_changed(result, "out/sub")

    def test_swap_before_folder_times(self):
        self.write("src/sub/a", "a")
        outside_sub = self.outside / "sub"
        outside_sub.mkdir()
        os.utime(outside_sub, (1_000_000_000, 1_000_000_000))
        before = outside_sub.stat().st_mtime_ns
        with self.after_stat(self.dst / "sub/a", lambda: self.swap(self.dst)):
            result = self.op("copy", src="src", dst="out")
        self.assertEqual(outside_sub.stat().st_mtime_ns, before)
        self.assert_changed(result, "out/sub")

    def test_replacement_before_top_folder_times(self):
        self.write("src/a", "a")
        saved = self.root / "saved"
        os.utime(self.outside, (1_000_000_000, 1_000_000_000))
        before = self.outside.stat().st_mtime_ns

        def replace():
            self.dst.rename(saved)
            self.outside.rename(self.dst)

        with self.after_stat(self.dst / "a", replace):
            result = self.op("copy", src="src", dst="out")
        self.assertEqual(self.dst.stat().st_mtime_ns, before)
        self.assert_changed(result, "out")

    def check_swap_after_mkdir(self, folder, new, rel):
        behind = self.outside / new.name
        behind.mkdir()
        os.utime(behind, (1_000_000_000, 1_000_000_000))
        before = behind.stat().st_mtime_ns
        (self.root / "src/sub").mkdir(parents=True)
        self.write("src/sub/a", "a")
        mkdir, lstat, opened = os.mkdir, os.lstat, safe_ops._open_src
        armed, swapped = False, False

        def swap_once():
            nonlocal swapped
            if armed and not swapped:
                self.swap(folder)
                swapped = True

        def mkdir_and_arm(path, *args, **kwargs):
            nonlocal armed
            swap_once()  # Old code skips the look and goes straight to the next mutation.
            mkdir(path, *args, **kwargs)
            if Path(path) == new:
                armed = True

        def look(path, *args, **kwargs):
            if Path(path) == new:
                swap_once()
            return lstat(path, *args, **kwargs)

        def open_src(path):
            swap_once()  # For the later mkdir, the next mutation is a file.
            return opened(path)

        with mock.patch.object(os, "mkdir", side_effect=mkdir_and_arm), \
                mock.patch.object(os, "lstat", side_effect=look), \
                mock.patch.object(safe_ops, "_open_src", side_effect=open_src):
            result = self.op("copy", src="src", dst=str(self.dst))
        self.assertTrue(swapped)
        self.assertEqual(list(behind.iterdir()), [])
        # A rollback empties the folder again; only its time still shows that something was created there.
        self.assertEqual(behind.stat().st_mtime_ns, before)
        self.assert_changed(result, rel)

    def test_holding_folder_swapped_after_first_mkdir(self):
        (self.root / "hold").mkdir()
        self.dst = self.root / "hold/out"
        self.check_swap_after_mkdir(self.dst.parent, self.dst, "hold/out")

    def test_holding_folder_swapped_after_later_mkdir(self):
        self.check_swap_after_mkdir(self.dst, self.dst / "sub", "out/sub")

    def test_open_handle_must_match_path_before_writing_even_an_empty_file(self):
        opened = builtins.open
        for name, text in (("nonempty", "data"), ("empty", "")):
            with self.subTest(name=name):
                self.write(f"src/{name}", text)
                dst = self.root / name
                redirected = self.outside / name

                def open_elsewhere(path, mode, *args, dst=dst, redirected=redirected, **kwargs):
                    if Path(path) == dst and mode == "xb":
                        dst.write_text("foreign", encoding="utf-8")
                        return opened(redirected, mode, *args, **kwargs)
                    return opened(path, mode, *args, **kwargs)

                with mock.patch.object(builtins, "open", side_effect=open_elsewhere):
                    result = self.op("copy", src=f"src/{name}", dst=name)
                self.assertEqual(redirected.read_bytes(), b"")
                self.assertEqual(dst.read_text(encoding="utf-8"), "foreign")
                self.assert_changed(result, name)

    def test_file_copystat_checks_the_entry_after_the_handle_closes(self):
        self.write("src/a", "a")
        before = 1_000_000_000
        opened = builtins.open

        def replace():
            self.dst.rename(self.root / "saved")
            self.dst.write_text("foreign", encoding="utf-8")
            os.utime(self.dst, (before, before))

        class AfterClose:
            def __init__(self, handle):
                self.handle = handle

            def __enter__(self):
                self.handle.__enter__()
                return self

            def __exit__(self, *exc):
                self.handle.__exit__(*exc)
                replace()

            def fileno(self):
                return self.handle.fileno()

            def write(self, data):
                return self.handle.write(data)

        def open_and_replace(path, mode, *args, **kwargs):
            handle = opened(path, mode, *args, **kwargs)
            return AfterClose(handle) if Path(path) == self.dst and mode == "xb" else handle

        with mock.patch.object(builtins, "open", side_effect=open_and_replace):
            result = self.op("copy", src="src/a", dst="out")
        self.assertEqual(self.dst.stat().st_mtime, before)
        self.assertEqual(self.dst.read_text(encoding="utf-8"), "foreign")
        self.assert_changed(result, "out")

    def test_dangling_link_appeared_before_windows_exclusive_open(self):
        self.write("src/a", "a")
        hole = self.outside / "missing"
        hole.mkdir()
        opened, open_src = builtins.open, safe_ops._open_src

        def install_link(path):
            link_folder(self.dst, hole)
            hole.rmdir()
            return open_src(path)

        def must_not_open(path, mode, *args, **kwargs):
            if Path(path) == self.dst and mode == "xb":
                self.fail("Windows must reject the dangling entry before exclusive open")
            return opened(path, mode, *args, **kwargs)

        with mock.patch.object(safe_ops, "sys", SimpleNamespace(platform="win32")), \
                mock.patch.object(safe_ops, "_open_src", side_effect=install_link), \
                mock.patch.object(builtins, "open", side_effect=must_not_open):
            result = self.op("copy", src="src/a", dst="out")
        self.failed(result, "dst_exists")
        self.assertTrue(safe_ops._link_stat(os.lstat(self.dst)))
        self.assertFalse(hole.exists())

    def test_folder_rollback_keeps_foreign_files_and_folders_but_removes_own_sibling(self):
        self.write("src/a", "own")
        self.write("src/sub/a", "own")
        self.write("src/sub/z", "own")
        (self.root / "src/sub/empty").mkdir()
        (self.outside / "empty").mkdir()
        for name in ("a", "z"):
            (self.outside / name).write_text("foreign", encoding="utf-8")
        copystat = shutil.copystat

        def fail(src, dst, **kwargs):
            if Path(dst) == self.dst / "sub/z":
                self.swap(self.dst / "sub")
                raise OSError("disk full")
            copystat(src, dst, **kwargs)

        with mock.patch.object(shutil, "copystat", side_effect=fail):
            result = self.op("copy", src="src", dst="out")
        self.assertEqual(sorted(p.name for p in self.outside.iterdir()), ["a", "empty", "z"])
        for name in ("a", "z"):
            self.assertEqual((self.outside / name).read_text(encoding="utf-8"), "foreign")
        self.assertFalse((self.dst / "a").exists())
        self.assert_changed(result, "out/sub/z")

    def test_single_file_and_move_rollback_leave_replaced_destination(self):
        for op in ("copy", "move"):
            with self.subTest(op=op):
                self.write(f"src/{op}", "source")
                hold = self.root / op
                hold.mkdir()
                outside = self.outside / op
                outside.mkdir()
                (outside / "file").write_text("foreign", encoding="utf-8")

                def fail(_src, _dst, *, folder=hold, other=outside, **_kwargs):
                    self.swap(folder, other)
                    raise OSError("disk full")

                with mock.patch.object(os, "link", side_effect=OSError(errno.EPERM, "no hard links")), \
                        mock.patch.object(shutil, "copystat", side_effect=fail):
                    result = self.op(op, src=f"src/{op}", dst=f"{op}/file")
                self.assertEqual((self.root / f"src/{op}").read_text(encoding="utf-8"), "source")
                self.assertTrue((outside / "file").exists())
                self.assertEqual((outside / "file").read_text(encoding="utf-8"), "foreign")
                self.assert_changed(result, f"{op}/file")

    def test_undisturbed_rollback_keeps_original_result(self):
        self.write("src/a", "a")
        self.write("src/sub/b", "b")
        copystat = shutil.copystat

        def fail(source, dst, **kwargs):
            if Path(dst) == self.dst:
                raise OSError("disk full")
            copystat(source, dst, **kwargs)

        for op, src in (("copy", "src"), ("copy", "src/a"), ("move", "src/a")):
            with self.subTest(op=op, src=src):
                with mock.patch.object(os, "link", side_effect=OSError(errno.EPERM, "no hard links")), \
                        mock.patch.object(shutil, "copystat", side_effect=fail):
                    result = self.op(op, src=src, dst="out")
                err, msg = (("copy_failed", "copy_failed: disk full (partial copy rolled back)") if src == "src"
                            else ("os_error", "disk full"))
                self.assertEqual(result, {"ok": False, "error": err, "message": msg})
                self.assertFalse(self.dst.exists())
                self.assertTrue((self.root / src).exists())

    def test_unknown_inodes_with_known_device_allow_copy_move_and_rollback(self):
        self.write("src/a", "a")
        self.write("src/sub/b", "b")
        self.write("move", "move")
        lstat, fstat = os.lstat, os.fstat
        wrong_device = False

        def unknown(path, *args, **kwargs):
            st = lstat(path, *args, **kwargs)
            return stat_with(st, st_ino=0, st_dev=st.st_dev + (wrong_device and Path(path) == self.dst))

        def fd_unknown(fd):
            return stat_with(fstat(fd), st_ino=0)

        def fail(*_args, **_kwargs):
            nonlocal wrong_device
            wrong_device = True
            raise OSError("disk full")

        with mock.patch.object(os, "lstat", side_effect=unknown), \
                mock.patch.object(os, "fstat", side_effect=fd_unknown), \
                mock.patch.object(os, "link", side_effect=OSError(errno.EPERM, "no hard links")):
            self.assertEqual(self.op("copy", src="src", dst="copy")["action"], "copy_dir")
            self.assertEqual(self.op("move", src="move", dst="moved")["action"], "rename_file")
            with mock.patch.object(shutil, "copystat", side_effect=OSError("disk full")):
                self.assertEqual(self.op("copy", src="src", dst="out")["error"], "copy_failed")
                self.assertFalse(self.dst.exists())
            with mock.patch.object(shutil, "copystat", side_effect=fail):
                result = self.op("copy", src="src/a", dst="out")
        self.assertEqual((self.root / "copy/sub/b").read_text(encoding="utf-8"), "b")
        self.assertEqual((self.root / "moved").read_text(encoding="utf-8"), "move")
        self.assertFalse((self.root / "move").exists())
        self.assertTrue(self.dst.exists())
        self.assert_changed(result, "out")

    def test_copy_through_allowed_parent_link_preserves_metadata(self):
        self.write("src/sub/a", "a")
        hold = self.root / "hold"
        hold.mkdir()
        link_folder(self.root / "alias", hold)
        src = self.root / "src"
        paths = (Path("sub/a"), Path("sub"), Path("."))
        metadata = []
        for rel in paths:
            original = src / rel
            os.chmod(original, 0o750 if original.is_dir() else 0o640)
            os.utime(original, (1_000_000_000, 1_000_000_001))
            st = original.stat()
            metadata.append((st.st_mode, st.st_mtime_ns))
        result = self.op("copy", src="src", dst="alias/out")
        self.assertEqual(result, {"ok": True, "action": "copy_dir", "src": "src",
                                  "dst": os.path.join("hold", "out"), "files": 1})
        for rel, expected in zip(paths, metadata, strict=True):
            st = (hold / "out" / rel).stat()
            self.assertEqual((st.st_mode, st.st_mtime_ns), expected)
            self.assertEqual(st.st_atime_ns, (src / rel).stat().st_atime_ns)
