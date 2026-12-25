"""The keep-alive has one switch, `keepalive.enabled`: the Python policy mirror."""
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import foreman_config as fc  # noqa: E402

P = "claude-bridge"


def cfg(**cache):
    return {"providers": {P: {"cache": cache}}}


class KeepaliveOffTest(unittest.TestCase):
    def test_keepalive_enabled_false_still_switches_off(self):
        c = cfg(ttlSeconds=300, keepalive={"enabled": False})
        self.assertFalse(fc.warm_policy(c, P, "m", None)["keepaliveOwned"])


class CustomProviderKeepaliveTest(unittest.TestCase):
    def custom(self, **cache):
        return {"providers": {"my-proxy": {"cache": cache}}}

    def test_off_without_the_key(self):
        c = self.custom(ttlSeconds=300)
        self.assertFalse(fc.cache_policy(c, "my-proxy", "m")["enabled"])
        self.assertFalse(fc.warm_policy(c, "my-proxy", "m")["keepaliveOwned"])

    def test_on_with_the_key(self):
        c = self.custom(ttlSeconds=300, keepalive={"enabled": True})
        self.assertTrue(fc.warm_policy(c, "my-proxy", "m")["keepaliveOwned"])

    def test_built_in_providers_on_by_default_off_with_false(self):
        for prov, model in (("claude-bridge", "m"), ("github-copilot", "claude-sonnet-5-5")):
            self.assertTrue(fc.warm_policy({}, prov, model)["keepaliveOwned"], prov)
            off = {"providers": {prov: {"cache": {"keepalive": {"enabled": False}}}}}
            self.assertFalse(fc.warm_policy(off, prov, model)["keepaliveOwned"], prov)


if __name__ == "__main__":
    unittest.main()
