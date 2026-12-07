"""Whitelisted MCP campus backend with an injected async transport.

The transport is a single dependency: ``await call_tool(name, args)``. This adapter
only ever calls the six known campus tool names (see ``contract.MCP_TOOL_NAMES``);
there is no code path that forwards a caller-chosen name, CSS selector, URL or script.

Submit-style tools stay behind a second, separate dependency: an ``approve`` callable
that receives the tool name and the fixed draft arguments and must return ``True``.
Without it every confirmation is refused, so a stale draft or a model-authored call
cannot submit anything.

The reference confirm tools are zero-argument: the approval capability starts a
server pre-bound with the fixed arguments (``register_confirmation(server, fixed,
tool)``) and then calls the tool with ``{}`` for the commit call only. This adapter
keeps that shape — the approved fields never travel as tool arguments, and a
``call_tool`` implementation is responsible for having bound them on an approved
session. The real MCP transport is deliberately not provided here: the tests inject
fakes and nothing claims a live connection has been exercised.
"""

import inspect
from collections.abc import Mapping

from .contract import MCP_TOOL_NAMES, WHITELIST, arguments
from .errors import BackendError


class McpCampusBackend:
    """Adapter over an injected ``call_tool`` with a fixed six-tool whitelist."""

    def __init__(self, call_tool, *, approve=None):
        if not callable(call_tool):
            raise BackendError("invalid_transport", "MCP 后端需要一个可调用的 call_tool。")
        if approve is not None and not callable(approve):
            raise BackendError("invalid_transport", "approve 必须是可调用对象或 None。")
        self._call_tool = call_tool
        self._approve = approve
        self._closed = False

    async def venue_availability(self, **kwargs):
        return await self._query("venue_availability", kwargs)

    async def venue_slots(self, **kwargs):
        return await self._query("venue_slots", kwargs)

    async def prepare_booking(self, **kwargs):
        return await self._query("prepare_booking", kwargs)

    async def prepare_cancellation(self, **kwargs):
        return await self._query("prepare_cancellation", kwargs)

    async def confirm_booking(self, args):
        fields = arguments("confirm_booking", args)
        return await self._confirmed("confirm_booking", fields)

    async def confirm_cancellation(self, args):
        fields = arguments("confirm_cancellation", args)
        return await self._confirmed("confirm_cancellation", fields)

    async def close(self):
        """No transport is owned here; the injected ``call_tool`` closes its own session."""
        self._closed = True

    async def _query(self, operation, kwargs):
        return await self._invoke(operation, arguments(operation, kwargs))

    async def _confirmed(self, operation, fields):
        if self._approve is None:
            raise BackendError(
                "confirmation_not_approved",
                "当前 MCP 后端没有接入人工确认能力，拒绝提交校园操作。",
            )
        try:
            decision = self._approve(MCP_TOOL_NAMES[operation], dict(fields))
            if inspect.isawaitable(decision):
                decision = await decision
        except BackendError:
            raise
        except Exception as issue:
            raise BackendError(
                "confirmation_not_approved", "人工确认能力异常，未提交校园操作。"
            ) from issue
        if decision is not True:
            raise BackendError(
                "confirmation_not_approved", "本次校园操作没有获得人工确认，未提交。"
            )
        # Zero-argument confirm tool: the fixed fields were bound by the approved session.
        return await self._invoke(operation, {})

    async def _invoke(self, operation, params):
        if self._closed:
            raise BackendError("backend_closed", "MCP 校园后端已关闭，请重新启动服务。")
        tool = MCP_TOOL_NAMES.get(operation)
        if tool is None or tool not in WHITELIST:
            raise BackendError("unknown_tool", "MCP 后端不允许调用这个工具。")
        try:
            result = await self._call_tool(tool, params)
        except BackendError:
            raise
        except Exception as issue:
            raise BackendError(
                "mcp_tool_failed", f"MCP 工具「{tool}」调用失败：{type(issue).__name__}。"
            ) from issue
        if not isinstance(result, Mapping):
            raise BackendError("mcp_result", f"MCP 工具「{tool}」没有返回结构化结果。")
        return dict(result)
