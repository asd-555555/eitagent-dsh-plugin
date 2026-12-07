"""Backend contract tests with fake campus modules and a fake MCP transport.

No browser, network, Playwright, MCP client or real school module is imported: the
local backend's ``core_modules`` hook is replaced and the MCP backend receives an
in-memory ``call_tool``. The fakes assert that every school call happens inside
``sessions.for_account`` so the account-session rule stays covered.
"""

import copy
import sys
import unittest
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from eit_campus.backends import (  # noqa: E402
    DEFAULT_UID,
    MCPCampusBackend,
    MCP_TOOL_NAMES,
    WHITELIST,
    BackendError,
    CampusBackend,
    LocalSchoolBackend,
    McpCampusBackend,
    default_profile_root,
)
from eit_campus.backends import local as local_module  # noqa: E402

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


class FakeCampus:
    """Fake ``eit_campus.campus`` modules that record calls and their context."""

    def __init__(self):
        self.active = 0
        self.sessions = []
        self.released = 0
        self.calls = []
        self.calendar = {"days": [{"date": DAY, "events": []}]}
        self.calendar_error = None
        self.availability = {
            "sport": "羽毛球",
            "day": DAY,
            "venues": ["羽毛球馆"],
            "availability": [
                {
                    "venue": "羽毛球馆",
                    "grounds": ["3号场"],
                    "slots": [
                        {"court": "3号场", "start": "09:00", "end": "10:00", "paid": False, "price": ""}
                    ],
                }
            ],
            "without_slots": [],
            "unverified": [],
        }
        self.booking = {"preview": PREVIEW, "ground": "3号场", "end": "10:00"}
        self.cancellation = {"record": {"order_number": "ORD-1"}, "preview": PREVIEW}
        self.schedule_status = "clear"
        self.schedule_message = "已核对课表，没有重叠安排。"

    @asynccontextmanager
    async def for_account(self, uid, root, local_vault, *, visible=False):
        assert self.active == 0, "account session nested"
        self.sessions.append((uid, root, local_vault))
        self.active += 1
        try:
            yield
        finally:
            self.active -= 1

    async def release(self):
        self.released += 1

    def record(self, name, **kwargs):
        assert self.active == 1, f"{name} ran outside sessions.for_account"
        self.calls.append((name, kwargs))

    async def availability_call(self, sport, day, start="", until="", venue="", location="", ground="", court=""):
        self.record("availability", sport=sport, day=day, start=start, until=until, venue=venue,
                    location=location, ground=ground, court=court)
        return copy.deepcopy(self.availability)

    async def booking_slots_call(self, venue, day="", ground=""):
        self.record("booking_slots", venue=venue, day=day, ground=ground)
        return {"date": day, "ground": ground, "slots": []}

    async def booking_action_call(self, venue, day, court, start, commit=False, expected="", ground=""):
        self.record("booking_action", venue=venue, day=day, court=court, start=start,
                    commit=commit, expected=expected, ground=ground)
        return copy.deepcopy(self.booking)

    async def prepare_cancellation_call(self, order_number="", day="", start="", venue="", ground="", court=""):
        self.record("prepare_cancellation", order_number=order_number, day=day, start=start,
                    venue=venue, ground=ground, court=court)
        return copy.deepcopy(self.cancellation)

    async def cancel_order_call(self, order_number, expected):
        self.record("cancel_order", order_number=order_number, expected=expected)
        return {"status": "done", "message": "学校已确认取消这笔预约。"}

    async def read_section_call(self, section, day="", term="", *, table_view=None, whole_week=False):
        self.record("read_section", section=section, day=day)
        if self.calendar_error is not None:
            raise self.calendar_error
        return copy.deepcopy(self.calendar)

    def booking_schedule(self, calendar, day, start, end, *, available_starts=None):
        self.record("booking_schedule", day=day, start=start, end=end,
                    available_starts=available_starts)
        conflicts = [] if self.schedule_status == "clear" else [{"title": "高等数学", "time": "09:00–10:00", "type": "上课"}]
        return {
            "day": day,
            "start": start,
            "end": end,
            "status": self.schedule_status,
            "message": self.schedule_message,
            "conflicts": conflicts,
        }

    def available_schedule(self, calendar, day, groups):
        self.record("available_schedule", day=day, groups=len(groups))
        return {"day": day, "status": self.schedule_status, "message": self.schedule_message}

    def modules(self):
        return SimpleNamespace(
            sessions=SimpleNamespace(for_account=self.for_account, release=self.release),
            booking=SimpleNamespace(
                availability=self.availability_call,
                booking_slots=self.booking_slots_call,
                booking_action=self.booking_action_call,
            ),
            orders=SimpleNamespace(
                prepare_cancellation=self.prepare_cancellation_call,
                cancel_order=self.cancel_order_call,
            ),
            schedule=SimpleNamespace(
                booking_schedule=self.booking_schedule,
                available_schedule=self.available_schedule,
            ),
            browser=SimpleNamespace(read_section=self.read_section_call),
        )

    def names(self):
        return [name for name, _ in self.calls]

    def last(self, name):
        return [kwargs for called, kwargs in self.calls if called == name][-1]


class LocalBackendTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.campus = FakeCampus()
        self._original_hook = local_module.core_modules
        local_module.core_modules = self.campus.modules
        self.addCleanup(setattr, local_module, "core_modules", self._original_hook)
        self.backend = LocalSchoolBackend()

    async def test_default_account_is_stable_and_local(self):
        self.assertRegex(self.backend.uid, r"^[0-9a-f]{32}$")
        self.assertEqual(self.backend.uid, DEFAULT_UID)
        self.assertEqual(LocalSchoolBackend().uid, self.backend.uid)
        self.assertEqual(Path(self.backend.profile_root), Path(default_profile_root()))
        self.assertEqual(Path(self.backend.profile_root).parts[-3:], ("campus-agent", "state", "profiles"))
        self.assertFalse(self.backend.local_vault)
        self.assertIsInstance(self.backend, CampusBackend)

    async def test_rejects_unstable_uid(self):
        for bad in ("", "ABC", self.backend.uid.upper(), "0" * 31, "0" * 33, 123):
            with self.subTest(uid=bad):
                with self.assertRaises(BackendError) as caught:
                    LocalSchoolBackend(bad)
                self.assertEqual(caught.exception.code, "invalid_uid")
        with self.assertRaises(BackendError) as caught:
            LocalSchoolBackend(profile_root=123)
        self.assertEqual(caught.exception.code, "invalid_argument")

    async def test_availability_runs_in_account_session(self):
        result = await self.backend.venue_availability(sport="羽毛球", day=DAY, start="09:00")
        self.assertEqual(result, self.campus.availability)
        self.assertEqual(self.campus.sessions, [(self.backend.uid, self.backend.profile_root, False)])
        self.assertEqual(
            self.campus.last("availability"),
            {"sport": "羽毛球", "day": DAY, "start": "09:00", "until": "", "venue": "",
             "location": "", "ground": "", "court": ""},
        )
        self.assertNotIn("read_section", self.campus.names())

    async def test_availability_schedule_check_only_when_requested(self):
        result = await self.backend.venue_availability(sport="羽毛球", day=DAY, include_schedule=True)
        self.assertEqual(result["schedule_check"]["status"], "clear")
        self.assertIn("read_section", self.campus.names())
        self.assertIn("available_schedule", self.campus.names())
        self.assertEqual(self.campus.last("read_section"), {"section": "schedule", "day": DAY})
        plain = await self.backend.venue_availability(sport="羽毛球", day=DAY)
        self.assertNotIn("schedule_check", plain)

    async def test_availability_skips_schedule_without_groups(self):
        self.campus.availability = {"day": DAY, "availability": [], "without_slots": []}
        result = await self.backend.venue_availability(sport="羽毛球", day=DAY, include_schedule=True)
        self.assertNotIn("schedule_check", result)
        self.assertNotIn("read_section", self.campus.names())

    async def test_venue_slots(self):
        result = await self.backend.venue_slots(venue="羽毛球馆")
        self.assertEqual(result["date"], "")
        self.assertEqual(self.campus.last("booking_slots"), {"venue": "羽毛球馆", "day": "", "ground": ""})

    async def test_prepare_booking_checks_schedule_without_committing(self):
        result = await self.backend.prepare_booking(
            venue="羽毛球馆", day=DAY, court="3号场", start="09:00"
        )
        self.assertEqual(result["schedule_check"]["status"], "clear")
        self.assertFalse(self.campus.last("booking_action")["commit"])
        self.assertEqual(
            self.campus.last("booking_schedule"),
            {"day": DAY, "start": "09:00", "end": "10:00", "available_starts": None},
        )
        self.assertEqual(self.campus.sessions[0][0], self.backend.uid)

    async def test_prepare_booking_honours_until(self):
        mismatch = await self.backend.prepare_booking(
            venue="羽毛球馆", day=DAY, court="3号场", start="09:00", until="11:00"
        )
        self.assertEqual(mismatch["status"], "slot_duration_mismatch")
        self.assertIn("11:00", mismatch["message"])
        self.assertNotIn("booking_schedule", self.campus.names())
        matching = await self.backend.prepare_booking(
            venue="羽毛球馆", day=DAY, court="3号场", start="09:00", until="10:00"
        )
        self.assertEqual(matching["schedule_check"]["status"], "clear")

    async def test_prepare_booking_without_schedule_read(self):
        plain = await self.backend.prepare_booking(
            venue="羽毛球馆", day=DAY, court="3号场", start="09:00", include_schedule=False
        )
        self.assertEqual(plain["preview"], PREVIEW)
        self.assertNotIn("schedule_check", plain)
        blocked = await self.backend.prepare_booking(
            venue="羽毛球馆", day=DAY, court="3号场", start="09:00",
            include_schedule=False, only_if_no_class=True,
        )
        self.assertEqual(blocked["status"], "schedule_condition_unmet")
        self.assertNotIn("booking_schedule", self.campus.names())

    async def test_prepare_booking_only_if_no_class_blocks_conflict(self):
        self.campus.schedule_status = "conflict"
        blocked = await self.backend.prepare_booking(
            venue="羽毛球馆", day=DAY, court="3号场", start="09:00", only_if_no_class=True
        )
        self.assertEqual(blocked["status"], "schedule_condition_unmet")
        self.assertEqual(blocked["schedule_check"]["status"], "conflict")
        self.assertIn("没有生成预约卡", blocked["message"])
        self.campus.schedule_status = "clear"
        ready = await self.backend.prepare_booking(
            venue="羽毛球馆", day=DAY, court="3号场", start="09:00", only_if_no_class=True
        )
        self.assertEqual(ready["schedule_check"]["status"], "clear")
        self.assertEqual(ready["preview"], PREVIEW)

    async def test_prepare_booking_failed_schedule_read_blocks_unattended_booking(self):
        self.campus.calendar_error = TimeoutError("课表加载超时")
        blocked = await self.backend.prepare_booking(
            venue="羽毛球馆", day=DAY, court="3号场", start="09:00", only_if_no_class=True
        )
        self.assertEqual(blocked["status"], "schedule_condition_unmet")
        self.assertEqual(blocked["schedule_check"]["status"], "unavailable")
        reported = await self.backend.prepare_booking(
            venue="羽毛球馆", day=DAY, court="3号场", start="09:00"
        )
        self.assertEqual(reported["schedule_check"]["status"], "unavailable")

    async def test_prepare_booking_without_preview_returns_school_status(self):
        self.campus.booking = {"status": "unavailable", "message": "校方日历未就绪。"}
        result = await self.backend.prepare_booking(venue="羽毛球馆", day=DAY, court="3号场", start="09:00")
        self.assertEqual(result["status"], "unavailable")
        self.assertNotIn("booking_schedule", self.campus.names())

    async def test_confirm_booking_forces_commit_and_fixed_fields(self):
        result = await self.backend.confirm_booking(booking_args())
        self.assertEqual(result["preview"], PREVIEW)
        self.assertEqual(
            self.campus.last("booking_action"),
            {"venue": "羽毛球馆", "day": DAY, "court": "3号场", "start": "09:00",
             "commit": True, "expected": PREVIEW, "ground": "3号场"},
        )
        self.assertEqual(self.campus.sessions[0][0], self.backend.uid)

    async def test_confirm_booking_rejects_unreviewed_or_widened_arguments(self):
        for removed in ("expected", "venue", "day", "court", "start"):
            with self.subTest(missing=removed):
                args = booking_args()
                args.pop(removed)
                with self.assertRaises(BackendError) as caught:
                    await self.backend.confirm_booking(args)
                self.assertEqual(caught.exception.code, "missing_argument")
        with self.assertRaises(BackendError) as caught:
            await self.backend.confirm_booking(booking_args(commit=True))
        self.assertEqual(caught.exception.code, "unknown_argument")
        self.assertNotIn("booking_action", self.campus.names())

    async def test_prepare_cancellation_passes_filters(self):
        result = await self.backend.prepare_cancellation(order_number="ORD-1")
        self.assertEqual(result["preview"], PREVIEW)
        self.assertEqual(
            self.campus.last("prepare_cancellation"),
            {"order_number": "ORD-1", "day": "", "start": "", "venue": "", "ground": "", "court": ""},
        )

    async def test_confirm_cancellation_calls_cancel_order(self):
        result = await self.backend.confirm_cancellation({"order_number": "ORD-1", "expected": PREVIEW})
        self.assertEqual(result["status"], "done")
        self.assertEqual(self.campus.last("cancel_order"), {"order_number": "ORD-1", "expected": PREVIEW})
        with self.assertRaises(BackendError) as caught:
            await self.backend.confirm_cancellation({"order_number": "ORD-1"})
        self.assertEqual(caught.exception.code, "missing_argument")
        with self.assertRaises(BackendError):
            await self.backend.confirm_cancellation({"order_number": "ORD-1", "expected": PREVIEW, "venue": "x"})
        self.assertEqual(len([n for n in self.campus.names() if n == "cancel_order"]), 1)

    async def test_argument_validation_happens_before_the_school_is_touched(self):
        cases = (
            ({"sport": "羽毛球", "day": "2026-13-01"}, "invalid_argument"),
            ({"sport": "羽毛球", "day": "2026-12-08", "start": "9点"}, "invalid_argument"),
            ({"sport": "羽毛球", "day": "2026-12-08", "location": "海边"}, "invalid_argument"),
            ({"sport": "羽毛球", "day": "2026-12-08", "include_schedule": "yes"}, "invalid_argument"),
            ({"sport": "羽毛球", "day": "2026-12-08", "page": "1"}, "unknown_argument"),
            ({"day": "2026-12-08"}, "missing_argument"),
        )
        for kwargs, code in cases:
            with self.subTest(kwargs=kwargs):
                with self.assertRaises(BackendError) as caught:
                    await self.backend.venue_availability(**kwargs)
                self.assertEqual(caught.exception.code, code)
        self.assertEqual(self.campus.calls, [])
        self.assertEqual(self.campus.sessions, [])

    async def test_close_releases_session_and_refuses_reuse(self):
        await self.backend.close()
        await self.backend.close()
        self.assertEqual(self.campus.released, 1)
        with self.assertRaises(BackendError) as caught:
            await self.backend.venue_slots(venue="羽毛球馆")
        self.assertEqual(caught.exception.code, "backend_closed")

    async def test_close_tolerates_a_missing_release_hook(self):
        local_module.core_modules = lambda: SimpleNamespace(
            sessions=SimpleNamespace(for_account=self.campus.for_account),
            booking=SimpleNamespace(),
            orders=SimpleNamespace(),
            schedule=SimpleNamespace(),
            browser=SimpleNamespace(),
        )
        await self.backend.close()
        self.assertTrue(self.backend._closed)


class McpBackendTests(unittest.IsolatedAsyncioTestCase):
    def make(self, **options):
        self.calls = []

        async def call_tool(name, args):
            self.calls.append((name, dict(args)))
            return {"ok": True, "tool": name}

        return McpCampusBackend(call_tool, **options)

    async def test_whitelisted_tool_names(self):
        self.assertEqual(
            WHITELIST,
            {
                "campus_venue_availability",
                "venue_slots",
                "prepare_booking",
                "prepare_booking_cancellation",
                "confirm_booking",
                "confirm_booking_cancellation",
            },
        )
        backend = self.make()
        self.assertIsInstance(backend, CampusBackend)

        await backend.venue_availability(sport="羽毛球", day=DAY)
        await backend.venue_slots(venue="羽毛球馆")
        await backend.prepare_booking(venue="羽毛球馆", day=DAY, court="3号场", start="09:00", until="10:00")
        await backend.prepare_cancellation(order_number="ORD-1")
        self.assertEqual([name for name, _ in self.calls], [
            "campus_venue_availability", "venue_slots", "prepare_booking", "prepare_booking_cancellation",
        ])
        self.assertEqual(
            self.calls[0][1],
            {"sport": "羽毛球", "day": DAY, "start": "", "until": "", "venue": "",
             "location": "", "ground": "", "court": "", "include_schedule": False},
        )
        self.assertEqual(self.calls[1][1], {"venue": "羽毛球馆", "day": "", "ground": ""})
        self.assertEqual(
            self.calls[2][1],
            {"venue": "羽毛球馆", "day": DAY, "court": "3号场", "start": "09:00", "ground": "",
             "only_if_no_class": False, "include_schedule": True, "until": "10:00"},
        )
        self.assertEqual(
            self.calls[3][1],
            {"order_number": "ORD-1", "day": "", "start": "", "venue": "", "ground": "", "court": ""},
        )

    async def test_confirmation_is_refused_without_approval_capability(self):
        backend = self.make()
        with self.assertRaises(BackendError) as caught:
            await backend.confirm_booking(booking_args())
        self.assertEqual(caught.exception.code, "confirmation_not_approved")
        with self.assertRaises(BackendError) as caught:
            await backend.confirm_cancellation({"order_number": "ORD-1", "expected": PREVIEW})
        self.assertEqual(caught.exception.code, "confirmation_not_approved")
        self.assertEqual(self.calls, [])

        async def broken_approval(tool, args):
            raise RuntimeError("approval store offline")

        broken = self.make(approve=broken_approval)
        with self.assertRaises(BackendError) as caught:
            await broken.confirm_booking(booking_args())
        self.assertEqual(caught.exception.code, "confirmation_not_approved")
        self.assertIsInstance(caught.exception.__cause__, RuntimeError)
        self.assertEqual(self.calls, [])

    async def test_only_whitelisted_tools_are_reachable(self):
        backend = self.make()
        with self.assertRaises(BackendError) as caught:
            await backend._invoke("delete_everything", {})
        self.assertEqual(caught.exception.code, "unknown_tool")
        self.assertEqual(self.calls, [])

    async def test_confirmation_needs_a_positive_approval(self):
        seen = []

        def refuse(tool, args):
            seen.append((tool, args))
            return False

        backend = self.make(approve=refuse)
        with self.assertRaises(BackendError) as caught:
            await backend.confirm_booking(booking_args())
        self.assertEqual(caught.exception.code, "confirmation_not_approved")
        self.assertEqual(self.calls, [])
        self.assertEqual(seen[0][0], "confirm_booking")

        async def allow(tool, args):
            return True

        approved = self.make(approve=allow)
        result = await approved.confirm_booking(booking_args())
        self.assertEqual(result["ok"], True)
        self.assertEqual(self.calls, [("confirm_booking", {})])

        cancelled = self.make(approve=lambda tool, args: tool == "confirm_booking_cancellation")
        await cancelled.confirm_cancellation({"order_number": "ORD-1", "expected": PREVIEW})
        self.assertEqual(self.calls, [("confirm_booking_cancellation", {})])

    async def test_approved_confirmation_sends_no_fixed_arguments(self):
        seen = []

        async def approve(tool, args):
            seen.append((tool, dict(args)))
            return True

        backend = self.make(approve=approve)
        await backend.confirm_booking(booking_args())
        await backend.confirm_cancellation({"order_number": "ORD-1", "expected": PREVIEW})
        self.assertEqual(
            seen,
            [
                ("confirm_booking", booking_args()),
                ("confirm_booking_cancellation", {"order_number": "ORD-1", "expected": PREVIEW}),
            ],
        )
        # The reference confirm tools are zero-argument; fixed fields bind at launch.
        self.assertEqual(
            self.calls,
            [("confirm_booking", {}), ("confirm_booking_cancellation", {})],
        )
        with self.assertRaises(BackendError) as caught:
            await backend.confirm_booking({})
        self.assertEqual(caught.exception.code, "missing_argument")
        self.assertEqual(
            self.calls,
            [("confirm_booking", {}), ("confirm_booking_cancellation", {})],
        )

    async def test_unknown_arguments_never_reach_the_transport(self):
        backend = self.make(approve=lambda tool, args: True)
        with self.assertRaises(BackendError) as caught:
            await backend.venue_slots(venue="羽毛球馆", selector="#grid")
        self.assertEqual(caught.exception.code, "unknown_argument")
        with self.assertRaises(BackendError) as caught:
            await backend.confirm_booking(booking_args(commit=True))
        self.assertEqual(caught.exception.code, "unknown_argument")
        self.assertEqual(self.calls, [])

    async def test_rejects_non_mapping_and_wraps_transport_failures(self):
        async def bad_result(name, args):
            return ["not", "a", "mapping"]

        with self.assertRaises(BackendError) as caught:
            await McpCampusBackend(bad_result).venue_slots(venue="羽毛球馆")
        self.assertEqual(caught.exception.code, "mcp_result")

        async def broken(name, args):
            raise RuntimeError("socket closed")

        with self.assertRaises(BackendError) as caught:
            await McpCampusBackend(broken).venue_slots(venue="羽毛球馆")
        self.assertEqual(caught.exception.code, "mcp_tool_failed")
        self.assertIsInstance(caught.exception.__cause__, RuntimeError)
        self.assertNotIn("socket closed", str(caught.exception))

    async def test_close_is_idempotent_and_closes_the_adapter(self):
        backend = self.make()
        await backend.close()
        await backend.close()
        with self.assertRaises(BackendError) as caught:
            await backend.venue_slots(venue="羽毛球馆")
        self.assertEqual(caught.exception.code, "backend_closed")
        self.assertEqual(self.calls, [])

    async def test_rejects_non_callable_transport(self):
        with self.assertRaises(BackendError):
            McpCampusBackend("nope")
        with self.assertRaises(BackendError):
            McpCampusBackend(lambda name, args: None, approve=True)


class ExportedNamesTests(unittest.TestCase):
    def test_acronym_alias_and_tool_map(self):
        self.assertIs(MCPCampusBackend, McpCampusBackend)
        self.assertEqual(MCP_TOOL_NAMES["venue_availability"], "campus_venue_availability")
        self.assertEqual(MCP_TOOL_NAMES["confirm_cancellation"], "confirm_booking_cancellation")
        self.assertEqual(set(MCP_TOOL_NAMES.values()), set(WHITELIST))
        self.assertEqual(len(WHITELIST), 6)
        self.assertRegex(DEFAULT_UID, r"^[0-9a-f]{32}$")
        self.assertRegex(PREVIEW, r"^羽毛球馆 · ")


if __name__ == "__main__":
    unittest.main()
