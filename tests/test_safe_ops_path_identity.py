"""Fixed-point swaps for the Python worktree archive and removal checks."""

import builtins
import contextlib
import os
import shutil
import subprocess
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import test_safe_ops_workflow_archive as archive
import test_safe_ops_worktree_leftovers as leftovers
from test_safe_ops_ignored_files import put, safe_ops


def link_folder(path, target):
    if os.name == "nt":
        subprocess.run(["cmd", "/c", "mklink", "/J", str(path), str(target)], check=True, capture_output=True)
    else:
        path.symlink_to(target, target_is_directory=True)


def without_link(path):
    if path.is_junction():
        path.rmdir()
    else:
        path.unlink()


def stat_with(st, **changes):
    fields = {name: getattr(st, name) for name in dir(st) if name.startswith("st_")}
    return SimpleNamespace(**(fields | changes))


class ArchivePathIdentity(archive.ArchiveBase):
    def test_equal_archive_refuses_all_path_spellings(self):
        note = put(self.wt, ".workflow/note.md", "original\n")
        chk = {"target": str(self.wt), "untracked": [".workflow/"]}
        for dest in (str(self.wt), str(self.wt) + os.sep, os.path.join(self.wt, "..", self.wt.name)):
            with self.subTest(dest=dest):
                with self.assertRaises(safe_ops.Precondition) as refusal:
                    safe_ops.archive_before_remove(chk, dest)
                self.assertEqual(refusal.exception.name, "bad_request")
                self.assertEqual(refusal.exception.detail, "workflowArchive must be an absolute path outside the worktree")
                self.assertEqual(note.read_text(encoding="utf-8"), "original\n")
                self.assertFalse((self.wt / "note.md").exists())

    def test_queued_notes_folder_replaced_before_listing_is_not_listed(self):
        source = self.wt / ".workflow"
        folder = put(source, "sub/original.md").parent
        put(source, "trigger.md")
        outside = put(self.tmp, "outside/private.md", "outside\n").parent
        scan, lstat = os.scandir, os.lstat
        listed = []
        swapped = False

        def scan_in_order(path):
            if Path(path) == folder:
                listed.append(path)
            if Path(path) != source:
                return scan(path)
            with scan(path) as entries:
                ordered = sorted(entries, key=lambda e: e.name)
            listing = mock.MagicMock()
            listing.__iter__.return_value = ordered
            listing.__enter__.return_value = ordered
            return listing

        def replace_before_next_look(path, *args, **kwargs):
            nonlocal swapped
            if Path(path) == source / "trigger.md" and not swapped:
                folder.rename(source / "saved")
                link_folder(folder, outside)
                swapped = True
            return lstat(path, *args, **kwargs)

        report = {}
        with mock.patch.object(os, "scandir", side_effect=scan_in_order), \
                mock.patch.object(os, "lstat", side_effect=replace_before_next_look):
            files = safe_ops._snapshot_files(str(source), str(self.dest), report)
        self.assertTrue(swapped)
        self.assertEqual(listed, [])
        self.assertEqual(report["otherPaths"], ["sub"])
        self.assertEqual(set(report["dirs"]), {""})
        self.assertEqual([rel for rel, _, _ in files], ["trigger.md"])

    def test_notes_folder_replaced_after_listing_drops_its_empty_listing(self):
        source = self.wt / ".workflow"
        folder = source / "sub"
        folder.mkdir(parents=True)
        outside = put(self.tmp, "outside/private.md", "outside\n").parent
        scan = os.scandir

        def scan_and_swap(path):
            if Path(path) != folder:
                return scan(path)
            with scan(path) as entries:
                listing = list(entries)
            folder.rename(source / "saved")
            link_folder(folder, outside)
            return mock.MagicMock(__enter__=mock.Mock(return_value=listing), __iter__=mock.Mock(return_value=iter(listing)))

        report = {}
        with mock.patch.object(os, "scandir", side_effect=scan_and_swap):
            files = safe_ops._snapshot_files(str(source), str(self.dest), report)
        self.assertEqual(files, [])
        self.assertTrue(safe_ops.is_link(folder))
        self.assertEqual(report["otherPaths"], ["sub"])
        self.assertEqual(set(report["dirs"]), {""})

    def check_copy_swap(self, rel, swap, restore):
        makedirs, copy = os.makedirs, safe_ops.archive_workflow
        swapped = False
        copying = False
        target = self.dest / rel

        def mkdir_then_swap(path, *args, **kwargs):
            nonlocal swapped
            makedirs(path, *args, **kwargs)
            if copying and Path(path) == target.parent and not swapped:
                swap()
                swapped = True

        def archive_then_restore(*args, **kwargs):
            nonlocal copying
            copying = True
            try:
                return copy(*args, **kwargs)
            finally:
                copying = False
                if swapped:
                    restore()

        with mock.patch.object(os, "makedirs", side_effect=mkdir_then_swap), \
                mock.patch.object(safe_ops, "archive_workflow", side_effect=archive_then_restore):
            with self.assertRaises(safe_ops.Precondition) as refusal:
                safe_ops.op_worktree_remove(self.req())
        self.assertTrue(swapped)
        self.assertEqual(refusal.exception.name, "worktree_dirty")
        self.assertEqual(refusal.exception.detail, "the .workflow/ archive left out: 1 files moved or replaced during the copy; nothing was removed")
        self.assertTrue(self.wt.is_dir())
        self.assertFalse(os.path.lexists(target))

    def check_copy_folder_swap(self, rel):
        note = put(self.wt / ".workflow", rel, "original\n")
        folder = note.parent
        saved = self.tmp / "saved"
        outside = put(self.tmp, "outside/note.md", "outside\n")

        def swap():
            folder.rename(saved)
            link_folder(folder, outside.parent)

        def restore():
            without_link(folder)
            saved.rename(folder)

        self.check_copy_swap(rel, swap, restore)
        self.assertEqual(note.read_text(encoding="utf-8"), "original\n")
        self.assertEqual(outside.read_text(encoding="utf-8"), "outside\n")

    def test_subfolder_link_only_during_copy_does_not_copy_outside_note(self):
        self.check_copy_folder_swap("sub/note.md")

    def test_root_link_only_during_copy_does_not_copy_outside_note(self):
        self.check_copy_folder_swap("note.md")

    def test_note_link_only_during_copy_is_not_archived(self):
        note = put(self.wt, ".workflow/note.md", "original\n")
        saved = self.tmp / "saved"
        outside = put(self.tmp, "outside/data.md", "outside\n")

        def swap():
            note.rename(saved)
            if os.name == "nt":
                link_folder(note, outside.parent)
            else:
                note.symlink_to(outside)

        def restore():
            without_link(note)
            saved.rename(note)

        self.check_copy_swap("note.md", swap, restore)
        self.assertEqual(note.read_text(encoding="utf-8"), "original\n")

    def test_open_handle_must_match_note_at_the_checked_path(self):
        note = put(self.wt, ".workflow/note.md", "original\n")
        outside = put(self.tmp, "other.md", "outside\n")
        builtin_open, os_open = builtins.open, os.open

        def redirect(open_file):
            def run(path, *args, **kwargs):
                # Model the handle from a swap at open after the path was put back.
                if not isinstance(path, int) and Path(path) == note:
                    path = str(outside)
                return open_file(path, *args, **kwargs)
            return run

        with mock.patch.object(builtins, "open", side_effect=redirect(builtin_open)), \
                mock.patch.object(os, "open", side_effect=redirect(os_open)):
            refusal = self.refused("worktree_dirty")
        self.assertIn("1 files moved or replaced during the copy", refusal.detail)
        self.assertFalse((self.dest / "note.md").exists())
        self.assertEqual(note.read_text(encoding="utf-8"), "original\n")

    def test_same_file_error_is_preserved(self):
        note = put(self.wt, ".workflow/note.md", "original\n")
        self.dest.mkdir(parents=True)
        dst = self.dest / note.name
        os.link(note, dst)
        with self.assertRaises(shutil.SameFileError) as refusal:
            safe_ops.archive_workflow(str(self.wt), str(self.dest))
        self.assertEqual(str(refusal.exception), f"{str(note)!r} and {str(dst)!r} are the same file")
        self.assertEqual(note.read_text(encoding="utf-8"), "original\n")

    @unittest.skipUnless(hasattr(os, "mkfifo"), "named pipes require POSIX")
    def test_fifo_error_is_preserved_at_copy_step(self):
        note = put(self.wt, ".workflow/note.md", "original\n")
        makedirs = os.makedirs

        def make_destination_and_swap(path, *args, **kwargs):
            makedirs(path, *args, **kwargs)
            if Path(path) == self.dest:
                note.unlink()
                os.mkfifo(note)

        with mock.patch.object(os, "makedirs", side_effect=make_destination_and_swap), \
                self.assertRaises(shutil.SpecialFileError) as refusal:
            safe_ops.archive_workflow(str(self.wt), str(self.dest))
        self.assertEqual(str(refusal.exception), f"`{note}` is a named pipe")

    def test_root_absent_during_both_snapshots_refuses_even_when_they_match(self):
        note = put(self.wt, ".workflow/note.md", "original\n")
        source, saved = note.parent, self.tmp / "saved"
        snapshot = safe_ops._snapshot_files
        rounds = 0

        def move_around_snapshots(*args):
            nonlocal rounds
            rounds += 1
            if rounds == 1:
                source.rename(saved)
            try:
                return snapshot(*args)
            finally:
                if rounds == 2:
                    saved.rename(source)

        with mock.patch.object(safe_ops, "_snapshot_files", side_effect=move_around_snapshots):
            refusal = self.refused("worktree_dirty")
        self.assertEqual(rounds, 2)
        self.assertEqual(refusal.detail, "the .workflow/ folder changed while it was archived; nothing was removed")
        self.assertEqual(note.read_text(encoding="utf-8"), "original\n")

    def test_root_absent_only_during_inner_archive_refuses_even_when_snapshots_match(self):
        note = put(self.wt, ".workflow/note.md", "original\n")
        source, saved = note.parent, self.tmp / "saved"
        copy = safe_ops.archive_workflow

        def hide_during_archive(*args, **kwargs):
            source.rename(saved)
            try:
                return copy(*args, **kwargs)
            finally:
                saved.rename(source)

        with mock.patch.object(safe_ops, "archive_workflow", side_effect=hide_during_archive):
            refusal = self.refused("worktree_dirty")
        self.assertEqual(refusal.detail, "the .workflow/ folder changed while it was archived; nothing was removed")
        self.assertEqual(note.read_text(encoding="utf-8"), "original\n")

    def test_unknown_inode_with_known_device_allows_archive_and_removal(self):
        put(self.wt, ".workflow/sub/note.md", "original\n")
        tree_walk = False
        rmtree = shutil.rmtree

        def walk(*args, **kwargs):
            nonlocal tree_walk
            tree_walk = True
            try:
                return rmtree(*args, **kwargs)
            finally:
                tree_walk = False

        def unknown_inode(probe):
            def run(*args, **kwargs):
                st = probe(*args, **kwargs)
                # Leave shutil's own stats alone: on POSIX it also gets stats from DirEntry.
                return st if tree_walk else stat_with(st, st_ino=0)
            return run

        with contextlib.ExitStack() as patches:
            for name in ("lstat", "stat", "fstat"):
                patches.enter_context(mock.patch.object(os, name, side_effect=unknown_inode(getattr(os, name))))
            patches.enter_context(mock.patch.object(shutil, "rmtree", side_effect=walk))
            res = safe_ops.op_worktree_remove(self.req())
        self.assertEqual(res["workflowArchive"]["files"], 1)
        self.assertEqual((self.dest / "sub/note.md").read_text(encoding="utf-8"), "original\n")
        self.assertFalse(self.wt.exists())


class LeftoverPathIdentity(leftovers.LeftoverBase):
    def test_other_device_is_never_listed_with_or_without_inode_numbers(self):
        empty = self.wt / "empty"
        nested = self.wt / "mount" / "nested"
        scan, lstat = os.scandir, os.lstat
        for unknown_inode in (False, True):
            with self.subTest(unknown_inode=unknown_inode):
                listed = []
                if unknown_inode:
                    archive.g(self.repo, "worktree", "add", "-q", "-b", "feat", str(self.wt))

                def leave_folders():
                    empty.mkdir(parents=True)
                    nested.mkdir(parents=True)

                def device(path, *args, no_inode=unknown_inode, **kw):
                    st = lstat(path, *args, **kw)
                    different = Path(path) in (empty, nested.parent)
                    return stat_with(st, st_dev=st.st_dev + different, st_ino=0 if no_inode else st.st_ino)

                def record_listing(path, listed=listed):
                    if Path(path) in (empty, nested.parent):
                        listed.append(path)
                    return scan(path)

                with self.leave_after_git(leave_folders), mock.patch.object(os, "lstat", side_effect=device), \
                        mock.patch.object(os, "scandir", side_effect=record_listing):
                    result = self.request()
                self.assertEqual(listed, [])
                self.assertEqual(result.get("error"), "worktree_remains", result)
                self.assertIn("remaining: empty, mount", result["message"])
                self.assertTrue(empty.is_dir() and nested.is_dir())
                self.assert_deregistered()
                shutil.rmtree(self.wt)

    @unittest.skipUnless(sys.platform == "linux" and "CI" in os.environ, "real tmpfs mount requires Linux CI")
    def test_real_tmpfs_contents_remain_after_git_removal(self):
        mount = self.wt / "mounted"
        empty = mount / "empty"
        mounted = False

        def leave_mount():
            nonlocal mounted
            mount.mkdir(parents=True)
            subprocess.run(["sudo", "-n", "mount", "-t", "tmpfs", "-o", "size=1m", "tmpfs", str(mount)], check=True, timeout=30)
            mounted = True
            empty.mkdir()

        try:
            with self.leave_after_git(leave_mount):
                result = self.request()
            self.assertTrue(mounted)
            self.assertTrue(empty.is_dir())
            self.assertEqual(result.get("error"), "worktree_remains", result)
            self.assertIn("remaining: mounted", result["message"])
            self.assert_deregistered()
        finally:
            if mounted:
                subprocess.run(["sudo", "-n", "umount", str(mount)], check=True, timeout=30)

    def test_expanded_folder_replaced_by_another_plain_folder_is_kept(self):
        folder = self.wt / "sub"
        saved = self.tmp / "saved"
        scan = os.scandir

        def replace_after_listing(path):
            if Path(path) != folder:
                return scan(path)
            with scan(path) as entries:
                self.assertEqual(list(entries), [])
            folder.rename(saved)
            folder.mkdir()
            return contextlib.nullcontext([])

        with self.leave_after_git(lambda: folder.mkdir(parents=True)), \
                mock.patch.object(os, "scandir", side_effect=replace_after_listing):
            result = self.request()
        self.assertTrue(saved.is_dir() and folder.is_dir())
        self.assertEqual(result.get("error"), "worktree_remains", result)
        self.assertIn("remaining: sub", result["message"])
        self.assert_deregistered()


class UntrackedPathIdentity(archive.ArchiveBase):
    rel = "sub/build/"

    def check_untracked_refusal(self):
        # The real removal path must fail before invoking Git, not merely see Git's refusal.
        chk = {"target": str(self.wt), "main_dir": str(self.repo), "branch": "feat", "untracked": [self.rel]}
        with mock.patch.object(safe_ops, "git", return_value=(0, "", "")) as git, \
                self.assertRaises(safe_ops.ActionError) as refusal:
            safe_ops.remove_worktree(chk)
        git.assert_not_called()
        self.assertEqual(refusal.exception.name, "untracked_outside")
        self.assertEqual(refusal.exception.detail, f"{self.rel} changed during the removal")
        self.assertTrue((self.wt / ".git").is_file())
        _, listing, _ = safe_ops.git(["worktree", "list", "--porcelain"], str(self.repo), check=True)
        self.assertIn(self.wt, [Path(line.removeprefix("worktree ")) for line in listing.splitlines() if line.startswith("worktree ")])

    def test_untracked_parent_swapped_after_inside_check_refuses_before_git(self):
        inside = put(self.wt, "sub/build/local.txt")
        outside = put(self.tmp, "outside/build/keep.txt", "outside\n")
        parent = inside.parent.parent
        saved = self.tmp / "saved"
        is_inside = safe_ops.is_inside

        def check_then_swap(root, path, *args):
            result = is_inside(root, path, *args)
            if Path(path) == parent and not saved.exists():
                parent.rename(saved)
                link_folder(parent, outside.parent.parent)
            return result

        with mock.patch.object(safe_ops, "is_inside", side_effect=check_then_swap):
            self.check_untracked_refusal()
        self.assertEqual(outside.read_text(encoding="utf-8"), "outside\n")
        self.assertTrue((saved / "build/local.txt").is_file())

    def test_untracked_parent_replaced_inside_worktree_refuses_before_git(self):
        parent = put(self.wt, "sub/build/local.txt").parent.parent
        saved = self.tmp / "saved"
        is_inside = safe_ops.is_inside

        def check_then_replace(root, path, *args):
            result = is_inside(root, path, *args)
            if Path(path) == parent and not saved.exists():
                parent.rename(saved)
                put(parent, "build/other.txt", "keep\n")
            return result

        with mock.patch.object(safe_ops, "is_inside", side_effect=check_then_replace):
            self.check_untracked_refusal()
        self.assertEqual((parent / "build/other.txt").read_text(encoding="utf-8"), "keep\n")
        self.assertTrue((saved / "build/local.txt").is_file())

    def test_untracked_folder_swapped_after_nested_repo_check_refuses_before_git(self):
        folder = put(self.wt, "sub/build/local.txt").parent
        outside = put(self.tmp, "outside/keep.txt", "outside\n")
        saved = self.tmp / "saved"
        lexists = os.path.lexists

        def check_then_swap(path):
            result = lexists(path)
            if Path(path) == folder / ".git" and not saved.exists():
                folder.rename(saved)
                link_folder(folder, outside.parent)
            return result

        with mock.patch.object(os.path, "lexists", side_effect=check_then_swap):
            self.check_untracked_refusal()
        self.assertEqual(outside.read_text(encoding="utf-8"), "outside\n")
        self.assertTrue(safe_ops.is_link(folder))
        self.assertTrue((saved / "local.txt").is_file())

    def test_untracked_path_through_internal_parent_link_still_works(self):
        folder = put(self.wt, "inside/build/local.txt").parent
        link = self.wt / "sub"
        link_folder(link, folder.parent)
        safe_ops.delete_untracked(str(self.wt), [self.rel])
        self.assertFalse(folder.exists())
        self.assertTrue(safe_ops.is_link(link))
        self.assertTrue(folder.parent.is_dir())
