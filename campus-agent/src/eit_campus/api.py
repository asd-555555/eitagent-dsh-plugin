"""Versioned HTTP API for the local EIT Campus Agent.

There is no chat route and no model loop here.  Model-callable requests may only
read school state or prepare a draft; a draft can be confirmed or declined only
by an explicit call carrying its persisted action id.  Confirmation never accepts
school parameters in the request body: the fixed arguments are read back from
SQLite, which is what makes a human click structurally different from a model
tool call.

Errors are deliberately small ``{code, error}`` objects.  Raw exception text,
validation input and school stack traces never leave the process.
"""

from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Mapping, Sequence
from typing import Annotated, Any

from fastapi import Body, Depends, FastAPI, Path, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from . import __version__
from .drafts import SqliteActionStore
from .schemas import (
    ActionList,
    ActionView,
    BookingPrepareRequest,
    CancellationAlready,
    CancellationChoice,
    CancellationItem,
    CancellationPickRequest,
    CancellationPrepareRequest,
    ScheduleCheck,
    VenueAvailabilityQuery,
    VenueAvailabilityView,
    VenueSlotsQuery,
    VenueSlotsView,
    clean_text,
    safe_error_code,
)

logger = logging.getLogger(__name__)

_ACTION_PATH = r"^[0-9a-f]{32}$"
_ORDER_NUMBER = re.compile(r"^[A-Za-z0-9_-]{1,80}$")
_SAFE_CODE = re.compile(r"^[a-z][a-z0-9_]{0,39}$")
_MAX_PREVIEW = 1000
_MAX_CHOICES = 20

ActionId = Annotated[str, Path(pattern=_ACTION_PATH)]

# Backend contract errors that are raised before any school submission starts.
# Everything else during confirm is treated as an unknown outcome, because the
# school may have received the request before the connection broke.
_PRE_SUBMIT_CODES = frozenset(
    {
        "missing_argument",
        "unknown_argument",
        "invalid_argument",
        "invalid_uid",
        "invalid_transport",
        "unknown_tool",
        "backend_closed",
        "confirmation_not_approved",
        # The school adapters raise these only before their final submit click.
        # They are refusals, not uncertain network outcomes.
        "not_submitted",
        "order_changed",
        "order_not_found",
        "order_number",
        "school_session",
        "school_credentials_rejected",
    }
)

_DEFAULT_RECEIPTS = {
    "done": "操作已提交。",
    "failed": "操作未成功。",
    "unknown": "结果未知，请到校方记录中核对。",
}

_CLIENT_HEADER = "X-EIT-Client"
_CLIENT_VALUE = "eit-campus-agent"


def _error(status_code: int, code: str, message: str) -> JSONResponse:
    return JSONResponse(
        status_code=status_code,
        content={
            "code": safe_error_code(code, "internal_error"),
            "error": clean_text(message, 300) or "请求未完成。",
        },
    )


def _domain_failure(exc: BaseException) -> JSONResponse:
    """Map a backend contract or school error to a bounded response."""

    code = getattr(exc, "code", None)
    if isinstance(code, str) and _SAFE_CODE.fullmatch(code):
        message = clean_text(str(exc), 300) or "校园操作未完成，请稍后再试。"
        return _error(409, code, message)
    if isinstance(exc, ValueError):
        raw = str(exc).strip()
        # The school adapters use short ValueErrors for changed selections.  Show
        # only that established vocabulary, never paths, URLs or credential text.
        unsafe = re.search(
            r"https?://|cookie|token|secret|password|bearer|eit_session|[a-z]:[\\/]|/home/|/tmp/",
            raw,
            re.IGNORECASE,
        )
        if raw and len(raw) <= 170 and unsafe is None:
            return _error(409, "school_state", raw)
    return _error(502, "backend_error", "校园后端准备失败。")


def _result_failure(payload: Mapping[str, Any], default_code: str = "preview_unavailable") -> JSONResponse:
    """A backend returned a structured refusal instead of a preview."""

    code = safe_error_code(payload.get("code") or payload.get("status"), default_code)
    message = clean_text(payload.get("error") or payload.get("message"), 300)
    return _error(409, code, message or "未能生成待确认草稿。")


def _query_failure(payload: Mapping[str, Any]) -> JSONResponse:
    """A read backend returned an error object instead of a data payload."""

    code = safe_error_code(payload.get("code"), "backend_error")
    message = clean_text(payload.get("error") or payload.get("message"), 300)
    return _error(502, code, message or "校园后端查询失败。")


def _preview(payload: Mapping[str, Any]) -> str:
    value = payload.get("preview")
    if not isinstance(value, str):
        return ""
    text = clean_text(value, _MAX_PREVIEW)
    # A truncated preview would no longer equal the school's reviewed text, and
    # confirm must compare against the exact original.
    if not text or len(value.strip()) > _MAX_PREVIEW:
        return ""
    return text


def _schedule_payload(raw: Any) -> dict[str, Any] | None:
    check = ScheduleCheck.from_raw(raw)
    return check.model_dump(exclude_none=True) if check is not None else None


def _stored_text(args: Mapping[str, Any], key: str, limit: int) -> str:
    """Read one fixed school parameter from a stored draft, already bounded."""

    value = args.get(key)
    return clean_text(value, limit) if isinstance(value, str) else ""


def _cancellation_items(raw: Any) -> list[CancellationItem]:
    """Parse and bound the order candidates of one choice response."""

    if isinstance(raw, (str, bytes)) or not isinstance(raw, Sequence):
        return []
    items: list[CancellationItem] = []
    for candidate in raw:
        if len(items) >= _MAX_CHOICES:
            break
        parsed = CancellationItem.from_raw(candidate)
        if parsed is not None:
            items.append(parsed)
    return items


def _settlement(payload: Any) -> tuple[str, str]:
    if not isinstance(payload, Mapping):
        return "unknown", _DEFAULT_RECEIPTS["unknown"]
    status = payload.get("status")
    if status not in ("done", "failed", "unknown"):
        return "unknown", _DEFAULT_RECEIPTS["unknown"]
    message = clean_text(payload.get("message"), 1000) or _DEFAULT_RECEIPTS[status]
    return status, message


def _confirm_failure(exc: BaseException) -> tuple[str, str]:
    code = getattr(exc, "code", None)
    if isinstance(code, str) and code in _PRE_SUBMIT_CODES:
        return "failed", clean_text(str(exc), 1000) or "操作未提交。"
    return "unknown", "提交结果无法确认，请到校方「我预约的」核对。"


async def _has_body(request: Request) -> bool:
    body = await request.body()
    return bool(body.strip())


def _backend(request: Request) -> Any:
    return request.app.state.backend


def _store(request: Request) -> SqliteActionStore:
    return request.app.state.store


def create_app(backend: Any, store: SqliteActionStore) -> FastAPI:
    """Build the app around an injected backend and action store."""

    if backend is None or store is None:
        raise TypeError("create_app requires a backend and a store")

    app = FastAPI(
        title="EIT Campus Agent",
        version=__version__,
        description="Local, account-bound campus tools with no chat intermediary.",
    )
    app.state.backend = backend
    app.state.store = store

    @app.middleware("http")
    async def _require_client_header(request: Request, call_next: Any) -> Any:
        # A POST with a missing or foreign client header is rejected before the
        # router, body validation, the store or the backend can observe it.
        if request.method == "POST" and request.url.path.startswith("/api/v1/"):
            values = request.headers.getlist(_CLIENT_HEADER)
            if values != [_CLIENT_VALUE]:
                return _error(
                    403,
                    "client_header_required",
                    "请求必须来自 eit-campus-agent 客户端。",
                )
        return await call_next(request)

    @app.exception_handler(RequestValidationError)
    async def _invalid_request(_request: Request, _exc: RequestValidationError) -> JSONResponse:
        # Never echo ``exc.errors()``: it contains the caller's raw input.
        return _error(422, "invalid_request", "请求参数无效。")

    @app.exception_handler(StarletteHTTPException)
    async def _http_error(_request: Request, exc: StarletteHTTPException) -> JSONResponse:
        if exc.status_code == 404:
            return _error(404, "not_found", "接口不存在。")
        if exc.status_code == 405:
            return _error(405, "method_not_allowed", "该接口不支持此请求方法。")
        return _error(exc.status_code, "http_error", "请求未完成。")

    @app.exception_handler(Exception)
    async def _unexpected(_request: Request, exc: Exception) -> JSONResponse:
        logger.error("unhandled %s", type(exc).__name__)
        return _error(500, "internal_error", "服务内部错误。")

    # -- health ------------------------------------------------------------
    @app.get("/api/v1/health")
    async def health() -> dict[str, Any]:
        """Read-only process health.  It never asks the school backend anything."""

        return {
            "status": "ok",
            "service": "eit-campus-agent",
            "version": __version__,
            "chat": False,
        }

    # -- reads -------------------------------------------------------------
    @app.get(
        "/api/v1/venue/availability",
        response_model=VenueAvailabilityView,
        response_model_exclude_none=True,
    )
    async def venue_availability(
        params: Annotated[VenueAvailabilityQuery, Query()],
        backend: Any = Depends(_backend),
    ) -> Any:
        try:
            result = await backend.venue_availability(**params.backend_kwargs())
        except TimeoutError:
            return _error(504, "backend_timeout", "校园后端在等待时间内未完成查询。")
        except Exception as exc:
            code = getattr(exc, "code", None)
            if isinstance(code, str) and _SAFE_CODE.fullmatch(code):
                return _error(502, code, clean_text(str(exc), 300) or "校园后端查询失败。")
            return _error(502, "backend_error", "校园后端查询失败。")
        if not isinstance(result, Mapping):
            return _error(502, "backend_response_invalid", "校园后端没有返回结构化结果。")
        if result.get("error") or result.get("code") or result.get("status") == "error":
            return _query_failure(result)
        return VenueAvailabilityView.from_raw(result)

    @app.get(
        "/api/v1/venue/slots",
        response_model=VenueSlotsView,
        response_model_exclude_none=True,
    )
    async def venue_slots(
        params: Annotated[VenueSlotsQuery, Query()],
        backend: Any = Depends(_backend),
    ) -> Any:
        try:
            result = await backend.venue_slots(**params.backend_kwargs())
        except TimeoutError:
            return _error(504, "backend_timeout", "校园后端在等待时间内未完成查询。")
        except Exception as exc:
            code = getattr(exc, "code", None)
            if isinstance(code, str) and _SAFE_CODE.fullmatch(code):
                return _error(502, code, clean_text(str(exc), 300) or "校园后端查询失败。")
            return _error(502, "backend_error", "校园后端查询失败。")
        if not isinstance(result, Mapping):
            return _error(502, "backend_response_invalid", "校园后端没有返回结构化结果。")
        if result.get("error") or result.get("code") or result.get("status") == "error":
            return _query_failure(result)
        return VenueSlotsView.from_raw(result)

    # -- prepare -----------------------------------------------------------
    @app.post("/api/v1/booking/prepare", response_model=ActionView)
    async def prepare_booking(
        params: BookingPrepareRequest,
        backend: Any = Depends(_backend),
        store: SqliteActionStore = Depends(_store),
    ) -> Any:
        requested = {
            "venue": params.venue,
            "day": params.day.isoformat(),
            "court": params.court,
            "start": params.start,
            "ground": params.ground,
        }
        if store.find_pending(kind="booking", args=requested) is not None:
            return _error(409, "duplicate_pending", "相同场地和时段已有待确认草稿，请先处理现有卡片。")
        try:
            result = await backend.prepare_booking(**params.backend_kwargs())
        except TimeoutError:
            return _error(504, "backend_timeout", "校园后端在等待时间内未完成准备。")
        except Exception as exc:
            return _domain_failure(exc)
        if not isinstance(result, Mapping):
            return _error(502, "backend_response_invalid", "校园后端没有返回结构化结果。")

        preview = _preview(result)
        if not preview:
            return _result_failure(result)

        # Only the fixed fields accepted by confirm_booking are persisted.  The
        # preview is the expected text that the school's final review must still
        # match; the model cannot rewrite it later.
        fixed = {
            "venue": params.venue,
            "day": params.day.isoformat(),
            "court": params.court,
            "start": params.start,
            "ground": params.ground,
            "expected": preview,
        }
        # Re-check after the awaited school preview: a concurrent prepare may
        # have created the same draft meanwhile. No await occurs between this
        # check and create, so only one card reaches the confirmable store.
        if store.find_pending(kind="booking", args=requested) is not None:
            return _error(409, "duplicate_pending", "相同场地和时段已有待确认草稿，请先处理现有卡片。")
        action = store.create(
            kind="booking",
            args=fixed,
            expected=preview,
            summary=preview,
            schedule_check=_schedule_payload(result.get("schedule_check")),
        )
        return ActionView.from_draft(action)

    @app.post(
        "/api/v1/cancellation/prepare",
        response_model=ActionView | CancellationChoice | CancellationAlready,
    )
    async def prepare_cancellation(
        params: CancellationPrepareRequest,
        backend: Any = Depends(_backend),
        store: SqliteActionStore = Depends(_store),
    ) -> Any:
        try:
            result = await backend.prepare_cancellation(**params.backend_kwargs())
        except TimeoutError:
            return _error(504, "backend_timeout", "校园后端在等待时间内未完成准备。")
        except Exception as exc:
            return _domain_failure(exc)
        if not isinstance(result, Mapping):
            return _error(502, "backend_response_invalid", "校园后端没有返回结构化结果。")

        status = result.get("status")
        if status == "choose":
            items = _cancellation_items(result.get("items"))
            if not items:
                return _error(409, "preview_unavailable", "后端没有返回可选择的订单。")
            return CancellationChoice(
                items=items,
                message=clean_text(result.get("message"), 300),
            )
        if status == "already_cancelled":
            return CancellationAlready(
                message=clean_text(result.get("message"), 300)
                or "校方记录显示该预约已取消。"
            )

        preview = _preview(result)
        if not preview:
            return _result_failure(result)
        record = result.get("record")
        if not isinstance(record, Mapping):
            return _error(
                409,
                "preview_incomplete",
                "后端缺少可固定的订单信息，未生成取消草稿。",
            )
        raw_order = record.get("order_number")
        order_number = raw_order.strip() if isinstance(raw_order, str) else ""
        if not order_number or not _ORDER_NUMBER.fullmatch(order_number):
            return _error(
                409,
                "preview_incomplete",
                "后端返回的订单编号无效，未生成取消草稿。",
            )

        fixed = {"order_number": order_number, "expected": preview}
        if store.find_pending(kind="cancellation", args={"order_number": order_number}) is not None:
            return _error(409, "duplicate_pending", "该订单已有待确认的撤回卡，请先处理现有卡片。")
        action = store.create(
            kind="cancellation",
            args=fixed,
            expected=preview,
            summary=preview,
            schedule_check=_schedule_payload(result.get("schedule_check")),
        )
        return ActionView.from_draft(action)

    # -- stored actions ----------------------------------------------------
    @app.get("/api/v1/actions", response_model=ActionList)
    async def list_actions(
        store: SqliteActionStore = Depends(_store),
    ) -> Any:
        """Refresh every local card without reading any school state.

        The list is newest first and hard-bounded by the store; it exposes the
        same fields as a single read, so private confirm arguments stay local.
        """

        return ActionList(
            actions=[ActionView.from_draft(action) for action in store.recent()]
        )

    @app.get("/api/v1/actions/{actionId}", response_model=ActionView)
    async def read_action(
        actionId: ActionId,
        store: SqliteActionStore = Depends(_store),
    ) -> Any:
        action = store.get(actionId)
        if action is None:
            return _error(404, "action_not_found", "找不到该操作。")
        return ActionView.from_draft(action)

    @app.post("/api/v1/actions/{actionId}/cancellation/prepare")
    async def prepare_action_cancellation(
        actionId: ActionId,
        params: Annotated[CancellationPickRequest, Body()] = CancellationPickRequest(),
        backend: Any = Depends(_backend),
        store: SqliteActionStore = Depends(_store),
    ) -> Any:
        """Prepare a cancellation draft for one completed booking.

        Only the picked order number may come from the caller.  The fixed school
        parameters are read back from the stored booking draft, never parsed from
        its summary text, and nothing is confirmed here.  The three response
        shapes mirror the previous cancellation preview: a bounded choice list,
        ``action: null`` for an order the school already cancelled, or one new
        pending cancellation draft for a human to confirm.
        """

        source = store.get(actionId)
        if source is None:
            return _error(404, "action_not_found", "找不到该操作。")
        if source.kind != "booking":
            return _error(409, "not_booking", "该操作不是预约卡，不能撤回。")
        if source.status != "done":
            status_text = clean_text(source.status, 20) or "未完成"
            return _error(409, "not_done", f"该预约当前为 {status_text}，不能撤回。")
        if store.find_pending(kind="cancellation", source_id=source.id) is not None:
            return _error(409, "duplicate_pending", "这笔预约已有待确认的撤回卡，请先处理现有卡片。")

        stored = source.args if isinstance(source.args, Mapping) else {}
        try:
            result = await backend.prepare_cancellation(
                order_number=params.order_number,
                day=_stored_text(stored, "day", 10),
                start=_stored_text(stored, "start", 5),
                venue=_stored_text(stored, "venue", 100),
                ground=_stored_text(stored, "ground", 100),
                court=_stored_text(stored, "court", 100),
            )
        except TimeoutError:
            return _error(504, "backend_timeout", "校园后端在等待时间内未完成准备。")
        except Exception as exc:
            return _domain_failure(exc)
        if not isinstance(result, Mapping):
            return _error(502, "backend_response_invalid", "校园后端没有返回结构化结果。")

        status = result.get("status")
        if status == "choose":
            items = _cancellation_items(result.get("items"))
            if not items:
                return _error(409, "preview_unavailable", "后端没有返回可选择的订单。")
            return {
                "choices": [item.model_dump() for item in items],
                "message": clean_text(result.get("message"), 300)
                or "有多笔可取消订单，请选择一笔。",
            }
        if status == "already_cancelled":
            message = clean_text(result.get("message"), 300) or "校方记录显示该预约已取消。"
            # The school already cancelled it: record that on the source booking so
            # a refresh shows why it is gone and cannot offer the withdrawal again.
            store.revoke_booking(source.id, message)
            return {"action": None, "message": message}

        preview = _preview(result)
        if not preview:
            return _result_failure(result)
        record = result.get("record")
        if not isinstance(record, Mapping):
            return _error(
                409,
                "preview_incomplete",
                "后端缺少可固定的订单信息，未生成取消草稿。",
            )
        raw_order = record.get("order_number")
        order_number = raw_order.strip() if isinstance(raw_order, str) else ""
        if not order_number or not _ORDER_NUMBER.fullmatch(order_number):
            return _error(
                409,
                "preview_incomplete",
                "后端返回的订单编号无效，未生成取消草稿。",
            )

        if store.find_pending(kind="cancellation", source_id=source.id) is not None:
            return _error(409, "duplicate_pending", "这笔预约已有待确认的撤回卡，请先处理现有卡片。")
        action = store.create(
            kind="cancellation",
            args={"order_number": order_number, "expected": preview},
            expected=preview,
            summary=preview,
            schedule_check=_schedule_payload(result.get("schedule_check")),
            source_id=source.id,
        )
        return {
            "action": ActionView.from_draft(action),
            "message": clean_text(result.get("message"), 300)
            or "已生成取消草稿，请人工确认。",
        }

    @app.post("/api/v1/actions/{actionId}/confirm", response_model=ActionView)
    async def confirm_action(
        actionId: ActionId,
        request: Request,
        backend: Any = Depends(_backend),
        store: SqliteActionStore = Depends(_store),
    ) -> Any:
        if await _has_body(request):
            return _error(400, "body_not_allowed", "确认请求不接受参数，只使用路径中的操作编号。")

        outcome, action = store.claim(actionId)
        if outcome == "missing" or action is None:
            return _error(404, "action_not_found", "找不到该操作。")
        if outcome == "expired":
            return _error(409, "action_expired", "该操作已过期，请重新准备。")
        if outcome == "exists":
            if action.status == "running":
                return _error(409, "action_running", "该操作正在处理中，请勿重复提交。")
            if action.status == "expired":
                return _error(409, "action_expired", "该操作已过期，请重新准备。")
            if action.status == "unknown":
                return _error(
                    409,
                    "receipt_unknown",
                    "上次提交结果未知，禁止再次提交；请到校方「我预约的」核对。",
                )
            if action.status in ("done", "failed", "declined", "revoked"):
                return ActionView.from_draft(action)
            return _error(409, "action_not_pending", "该操作当前不能确认。")

        if action.kind not in ("booking", "cancellation"):
            settled = store.finish(action.id, "failed", "草稿类型无法确认，未提交。")
            return ActionView.from_draft(settled)
        if action.kind == "cancellation" and action.source_id:
            source = store.get(action.source_id)
            if source is not None and source.status == "revoked":
                # Another cancellation (or the school itself) already settled the
                # source. Never submit a stale pending cancellation again.
                settled = store.finish(action.id, "done", "学校记录显示这笔预约已取消。")
                return ActionView.from_draft(settled)

        try:
            if action.kind == "booking":
                result = await backend.confirm_booking(dict(action.args))
            else:
                result = await backend.confirm_cancellation(dict(action.args))
        except asyncio.CancelledError:
            store.finish(action.id, "unknown", "请求已中止，结果未知，请到校方记录中核对。")
            raise
        except Exception as exc:
            status, message = _confirm_failure(exc)
        else:
            status, message = _settlement(result)

        settled = store.finish(action.id, status, message)
        return ActionView.from_draft(settled)

    @app.post("/api/v1/actions/{actionId}/decline", response_model=ActionView)
    async def decline_action(
        actionId: ActionId,
        request: Request,
        store: SqliteActionStore = Depends(_store),
    ) -> Any:
        if await _has_body(request):
            return _error(400, "body_not_allowed", "放弃请求不接受参数，只使用路径中的操作编号。")

        outcome, action = store.decline(actionId)
        if outcome == "missing" or action is None:
            return _error(404, "action_not_found", "找不到该操作。")
        if outcome == "expired":
            return _error(409, "action_expired", "该操作已过期，请重新准备。")
        if outcome == "declined":
            return ActionView.from_draft(action)
        if action.status == "declined":
            # Repeating decline is idempotent and still reads no backend state.
            return ActionView.from_draft(action)
        if action.status == "expired":
            return _error(409, "action_expired", "该操作已过期，请重新准备。")
        if action.status == "running":
            return _error(409, "action_running", "该操作正在处理中，不能放弃。")
        if action.status == "unknown":
            return _error(
                409,
                "receipt_unknown",
                "上次提交结果未知，不能放弃；请到校方「我预约的」核对。",
            )
        return _error(409, "action_settled", "该操作已结算，不能放弃。")

    @app.post("/api/v1/actions/{actionId}/receipt/check")
    async def check_receipt(
        actionId: ActionId,
        request: Request,
        store: SqliteActionStore = Depends(_store),
    ) -> Any:
        if await _has_body(request):
            return _error(400, "body_not_allowed", "回执核对不接受请求体参数。")

        action = store.get(actionId)
        if action is None:
            return _error(404, "action_not_found", "找不到该操作。")
        # The first release has no reliable read-only order verifier.  Pretending
        # to confirm the outcome would be worse than saying so; submitting again
        # is never an option.
        return _error(
            501,
            "receipt_check_unsupported",
            "首版无法可靠核对校方回执，请到校方「我预约的」人工核对。",
        )

    return app
