"""`pi --list-models <query>` with no match (real Pi: one stdout line `No models matching "<query>"`, exit 0, no table)
refuses a remote open `model_unavailable` and spawns nothing."""
from __future__ import annotations

import os
import sys
import unittest
from pathlib import Path
from unittest import mock

TESTS = Path(__file__).resolve().parent
sys.path.insert(0, str(TESTS))
from test_foreman_session_remote import install_script, fsn  # noqa: E402
from test_foreman_session_start_model import StartModelBase  # noqa: E402

NO_MATCH_PI = r'''
import sys
a = sys.argv[1:]
if a[:1] == ["--list-models"]:
    print('No models matching "%s"' % a[1])
    sys.exit(0)
print("pi 9.9.9")
'''


class NoMatchTest(StartModelBase):
    def setUp(self):
        super().setUp()
        install_script(self.pibin, "pi", NO_MATCH_PI)

    def test_no_match_line_refuses_open_and_dry_run(self):
        for over in ({"startModel": "nosuchprov/nosuch-model-9"},):
            for dry in (False, True):
                rc, reply = self.remote("open", self.open_params(dryRun=dry, **over))
                self.assertEqual((rc, reply["code"]), (1, "model_unavailable"), (over, dry))
        self.assertEqual(self.hc_calls("run"), [])
        self.assertFalse((self.radir / "pi-foreman").exists())

    def test_explicit_model_is_not_checked(self):
        for model in ("nosuchprov/nosuch-model-9:high", "nosuch"):
            rc, reply = self.remote("open", self.open_params(dryRun=True, model=model))
            self.assertEqual((rc, reply["status"]), (0, "dryRun"), (model, reply))

    def test_rows_are_empty_only_for_the_no_match_line(self):
        # list_models_rows runs in this process: put the fake pi first on this process's PATH, not only the child's
        with mock.patch.dict(os.environ, {"PATH": self.path(hc=False, app=False)}):
            self.assertEqual(fsn.list_models_rows("nosuchprov/nosuch-model-9"), [])


if __name__ == "__main__":
    unittest.main()
