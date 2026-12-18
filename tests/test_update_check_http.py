"""Exercise the update check's real urllib client without using the npm registry."""
from __future__ import annotations

import json
import socket
import sys
import threading
import unittest
import urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import foreman_update_check as uc


class RegistryHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/@scope%2Fname" and self.headers.get("Accept") == "application/json":
            status, body = 200, b'{"dist-tags":{"latest":"1.0.0"}}'
        elif self.path == "/bad-json":
            status, body = 200, b"not JSON"
        else:
            status, body = 404, b"missing"
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):
        pass


class UpdateCheckHTTPTest(unittest.TestCase):
    def setUp(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), RegistryHandler)
        self.addCleanup(server.server_close)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01})
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        registry = mock.patch.object(uc, "REGISTRY", f"http://127.0.0.1:{server.server_port}/")
        registry.start()
        self.addCleanup(registry.stop)
        # Do not let host proxy settings intercept this local fixture.
        proxy = mock.patch.dict("os.environ", {"no_proxy": "127.0.0.1"})
        proxy.start()
        self.addCleanup(proxy.stop)

    def test_scoped_http_200_json(self):
        self.assertEqual(uc.fetch("@scope/name"), {"dist-tags": {"latest": "1.0.0"}})

    def test_non_2xx(self):
        with self.assertRaises(urllib.error.HTTPError) as raised:
            uc.fetch("missing")
        self.addCleanup(raised.exception.close)
        self.assertEqual(raised.exception.code, 404)
        self.assertEqual(uc.check({"name": "missing"})["error"], "HTTP 404")

    def test_invalid_json(self):
        with self.assertRaises(json.JSONDecodeError):
            uc.fetch("bad-json")
        self.assertEqual(uc.check({"name": "bad-json"})["error"], "registry unreachable (JSONDecodeError)")

    def test_unreachable(self):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            with mock.patch.object(uc, "REGISTRY", f"http://127.0.0.1:{sock.getsockname()[1]}/"):
                with self.assertRaises(urllib.error.URLError):
                    uc.fetch("unreachable")
                self.assertEqual(uc.check({"name": "unreachable"})["error"], "registry unreachable (URLError)")


if __name__ == "__main__":
    unittest.main()
