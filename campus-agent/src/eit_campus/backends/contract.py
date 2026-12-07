"""One argument contract shared by the direct and MCP campus backends.

Both adapters accept exactly the keyword arguments of the campus tools they mirror,
with the same defaults, so the HTTP/draft layer can switch adapters without mapping a
request twice. Validation here stays shallow and generic: school-side rules (open
dates, ambiguous venues, session state) belong to the campus modules and keep raising
their own ``CampusError`` codes. What this module does enforce is that only known
parameters reach a school operation, that dates and clock values are recognisable,
and that a confirmation carries every field of the reviewed draft.
"""

import re
from collections.abc import Mapping
from datetime import date

from .errors import BackendError

DAY = re.compile(r"\d{4}-\d{2}-\d{2}\Z")
CLOCK = re.compile(r"(?:[01]?\d|2[0-3]):[0-5]\d\Z")
UNTIL_CLOCK = re.compile(r"(?:(?:[01]?\d|2[0-3]):[0-5]\d|24:00)\Z")
ORDER = re.compile(r"[A-Za-z0-9_-]{1,80}\Z")
LOCATIONS = ("", "室内", "室外")

# Parameter order and defaults mirror the reference MCP tools one for one.
SPECS = {
    "venue_availability": (
        ("sport", ""),
        ("day", ""),
        ("start", ""),
        ("until", ""),
        ("venue", ""),
        ("location", ""),
        ("ground", ""),
        ("court", ""),
        ("include_schedule", False),
    ),
    "venue_slots": (("venue", ""), ("day", ""), ("ground", "")),
    "prepare_booking": (
        ("venue", ""),
        ("day", ""),
        ("court", ""),
        ("start", ""),
        ("ground", ""),
        ("only_if_no_class", False),
        ("include_schedule", True),
        ("until", ""),
    ),
    "prepare_cancellation": (
        ("order_number", ""),
        ("day", ""),
        ("start", ""),
        ("venue", ""),
        ("ground", ""),
        ("court", ""),
    ),
    "confirm_booking": (
        ("venue", ""),
        ("day", ""),
        ("court", ""),
        ("start", ""),
        ("expected", ""),
        ("ground", ""),
    ),
    "confirm_cancellation": (("order_number", ""), ("expected", "")),
}

REQUIRED = {
    "venue_availability": ("sport", "day"),
    "venue_slots": ("venue",),
    "prepare_booking": ("venue", "day", "court", "start"),
    "prepare_cancellation": (),
    "confirm_booking": ("venue", "day", "court", "start", "expected"),
    "confirm_cancellation": ("order_number", "expected"),
}

TOOL_LABELS = {
    "venue_availability": "场馆可约查询",
    "venue_slots": "场馆日历查询",
    "prepare_booking": "预约草稿",
    "prepare_cancellation": "取消草稿",
    "confirm_booking": "预约确认",
    "confirm_cancellation": "取消确认",
}

PARAM_LABELS = {
    "sport": "运动项目",
    "day": "日期",
    "start": "开始时间",
    "until": "结束时间",
    "venue": "场馆",
    "location": "场馆类型",
    "ground": "球场",
    "court": "区域",
    "include_schedule": "核对课表",
    "only_if_no_class": "仅限无课",
    "order_number": "订单编号",
    "expected": "已核对明细",
}

# The MCP backend may only call these names. The two confirm names follow the
# reference server's CONFIRM_TOOLS mapping; nothing else is reachable.
MCP_TOOL_NAMES = {
    "venue_availability": "campus_venue_availability",
    "venue_slots": "venue_slots",
    "prepare_booking": "prepare_booking",
    "prepare_cancellation": "prepare_booking_cancellation",
    "confirm_booking": "confirm_booking",
    "confirm_cancellation": "confirm_booking_cancellation",
}

WHITELIST = frozenset(MCP_TOOL_NAMES.values())


def arguments(name, values):
    """Return the complete, validated parameter mapping for one backend operation."""
    spec = SPECS.get(name)
    if spec is None:
        raise BackendError("unknown_tool", "后端没有这个操作。")
    if not isinstance(values, Mapping):
        raise BackendError("invalid_argument", f"「{TOOL_LABELS[name]}」需要以参数映射调用。")
    accepted = {key for key, _ in spec}
    unknown = sorted(set(values) - accepted)
    if unknown:
        note = "确认只接受已持久化草稿中的固定参数。" if name.startswith("confirm_") else ""
        raise BackendError(
            "unknown_argument",
            f"「{TOOL_LABELS[name]}」不接受这些参数：{'、'.join(unknown)}。{note}",
        )
    parsed = {
        key: _value(key, values[key], default) if key in values else default
        for key, default in spec
    }
    for key in REQUIRED[name]:
        if not parsed[key].strip():
            raise BackendError(
                "missing_argument",
                f"「{TOOL_LABELS[name]}」缺少必填参数「{PARAM_LABELS[key]}」。",
            )
    return parsed


def _value(key, value, default):
    label = PARAM_LABELS[key]
    if isinstance(default, bool):
        if not isinstance(value, bool):
            raise BackendError("invalid_argument", f"参数「{label}」必须是布尔值。")
        return value
    if not isinstance(value, str):
        raise BackendError("invalid_argument", f"参数「{label}」必须是文本。")
    if key == "day" and value:
        if not DAY.fullmatch(value):
            raise BackendError("invalid_argument", "参数「日期」必须是 YYYY-MM-DD。")
        try:
            date.fromisoformat(value)
        except ValueError:
            raise BackendError("invalid_argument", f"参数「日期」不是有效日历日期：{value}。") from None
    elif key in ("start", "until") and value:
        pattern = CLOCK if key == "start" else UNTIL_CLOCK
        if not pattern.fullmatch(value):
            raise BackendError("invalid_argument", f"参数「{label}」必须是 HH:MM 时间。")
    elif key == "location" and value not in LOCATIONS:
        raise BackendError("invalid_argument", "参数「场馆类型」只能是「室内」或「室外」。")
    elif key == "order_number" and value and not ORDER.fullmatch(value):
        raise BackendError("invalid_argument", "参数「订单编号」不是校方订单号的格式。")
    return value
