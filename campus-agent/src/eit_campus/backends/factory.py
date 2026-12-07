"""Select and construct the one campus backend the HTTP app will use.

This is the only place that chooses between the direct ``local`` backend and the
reserved ``mcp`` backend.  ``local`` stays the default and never imports the MCP
SDK.  ``mcp`` requires exactly one endpoint (a stdio command or a streamable HTTP
URL) and keeps confirmations refused unless calling code explicitly injects an
approval capability: there is deliberately no CLI flag, environment variable or
configuration file that grants it.

The returned MCP backend owns the transport's lifecycle, so the server's existing
shutdown path (``backend.close()`` then ``store.close()``) also closes the MCP
session.  Query and prepare calls are wired; ``confirm_*`` still asks the injected
approval hook first and refuses by default.
"""

from __future__ import annotations

import inspect
import os

from .errors import BackendError
from .local import LocalSchoolBackend
from .mcp import McpCampusBackend
from .mcp_transport import McpTransport

DEFAULT_BACKEND = "local"
BACKENDS = ("local", "mcp")
BACKEND_ENV = "EIT_CAMPUS_BACKEND"
MCP_COMMAND_ENV = "EIT_CAMPUS_MCP_COMMAND"
MCP_URL_ENV = "EIT_CAMPUS_MCP_URL"


def _environ(environ):
    return os.environ if environ is None else environ


def _optional_text(value):
    """Strip a text option and treat blank values as absent."""

    if value is None:
        return None
    if isinstance(value, str):
        value = value.strip()
        return value or None
    return value


def resolve_backend_name(choice=None, *, environ=None):
    """Return ``"local"`` or ``"mcp"`` from an explicit choice or the environment."""

    source = _environ(environ)
    value = choice if choice is not None else source.get(BACKEND_ENV, "")
    name = str(value or "").strip().lower() or DEFAULT_BACKEND
    if name not in BACKENDS:
        raise BackendError("invalid_backend", "校园后端只能是 local 或 mcp。")
    return name


def mcp_endpoint(command=None, url=None, *, environ=None):
    """Resolve the MCP endpoint; an explicit CLI pair replaces the environment pair.

    Returns ``(command, url)`` with blanks normalised to ``None``.  Supplying both
    is refused here as well as by argparse, so programmatic callers get the same
    rule.  Presence of one endpoint for the ``mcp`` backend is checked by the
    transport and by :func:`build_backend`.
    """

    source = _environ(environ)
    if command is None and url is None:
        command = source.get(MCP_COMMAND_ENV)
        url = source.get(MCP_URL_ENV)
    chosen_command = _optional_text(command)
    chosen_url = _optional_text(url)
    if chosen_command and chosen_url:
        raise BackendError(
            "mcp_configuration", "MCP 后端只能配置 stdio 命令或 HTTP 地址，二选一。"
        )
    return chosen_command, chosen_url


class _OwnedMcpBackend:
    """``McpCampusBackend`` plus the MCP session it calls through."""

    def __init__(self, backend, transport):
        self._backend = backend
        self._transport = transport
        self._closed = False

    async def venue_availability(self, **kwargs):
        return await self._backend.venue_availability(**kwargs)

    async def venue_slots(self, **kwargs):
        return await self._backend.venue_slots(**kwargs)

    async def prepare_booking(self, **kwargs):
        return await self._backend.prepare_booking(**kwargs)

    async def prepare_cancellation(self, **kwargs):
        return await self._backend.prepare_cancellation(**kwargs)

    async def confirm_booking(self, args):
        return await self._backend.confirm_booking(args)

    async def confirm_cancellation(self, args):
        return await self._backend.confirm_cancellation(args)

    async def close(self):
        """Close the adapter and then the transport session, once."""

        if self._closed:
            return
        self._closed = True
        try:
            await self._backend.close()
        finally:
            closer = getattr(self._transport, "close", None)
            if callable(closer):
                try:
                    result = closer()
                    if inspect.isawaitable(result):
                        await result
                except Exception:
                    # Shutdown must not fail because the MCP server is already gone.
                    pass


def build_backend(
    choice=None,
    *,
    environ=None,
    mcp_command=None,
    mcp_url=None,
    mcp_transport=None,
    mcp_approve=None,
    uid=None,
    profile_root=None,
    local_vault=False,
):
    """Build the configured backend.

    ``mcp_transport`` and ``mcp_approve`` are programmatic test/integration seams.
    No command-line option or environment variable maps to ``mcp_approve``, so a
    deployment cannot enable confirmations by configuration alone.
    """

    name = resolve_backend_name(choice, environ=environ)
    if name == "local":
        return LocalSchoolBackend(
            uid=uid, profile_root=profile_root, local_vault=local_vault
        )

    transport = mcp_transport
    if transport is None:
        command, url = mcp_endpoint(mcp_command, mcp_url, environ=environ)
        if command is None and url is None:
            raise BackendError(
                "mcp_configuration",
                "MCP 后端需要 --mcp-command 或 --mcp-url"
                "（或 EIT_CAMPUS_MCP_COMMAND / EIT_CAMPUS_MCP_URL）。",
            )
        transport = McpTransport(command=command, url=url)

    call_tool = getattr(transport, "call_tool", None)
    if not callable(call_tool):
        raise BackendError("invalid_transport", "MCP 传输必须提供可调用的 call_tool。")
    if mcp_approve is not None and not callable(mcp_approve):
        raise BackendError("invalid_transport", "approve 必须是可调用对象或 None。")

    backend = McpCampusBackend(call_tool=call_tool, approve=mcp_approve)
    return _OwnedMcpBackend(backend, transport)


__all__ = [
    "BACKENDS",
    "BACKEND_ENV",
    "DEFAULT_BACKEND",
    "MCP_COMMAND_ENV",
    "MCP_URL_ENV",
    "build_backend",
    "mcp_endpoint",
    "resolve_backend_name",
]
