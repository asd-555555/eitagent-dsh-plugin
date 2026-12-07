"""Lazy MCP client transport for the reserved ``mcp`` campus backend.

The official MCP Python SDK is an optional dependency: it is imported only when a
tool call first needs a session, so the default ``local`` backend and its tests run
without it.  The transport supports exactly two shapes, both of which are opened
inside the running event loop:

* stdio, from a command line (``--mcp-command``), and
* streamable HTTP, from an ``http(s)`` URL (``--mcp-url``).

Nothing here prints a command line, URL, header or token.  Errors carry a
whitelisted tool name and, at most, the exception type of a failed call, so a
secret cannot leak into an HTTP ``{code, error}`` response or a startup message.

Tests inject a fake SDK through ``sdk_loader`` (or a fake ``call_tool`` through
``McpCampusBackend``) and never open a real session.  This module deliberately
makes no claim that a live MCP server has been exercised.
"""

from __future__ import annotations

import asyncio
import json
import os
import shlex
from collections.abc import Mapping, Sequence
from contextlib import AsyncExitStack
from types import SimpleNamespace
from urllib.parse import urlsplit

from .errors import BackendError

DEFAULT_TIMEOUT_SECONDS = 60.0
MAX_CONTENT_CHARS = 8192
MAX_STRUCTURED_CHARS = 512 * 1024
_SDK_MISSING = (
    "未安装官方 MCP Python SDK（可选依赖 mcp），MCP 后端暂不可用。"
    "可运行 pip install \"eit-campus-agent[mcp]\" 安装后重试。"
)


def _load_sdk():
    """Import the official MCP Python SDK at first use, never at import time.

    A missing or broken optional install is reported as a safe Chinese backend
    error; the original import exception stays chained for local debugging but is
    not part of the message that reaches a caller.
    """

    try:
        from mcp import ClientSession, StdioServerParameters
        from mcp.client.stdio import stdio_client
        from mcp.client.streamable_http import streamablehttp_client
    except Exception as issue:  # optional extra or a broken install
        raise BackendError("mcp_sdk_missing", _SDK_MISSING) from issue
    return SimpleNamespace(
        ClientSession=ClientSession,
        StdioServerParameters=StdioServerParameters,
        stdio_client=stdio_client,
        streamablehttp_client=streamablehttp_client,
    )


def _unquote(token):
    if len(token) >= 2 and token[0] == token[-1] and token[0] in ("'", '"'):
        return token[1:-1]
    return token


def _split_command(value):
    """Split a stdio command line into ``(command, args)`` without a shell."""

    if isinstance(value, os.PathLike):
        value = str(value)
    if isinstance(value, str):
        text = value.strip()
        if not text:
            raise BackendError("mcp_configuration", "MCP stdio 启动命令不能为空。")
        tokens = [_unquote(token) for token in shlex.split(text, posix=False)]
    elif isinstance(value, Sequence) and not isinstance(value, (bytes, bytearray)):
        tokens = [str(token).strip() for token in value]
    else:
        raise BackendError("mcp_configuration", "MCP stdio 启动命令必须是文本或参数列表。")
    tokens = [token for token in tokens if token]
    if not tokens:
        raise BackendError("mcp_configuration", "MCP stdio 启动命令不能为空。")
    return tokens[0], tuple(tokens[1:])


def _http_url(value):
    """Accept only a complete http(s) URL and refuse embedded credentials."""

    if not isinstance(value, str):
        raise BackendError("mcp_configuration", "MCP HTTP 地址必须是文本。")
    text = value.strip()
    if not text:
        raise BackendError("mcp_configuration", "MCP HTTP 地址不能为空。")
    try:
        parts = urlsplit(text)
    except ValueError:
        raise BackendError("mcp_configuration", "MCP HTTP 地址格式无效。") from None
    if parts.scheme not in ("http", "https") or not parts.netloc:
        raise BackendError(
            "mcp_configuration", "MCP HTTP 地址必须是 http:// 或 https:// 开头的完整地址。"
        )
    if parts.username is not None or parts.password is not None:
        raise BackendError("mcp_configuration", "MCP HTTP 地址不能包含账号或令牌。")
    return text


def _content_text(content):
    """Collect text blocks from a ``CallToolResult.content`` list."""

    if isinstance(content, str):
        return content
    if not isinstance(content, (list, tuple)):
        return ""
    chunks = []
    for item in content:
        if isinstance(item, Mapping):
            text = item.get("text")
        else:
            text = getattr(item, "text", None)
        if isinstance(text, str) and text:
            chunks.append(text)
    return "\n".join(chunks)


def _json_object(text):
    stripped = text.strip()
    if not stripped or stripped[0] not in "{[":
        return None
    try:
        parsed = json.loads(stripped)
    except (TypeError, ValueError):
        return None
    return parsed if isinstance(parsed, Mapping) else None


def _bounded_mapping(tool, payload):
    """Keep a structured result JSON-serialisable and below a hard size bound."""

    try:
        encoded = json.dumps(payload, ensure_ascii=False, default=str)
    except (TypeError, ValueError):
        raise BackendError(
            "mcp_result", f"MCP 工具「{tool}」返回了无法读取的结果。"
        ) from None
    if len(encoded) > MAX_STRUCTURED_CHARS:
        raise BackendError(
            "mcp_result_too_large", f"MCP 工具「{tool}」返回结果过大，未继续处理。"
        )
    return payload


def _result_payload(tool, result):
    """Return ``structuredContent`` or a bounded JSON object for one tool call."""

    if isinstance(result, Mapping):
        return _bounded_mapping(tool, dict(result))
    structured = getattr(result, "structuredContent", None)
    if structured is None:
        structured = getattr(result, "structured_content", None)
    if isinstance(structured, Mapping):
        return _bounded_mapping(tool, dict(structured))
    if bool(getattr(result, "isError", False) or getattr(result, "is_error", False)):
        # The error text may quote server paths or tokens; report the tool only.
        raise BackendError("mcp_tool_failed", f"MCP 工具「{tool}」返回了错误结果。")
    text = _content_text(getattr(result, "content", None))
    if text:
        parsed = _json_object(text)
        if parsed is not None:
            return _bounded_mapping(tool, parsed)
        payload = {"content": text[:MAX_CONTENT_CHARS]}
        if len(text) > MAX_CONTENT_CHARS:
            payload["truncated"] = True
        return payload
    raise BackendError("mcp_result", f"MCP 工具「{tool}」没有返回结构化结果。")


async def _quiet_close(stack):
    if stack is None:
        return
    try:
        await stack.aclose()
    except Exception:
        # Shutdown must not fail because the server already went away.
        return


class McpTransport:
    """One lazily opened MCP session: ``initialize``, ``call_tool``, ``close``.

    The session is created inside the event loop that first calls a tool, because
    an MCP client session cannot be moved between loops.  ``initialize`` exists for
    callers that want to surface a connection error before serving; the backend
    itself simply lets the first query open the session.
    """

    def __init__(
        self,
        *,
        command=None,
        url=None,
        timeout=DEFAULT_TIMEOUT_SECONDS,
        sdk_loader=None,
    ):
        if command is not None and url is not None:
            raise BackendError(
                "mcp_configuration", "MCP 后端只能配置 stdio 命令或 HTTP 地址，二选一。"
            )
        if command is None and url is None:
            raise BackendError(
                "mcp_configuration",
                "MCP 后端需要 --mcp-command 或 --mcp-url"
                "（或 EIT_CAMPUS_MCP_COMMAND / EIT_CAMPUS_MCP_URL）。",
            )
        if sdk_loader is not None and not callable(sdk_loader):
            raise BackendError("invalid_transport", "MCP SDK 加载器必须是可调用对象。")
        if not isinstance(timeout, (int, float)) or isinstance(timeout, bool) or timeout <= 0:
            raise BackendError("mcp_configuration", "MCP 超时必须是正数秒。")
        self._url = None
        self._command = None
        self._args = ()
        if url is not None:
            self._url = _http_url(url)
        else:
            self._command, self._args = _split_command(command)
        self._timeout = float(timeout)
        self._sdk_loader = sdk_loader
        self._session = None
        self._stack = None
        self._loop = None
        self._closed = False

    @property
    def mode(self):
        """``"stdio"`` or ``"http"``; never the command line or URL text."""

        return "http" if self._url is not None else "stdio"

    @property
    def closed(self):
        return self._closed

    async def __aenter__(self):
        await self.initialize()
        return self

    async def __aexit__(self, *_exc):
        await self.close()

    async def initialize(self):
        """Open and initialize the session once; safe to call repeatedly."""

        if self._closed:
            raise BackendError("backend_closed", "MCP 传输已关闭，请重新启动服务。")
        await self._ensure_session()

    async def call_tool(self, name, arguments=None):
        """Call one tool and return a structured mapping or a bounded JSON object."""

        if self._closed:
            raise BackendError("backend_closed", "MCP 传输已关闭，请重新启动服务。")
        if not isinstance(name, str) or not name:
            raise BackendError("unknown_tool", "MCP 后端不允许调用这个工具。")
        if arguments is None:
            params = {}
        elif isinstance(arguments, Mapping):
            params = dict(arguments)
        else:
            raise BackendError("invalid_argument", "MCP 工具参数必须是参数映射。")
        session = await self._ensure_session()
        try:
            result = await asyncio.wait_for(
                session.call_tool(name, params), self._timeout
            )
        except TimeoutError as issue:
            raise BackendError(
                "mcp_timeout", f"MCP 工具「{name}」在等待时间内未完成。"
            ) from issue
        except BackendError:
            raise
        except Exception as issue:
            raise BackendError(
                "mcp_tool_failed",
                f"MCP 工具「{name}」调用失败：{type(issue).__name__}。",
            ) from issue
        return _result_payload(name, result)

    async def close(self):
        """Close the session once; safe to call at shutdown and on a dead server."""

        if self._closed:
            return
        self._closed = True
        stack, self._stack = self._stack, None
        self._session = None
        self._loop = None
        await _quiet_close(stack)

    def _open_sdk(self):
        loader = self._sdk_loader or _load_sdk
        return loader()

    def _client(self, sdk):
        if self._url is not None:
            return sdk.streamablehttp_client(self._url)
        params = sdk.StdioServerParameters(command=self._command, args=list(self._args))
        return sdk.stdio_client(params)

    async def _ensure_session(self):
        if self._closed:
            raise BackendError("backend_closed", "MCP 传输已关闭，请重新启动服务。")
        loop = asyncio.get_running_loop()
        if self._session is not None and self._loop is loop:
            return self._session
        if self._session is not None:
            # Bound to another event loop: never reuse it across loops.
            self._session = None
            self._stack = None
            self._loop = None
        sdk = self._open_sdk()
        stack = AsyncExitStack()
        try:
            opened = await stack.enter_async_context(self._client(sdk))
            if not isinstance(opened, Sequence) or isinstance(opened, (str, bytes)):
                raise BackendError(
                    "mcp_transport", "MCP 客户端没有返回可用的读写流。"
                )
            if len(opened) < 2:
                raise BackendError(
                    "mcp_transport", "MCP 客户端没有返回可用的读写流。"
                )
            session = sdk.ClientSession(opened[0], opened[1])
            if hasattr(session, "__aenter__"):
                session = await stack.enter_async_context(session)
            await asyncio.wait_for(session.initialize(), self._timeout)
        except BackendError:
            await _quiet_close(stack)
            raise
        except TimeoutError as issue:
            await _quiet_close(stack)
            raise BackendError(
                "mcp_timeout", "MCP 后端在等待时间内未完成初始化。"
            ) from issue
        except Exception as issue:
            await _quiet_close(stack)
            raise BackendError(
                "mcp_init_failed", f"无法连接 MCP 后端：{type(issue).__name__}。"
            ) from issue
        self._session, self._stack, self._loop = session, stack, loop
        return session
