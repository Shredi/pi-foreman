"""A relative write target after a `cd` the guard cannot follow is refused as before, and the refusal now says that only an unresolved target caused it
(`unresolved`), so the adapter can show the line to the permission judge. Everything else on the line keeps its own answer. Commands are text, never run."""
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import shell_write_guard as swg


class UnknownCwd(unittest.TestCase):
    def setUp(self):
        self.ws = os.path.realpath(tempfile.mkdtemp(prefix="pf-swg-uc-"))
        self.addCleanup(shutil.rmtree, self.ws, True)
        os.makedirs(os.path.join(self.ws, "src"))
        os.makedirs(os.path.join(self.ws, ".workflow"))

    def decide(self, cmd, shell="bash"):
        return swg.decide(cmd.replace("WS", self.ws.replace(os.sep, "/")), self.ws, self.ws, shell)

    def flags(self, cases, want, shell="bash"):
        for cmd in cases:
            with self.subTest(command=cmd):
                hit = self.decide(cmd, shell)
                self.assertIsNotNone(hit, "the refusal stays")
                self.assertIs(hit.unresolved, want)

    def test_a_relative_target_in_an_unknown_cwd_is_unresolved(self):
        self.flags((
            'cd "$P"; mv x gone',
            'cd "$P" && touch f',
            'cd "$P"; echo a > b',
            'cd "$(mktemp -d)" && echo a > b',
            'D=$(mktemp -d); cd "$D"; cp /etc/hosts h; sed -i s/a/b/ h; rm h',
            'cd "$P"; cd sub; touch f',
            'cd "$P"; tar -xf a.tar -C sub',
            'env -C "$P" touch f',
            'cd "$P"; touch f; echo x > "$V"',
        ), True)

    def test_powershell_location_is_treated_the_same(self):
        self.flags(("Set-Location $P; Set-Content f x",), True, "powershell")
        self.flags(("Set-Location $P; Set-Content f x; Set-Content WS/README.md x",), False, "powershell")

    def test_a_project_write_on_the_line_leaves_no_flag(self):
        self.flags((
            'cd "$P"; touch f; echo x > WS/README.md',
            'cd "$P"; touch f; cd WS/src; touch a.ts',
            '(cd "$P"; touch f); touch README.md',
            'touch README.md; cd "$P"; touch f',
        ), False)

    def test_a_directory_the_line_itself_names_leaves_no_flag(self):
        self.flags((
            'D=src; pushd "$D"; touch f',
            'D=src; (cd "${D}"; touch f)',
            'D=src; env -C "$D" touch f',
            'D=src; cd "$D" || exit; rm f',
        ), False)
        self.flags(('D=src; D=$(mktemp -d); pushd "$D"; touch f', 'D=src; pushd "$P/$D"; touch f'), True)

    def test_git_patch_globs_and_code_in_an_unknown_cwd_leave_no_flag(self):
        self.flags((
            'cd "$P"; git reset --hard',
            'cd "$P"; git checkout -- f',
            'cd "$P"; git clean -fd',
            'cd "$P"; git rm f',
            'cd "$P"; git mv a b',
            'git -C "$P" rm f',
            'git -C "$P" rm "$V"',
            'cd "$P"; patch -p1 < p',
            'cd "$P"; patch -o out f p',
            'cd "$P"; rm *.txt',
            'cd "$P"; touch {a,b}',
            "cd \"$P\"; python3 -c \"open('f', 'w')\"",
            "cd \"$P\"; python3 -c \"open(name, 'w')\"",
            'cd "$P"; tar -xf a.tar',
            'cd "$P"; curl -O https://example.com/f',
            'cd "$P"; touch ~nosuchuser/f',
        ), False)
        hit = self.decide("cd \"$P\"; touch 'f")
        self.assertEqual(hit[0], "unreadable")
        self.assertFalse(hit.unresolved)

    def test_git_in_the_workspace_or_an_unknown_folder_leaves_no_flag_for_an_unreadable_operand(self):
        self.flags((
            'git rm "$V"',
            'git rm -r -- "$V"',
            'git rm --pathspec-from-file="$V"',
            'git mv "$A" "$B"',
            'git mv "$A" .workflow/b',
            'git -C src rm "$V"',
            'git -C src mv "$A" "$B"',
            'cd src; git rm "$V"',
            'env -C src git rm "$V"',
            'uv run git rm "$V"',
            'find . -exec git rm "$V" \\;',
            'find . -execdir git rm "$V" \\;',
            'git --work-tree src rm "$V"',
            'git --work-tree=src mv "$A" "$B"',
            'git -C /tmp/other --work-tree=WS rm "$V"',
            'git --work-tree "$P" rm "$V"',
            'git --work-tree="$P" rm "$V"',
            'git -C /tmp/other --work-tree "$P" rm "$V"',
            'git -C /tmp/other --work-tree="$P" rm "$V"',
            'git rm "$V"; echo x > "$W"',
        ), False)
        self.flags(("git rm $V", "Set-Location src; git mv $A $B"), False, "powershell")

    def test_git_outside_the_workspace_and_an_allowed_literal_target_keep_their_answer(self):
        self.flags((
            'git -C /tmp/other rm "$V"',
            'git -C /tmp/other mv "$A" "$B"',
            'cd /tmp/other; git rm "$V"',
            'git --work-tree=/tmp/other rm "$V"',
            'git rm .workflow/x; echo x > "$V"',
        ), True)
        for cmd in ("git rm .workflow/x", "git mv .workflow/a .workflow/b", "git -C /tmp/other rm f"):
            with self.subTest(command=cmd):
                self.assertIsNone(self.decide(cmd))

    def test_other_git_writes_and_patch_in_the_workspace_leave_no_flag(self):
        folders = ("", "-C src ", '-C "$P" ', "--work-tree src ", "--work-tree=src ", '-C /tmp/other --work-tree "$P" ', '-C /tmp/other --work-tree="$P" ')
        writes = ('checkout "$V"', 'switch "$V"', 'restore "$V"', 'clean -fd "$V"', 'apply "$V"', 'apply --directory="$V" p',
                  'am "$V"', 'stash pop "$V"', 'reset --hard "$V"')
        self.flags(["git %s%s" % (f, w) for f in folders for w in writes], False)
        self.flags((
            'patch -p1 < "$V"',
            'patch -o "$V" f p',
            'patch -i "$V"',
            'patch "$V" p',
            'patch -d src -i "$V"',
            'patch -d "$P" -i "$V"',
            'patch --directory="$P" -i p',
        ), False)
        self.flags(('patch -d /tmp/other -o "$V" f p',), True)   # -o may name a file anywhere, the folder is outside

    def test_other_tools_that_write_into_their_working_folder_leave_no_flag(self):
        self.flags((
            'tar -xf "$V"',
            'unzip "$V"',
            'curl -O "$V"',
            'wget "$V"',
            'ln -s "$V"',
            'echo a | xargs git rm',
        ), False)

    def test_a_relative_target_of_execdir_leaves_no_flag(self):
        self.flags((
            'find . -execdir touch f \\;',
            'find -execdir touch f \\;',
            'find src -name "$N" -execdir rm f \\;',
            'find "$P" -execdir touch f \\;',
            'cd "$P"; find . -execdir touch f \\;',
            'cd "$P"; find -execdir touch f \\;',
        ), False)
        for before in ("", 'cd "$P"; ', 'cd "$(mktemp -d)" && '):
            for opts in ("", "-L ", "-H ", "-P ", "-L -H "):
                for starts in ("", ". ", "WS/src ", '"$Q" ', "/tmp/other ", "WS/src sub ", '"$Q" WS/src ', '/tmp/other "$Q" '):
                    for act in ("-execdir", "-okdir"):
                        self.flags(("%sfind %s%s-type f %s touch f \\;" % (before, opts, starts, act),), False)
        self.flags((
            'find "$P" -execdir sh -c "touch f" \\;',
            'find "$P" -execdir env touch sub/f +',
            'find "$P" -execdir touch f "$V" \\;',
            'find "$P" -exec find sub -execdir touch f \\; \\;',
            'find "$P" -execdir touch f \\; ; cd "$P"; touch f',
        ), False)

    def test_an_unreadable_target_of_execdir_and_the_rest_of_the_line_keep_the_general_rule(self):
        self.flags((
            'find . -execdir rm "$V" \\;',
            'find -L "$P" -okdir rm "$V" \\;',
            'find . -execdir grep x f \\; ; cd "$P"; touch f',
            'find -L WS/src "$Q" -execdir grep x f \\; ; cd "$P"; touch f',
            'find . -execdir touch WS-other/f \\; ; cd "$P"; touch f',   # beside the workspace; `/tmp/...` is not absolute on Windows
            'cd "$P"; find . -execdir grep x f \\; -exec touch f \\;',
        ), True)
        self.assertIsNone(self.decide("find . -execdir touch WS-other/f \\;"))

    def test_the_reason_names_the_unknown_directory_and_the_way_out(self):
        payload = {"tool_input": {"command": 'cd "$P"; mv x gone'}, "cwd": self.ws, "workspace": self.ws}
        out = io.StringIO()
        with mock.patch.object(sys, "stdin", mock.Mock(buffer=io.BytesIO(json.dumps(payload).encode()))), redirect_stdout(out):
            self.assertEqual(swg.main([]), 0)
        got = json.loads(out.getvalue())
        reason = got["hookSpecificOutput"]["permissionDecisionReason"]
        self.assertIs(got["unresolved"], True)
        self.assertIn("(mv: gone in an unknown directory (unresolved))", reason)
        self.assertIn("write the path literally or use the edit/write tool", reason)


if __name__ == "__main__":
    unittest.main()
