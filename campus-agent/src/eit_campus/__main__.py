"""Run the local EIT Campus Agent HTTP service.

The default bind address is loopback, the default port is 8790, and the default
SQLite file lives under the ignored ``campus-agent/state/`` directory.  The first
release refuses every non-loopback bind address; there is no remote opt-in.

The campus backend defaults to ``local``; ``--backend mcp`` (or
``EIT_CAMPUS_BACKEND=mcp``) selects the reserved MCP entry point, which needs one
of ``--mcp-command`` or ``--mcp-url``.  The MCP SDK is imported lazily on the first
tool call, so a missing optional dependency never prevents startup and never turns
into a traceback or a printed secret.
"""

from __future__ import annotations

import argparse
import asyncio
import inspect
import ipaddress
import sys
from pathlib import Path
from typing import Sequence

import uvicorn

from . import __version__
from .api import create_app
from .backends.errors import BackendError
from .backends.factory import (
    BACKENDS,
    build_backend,
    mcp_endpoint,
    resolve_backend_name,
)
from .drafts import SqliteActionStore

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8790
_LOG_LEVELS = ("critical", "error", "warning", "info", "debug")


def default_db_path() -> Path:
    """``campus-agent/state/campus.sqlite3`` next to this checkout."""

    return Path(__file__).resolve().parents[2] / "state" / "campus.sqlite3"


def _port(value: str) -> int:
    try:
        port = int(value)
    except ValueError:
        raise argparse.ArgumentTypeError("端口必须是整数。") from None
    if not 1 <= port <= 65535:
        raise argparse.ArgumentTypeError("端口必须在 1–65535 之间。")
    return port


def _is_loopback(host: str) -> bool:
    name = host.strip().strip("[]").lower()
    if name == "localhost":
        return True
    try:
        return ipaddress.ip_address(name).is_loopback
    except ValueError:
        return False


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="eit-campus-agent",
        description="本地 EIT Campus Agent：无聊天、仅结构化校园工具与草稿。",
    )
    parser.add_argument(
        "--host",
        default=DEFAULT_HOST,
        help=f"监听地址，仅允许回环地址（默认 {DEFAULT_HOST}）。",
    )
    parser.add_argument(
        "--port", type=_port, default=DEFAULT_PORT, help=f"监听端口（默认 {DEFAULT_PORT}）。"
    )
    parser.add_argument(
        "--db",
        type=Path,
        default=None,
        help="SQLite 草稿文件路径（默认 campus-agent/state/campus.sqlite3）。",
    )
    parser.add_argument(
        "--profile-root",
        type=Path,
        default=None,
        help="校园浏览器 profile 根目录（默认 campus-agent/state/profiles）。",
    )
    parser.add_argument(
        "--uid",
        default=None,
        help="稳定的 32 位小写十六进制账号标识（默认内置单账号标识）。",
    )
    parser.add_argument(
        "--local-vault",
        action="store_true",
        help="使用当前机器的本地凭据保管方式。",
    )
    parser.add_argument(
        "--backend",
        choices=BACKENDS,
        default=None,
        help="校园后端（默认 local，也可用 EIT_CAMPUS_BACKEND=local|mcp）。",
    )
    mcp_endpoint_group = parser.add_mutually_exclusive_group()
    mcp_endpoint_group.add_argument(
        "--mcp-command",
        default=None,
        help="MCP stdio 启动命令；与 --mcp-url 二选一"
        "（也可用 EIT_CAMPUS_MCP_COMMAND）。",
    )
    mcp_endpoint_group.add_argument(
        "--mcp-url",
        default=None,
        help="MCP streamable HTTP 地址；与 --mcp-command 二选一"
        "（也可用 EIT_CAMPUS_MCP_URL）。",
    )
    parser.add_argument(
        "--log-level", choices=_LOG_LEVELS, default="info", help="uvicorn 日志级别。"
    )
    parser.add_argument("--version", action="version", version=__version__)
    return parser


def _server_config(app: object, host: str, port: int, log_level: str) -> uvicorn.Config:
    """Build the only supported server config: loopback and no access log.

    Access logging is disabled on purpose: an action id appears in a request
    path, and the local log should not become a record of confirmable actions.
    """

    if not _is_loopback(host):
        raise ValueError("non-loopback bind addresses are not supported")
    return uvicorn.Config(
        app,
        host=host,
        port=port,
        log_level=log_level,
        access_log=False,
        server_header=False,
    )


async def _serve(
    app: object,
    backend: object,
    store: SqliteActionStore,
    host: str,
    port: int,
    log_level: str,
) -> None:
    config = _server_config(app, host, port, log_level)
    server = uvicorn.Server(config)
    try:
        await server.serve()
    finally:
        close_backend = getattr(backend, "close", None)
        if close_backend is not None:
            try:
                result = close_backend()
                if inspect.isawaitable(result):
                    await result
            except Exception:
                # Shutdown must not fail because a browser profile is already gone.
                pass
        store.close()


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    if not _is_loopback(args.host):
        parser.error("首版只允许监听回环地址（127.0.0.1、::1 或 localhost）。")

    # Resolve the backend and endpoint before opening state: a configuration
    # mistake must not create or lock the draft database.
    try:
        backend_name = resolve_backend_name(args.backend)
        mcp_command, mcp_url = mcp_endpoint(args.mcp_command, args.mcp_url)
        if backend_name == "mcp" and mcp_command is None and mcp_url is None:
            raise BackendError(
                "mcp_configuration",
                "MCP 后端需要 --mcp-command 或 --mcp-url"
                "（或 EIT_CAMPUS_MCP_COMMAND / EIT_CAMPUS_MCP_URL）。",
            )
    except BackendError as exc:
        print(f"无法选择校园后端：{exc.code}：{exc}", file=sys.stderr)
        return 2

    try:
        store = SqliteActionStore(args.db if args.db is not None else default_db_path())
    except Exception as exc:  # noqa: BLE001 - startup must fail without a traceback
        print(f"无法打开草稿数据库：{type(exc).__name__}", file=sys.stderr)
        return 2

    try:
        backend = build_backend(
            backend_name,
            mcp_command=mcp_command,
            mcp_url=mcp_url,
            uid=args.uid,
            profile_root=args.profile_root,
            local_vault=args.local_vault,
        )
    except BackendError as exc:
        store.close()
        print(f"无法启动校园后端：{exc.code}：{exc}", file=sys.stderr)
        return 2
    except Exception as exc:  # noqa: BLE001
        store.close()
        code = getattr(exc, "code", "backend_error")
        print(f"无法启动校园后端：{code}", file=sys.stderr)
        return 2

    try:
        app = create_app(backend, store)
        asyncio.run(
            _serve(app, backend, store, args.host, args.port, args.log_level)
        )
    except KeyboardInterrupt:
        pass
    except Exception as exc:  # noqa: BLE001 - never print tracebacks that may contain paths
        print(f"服务启动失败：{type(exc).__name__}", file=sys.stderr)
        return 1
    finally:
        store.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
