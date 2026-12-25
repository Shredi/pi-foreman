"""keepalive.enabled is the only warming switch, for a TTL above 10 seconds (docs/cache.md)."""
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import foreman_config as fc  # noqa: E402

P = "claude-bridge"


def cfg(ttl=3600, **keepalive):
    return {"providers": {P: {"cache": {"ttlSeconds": ttl, "keepalive": keepalive}}}}


class KeepaliveSwitchTest(unittest.TestCase):
    def test_keepalive_enabled_is_the_only_switch(self):
        self.assertTrue(fc.warm_policy(cfg(enabled=True), P, "m", None)["keepaliveOwned"])
        self.assertFalse(fc.warm_policy(cfg(), P, "m", None)["keepaliveOwned"])
        self.assertFalse(fc.warm_policy(cfg(enabled=False), P, "m", None)["keepaliveOwned"])
        self.assertFalse(fc.warm_policy(cfg(ttl=10, enabled=True), P, "m", None)["keepaliveOwned"])
        self.assertTrue(fc.warm_policy(cfg(ttl=11, enabled=True), P, "m", None)["keepaliveOwned"])


if __name__ == "__main__":
    unittest.main()
