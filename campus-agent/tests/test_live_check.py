"""Offline contract tests for the explicit live-read helper."""

from __future__ import annotations

import importlib.util
from io import StringIO
import json
from pathlib import Path
import unittest
from unittest.mock import patch

import httpx

MODULE_PATH = Path(__file__).resolve().parents[1] / "checks" / "live_read.py"
SPEC = importlib.util.spec_from_file_location("campus_live_read", MODULE_PATH)
assert SPEC and SPEC.loader
live_read = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(live_read)


class LiveReadTests(unittest.IsolatedAsyncioTestCase):
    async def test_uses_absolute_local_base_and_only_two_gets(self) -> None:
        calls = []

        def handler(request: httpx.Request) -> httpx.Response:
            calls.append(request)
            if request.url.path == "/api/v1/health":
                return httpx.Response(200, json={"status": "ok", "chat": False})
            if request.url.path == "/api/v1/venue/availability":
                assert request.url.params["day"] == "2030-01-02"
                assert request.url.params["include_schedule"] == "false"
                return httpx.Response(
                    200,
                    json={"source": "https://booking.eitech.edu.cn/sbms/web/venue/space/index", "availability": []},
                )
            return httpx.Response(500, json={"error": "unexpected"})

        output = StringIO()
        with patch("sys.stdout", output):
            result = await live_read.run(
                "http://127.0.0.1:8790/", "羽毛球", "2030-01-02", transport=httpx.MockTransport(handler)
            )
        self.assertEqual(result, 0)
        self.assertEqual([(r.method, r.url.path) for r in calls], [
            ("GET", "/api/v1/health"), ("GET", "/api/v1/venue/availability")
        ])
        self.assertTrue(all(r.url.host == "127.0.0.1" for r in calls))
        report = json.loads(output.getvalue())
        self.assertEqual(report["chat_requests"], 0)
        self.assertEqual(report["availability_groups"], 0)

    async def test_rejects_remote_or_malformed_service_before_any_request(self) -> None:
        calls = []
        transport = httpx.MockTransport(lambda request: calls.append(request) or httpx.Response(500))
        for url in ("127.0.0.1:8790", "https://example.org", "http://user@127.0.0.1:8790"):
            with self.subTest(url=url), self.assertRaises(ValueError):
                await live_read.run(url, "羽毛球", "2030-01-02", transport=transport)
        self.assertEqual(calls, [])


if __name__ == "__main__":
    unittest.main()
