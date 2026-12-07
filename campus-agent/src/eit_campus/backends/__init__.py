"""Interchangeable direct-school and MCP campus backends.

``CampusBackend`` is the only interface the HTTP/draft layer needs. ``LocalSchoolBackend``
runs the ported school modules in this process against one local account;
``McpCampusBackend`` forwards the same calls to a whitelisted MCP tool set through an
injected transport and refuses every confirmation without a separate approval hook.
Tests for both use fakes only; no test claims a live school or MCP connection.
"""

from .contract import MCP_TOOL_NAMES, WHITELIST
from .errors import BackendError
from .local import DEFAULT_UID, LocalSchoolBackend, default_profile_root
from .mcp import McpCampusBackend
from .protocol import CampusBackend

# Spelling alias for integrations that upper-case the acronym.
MCPCampusBackend = McpCampusBackend

__all__ = [
    "BackendError",
    "CampusBackend",
    "DEFAULT_UID",
    "LocalSchoolBackend",
    "MCP_TOOL_NAMES",
    "MCPCampusBackend",
    "McpCampusBackend",
    "WHITELIST",
    "default_profile_root",
]
