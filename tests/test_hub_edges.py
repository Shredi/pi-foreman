"""Guard tests for two cut import edges (docs/development.md test map) and the equality of derive_key's private copy.

The AST guard sees top-level and nested `import`/`from` statements and `importlib.import_module("<literal>")` calls.
"""
import ast
import os
import sys
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parent.parent / "scripts"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))
import foreman_config  # noqa: E402
import safe_ops  # noqa: E402


def imported_modules(path):
    """Top-level names of every module a file imports (statements anywhere, literal import_module calls)."""
    tree = ast.parse(Path(path).read_text(encoding="utf-8"))
    out = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            out.update(a.name.split(".")[0] for a in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module and not node.level:
            out.add(node.module.split(".")[0])
        elif isinstance(node, ast.Call) and node.args and isinstance(node.args[0], ast.Constant) \
                and isinstance(node.args[0].value, str):
            fn = node.func
            name = fn.attr if isinstance(fn, ast.Attribute) else getattr(fn, "id", "")
            if name in ("import_module", "__import__"):
                out.add(node.args[0].value.split(".")[0])
    return out


class HubEdges(unittest.TestCase):
    def test_findings_does_not_import_review_bench(self):
        self.assertNotIn("foreman_review_bench", imported_modules(SCRIPTS / "foreman_findings.py"))

    def test_config_does_not_import_safe_ops(self):
        self.assertNotIn("safe_ops", imported_modules(SCRIPTS / "foreman_config.py"))

    def test_guard_sees_nested_and_literal_imports(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "m.py"
            p.write_text("def f():\n    import aa\n    from bb import c\n    importlib.import_module('cc.d')\n", "utf-8")
            self.assertEqual(imported_modules(p), {"aa", "bb", "cc"})


class DeriveKeyEquality(unittest.TestCase):
    def test_case_insensitive_flag_equal(self):
        self.assertEqual(foreman_config._CASE_INSENSITIVE, safe_ops.CASE_INSENSITIVE)

    def test_derive_key_matches_safe_ops_norm(self):
        import hashlib
        paths = ["/Tmp/MixedCase/Repo", "relative/Sub", "../up/Dir", "/tmp/trail/slash/", "Rel/../Other/"]
        if sys.platform == "win32":
            paths += ["C:\\Users\\Me\\Repo", "c:\\users\\me\\repo\\", "D:/Work/Repo"]
        for p in paths:
            real = os.path.realpath(os.path.abspath(p))
            base = os.path.basename(real.rstrip("/\\")) or "root"
            want = foreman_config.sanitize_key(
                "%s-%s" % (base, hashlib.sha1(safe_ops.norm(real).encode("utf-8")).hexdigest()[:8]))
            self.assertEqual(foreman_config.derive_key(p), want, p)

    def test_norm_copy_equals_safe_ops(self):
        for p in ["/A/b", "x/Y", "..\\Z"]:
            self.assertEqual(foreman_config._norm(p), safe_ops.norm(p))


if __name__ == "__main__":
    unittest.main()
