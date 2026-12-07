"""Direct school backend: one local account, no MCP hop.

Every operation opens ``eit_campus.campus.sessions.for_account(uid, profile_root,
local_vault)`` and then calls the ported campus modules directly. Nothing in this
module launches a browser or touches the network on its own: the school modules do
that inside the account session, and tests replace ``core_modules`` with fakes.

Booking preparation follows the reference server's rules without importing it:
honour ``until`` by comparing it with the school's slot end, optionally read the
timetable, and refuse to prepare when ``only_if_no_class`` cannot be verified.
Confirmation always commits with the fixed arguments of an already reviewed draft.
"""

import hashlib
import re
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace

from .contract import arguments
from .errors import BackendError

UID = re.compile(r"[0-9a-f]{32}\Z")

# A stable identifier for the single local account: the same value on every run, so
# the browser profile and the persisted drafts keep pointing at the same folder.
DEFAULT_UID = hashlib.sha256(b"eit-campus-agent/local-school-account").hexdigest()[:32]


def default_profile_root():
    """``campus-agent/state/profiles`` next to this source checkout."""
    return Path(__file__).resolve().parents[3] / "state" / "profiles"


def core_modules():
    """Import the local school modules lazily; tests replace this hook."""
    from eit_campus.campus import booking, browser, orders, schedule, sessions

    return SimpleNamespace(
        sessions=sessions,
        booking=booking,
        orders=orders,
        schedule=schedule,
        browser=browser,
    )


class LocalSchoolBackend:
    """The default single-account backend, running the school browser locally."""

    def __init__(self, uid=None, *, profile_root=None, local_vault=False):
        chosen = DEFAULT_UID if uid is None else uid
        if not isinstance(chosen, str) or not UID.fullmatch(chosen):
            raise BackendError(
                "invalid_uid", "本地校园账号必须是稳定的 32 位小写十六进制标识。"
            )
        if not isinstance(local_vault, bool):
            raise BackendError("invalid_argument", "local_vault 必须是布尔值。")
        if profile_root is not None and not isinstance(profile_root, (str, Path)):
            raise BackendError("invalid_argument", "profile_root 必须是路径或文本。")
        self.uid = chosen
        self.profile_root = Path(profile_root) if profile_root is not None else default_profile_root()
        self.local_vault = local_vault
        self._closed = False

    @asynccontextmanager
    async def _account(self):
        if self._closed:
            raise BackendError("backend_closed", "本地校园后端已关闭，请重新启动服务。")
        modules = core_modules()
        async with modules.sessions.for_account(self.uid, self.profile_root, self.local_vault):
            yield modules

    async def venue_availability(self, **kwargs):
        params = arguments("venue_availability", kwargs)
        include_schedule = params.pop("include_schedule")
        async with self._account() as modules:
            result = dict(await modules.booking.availability(**params))
            if include_schedule and result.get("availability"):
                result["schedule_check"] = await self._availability_check(
                    modules, params["day"], result["availability"]
                )
            return result

    async def venue_slots(self, **kwargs):
        params = arguments("venue_slots", kwargs)
        async with self._account() as modules:
            return await modules.booking.booking_slots(**params)

    async def prepare_booking(self, **kwargs):
        params = arguments("prepare_booking", kwargs)
        day, start = params["day"], params["start"]
        async with self._account() as modules:
            result = dict(
                await modules.booking.booking_action(
                    params["venue"], day, params["court"], start, ground=params["ground"]
                )
            )
            if not result.get("preview"):
                return result
            end = str(result.get("end") or "")
            if params["until"] and end != params["until"].zfill(5):
                actual = (
                    f"这个场地的时段为 {start}–{end}" if end else f"这个场地只列出开始时间 {start}"
                )
                return {
                    "status": "slot_duration_mismatch",
                    "message": f"{day} {actual}，无法按你指定的结束时间 {params['until']} 准备预约。"
                    "可以换个时段或选择校方列出的时间。",
                }
            if not params["include_schedule"]:
                if params["only_if_no_class"]:
                    return {
                        "status": "schedule_condition_unmet",
                        "message": "按你的要求已跳过课表读取，因此无法核实无课条件，这次没有生成预约卡。",
                    }
                return result
            check = await self._booking_check(modules, day, start.zfill(5), end)
            if params["only_if_no_class"] and check.get("status") != "clear":
                return {
                    "status": "schedule_condition_unmet",
                    "schedule_check": check,
                    "message": f"{day} {start} 的场地已核对。{check.get('message', '')}"
                    " 按你只约无课时段的要求，这次没有生成预约卡。",
                }
            result["schedule_check"] = check
            return result

    async def prepare_cancellation(self, **kwargs):
        params = arguments("prepare_cancellation", kwargs)
        async with self._account() as modules:
            return await modules.orders.prepare_cancellation(**params)

    async def confirm_booking(self, args):
        # Only the fixed fields of a persisted draft are accepted; commit is forced here.
        fields = arguments("confirm_booking", args)
        async with self._account() as modules:
            return await modules.booking.booking_action(**fields, commit=True)

    async def confirm_cancellation(self, args):
        fields = arguments("confirm_cancellation", args)
        async with self._account() as modules:
            return await modules.orders.cancel_order(fields["order_number"], fields["expected"])

    async def close(self):
        """Release the account browser session once; later calls refuse to reopen it."""
        if self._closed:
            return
        self._closed = True
        try:
            release = getattr(core_modules().sessions, "release", None)
        except Exception:
            return
        if release is None:
            return
        try:
            await release()
        except Exception:
            # Shutdown must not fail because a browser is already gone or wedged.
            return

    async def _availability_check(self, modules, day, groups):
        try:
            calendar = await modules.browser.read_section("schedule", day)
            return modules.schedule.available_schedule(calendar, day, groups)
        except Exception as issue:
            return _unverified(day, "", "", issue)

    async def _booking_check(self, modules, day, start, end):
        try:
            calendar = await modules.browser.read_section("schedule", day)
            return modules.schedule.booking_schedule(calendar, day, start, end)
        except Exception as issue:
            return _unverified(day, start, end, issue)


def _unverified(day, start, end, issue):
    """A failed timetable read never counts as "clear" for an unattended booking."""
    detail = str(issue) or type(issue).__name__
    return {
        "day": day,
        "start": start,
        "end": end,
        "status": "unavailable",
        "message": f"未能核对 {day} 的课表：{detail[:160]}",
    }
