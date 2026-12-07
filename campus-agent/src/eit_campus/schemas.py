"""Bounded request and response models for the local Campus Agent HTTP API.

Every value that crosses the HTTP boundary is length-limited here.  Request
models reject unknown fields so a model-generated body cannot smuggle extra
school parameters past a prepared draft.  Response models deliberately omit
the stored backend arguments: they may contain order numbers or other account
details that a card does not need.
"""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from datetime import date
from typing import Annotated, Any, Literal, TYPE_CHECKING
from urllib.parse import urlsplit

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    field_validator,
    model_validator,
)

if TYPE_CHECKING:  # pragma: no cover - import cycle only for type checkers
    from .drafts import DraftAction

DAY_MIN = date(2000, 1, 1)
DAY_MAX = date(2100, 12, 31)

# Ordered clocks are always HH:MM; "24:00" is accepted only as an exclusive end.
_START_CLOCK = r"^(?:(?:[01]?\d|2[0-3]):[0-5]\d)?$"
_UNTIL_CLOCK = r"^(?:(?:[01]?\d|2[0-3]):[0-5]\d|24:00)?$"
_ORDER_NUMBER = r"^(?:[A-Za-z0-9_-]{1,80})?$"
_ORDER_VALUE = re.compile(r"^[A-Za-z0-9_-]{1,80}$")
_ACTION_ID = r"^[0-9a-f]{32}$"
_SAFE_CODE = re.compile(r"^[a-z][a-z0-9_]{0,39}$")
_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")

# Hard output bounds.  A school page must never be able to make one query
# response grow without limit, even if a selector or a fake backend goes wrong.
MAX_VENUES = 50
MAX_GROUPS = 50
MAX_SLOTS = 256
MAX_TEXT_ITEMS = 96
MAX_DATES = 31
MAX_GROUNDS = 32
MAX_AREAS = 32
MAX_SOURCE = 300
MAX_ACTION_LIST = 40
_SCHOOL_DOMAIN = "eitech.edu.cn"

BoundedDay = Annotated[date, Field(ge=DAY_MIN, le=DAY_MAX)]
SportName = Annotated[
    str, StringConstraints(min_length=1, max_length=50, strip_whitespace=True)
]
VenueName = Annotated[
    str, StringConstraints(min_length=1, max_length=100, strip_whitespace=True)
]
OptionalVenue = Annotated[
    str, StringConstraints(max_length=100, strip_whitespace=True)
]
OptionalGround = OptionalVenue
CourtName = Annotated[
    str, StringConstraints(min_length=1, max_length=100, strip_whitespace=True)
]
OptionalClock = Annotated[str, StringConstraints(pattern=_START_CLOCK)]
OptionalUntil = Annotated[str, StringConstraints(pattern=_UNTIL_CLOCK)]
OptionalOrderNumber = Annotated[str, StringConstraints(pattern=_ORDER_NUMBER)]
Location = Literal["", "室内", "室外"]


def clean_text(value: Any, limit: int) -> str:
    """Return a single bounded, control-character-free string.

    Backend messages are trusted local data, but they still must not be able to
    inject terminal control sequences or grow a response without bound.
    """

    if not isinstance(value, str):
        return ""
    text = _CONTROL.sub("", value).strip()
    return text[:limit]


def safe_error_code(value: Any, fallback: str) -> str:
    """Keep an upstream code only when it cannot be used to smuggle text."""

    if isinstance(value, str) and _SAFE_CODE.fullmatch(value):
        return value
    return fallback


def school_url(value: Any) -> str | None:
    """Allow only a bounded HTTPS URL on the school's own domain."""

    if not isinstance(value, str):
        return None
    if _CONTROL.search(value):
        return None
    text = value.strip()
    if not text or len(text) > MAX_SOURCE:
        return None
    if any(character.isspace() for character in text):
        return None
    try:
        parsed = urlsplit(text)
    except ValueError:
        return None
    if parsed.scheme != "https" or not parsed.hostname:
        return None
    if parsed.username is not None or parsed.password is not None:
        return None
    host = parsed.hostname.lower()
    if host != _SCHOOL_DOMAIN and not host.endswith("." + _SCHOOL_DOMAIN):
        return None
    return text


def _text_list(value: Any, limit: int, item_limit: int) -> list[str] | None:
    if isinstance(value, (str, bytes)) or not isinstance(value, Sequence):
        return None
    items: list[str] = []
    for raw in value:
        if len(items) >= limit:
            break
        text = clean_text(raw, item_limit)
        if text:
            items.append(text)
    return items


class _StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


def _zero_pad_clock(value: str) -> str:
    # Accept "9:00" from a human, store the school's "09:00" form.
    return value.zfill(5) if len(value) == 4 else value


class VenueAvailabilityQuery(_StrictModel):
    """Query parameters for GET /api/v1/venue/availability."""

    sport: SportName
    day: BoundedDay
    start: OptionalClock = ""
    until: OptionalUntil = ""
    venue: OptionalVenue = ""
    location: Location = ""
    ground: OptionalGround = ""
    court: OptionalGround = ""
    include_schedule: bool = False

    @field_validator("start", "until")
    @classmethod
    def _pad_clock(cls, value: str) -> str:
        return _zero_pad_clock(value)

    @model_validator(mode="after")
    def _ordered_window(self) -> "VenueAvailabilityQuery":
        if self.start and self.until and self.until != "24:00" and self.until <= self.start:
            raise ValueError("until must be after start")
        return self

    def backend_kwargs(self) -> dict[str, Any]:
        return {
            "sport": self.sport,
            "day": self.day.isoformat(),
            "start": self.start,
            "until": self.until,
            "venue": self.venue,
            "location": self.location,
            "ground": self.ground,
            "court": self.court,
            "include_schedule": self.include_schedule,
        }


class VenueSlotsQuery(_StrictModel):
    """Query parameters for GET /api/v1/venue/slots."""

    venue: VenueName
    day: BoundedDay | None = None
    ground: OptionalGround = ""

    def backend_kwargs(self) -> dict[str, Any]:
        return {
            "venue": self.venue,
            "day": self.day.isoformat() if self.day else "",
            "ground": self.ground,
        }


class BookingPrepareRequest(_StrictModel):
    """Body for POST /api/v1/booking/prepare.

    The server never submits from this call.  It only asks the backend for a
    preview and stores the exact parameters that a later confirm may use.
    """

    venue: VenueName
    day: BoundedDay
    court: CourtName
    start: str = Field(pattern=r"^(?:[01]?\d|2[0-3]):[0-5]\d$")
    ground: OptionalGround = ""
    until: OptionalUntil = ""
    only_if_no_class: bool = False
    include_schedule: bool = True

    @field_validator("start", "until")
    @classmethod
    def _pad_clock(cls, value: str) -> str:
        return _zero_pad_clock(value)

    @model_validator(mode="after")
    def _ordered_window(self) -> "BookingPrepareRequest":
        if self.until and self.until != "24:00" and self.until <= self.start:
            raise ValueError("until must be after start")
        return self

    def backend_kwargs(self) -> dict[str, Any]:
        return {
            "venue": self.venue,
            "day": self.day.isoformat(),
            "court": self.court,
            "start": self.start,
            "ground": self.ground,
            "only_if_no_class": self.only_if_no_class,
            "include_schedule": self.include_schedule,
            "until": self.until,
        }


class CancellationPrepareRequest(_StrictModel):
    """Body for POST /api/v1/cancellation/prepare.

    At least one selector is normally supplied, but an empty body is accepted
    so the backend can return every cancellable order as a choice list.
    """

    order_number: OptionalOrderNumber = ""
    day: BoundedDay | None = None
    start: OptionalClock = ""
    venue: OptionalVenue = ""
    ground: OptionalGround = ""
    court: OptionalGround = ""

    @field_validator("start")
    @classmethod
    def _pad_clock(cls, value: str) -> str:
        return _zero_pad_clock(value)

    def backend_kwargs(self) -> dict[str, Any]:
        return {
            "order_number": self.order_number,
            "day": self.day.isoformat() if self.day else "",
            "start": self.start,
            "venue": self.venue,
            "ground": self.ground,
            "court": self.court,
        }


class CancellationPickRequest(_StrictModel):
    """Body for POST /api/v1/actions/{actionId}/cancellation/prepare.

    The body is optional and carries at most the order number a human picked from
    a previous choice list.  Every school field that determines the order comes
    from the stored booking draft, never from the request.
    """

    order_number: OptionalOrderNumber = ""


class AvailabilitySlot(BaseModel):
    """One bookable slot, reduced to the fields a card may display."""

    model_config = ConfigDict(extra="ignore")

    court: str = Field(default="", max_length=100)
    start: str = Field(default="", max_length=5)
    end: str = Field(default="", max_length=5)
    paid: bool = False
    price: str = Field(default="", max_length=40)

    @classmethod
    def from_raw(cls, raw: Any) -> "AvailabilitySlot | None":
        if not isinstance(raw, Mapping):
            return None
        if not any(key in raw for key in ("court", "start", "end", "paid", "price")):
            return None
        return cls(
            court=clean_text(raw.get("court"), 100),
            start=clean_text(raw.get("start"), 5),
            end=clean_text(raw.get("end"), 5),
            paid=raw.get("paid") is True,
            price=clean_text(raw.get("price"), 40),
        )


def _slot_list(value: Any) -> list[AvailabilitySlot] | None:
    if isinstance(value, (str, bytes)) or not isinstance(value, Sequence):
        return None
    slots: list[AvailabilitySlot] = []
    for raw in value:
        if len(slots) >= MAX_SLOTS:
            break
        slot = AvailabilitySlot.from_raw(raw)
        if slot is not None:
            slots.append(slot)
    return slots


class AvailabilityGroup(BaseModel):
    """One bounded venue/ground group in an availability response.

    The same shape carries bookable groups, groups without slots and unverified
    grounds; absent fields are omitted from the JSON response.
    """

    model_config = ConfigDict(extra="ignore")

    venue: str | None = Field(default=None, max_length=100)
    ground: str | None = Field(default=None, max_length=100)
    area: str | None = Field(default=None, max_length=100)
    grounds: list[str] | None = None
    areas: list[str] | None = None
    slots: list[AvailabilitySlot] | None = None
    starts: list[str] | None = None
    paid_starts: list[str] | None = None
    reason: str | None = Field(default=None, max_length=300)
    code: str | None = Field(default=None, max_length=40)

    @classmethod
    def from_raw(cls, raw: Any) -> "AvailabilityGroup | None":
        if not isinstance(raw, Mapping):
            return None
        data: dict[str, Any] = {}
        for key, limit in (
            ("venue", 100),
            ("ground", 100),
            ("area", 100),
            ("reason", 300),
            ("code", 40),
        ):
            text = clean_text(raw.get(key), limit)
            if text:
                data[key] = text
        for key, limit, item_limit in (
            ("grounds", MAX_GROUNDS, 100),
            ("areas", MAX_AREAS, 100),
            ("starts", MAX_TEXT_ITEMS, 5),
            ("paid_starts", MAX_TEXT_ITEMS, 5),
        ):
            if key in raw:
                items = _text_list(raw.get(key), limit, item_limit)
                if items is not None:
                    data[key] = items
        if "slots" in raw:
            slots = _slot_list(raw.get("slots"))
            if slots is not None:
                data["slots"] = slots
        if not data:
            return None
        return cls(**data)


def _group_list(value: Any) -> list[AvailabilityGroup] | None:
    if isinstance(value, (str, bytes)) or not isinstance(value, Sequence):
        return None
    groups: list[AvailabilityGroup] = []
    for raw in value:
        if len(groups) >= MAX_GROUPS:
            break
        group = AvailabilityGroup.from_raw(raw)
        if group is not None:
            groups.append(group)
    return groups


class NearbySlot(BaseModel):
    """A time range in the optional nearby-slot hint."""

    model_config = ConfigDict(extra="ignore")

    start: str = Field(default="", max_length=5)
    end: str = Field(default="", max_length=5)

    @classmethod
    def from_raw(cls, raw: Any) -> "NearbySlot | None":
        if not isinstance(raw, Mapping):
            return None
        start = clean_text(raw.get("start"), 5)
        end = clean_text(raw.get("end"), 5)
        if not start and not end:
            return None
        return cls(start=start, end=end)


def _nearby_list(value: Any) -> list[NearbySlot] | None:
    if isinstance(value, (str, bytes)) or not isinstance(value, Sequence):
        return None
    slots: list[NearbySlot] = []
    for raw in value:
        if len(slots) >= MAX_GROUPS:
            break
        slot = NearbySlot.from_raw(raw)
        if slot is not None:
            slots.append(slot)
    return slots


class ScheduleCheck(BaseModel):
    """The advisory class-schedule check attached to a booking draft."""

    model_config = ConfigDict(extra="ignore")

    status: str = Field(default="unavailable", max_length=40)
    message: str = Field(default="", max_length=300)
    source: str | None = Field(default=None, max_length=MAX_SOURCE)
    suggested_starts: list[str] | None = None

    @classmethod
    def from_raw(cls, raw: Any) -> "ScheduleCheck | None":
        if not isinstance(raw, Mapping):
            return None
        status = clean_text(raw.get("status"), 40) or "unavailable"
        message = clean_text(raw.get("message"), 300)
        return cls(
            status=status,
            message=message,
            source=school_url(raw.get("source")),
            # Availability checks list the free starts that are also class-free;
            # drop it for a single-slot check rather than inventing one.
            suggested_starts=_text_list(raw.get("suggested_starts"), 24, 5) or None,
        )


class VenueAvailabilityView(BaseModel):
    """Whitelisted, bounded view of one availability query response."""

    model_config = ConfigDict(extra="ignore")

    source: str | None = Field(default=None, max_length=MAX_SOURCE)
    sport: str | None = Field(default=None, max_length=50)
    day: str | None = Field(default=None, max_length=10)
    checked_at: str | None = Field(default=None, max_length=40)
    venues: list[str] | None = None
    availability: list[AvailabilityGroup] | None = None
    without_slots: list[AvailabilityGroup] | None = None
    unverified: list[AvailabilityGroup] | None = None
    nearby_starts: list[str] | None = None
    nearby_availability: list[AvailabilityGroup] | None = None
    nearby_slots: list[NearbySlot] | None = None
    schedule_check: ScheduleCheck | None = None

    @classmethod
    def from_raw(cls, raw: Any) -> "VenueAvailabilityView":
        if not isinstance(raw, Mapping):
            return cls()
        return cls(
            source=school_url(raw.get("source")),
            sport=clean_text(raw.get("sport"), 50) or None,
            day=clean_text(raw.get("day"), 10) or None,
            checked_at=clean_text(raw.get("checked_at"), 40) or None,
            venues=_text_list(raw.get("venues"), MAX_VENUES, 100),
            availability=_group_list(raw.get("availability")),
            without_slots=_group_list(raw.get("without_slots")),
            unverified=_group_list(raw.get("unverified")),
            nearby_starts=_text_list(raw.get("nearby_starts"), MAX_TEXT_ITEMS, 5),
            nearby_availability=_group_list(raw.get("nearby_availability")),
            nearby_slots=_nearby_list(raw.get("nearby_slots")),
            schedule_check=ScheduleCheck.from_raw(raw.get("schedule_check")),
        )


class VenueSlotsView(BaseModel):
    """Whitelisted, bounded view of one venue calendar response."""

    model_config = ConfigDict(extra="ignore")

    source: str | None = Field(default=None, max_length=MAX_SOURCE)
    date: str | None = Field(default=None, max_length=10)
    dates: list[str] | None = None
    ground: str | None = Field(default=None, max_length=100)
    grounds: list[str] | None = None
    areas: list[str] | None = None
    slots: list[AvailabilitySlot] | None = None
    slot_count: int | None = Field(default=None, ge=0, le=10000)
    first_time: str | None = Field(default=None, max_length=5)

    @classmethod
    def from_raw(cls, raw: Any) -> "VenueSlotsView":
        if not isinstance(raw, Mapping):
            return cls()
        count = raw.get("slot_count")
        if isinstance(count, bool) or not isinstance(count, int):
            slot_count = None
        else:
            slot_count = max(0, min(count, 10000))
        return cls(
            source=school_url(raw.get("source")),
            date=clean_text(raw.get("date"), 10) or None,
            dates=_text_list(raw.get("dates"), MAX_DATES, 10),
            ground=clean_text(raw.get("ground"), 100) or None,
            grounds=_text_list(raw.get("grounds"), MAX_GROUNDS, 100),
            areas=_text_list(raw.get("areas"), MAX_AREAS, 100),
            slots=_slot_list(raw.get("slots")),
            slot_count=slot_count,
            first_time=clean_text(raw.get("first_time"), 5) or None,
        )


class ActionView(BaseModel):
    """A stored draft or receipt as returned to the local caller.

    ``args`` are intentionally absent.  Confirmation uses only the action id in
    the path; the fixed backend parameters stay inside SQLite.
    """

    actionId: str = Field(pattern=_ACTION_ID)
    kind: str = Field(max_length=20)
    status: str = Field(max_length=20)
    summary: str = Field(max_length=1000)
    expected: str = Field(max_length=2000)
    expires: int = Field(ge=0)
    schedule_check: ScheduleCheck | None = None
    result: str | None = Field(default=None, max_length=1000)

    @classmethod
    def from_draft(cls, action: "DraftAction") -> "ActionView":
        return cls(
            actionId=action.id,
            kind=action.kind,
            status=action.status,
            summary=clean_text(action.summary, 1000),
            expected=clean_text(action.expected, 2000),
            expires=int(action.expires_at),
            schedule_check=ScheduleCheck.from_raw(action.schedule_check),
            result=clean_text(action.result, 1000) or None,
        )


class ActionList(BaseModel):
    """A bounded, newest-first page of local actions for a card refresh.

    The list carries the same view as one action read: no stored arguments and no
    order numbers, so refreshing cards cannot leak confirm parameters.
    """

    model_config = ConfigDict(extra="ignore")

    actions: list[ActionView] = Field(default_factory=list, max_length=MAX_ACTION_LIST)


class CancellationItem(BaseModel):
    """One selectable order in a multi-candidate cancellation response."""

    model_config = ConfigDict(extra="ignore")

    order_number: str = Field(pattern=r"^[A-Za-z0-9_-]{1,80}$", max_length=80)
    venue: str = Field(default="", max_length=100)
    ground: str = Field(default="", max_length=100)
    day: str = Field(default="", max_length=10)
    slots: str = Field(default="", max_length=200)
    status: str = Field(default="", max_length=40)
    can_cancel: bool = False

    @classmethod
    def from_raw(cls, raw: Any) -> "CancellationItem | None":
        if not isinstance(raw, Mapping):
            return None
        raw_order = raw.get("order_number")
        if not isinstance(raw_order, str):
            return None
        order_number = raw_order.strip()
        if not _ORDER_VALUE.fullmatch(order_number):
            return None
        return cls(
            order_number=order_number,
            venue=clean_text(raw.get("venue"), 100),
            ground=clean_text(raw.get("ground"), 100),
            day=clean_text(raw.get("day"), 10),
            slots=clean_text(raw.get("slots"), 200),
            status=clean_text(raw.get("status"), 40),
            can_cancel=raw.get("can_cancel") is True,
        )


class CancellationChoice(BaseModel):
    """Multiple matching orders: the caller must pick one before preparing."""

    status: Literal["choose"] = "choose"
    items: list[CancellationItem]
    message: str = Field(default="", max_length=300)


class CancellationAlready(BaseModel):
    """The school already considers this order cancelled; no draft is stored."""

    status: Literal["already_cancelled"] = "already_cancelled"
    message: str = Field(default="", max_length=300)


class ErrorBody(BaseModel):
    """The only shape used for HTTP-level failures."""

    code: str = Field(pattern=r"^[a-z][a-z0-9_]{0,39}$")
    error: str = Field(min_length=1, max_length=300)
