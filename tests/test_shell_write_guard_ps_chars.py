"""Pin the separate write guard's PowerShell reader (2b1e618045). No command is executed."""
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import shell_write_guard as swg  # noqa: E402


class PowerShellCharacterGaps(unittest.TestCase):
    def test_known_gaps_2b1e618045_and_blocked_twins(self):
        with tempfile.TemporaryDirectory() as root:
            target = "example.txt"
            plain = f"Set-Content {target} x"
            # Known gap 2b1e618045: each of these forms passes this reader only; the plain twin is refused.
            for label, line, twin in [
                ("quote class", f"& ‘Set-Content’ {target} x", f"& 'Set-Content' {target} x"),
                ("NBSP", f"Set-Content\u00a0{target} x", plain),
                ("NEL", f"Set-Content\u0085{target} x", plain),
                ("vertical tab", f"Set-Content\v{target} x", plain),
                ("bare CR", f"Get-Date\r{plain}", f"Get-Date\n{plain}"),
                ("bare CR comment", f"Get-Date # comment\r{plain}", f"Get-Date # comment\n{plain}"),
                ("glued dot", f".'Set-Content' {target} x", f". 'Set-Content' {target} x"),
                ("backtick before space", f"Get-Date; ` {plain}", f"Get-Date; {plain}"),
            ]:
                with self.subTest(label=label):
                    self.assertIsNone(swg.decide(line, root, root, shell="powershell"))
                    self.assertEqual(swg.decide(twin, root, root, shell="powershell")[0], "set-content")

    def test_quote_only_on_path_and_dashes_already_refused(self):
        with tempfile.TemporaryDirectory() as root:
            for line, kind in [
                ("Set-Content ‘example.txt’ x", "set-content"),
                ("Set-Content “example.txt” x", "set-content"),
                ("Set-Content –Path example.txt x", "set-content"),
                ("Set-Content –Path:example.txt x", "set-content"),
                ("Get-Date > ‘example.txt’", "redirect"),
            ]:
                with self.subTest(kind=kind, line=line):
                    self.assertEqual(swg.decide(line, root, root, shell="powershell")[0], kind)
