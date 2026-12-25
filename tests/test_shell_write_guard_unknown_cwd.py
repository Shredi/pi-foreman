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
