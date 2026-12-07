"""Offline tests for the ported campus modules: pure functions and safety boundaries only.

No network, no browser, no keyring and no credential is touched here.  Modules whose
top-level imports need ``playwright``/``filelock`` get a minimal in-memory stand-in when
the real distribution is unavailable, so the pure helpers stay importable on a bare box.
"""

import ast
import importlib
import sys
import types
import unittest
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "src"
if str(SOURCE) not in sys.path:
    sys.path.insert(0, str(SOURCE))

PACKAGE = SOURCE / "eit_campus" / "campus"
PORTED = (
    "__init__.py",
    "errors.py",
    "sports.py",
    "schedule.py",
    "catalog.py",
    "credentials.py",
    "queries.py",
    "browser.py",
    "venue_calendar.py",
    "booking.py",
    "orders.py",
    "sessions.py",
)


class _BrowserError(Exception):
    """Stand-in for playwright.async_api.Error."""


class _BrowserTimeout(_BrowserError):
    """Stand-in for playwright.async_api.TimeoutError."""


class _LockTimeout(Exception):
    """Stand-in for filelock.Timeout."""


class _FileLock:
    def __init__(self, *args, **kwargs):
        self.args, self.kwargs = args, kwargs

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def acquire(self, *args, **kwargs):
        return self

    def release(self):
        return None


def _stub(name, **attributes):
    """Return the installed module, or a throwaway stand-in when the real one is absent."""
    if name in sys.modules:
        return sys.modules[name]
    try:
        return importlib.import_module(name)
    except ModuleNotFoundError:
        pass
    module = types.ModuleType(name)
    module.__dict__.update(attributes)
    sys.modules[name] = module
    if "." in name:
        parent, _, child = name.rpartition(".")
        setattr(_stub(parent), child, module)
    return module


def _start_playwright():
    raise RuntimeError("tests never launch a browser")


_stub("filelock", FileLock=_FileLock, Timeout=_LockTimeout)
_stub("playwright")
_stub(
    "playwright.async_api",
    Error=_BrowserError,
    TimeoutError=_BrowserTimeout,
    async_playwright=_start_playwright,
    Browser=object,
    BrowserContext=object,
    Page=object,
    Playwright=object,
    Locator=object,
)

from eit_campus.campus import (  # noqa: E402  (import order matters: stand-ins come first)
    booking,
    catalog,
    credentials,
    errors,
    orders,
    queries,
    schedule,
    sports,
    venue_calendar,
)

WEEK = {
    "section": "我的课表",
    "source": "https://eis.eitech.edu.cn/home/#/schedule",
    "week_start": "2026-03-02",
    "days": [
        {
            "date": "2026-03-02",
            "weekday": "周一",
            "events": [
                {"title": "高等数学", "time": "08:00-09:30", "location": "A101", "type": "上课"},
                {"title": "期中考试", "time": "10:00-12:00", "location": "C302", "type": "考试"},
            ],
        },
        {"date": "2026-03-03", "weekday": "周二", "events": []},
    ],
}


class CampusErrorTests(unittest.TestCase):
    def test_carries_code_and_retry_flag(self):
        problem = errors.CampusError("calendar_loading", "教务日历还在获取当周数据。", True)
        self.assertIsInstance(problem, ValueError)
        self.assertEqual(str(problem), "教务日历还在获取当周数据。")
        self.assertEqual(problem.code, "calendar_loading")
        self.assertTrue(problem.retryable)
        self.assertFalse(errors.CampusError("no_kind", "x").retryable)


class SportsTests(unittest.TestCase):
    def test_sport_name_maps_english_and_chinese_aliases(self):
        self.assertEqual(sports.sport_name("我想打 badminton"), "羽毛球")
        self.assertEqual(sports.sport_name("帮我订匹克球场"), "匹克球")
        self.assertEqual(sports.sport_name("想去游泳"), "游泳")
        self.assertEqual(sports.sport_name("随便看看"), "")

    def test_selected_sports_drops_negated_options(self):
        self.assertEqual(sports.selected_sports("不是篮球，改打羽毛球"), ["羽毛球"])

    def test_time_window_only_accepts_known_day_parts(self):
        self.assertEqual(sports.time_window("明天晚上七点"), ("18:00", "24:00"))
        self.assertEqual(sports.time_window("下午三点"), ("12:00", "18:00"))
        self.assertEqual(sports.time_window("哪天都行"), ("", ""))

    def test_schedule_vetoes_stay_conservative(self):
        self.assertTrue(sports.requires_free_time("如果有课就别预约了"))
        self.assertTrue(sports.requires_free_time("只在没课的时候约"))
        self.assertFalse(sports.requires_free_time("有课也要预约"))
        self.assertFalse(sports.requires_free_time("帮我订羽毛球场"))


class ScheduleTests(unittest.TestCase):
    def test_time_ranges_normalises_width_and_zero_padding(self):
        self.assertEqual(list(schedule.time_ranges("9：00-10:30")), [("09:00", "10:30")])
        self.assertEqual(list(schedule.time_ranges("10:00 至 09:00")), [])

    def test_free_periods_subtracts_dated_commitments(self):
        result = schedule.free_periods(WEEK, "2026-03-02", "08:30", "12:00")
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["free"], [("09:30", "10:00")])

    def test_booking_schedule_reports_conflict(self):
        result = schedule.booking_schedule(WEEK, "2026-03-02", "09:00", "10:00")
        self.assertEqual(result["status"], "conflict")
        self.assertEqual([item["title"] for item in result["conflicts"]], ["高等数学"])

    def test_booking_schedule_clear_day(self):
        result = schedule.booking_schedule(WEEK, "2026-03-03", "09:00", "10:00")
        self.assertEqual(result["status"], "clear")
        self.assertEqual(result["conflicts"], [])

    def test_all_day_entry_blocks_the_whole_window(self):
        calendar = {"days": [{"date": "2026-03-04", "events": [{"title": "校运会", "time": "全天", "type": ""}]}]}
        result = schedule.booking_schedule(calendar, "2026-03-04", "14:00", "15:00")
        self.assertEqual(result["status"], "conflict")
        self.assertEqual(result["conflicts"][0]["time"], "全天")

    def test_entry_without_a_clock_is_never_reported_as_clear(self):
        calendar = {"days": [{"date": "2026-03-04", "events": [{"title": "待定安排", "time": "", "type": ""}]}]}
        result = schedule.booking_schedule(calendar, "2026-03-04", "14:00", "15:00")
        self.assertEqual(result["status"], "partial")
        self.assertEqual(result["conflicts"], [])

    def test_missing_day_is_unavailable_not_clear(self):
        result = schedule.booking_schedule(WEEK, "2026-03-09", "09:00", "10:00")
        self.assertEqual(result["status"], "unavailable")
        self.assertNotIn("conflicts", result)

    def test_open_ended_slot_stays_partial(self):
        result = schedule.booking_schedule(WEEK, "2026-03-03", "09:00", "")
        self.assertEqual(result["status"], "partial")

    def test_dates_are_validated_not_coerced(self):
        self.assertIsNone(schedule.target_date(""))
        self.assertEqual(schedule.target_date("2026-03-02"), date(2026, 3, 2))
        with self.assertRaises(errors.CampusError) as caught:
            schedule.target_date("2026-3-2")
        self.assertEqual(caught.exception.code, "invalid_date")
        with self.assertRaises(errors.CampusError):
            schedule.week_start("第三周")

    def test_available_schedule_never_calls_a_conflict_clear(self):
        groups = [{"slots": [{"start": "09:00", "end": "10:00", "paid": False}]}]
        result = schedule.available_schedule(WEEK, "2026-03-02", groups)
        self.assertEqual(result["status"], "conflict")

    def test_available_schedule_names_each_class_once_with_its_own_times(self):
        groups = [{"slots": [
            {"start": f"{hour:02d}:00", "end": f"{hour + 1:02d}:00", "paid": False}
            for hour in range(8, 12)
        ]}]
        result = schedule.available_schedule(WEEK, "2026-03-02", groups)
        self.assertEqual(result["status"], "conflict")
        self.assertEqual(result["message"].count("高等数学"), 1)
        self.assertIn("高等数学（08:00–09:30）", result["message"])
        self.assertIn("期中考试（10:00–12:00）", result["message"])
        self.assertLessEqual(len(result["message"]), 300)

    def test_available_schedule_merges_touching_free_ranges(self):
        calendar = {"days": [{"date": "2026-03-02", "events": [
            {"title": "高等数学", "time": "08:00 - 09:30", "type": "上课"}
        ]}]}
        groups = [{"slots": [
            {"start": f"{hour:02d}:00", "end": f"{hour + 1:02d}:00", "paid": False}
            for hour in range(8, 12)
        ]}]
        result = schedule.available_schedule(calendar, "2026-03-02", groups)
        self.assertEqual(result["suggested_starts"], ["10:00", "11:00"])
        self.assertIn("已核实整段无课的免费时段有 10:00–12:00。", result["message"])


class CatalogTests(unittest.TestCase):
    def test_entry_keeps_official_origin(self):
        self.assertEqual(catalog.entry("booking"), catalog.SERVICES["booking"][2])
        library = catalog.entry("library", "数学")
        self.assertTrue(library.startswith(catalog.SERVICES["library"][2].split("?")[0] + "?"))
        self.assertIn("vid=86EIT_INST", library)

    def test_private_tools_require_login_but_public_library_read_does_not(self):
        self.assertTrue(catalog.requires_campus_login("venue_slots", {}))
        self.assertFalse(catalog.requires_campus_login("campus_read", {"service": "exchange"}))
        self.assertFalse(
            catalog.requires_campus_login(
                "campus_open_page", {"service": "library", "page": "馆藏检索", "query": "数学"}
            )
        )


class CredentialGrantTests(unittest.TestCase):
    def test_grant_is_scoped_to_one_account(self):
        saved = credentials.request_grant.set(None)
        try:
            self.assertIsNone(credentials.browser_grant("a" * 32))
            grant = credentials.BrowserGrant("a" * 32, "device", "2026001", lambda: "unlocked")
            credentials.request_grant.set(grant)
            self.assertIs(credentials.browser_grant("a" * 32), grant)
            self.assertIsNone(credentials.browser_grant("b" * 32))
        finally:
            credentials.request_grant.reset(saved)

    def test_unlisted_host_never_reaches_the_vault(self):
        self.assertIsNone(credentials.credential_for("a" * 32, "example.com"))

    def test_grant_repr_hides_the_student_and_unlock(self):
        grant = credentials.BrowserGrant("a" * 32, "device", "2026001", lambda: "unlocked")
        self.assertNotIn("2026001", repr(grant))


class OrdersTests(unittest.TestCase):
    RECORD = {
        "venue": "体育馆",
        "ground": "羽毛球场",
        "day": "2026-03-02",
        "slots": "1号场 09:00-10:00；2号场 10:00-11:00",
        "order_number": "202603020001",
        "status": "已预约",
        "can_cancel": True,
    }

    def test_matches_requires_every_supplied_filter(self):
        self.assertTrue(orders.matches(self.RECORD, "", "", "", "", set()))
        self.assertTrue(orders.matches(self.RECORD, "2026-03-02", "09:00", "羽毛球场", "1号场", set()))
        self.assertFalse(orders.matches(self.RECORD, "2026-03-03", "", "", "", set()))
        self.assertFalse(orders.matches(self.RECORD, "", "11:00", "", "", set()))
        self.assertFalse(orders.matches(self.RECORD, "", "", "", "", {"健身房"}))
        self.assertTrue(orders.matches(self.RECORD, "", "10:00", "", "", set()))

    def test_validate_target_rejects_a_changed_order(self):
        with self.assertRaises(errors.CampusError) as caught:
            orders.validate_target(self.RECORD, "别的订单")
        self.assertEqual(caught.exception.code, "order_changed")
        self.assertIsNone(orders.validate_target(self.RECORD))

    def test_cancelled_order_is_reported_as_done(self):
        record = {**self.RECORD, "can_cancel": False, "status": "已取消"}
        self.assertEqual(orders.validate_target(record)["status"], "done")

    def test_ineligible_order_raises_instead_of_clicking(self):
        record = {**self.RECORD, "can_cancel": False, "status": "已核销"}
        with self.assertRaises(errors.CampusError) as caught:
            orders.validate_target(record)
        self.assertEqual(caught.exception.code, "order_ineligible")


class BookingGridTests(unittest.TestCase):
    def test_nearest_starts_returns_one_on_each_side(self):
        self.assertEqual(booking.nearest_starts("09:30", ["09:00", "10:00", "11:00"]), ["09:00", "10:00"])
        self.assertEqual(booking.nearest_starts("09:00", ["09:00", "10:00"]), ["10:00"])

    def test_slot_details_reads_the_official_clock_and_fee(self):
        detail = booking.slot_details(
            {"court": "1号场", "start": "9:00", "end": "10:00", "paid": True,
             "detail": "09:00-10:00 ￥20.00/场次"}
        )
        self.assertEqual((detail["court"], detail["start"], detail["end"]), ("1号场", "09:00", "10:00"))
        self.assertTrue(detail["paid"])
        self.assertIn("20", detail["price"])

    def test_free_slot_carries_no_price(self):
        detail = booking.slot_details({"court": "2号场", "start": "10:00", "end": "11:00", "paid": False,
                                       "detail": "10:00-11:00 ￥20.00/场次"})
        self.assertEqual(detail["price"], "")

    def test_matching_areas_only_accepts_names_the_school_listed(self):
        areas = ["1号场", "2号场", "3号场"]
        self.assertEqual(booking.matching_areas(areas, ""), areas)
        self.assertEqual(booking.matching_areas(areas, "2号场"), ["2号场"])
        self.assertEqual(booking.matching_areas(areas, "5号场"), [])


def _request(url, body=None):
    request = types.SimpleNamespace(url=url, post_data=None, post_data_json=None)
    if body is not None:
        request.post_data = str(body)
        request.post_data_json = body
    return request


class VenueCalendarTests(unittest.TestCase):
    HEADERS = {
        "dateList": [{"id": 101, "fieldAreaName": "1号场"}, {"id": 102, "fieldAreaName": "2号场"}],
        "timeList": [
            {"id": 201, "startTime": "09:00", "endTime": "10:00"},
            {"id": 202, "startTime": "10:00", "endTime": "11:00"},
        ],
    }

    def _rows(self):
        return [
            {"fieldId": 1, "dateId": 2, "fieldAreaId": area, "timetableId": time, "fieldTimeStatus": 0,
             "price": "0"}
            for area in (101, 102)
            for time in (201, 202)
        ]

    def test_pair_key_reads_query_and_body_ids(self):
        self.assertEqual(
            venue_calendar.pair_key(_request("https://booking.eitech.edu.cn/x?fieldId=7&dateId=9")), ("7", "9")
        )
        self.assertEqual(
            venue_calendar.pair_key(
                _request("https://booking.eitech.edu.cn/x", {"fieldId": 7, "dateId": 9})
            ),
            ("7", "9"),
        )

    def test_cells_are_keyed_by_official_ids(self):
        cells = venue_calendar.calendar_cells(self.HEADERS, self._rows(), ("1", "2"))
        self.assertEqual(len(cells), 4)
        self.assertEqual(cells["1号场", "09:00"]["end"], "10:00")
        self.assertEqual(cells["2号场", "10:00"]["status"], "0")

    def test_incomplete_or_mismatched_occupancy_is_rejected(self):
        with self.assertRaises(ValueError):
            venue_calendar.calendar_cells(self.HEADERS, self._rows()[:-1], ("1", "2"))
        with self.assertRaises(ValueError):
            venue_calendar.calendar_cells(self.HEADERS, self._rows(), ("1", "3"))
        ambiguous = self._rows() + self._rows()[:1]
        with self.assertRaises(ValueError):
            venue_calendar.calendar_cells(self.HEADERS, ambiguous, ("1", "2"))


class QueriesTests(unittest.TestCase):
    def test_linked_ref_is_stable_and_hides_the_input(self):
        first = queries.linked_ref("library", "数学分析", "docid=1")
        self.assertEqual(first, queries.linked_ref("library", "数学分析", "docid=1"))
        self.assertNotEqual(first, queries.linked_ref("library", "数学分析", "docid=2"))
        self.assertEqual(len(first), 24)
        self.assertNotIn("数学", first)


class ImportBoundaryTests(unittest.TestCase):
    FORBIDDEN = {
        "app",
        "nexus",
        "searcher",
        "spark",
        "browser_use",
        "grades",
        "printing",
        "applications",
        "pages",
        "resource_files",
        "server",
        "eit_agent",
    }

    def _imports(self, path):
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    yield alias.name, alias.name.split(".")[0]
            elif isinstance(node, ast.ImportFrom):
                module = node.module or ""
                yield module, module.split(".")[0]
                for alias in node.names:
                    yield module, alias.name

    def test_ported_modules_import_only_their_own_package(self):
        for name in PORTED:
            path = PACKAGE / name
            self.assertTrue(path.is_file(), f"{name} 未移植")
            for module, head in self._imports(path):
                self.assertNotIn(head, self.FORBIDDEN, f"{name} 导入了 {module}")
                self.assertNotIn(module, self.FORBIDDEN, f"{name} 导入了 {module}")

    def test_relative_imports_stay_inside_the_package(self):
        for name in PORTED:
            tree = ast.parse((PACKAGE / name).read_text(encoding="utf-8"))
            for node in ast.walk(tree):
                if isinstance(node, ast.ImportFrom) and node.level and node.module:
                    self.assertNotIn(node.module.split(".")[0], self.FORBIDDEN, name)

    def test_every_ported_module_imports_under_the_new_package(self):
        for name in PORTED:
            module = "eit_campus.campus" if name == "__init__.py" else f"eit_campus.campus.{name[:-3]}"
            with self.subTest(module=module):
                self.assertIsNotNone(importlib.import_module(module))


if __name__ == "__main__":
    unittest.main()
