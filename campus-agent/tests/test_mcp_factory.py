"""Offline tests for backend selection and the lazy MCP transport.

Every MCP session here is a fake SDK object; no real MCP client, child process,
socket or school page is touched.  These tests do not claim that a live MCP
connection or school integration has been exercised.  The fake SDK is injected
through ``McpTransport(sdk_loader=...)``; the fake transport is injected through
``build_backend(..., mcp_transport=...)``.
"""

from __future__ import annotations

import asyncio
import contextlib
import io
import os
import sys
import unittest
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from eit_campus.__main__ import build_parser, main  # noqa: E402
from eit_campus.backends import (  # noqa: E402
    DEFAULT_UID,
    BackendError,
    CampusBackend,
    LocalSchoolBackend,
)
from eit_campus.backends import mcp_transport  # noqa: E402
from eit_campus.backends.factory import (  # noqa: E402
    build_backend,
    mcp_endpoint,
    resolve_backend_name,
)
from eit_campus.backends.mcp_transport import McpTransport  # noqa: E402

DAY = "2026-12-08"
PREVIEW = "羽毛球馆 · 2026-12-08 · 3号场 09:00-10:00"


def booking_args(**overrides):
    args = {
        "venue": "羽毛球馆",
        "day": DAY,
        "court": "3号场",
        "start": "09:00",
        "expected": PREVIEW,
        "ground": "3号场",
    }
    args.update(overrides)
    return args


class FakeSession:
    """One fake ``ClientSession`` with an observable initialize/call/close log."""

    def __init__(self, sdk, read, write):
        self.sdk = sdk
        self.read = read
        self.write = write
        self.initialized = 0
        self.calls = []
        self.closed = 0

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_exc):
        self.closed += 1

    async def initialize(self):
        self.initialized += 1
        if self.sdk.init_error is not None:
            raise self.sdk.init_error

    async def call_tool(self, name, arguments):
        self.calls.append((name, dict(arguments)))
        if self.sdk.call_delay:
            await asyncio.sleep(self.sdk.call_delay)
        if self.sdk.tool_error is not None:
            raise self.sdk.tool_error
        return self.sdk.result


class FakeSdk:
    """In-memory stand-in for the official ``mcp`` module surface we import."""

    def __init__(self):
        self.stdio_calls = []
        self.http_calls = []
        self.sessions = []
        self.exited = 0
        self.init_error = None
        self.tool_error = None
        self.call_delay = 0.0
        self.result = SimpleNamespace(
            structuredContent={"ok": True}, content=[], isError=False
        )
        self.ClientSession = self._make_session
        self.StdioServerParameters = self._make_params

    @staticmethod
    def _make_params(command, args):
        return SimpleNamespace(command=command, args=list(args))

    def _make_session(self, read, write):
        session = FakeSession(self, read, write)
        self.sessions.append(session)
        return session

    def stdio_client(self, params):
        return self._stdio(params)

    @asynccontextmanager
    async def _stdio(self, params):
        self.stdio_calls.append(params)
        try:
            yield object(), object()
        finally:
            self.exited += 1

    def streamablehttp_client(self, url):
        return self._http(url)

    @asynccontextmanager
    async def _http(self, url):
        self.http_calls.append(url)
        try:
            yield object(), object(), lambda: "fake-session-id"
        finally:
            self.exited += 1


class ShortStreamSdk(FakeSdk):
    """A fake SDK whose client yields a stream tuple that is too short."""

    def stdio_client(self, params):
        return self._short(params)

    @asynccontextmanager
    async def _short(self, params):
        self.stdio_calls.append(params)
        try:
            yield object()
        finally:
            self.exited += 1


class FakeTransport:
    """A fake ``McpTransport``: records calls and close, no SDK involved."""

    def __init__(self, result=None):
        self.calls = []
        self.closed = 0
        self.result = {"ok": True} if result is None else result

    async def call_tool(self, name, arguments):
        self.calls.append((name, dict(arguments)))
        return dict(self.result)

    async def close(self):
        self.closed += 1


class BackendSelectionTests(unittest.TestCase):
    def test_default_is_local_and_local_never_imports_the_sdk(self):
        with mock.patch.object(
            mcp_transport,
            "_load_sdk",
            side_effect=AssertionError("local backend must not load the MCP SDK"),
        ):
            backend = build_backend(environ={})
        self.assertIsInstance(backend, LocalSchoolBackend)
        self.assertIsInstance(backend, CampusBackend)
        self.assertEqual(backend.uid, DEFAULT_UID)

    def test_explicit_and_environment_names(self):
        self.assertEqual(resolve_backend_name(None, environ={}), "local")
        self.assertEqual(resolve_backend_name("", environ={}), "local")
        self.assertEqual(resolve_backend_name("MCP ", environ={}), "mcp")
        self.assertEqual(
            resolve_backend_name(None, environ={"EIT_CAMPUS_BACKEND": " mcp "}), "mcp"
        )
        for bad in ("chrome", "remote", "LOCAL-MCP"):
            with self.subTest(bad=bad):
                with self.assertRaises(BackendError) as caught:
                    resolve_backend_name(bad, environ={})
                self.assertEqual(caught.exception.code, "invalid_backend")
        with self.assertRaises(BackendError) as caught:
            resolve_backend_name(None, environ={"EIT_CAMPUS_BACKEND": "remote"})
        self.assertEqual(caught.exception.code, "invalid_backend")

    def test_local_ignores_leftover_mcp_environment(self):
        backend = build_backend(
            "local",
            environ={
                "EIT_CAMPUS_BACKEND": "local",
                "EIT_CAMPUS_MCP_COMMAND": "python -m leftover",
                "EIT_CAMPUS_MCP_URL": "https://leftover.invalid/mcp",
            },
        )
        self.assertIsInstance(backend, LocalSchoolBackend)

    def test_endpoint_merging_and_exclusivity(self):
        self.assertEqual(mcp_endpoint(environ={}), (None, None))
        self.assertEqual(
            mcp_endpoint(environ={"EIT_CAMPUS_MCP_COMMAND": "  python -m x  "}),
            ("python -m x", None),
        )
        self.assertEqual(
            mcp_endpoint("python -m cli", None, environ={"EIT_CAMPUS_MCP_URL": "https://x"}),
            ("python -m cli", None),
        )
        self.assertEqual(mcp_endpoint(None, None, environ={}), (None, None))
        self.assertEqual(
            mcp_endpoint("", "https://example.invalid/mcp", environ={}),
            (None, "https://example.invalid/mcp"),
        )
        with self.assertRaises(BackendError) as caught:
            mcp_endpoint(
                "python -m x", "https://example.invalid/mcp", environ={}
            )
        self.assertEqual(caught.exception.code, "mcp_configuration")
        with self.assertRaises(BackendError) as caught:
            mcp_endpoint(
                environ={
                    "EIT_CAMPUS_MCP_COMMAND": "python -m x",
                    "EIT_CAMPUS_MCP_URL": "https://example.invalid/mcp",
                }
            )
        self.assertEqual(caught.exception.code, "mcp_configuration")

    def test_mcp_backend_requires_one_endpoint(self):
        for environ in ({}, {"EIT_CAMPUS_BACKEND": "mcp"}):
            with self.subTest(environ=environ):
                with self.assertRaises(BackendError) as caught:
                    build_backend("mcp", environ=environ)
                self.assertEqual(caught.exception.code, "mcp_configuration")
                self.assertIn("MCP", str(caught.exception))

    def test_mcp_backend_accepts_a_fake_transport(self):
        fake = FakeTransport()
        backend = build_backend("mcp", environ={}, mcp_transport=fake)
        self.assertIsInstance(backend, CampusBackend)

    def test_rejects_unusable_transport_and_approval(self):
        with self.assertRaises(BackendError) as caught:
            build_backend("mcp", environ={}, mcp_transport=object())
        self.assertEqual(caught.exception.code, "invalid_transport")
        with self.assertRaises(BackendError) as caught:
            build_backend("mcp", environ={}, mcp_transport=FakeTransport(), mcp_approve="yes")
        self.assertEqual(caught.exception.code, "invalid_transport")


class McpTransportConfigurationTests(unittest.IsolatedAsyncioTestCase):
    def test_missing_sdk_is_a_safe_chinese_error(self):
        with mock.patch.dict(sys.modules, {"mcp": None}):
            with self.assertRaises(BackendError) as caught:
                mcp_transport._load_sdk()
        self.assertEqual(caught.exception.code, "mcp_sdk_missing")
        self.assertIn("MCP", str(caught.exception))
        self.assertIn("mcp", str(caught.exception))

    def test_configuration_errors_do_not_echo_the_endpoint(self):
        command = "python -m secret_server --token hunter2"
        with self.assertRaises(BackendError) as caught:
            McpTransport(command=command, url="https://example.invalid/mcp")
        self.assertEqual(caught.exception.code, "mcp_configuration")
        self.assertNotIn("hunter2", str(caught.exception))

        with self.assertRaises(BackendError) as caught:
            McpTransport()
        self.assertEqual(caught.exception.code, "mcp_configuration")

        for bad in ("", "   ", []):
            with self.subTest(command=bad):
                with self.assertRaises(BackendError) as caught:
                    McpTransport(command=bad)
                self.assertEqual(caught.exception.code, "mcp_configuration")

    def test_url_validation_refuses_credentials_and_non_http(self):
        with self.assertRaises(BackendError) as caught:
            McpTransport(url="https://user:hunter2@example.invalid/mcp")
        self.assertEqual(caught.exception.code, "mcp_configuration")
        self.assertNotIn("hunter2", str(caught.exception))
        for bad in (
            "file:///tmp/mcp.sock",
            "example.invalid/mcp",
            "ftp://example.invalid/mcp",
            "https://",
            "   ",
        ):
            with self.subTest(url=bad):
                with self.assertRaises(BackendError) as caught:
                    McpTransport(url=bad)
                self.assertEqual(caught.exception.code, "mcp_configuration")

    def test_rejects_bad_loader_and_timeout(self):
        with self.assertRaises(BackendError) as caught:
            McpTransport(command="python -m x", sdk_loader="nope")
        self.assertEqual(caught.exception.code, "invalid_transport")
        for timeout in (0, -1, "60", True):
            with self.subTest(timeout=timeout):
                with self.assertRaises(BackendError) as caught:
                    McpTransport(command="python -m x", timeout=timeout)
                self.assertEqual(caught.exception.code, "mcp_configuration")

    async def test_closed_transport_refuses_everything(self):
        sdk = FakeSdk()
        transport = McpTransport(command="python -m x", sdk_loader=lambda: sdk)
        await transport.close()
        await transport.close()
        self.assertTrue(transport.closed)
        with self.assertRaises(BackendError) as caught:
            await transport.initialize()
        self.assertEqual(caught.exception.code, "backend_closed")
        with self.assertRaises(BackendError) as caught:
            await transport.call_tool("venue_slots", {})
        self.assertEqual(caught.exception.code, "backend_closed")
        self.assertEqual(sdk.sessions, [])


class McpTransportSessionTests(unittest.IsolatedAsyncioTestCase):
    def make(self, sdk, **options):
        options.setdefault("sdk_loader", lambda: sdk)
        transport = McpTransport(**options)
        self.addAsyncCleanup(transport.close)
        return transport

    async def test_stdio_session_is_initialized_once_and_closed(self):
        sdk = FakeSdk()
        sdk.result = SimpleNamespace(
            structuredContent={"venue": "羽毛球馆"}, content=[], isError=False
        )
        transport = self.make(
            sdk, command=r'"C:\Program Files\Python\python.exe" -m eit_mcp_server'
        )
        self.assertEqual(transport.mode, "stdio")

        payload = await transport.call_tool("venue_slots", {"venue": "羽毛球馆"})
        self.assertEqual(payload, {"venue": "羽毛球馆"})
        self.assertEqual(sdk.stdio_calls[0].command, r"C:\Program Files\Python\python.exe")
        self.assertEqual(sdk.stdio_calls[0].args, ["-m", "eit_mcp_server"])
        self.assertEqual(sdk.http_calls, [])
        session = sdk.sessions[0]
        self.assertEqual(session.initialized, 1)
        self.assertEqual(session.calls, [("venue_slots", {"venue": "羽毛球馆"})])

        await transport.call_tool("venue_slots", {})
        self.assertEqual(session.initialized, 1, "the session must be reused")
        self.assertEqual(len(sdk.sessions), 1)

        await transport.close()
        await transport.close()
        self.assertEqual(session.closed, 1)
        self.assertEqual(sdk.exited, 1)

    async def test_http_session_uses_streamable_http_client(self):
        sdk = FakeSdk()
        transport = self.make(sdk, url="https://mcp.example.invalid/mcp")
        self.assertEqual(transport.mode, "http")
        await transport.initialize()
        self.assertEqual(sdk.http_calls, ["https://mcp.example.invalid/mcp"])
        self.assertEqual(sdk.stdio_calls, [])
        await transport.close()
        self.assertEqual(sdk.exited, 1)

    async def test_sequence_command_and_short_stream(self):
        sdk = FakeSdk()
        transport = self.make(sdk, command=["python", "-m", "fake"])
        await transport.initialize()
        self.assertEqual(sdk.stdio_calls[0].command, "python")
        self.assertEqual(sdk.stdio_calls[0].args, ["-m", "fake"])
        await transport.close()

        short = ShortStreamSdk()
        broken = self.make(short, command="python -m fake")
        with self.assertRaises(BackendError) as caught:
            await broken.call_tool("venue_slots", {})
        self.assertEqual(caught.exception.code, "mcp_transport")
        self.assertEqual(short.exited, 1)

    async def test_json_text_content_is_returned_as_structured(self):
        sdk = FakeSdk()
        sdk.result = SimpleNamespace(
            structuredContent=None,
            content=[SimpleNamespace(text='{"status": "ok", "slots": []}')],
            isError=False,
        )
        payload = await self.make(sdk, command="python -m fake").call_tool(
            "venue_slots", {}
        )
        self.assertEqual(payload, {"status": "ok", "slots": []})

    async def test_plain_text_content_is_bounded(self):
        sdk = FakeSdk()
        sdk.result = SimpleNamespace(
            structuredContent=None,
            content=[SimpleNamespace(text="场地暂时不可用")],
            isError=False,
        )
        payload = await self.make(sdk, command="python -m fake").call_tool(
            "venue_slots", {}
        )
        self.assertEqual(payload, {"content": "场地暂时不可用"})
        self.assertNotIn("truncated", payload)

        long_text = "x" * (mcp_transport.MAX_CONTENT_CHARS + 25)
        sdk.result = SimpleNamespace(
            structuredContent=None,
            content=[SimpleNamespace(text=long_text)],
            isError=False,
        )
        bounded = await self.make(sdk, command="python -m fake").call_tool(
            "venue_slots", {}
        )
        self.assertEqual(len(bounded["content"]), mcp_transport.MAX_CONTENT_CHARS)
        self.assertTrue(bounded["truncated"])

    async def test_empty_and_error_results_are_safe(self):
        sdk = FakeSdk()
        sdk.result = SimpleNamespace(structuredContent=None, content=[], isError=False)
        with self.assertRaises(BackendError) as caught:
            await self.make(sdk, command="python -m fake").call_tool("venue_slots", {})
        self.assertEqual(caught.exception.code, "mcp_result")

        sdk.result = SimpleNamespace(
            structuredContent=None,
            content=[SimpleNamespace(text="server failure token=hunter2")],
            isError=True,
        )
        with self.assertRaises(BackendError) as caught:
            await self.make(sdk, command="python -m fake").call_tool("venue_slots", {})
        self.assertEqual(caught.exception.code, "mcp_tool_failed")
        self.assertNotIn("hunter2", str(caught.exception))

    async def test_oversized_structured_result_is_refused(self):
        sdk = FakeSdk()
        sdk.result = SimpleNamespace(
            structuredContent={"blob": "x" * (mcp_transport.MAX_STRUCTURED_CHARS + 1)},
            content=[],
            isError=False,
        )
        with self.assertRaises(BackendError) as caught:
            await self.make(sdk, command="python -m fake").call_tool("venue_slots", {})
        self.assertEqual(caught.exception.code, "mcp_result_too_large")

    async def test_transport_exception_is_wrapped_without_its_text(self):
        sdk = FakeSdk()
        sdk.tool_error = RuntimeError("socket closed token=hunter2")
        with self.assertRaises(BackendError) as caught:
            await self.make(sdk, command="python -m fake").call_tool("venue_slots", {})
        self.assertEqual(caught.exception.code, "mcp_tool_failed")
        self.assertNotIn("socket closed", str(caught.exception))
        self.assertNotIn("hunter2", str(caught.exception))
        self.assertIsInstance(caught.exception.__cause__, RuntimeError)

    async def test_initialize_failure_is_wrapped_and_session_cleaned(self):
        sdk = FakeSdk()
        sdk.init_error = RuntimeError("spawn failed: C:\\private\\path")
        with self.assertRaises(BackendError) as caught:
            await self.make(sdk, command="python -m fake").initialize()
        self.assertEqual(caught.exception.code, "mcp_init_failed")
        self.assertNotIn("private", str(caught.exception))
        self.assertEqual(sdk.exited, 1)

    async def test_call_timeout_is_reported_without_hanging(self):
        sdk = FakeSdk()
        sdk.call_delay = 5
        transport = self.make(sdk, command="python -m fake", timeout=0.02)
        with self.assertRaises(BackendError) as caught:
            await transport.call_tool("venue_slots", {})
        self.assertEqual(caught.exception.code, "mcp_timeout")
        await transport.close()


class McpBackendFactoryTests(unittest.IsolatedAsyncioTestCase):
    async def test_queries_and_prepare_use_whitelisted_tool_names(self):
        fake = FakeTransport({"preview": PREVIEW})
        backend = build_backend("mcp", environ={}, mcp_transport=fake)
        self.addAsyncCleanup(backend.close)

        await backend.venue_availability(sport="羽毛球", day=DAY)
        await backend.venue_slots(venue="羽毛球馆")
        await backend.prepare_booking(
            venue="羽毛球馆", day=DAY, court="3号场", start="09:00"
        )
        await backend.prepare_cancellation(order_number="ORD-1")

        self.assertEqual(
            [name for name, _ in fake.calls],
            [
                "campus_venue_availability",
                "venue_slots",
                "prepare_booking",
                "prepare_booking_cancellation",
            ],
        )
        self.assertEqual(fake.closed, 0)
        await backend.close()
        await backend.close()
        self.assertEqual(fake.closed, 1)
        with self.assertRaises(BackendError) as caught:
            await backend.venue_slots(venue="羽毛球馆")
        self.assertEqual(caught.exception.code, "backend_closed")

    async def test_confirm_is_refused_by_default(self):
        fake = FakeTransport()
        backend = build_backend("mcp", environ={}, mcp_transport=fake)
        self.addAsyncCleanup(backend.close)
        with self.assertRaises(BackendError) as caught:
            await backend.confirm_booking(booking_args())
        self.assertEqual(caught.exception.code, "confirmation_not_approved")
        with self.assertRaises(BackendError) as caught:
            await backend.confirm_cancellation(
                {"order_number": "ORD-1", "expected": PREVIEW}
            )
        self.assertEqual(caught.exception.code, "confirmation_not_approved")
        self.assertEqual(fake.calls, [])

    async def test_explicit_approval_is_the_only_confirmation_path(self):
        seen = []

        async def approve(tool, arguments):
            seen.append((tool, dict(arguments)))
            return True

        fake = FakeTransport({"status": "done", "message": "已提交。"})
        backend = build_backend(
            "mcp", environ={}, mcp_transport=fake, mcp_approve=approve
        )
        self.addAsyncCleanup(backend.close)
        result = await backend.confirm_booking(booking_args())
        self.assertEqual(result, {"status": "done", "message": "已提交。"})
        self.assertEqual(seen, [("confirm_booking", booking_args())])
        self.assertEqual(fake.calls, [("confirm_booking", {})])
        await backend.close()
        self.assertEqual(fake.closed, 1)

    async def test_lazy_sdk_factory_path_and_session_close(self):
        sdk = FakeSdk()
        sdk.result = SimpleNamespace(
            structuredContent={"date": DAY, "slots": []}, content=[], isError=False
        )
        with mock.patch.object(mcp_transport, "_load_sdk", return_value=sdk):
            backend = build_backend(
                "mcp", environ={}, mcp_command="python -m fake_mcp"
            )
            self.addAsyncCleanup(backend.close)
            result = await backend.venue_slots(venue="羽毛球馆", day=DAY)
            self.assertEqual(result, {"date": DAY, "slots": []})

        self.assertEqual(sdk.stdio_calls[0].command, "python")
        self.assertEqual(sdk.stdio_calls[0].args, ["-m", "fake_mcp"])
        self.assertEqual(sdk.sessions[0].calls[0][0], "venue_slots")
        await backend.close()
        self.assertEqual(sdk.sessions[0].closed, 1)
        self.assertEqual(sdk.exited, 1)

    async def test_endpoint_constructs_without_loading_the_sdk(self):
        with mock.patch.object(
            mcp_transport,
            "_load_sdk",
            side_effect=AssertionError("the SDK must stay lazy until a tool call"),
        ):
            backend = build_backend(
                "mcp", environ={}, mcp_url="https://example.invalid/mcp"
            )
            self.addAsyncCleanup(backend.close)
            await backend.close()

    async def test_missing_sdk_surfaces_as_a_safe_backend_error(self):
        with mock.patch.dict(sys.modules, {"mcp": None}):
            backend = build_backend(
                "mcp", environ={}, mcp_command="python -m fake_mcp"
            )
            self.addAsyncCleanup(backend.close)
            with self.assertRaises(BackendError) as caught:
                await backend.venue_slots(venue="羽毛球馆")
        self.assertEqual(caught.exception.code, "mcp_sdk_missing")
        self.assertIn("MCP", str(caught.exception))


class CommandLineBackendTests(unittest.TestCase):
    def test_backend_flags_parse_with_local_default(self):
        args = build_parser().parse_args([])
        self.assertIsNone(args.backend)
        self.assertIsNone(args.mcp_command)
        self.assertIsNone(args.mcp_url)

        args = build_parser().parse_args(
            ["--backend", "mcp", "--mcp-command", "python -m fake"]
        )
        self.assertEqual(args.backend, "mcp")
        self.assertEqual(args.mcp_command, "python -m fake")
        self.assertIsNone(args.mcp_url)

        args = build_parser().parse_args(
            ["--backend", "mcp", "--mcp-url", "https://example.invalid/mcp"]
        )
        self.assertEqual(args.mcp_url, "https://example.invalid/mcp")

    def test_mcp_endpoints_are_mutually_exclusive(self):
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit) as caught:
                build_parser().parse_args(
                    ["--mcp-command", "x", "--mcp-url", "https://example.invalid/mcp"]
                )
        self.assertEqual(caught.exception.code, 2)

    def test_no_unsafe_confirmation_switch_exists(self):
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit):
                build_parser().parse_args(["--allow-unsafe-confirm"])
        options = [
            option
            for action in build_parser()._actions
            for option in action.option_strings
        ]
        self.assertFalse([option for option in options if "unsafe" in option or "approve" in option])

    def test_mcp_without_endpoint_fails_before_state_is_opened(self):
        stderr = io.StringIO()
        with mock.patch.dict(os.environ, {}, clear=True):
            with contextlib.redirect_stderr(stderr):
                code = main(["--backend", "mcp"])
        self.assertEqual(code, 2)
        message = stderr.getvalue()
        self.assertIn("mcp_configuration", message)
        self.assertIn("MCP", message)

    def test_environment_backend_is_honoured(self):
        stderr = io.StringIO()
        with mock.patch.dict(os.environ, {"EIT_CAMPUS_BACKEND": "mcp"}, clear=True):
            with contextlib.redirect_stderr(stderr):
                code = main([])
        self.assertEqual(code, 2)
        self.assertIn("mcp_configuration", stderr.getvalue())

    def test_non_loopback_is_still_refused(self):
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit) as caught:
                main(["--host", "0.0.0.0"])
        self.assertNotEqual(caught.exception.code, 0)


if __name__ == "__main__":
    unittest.main()
